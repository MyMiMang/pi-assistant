/**
 * 召回排序：相关性门槛 + 对话流水账时间衰减。
 *
 * Hindsight 语义召回几乎总能凑满条数，低相关条目被硬塞进每轮上下文会挤掉真正有用的事实；
 * 自动写入的「每轮对话流水账」数量最多、时效性最强，越老越不该压过明确记下的长期事实。
 */
import type { ScopedItem } from "./index.ts";

/** Hindsight 真实相关性最低门槛：低于它的不进入自动注入上下文。 */
export const MIN_CONTEXT_RELEVANCE = 0.2;
/** 对话流水账时间半衰期（天）。 */
export const TURN_HALF_LIFE_DAYS = 14;
const DAY_MS = 86_400_000;

/** 是不是每轮自动写入的对话经历流水账。长期事实、用户画像/规则、手动记忆一律 false。 */
export function isTurnExperience(item: Pick<ScopedItem, "kind" | "meta" | "origin">): boolean {
	return item.meta?.source === "turn" || item.origin?.source === "turn";
}

/** 时间衰减因子：越老越小，14 天衰减到一半；时间戳无效时保守返回 1（不衰减）。 */
export function turnDecayFactor(createdAt: string, now: number): number {
	const ts = Date.parse(createdAt);
	if (!Number.isFinite(ts)) return 1;
	const ageDays = Math.max(0, (now - ts) / DAY_MS);
	return 1 / (1 + ageDays / TURN_HALF_LIFE_DAYS);
}

/**
 * 选出可以进「可能相关的较早记忆」的条目，按有效分降序。
 *  - 真实 Hindsight 打分（scoreSource=hindsight）必须过 0.2 门槛；陈旧低分流水账衰减后再卡一次；
 *  - 账本字面命中 / 未标来源的输入只过滤非正分，基分缺省 0.5，保证既有行为兼容；
 *  - 只有对话流水账衰减，长期事实与规则权重恒为 1.0。
 */
export function rankContextRelated(
	items: readonly ScopedItem[],
	opts: { now?: number; minRelevance?: number } = {},
): ScopedItem[] {
	const now = opts.now ?? Date.now();
	const minRelevance = opts.minRelevance ?? MIN_CONTEXT_RELEVANCE;
	const rows = items
		.filter(i => i.status !== "draft")
		.map(item => {
			const base = item.score;
			const real = item.meta?.scoreSource === "hindsight";
			if (real) {
				if (!Number.isFinite(base) || (base as number) < minRelevance) return null;
			} else if (base !== undefined && base <= 0) return null;
			const start = base ?? 0.5;
			const effective = isTurnExperience(item) ? start * turnDecayFactor(item.createdAt, now) : start;
			if (real && isTurnExperience(item) && effective < minRelevance * 0.85) return null;
			return { item, effective };
		})
		.filter((x): x is { item: ScopedItem; effective: number } => x !== null);
	rows.sort((a, b) => b.effective - a.effective || b.item.createdAt.localeCompare(a.item.createdAt));
	return rows.map(x => x.item);
}
