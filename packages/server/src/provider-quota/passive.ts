import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";

/** 只保留解析后的额度，不保存响应、账号、凭据或原始 header。 */
const snapshots = new Map<string, ProviderQuotaSnapshot>();
type Window = ProviderQuotaSnapshot["windows"][number];
const supported = new Set(["openai-codex", "anthropic", "claude-code"]);
const number = (value: unknown): number | null => {
	if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return null;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : null;
};
const fraction = (value: unknown): number | null => {
	const n = number(value);
	return n !== null && n <= 1 ? n : null;
};
function resetTime(value: unknown): string | undefined {
	const n = number(value);
	const ms = n !== null ? (n < 1e12 ? n * 1000 : n) : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
	return Number.isFinite(ms) && ms >= 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}
function resetAfter(value: unknown, now: number): string | undefined {
	const seconds = number(value);
	if (seconds !== null) return resetTime((now + seconds * 1000) / 1000);
	if (typeof value !== "string" || !/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(value)) return undefined;
	let ms = 0;
	for (const m of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) ms += Number(m[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]] ?? 0);
	return resetTime((now + ms) / 1000);
}
function save(provider: string, windows: Window[], now: number, tier?: string) {
	if (!windows.length && !tier) return;
	snapshots.set(provider, { provider, mode: "passive", status: "ok", fetchedAt: now, cached: true, windows, ...(tier ? { tier } : {}) });
}

export function readPassiveQuota(provider: string): ProviderQuotaSnapshot {
	const snapshot = snapshots.get(provider);
	if (snapshot) return structuredClone(snapshot);
	return { provider, mode: "passive", status: supported.has(provider) ? "empty" : "unavailable", fetchedAt: null, cached: false, windows: [],
		message: provider === "claude-code" ? "Claude Code 暂不支持免消耗实时查额度；收到官方限额通知时会自动显示" : "发送消息后会自动显示该渠道返回的最近一次限额" };
}

/** SDK 的公开响应 headers；亦接受原生 Headers，完全不持有输入引用。 */
export function observeQuotaHeaders(provider: string, headers: Record<string, string> | Headers, now = Date.now()): void {
	if (provider !== "openai-codex" && provider !== "anthropic") return;
	const get = (name: string): string | undefined => headers instanceof Headers ? headers.get(name) ?? undefined : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
	const windows: Window[] = [];
	if (provider === "openai-codex") {
		for (const [id, label] of [["primary", "主要窗口"], ["secondary", "次要窗口"]]) {
			const prefix = `x-codex-${id}-`;
			const used = number(get(`${prefix}used-percent`));
			const minutes = number(get(`${prefix}window-minutes`));
			const reset = resetTime(get(`${prefix}reset-at`)) ?? resetAfter(get(`${prefix}reset-after-seconds`), now);
			const remaining = used !== null && used <= 100 ? 1 - used / 100 : null;
			if (remaining !== null || minutes !== null || reset) windows.push({ id, label, remainingFraction: remaining, ...(reset ? { resetTime: reset } : {}), ...(minutes !== null ? { detail: `${minutes} 分钟窗口` } : {}) });
		}
	} else {
		for (const [id, label] of [["5h", "5 小时"], ["7d", "7 天"]]) {
			const used = fraction(get(`anthropic-ratelimit-unified-${id}-utilization`));
			const reset = resetTime(get(`anthropic-ratelimit-unified-${id}-reset`));
			if (used !== null || reset) windows.push({ id, label, remainingFraction: used === null ? null : 1 - used, ...(reset ? { resetTime: reset } : {}) });
		}
		const status = get("anthropic-ratelimit-unified-status");
		const detail = status === "rejected" ? "已触及限额" : status === "allowed_warning" ? "接近限额" : status === "allowed" ? "可用" : undefined;
		if (detail) {
			if (!windows.length) windows.push({ id: "unified", label: "订阅额度", remainingFraction: null });
			for (const window of windows) window.detail = detail;
		}
	}
	if (provider === "anthropic" || !windows.length) {
		for (const [id, label] of [["requests", "请求次数"], ["tokens", "Token 额度"]]) {
			const prefix = provider === "anthropic" ? `anthropic-ratelimit-${id}-` : "x-ratelimit-";
			const field = (name: string) => get(provider === "anthropic" ? `${prefix}${name}` : `${prefix}${name}-${id}`);
			const remaining = number(field("remaining")), limit = number(field("limit"));
			const reset = resetTime(field("reset")) ?? resetAfter(field("reset"), now);
			if (remaining !== null || limit !== null || reset) windows.push({ id, label, remainingFraction: remaining !== null && limit !== null && limit > 0 ? Math.min(1, remaining / limit) : null, ...(reset ? { resetTime: reset } : {}) });
		}
	}
	const plan = get("x-codex-plan-type");
	const tier = provider === "openai-codex" && ["free", "plus", "pro", "team", "business", "enterprise", "edu"].includes(plan ?? "") ? plan : undefined;
	save(provider, windows, now, tier);
}

export interface ClaudeQuotaInfo { utilization?: number; resetsAt?: number; rateLimitType?: string; status?: string }
export function observeClaudeQuotaEvent(event: { type: string; rateLimitInfo?: ClaudeQuotaInfo }, now = Date.now()): void {
	if (event.type !== "rate_limit_event" || !event.rateLimitInfo) return;
	const info = event.rateLimitInfo;
	const types: Record<string, string> = { five_hour: "5 小时", seven_day: "7 天", seven_day_opus: "Opus · 7 天", seven_day_sonnet: "Sonnet · 7 天", overage: "额外用量" };
	const id = info.rateLimitType && Object.hasOwn(types, info.rateLimitType) ? info.rateLimitType : "quota";
	const used = fraction(info.utilization), reset = resetTime(info.resetsAt);
	const detail = info.status === "rejected" ? "已触及限额" : info.status === "allowed_warning" ? "接近限额" : info.status === "allowed" ? "可用" : undefined;
	if (used === null && !reset && !detail) return;
	const window: Window = { id, label: types[id] ?? "订阅额度", remainingFraction: used === null ? null : 1 - used, ...(reset ? { resetTime: reset } : {}), ...(detail ? { detail } : {}) };
	const previous = snapshots.get("claude-code")?.windows ?? [];
	save("claude-code", [...previous.filter(w => w.id !== id), window], now);
}
