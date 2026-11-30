import type { ScopedItem } from "./index.ts";

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const stop = new Set("这个 那个 什么 怎么 如何 可以 帮忙 请问 需要 关于 以及 进行 继续 一下 我们 你们 他们 是否 and the for what how you your with of to is it in on a an my me".split(" "));

export function extractRecallTerms(query: string): string[] {
	const parts = [...segmenter.segment(query.toLowerCase())];
	const terms = parts.flatMap(({segment, isWordLike}, i) => {
		if (!isWordLike) return [];
		if (/^\p{Script=Han}$/u.test(segment)) {
			const next = parts[i + 1]?.segment ?? "";
			return /^\p{Script=Han}$/u.test(next) && !/[和与或的了]/.test(segment + next) ? [segment + next] : [];
		}
		return segment.match(/[\p{L}\p{N}]+/gu) ?? [];
	});
	return [...new Set(terms.filter(t => [...t].length >= 2 && !stop.has(t)))].slice(0, 12);
}

export const DEFAULT_MEMORY_BUDGET = 2200;
export const HELPER_MEMORY_BUDGET = 1000;
const FOOTNOTE = "未注入的记忆仍在库中，可用 memory_recall 按关键词检索。";
const userProfile = /^(?:用户(?:本人)?(?:叫|名叫|希望被称为|住在|常住|位于|在职|的(?:称呼|名字|所在地|时区|回复风格|全局权限|沟通习惯))|(?:用户|我)(?:喜欢|偏好|希望|要求)(?:简洁|简短|详细|直接|用简体中文|用中文|用英文|先说结论)|(?:时区|称呼|所在地|回复风格)[：:])/;
const coreUser = (i: ScopedItem) => i.meta?.core === true || (i.text.length <= 100 && userProfile.test(i.text.trim()));
const key = (i: ScopedItem) => `${i.bank}:${i.id}`;

/** All inputs have already passed the bank, conversation and task visibility checks. */
export function selectContextMemory(input: {
	visible: readonly ScopedItem[]; related: readonly ScopedItem[]; insights: readonly string[];
	budget: number; parent: boolean; helper: boolean; taskId: string | null; now?: number;
}): string {
	const { visible, related, insights, parent, helper, taskId } = input;
	const budget = Number.isFinite(input.budget) ? Math.max(0, Math.floor(input.budget)) : DEFAULT_MEMORY_BUDGET;
	const now = input.now ?? Date.now();
	const all = [...visible].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	const keys = new Set([...all, ...related].map(key));
	const used = new Set<string>();
	const parts: string[] = [];
	let remaining = Math.max(0, budget - (keys.size && budget >= FOOTNOTE.length + 2 ? FOOTNOTE.length + 2 : 0));
	const line = (i: ScopedItem) => `- [${i.id}] (${i.scope}/${i.kind}${i.status === "draft" ? "/草稿待核验" : ""}) ${i.text}`;
	type Row = { text: string; item?: ScopedItem };
	const rows = (items: ScopedItem[]): Row[] => items.map(item => ({ text: line(item), item }));
	const add = (title: string, candidates: readonly Row[], maxChars: number, maxItems = Infinity) => {
		const prefix = `## ${title}`;
		const kept: string[] = [];
		const allowance = Math.min(remaining - (parts.length ? 2 : 0), maxChars);
		let size = prefix.length;
		for (const { text, item } of candidates) {
			if (kept.length >= maxItems) break;
			if (item && used.has(key(item)) || size + text.length + 1 > allowance) continue;
			if (item) used.add(key(item));
			kept.push(text);
			size += text.length + 1;
		}
		if (!kept.length) return;
		remaining -= size + (parts.length ? 2 : 0);
		parts.push(`${prefix}\n${kept.join("\n")}`);
	};
	const facts = all.filter(i => i.kind === "fact" && i.status !== "draft");
	const own = facts.filter(i => i.scope === "agent" && (i.status === "verified" || i.status === "legacy")).slice(0, 4);
	const profile = facts.filter(i => i.scope === "user" && coreUser(i)).slice(0, 4);
	add("关于用户与长期事实", rows([...own, ...profile]), 850, helper ? 4 : 8);
	add("可能相关的较早记忆", rows(related.filter(i => i.status !== "draft")), 900, 5);
	const drafts = all.filter(i => i.status === "draft");
	const draftRows = parent && drafts.length ? [{ text: `- 有 ${drafts.length} 条帮手/后台草稿待核验（用 memory_review 查看，不要直接当成事实）` }] : rows(drafts.filter(i => taskId && i.taskId === taskId));
	const notes = all.filter(i => i.scope !== "user" && i.kind === "note" && i.status !== "draft" && (!i.expiresAt || i.expiresAt > now));
	const logs = all.filter(i => i.scope === "agent" && i.kind === "experience" && i.status !== "draft" && now - Date.parse(i.createdAt) < 172_800_000);
	add("短期便签、近期日志与草稿", [...draftRows, ...rows(notes.slice(0, 3)), ...rows(logs.slice(0, 2))], 350);
	add("自动整理出的认识", insights.map(text => ({ text })), 500);
	if (used.size < keys.size && parts.join("\n\n").length + (parts.length ? 2 : 0) + FOOTNOTE.length <= budget) parts.push(FOOTNOTE);
	return parts.join("\n\n");
}
