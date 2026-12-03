import type { MemoryCategory } from "./types.ts";

type Categorized = { category?: unknown; kind?: string; scope?: string; bank?: string; text?: string; meta?: Record<string, unknown> };
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = ["profile", "rule", "project", "note"];
export const validMemoryCategory = (value: unknown): value is MemoryCategory => MEMORY_CATEGORIES.includes(value as MemoryCategory);
const profile = /^(?:用户(?:本人)?(?:叫|名叫|希望被称为|住在|常住|位于|在职|的(?:称呼|名字|所在地|时区|回复风格|全局权限|沟通习惯))|(?:用户|我)(?:喜欢|偏好|希望|要求)(?:简洁|简短|详细|直接|用简体中文|用中文|用英文|先说结论)|(?:时区|称呼|所在地|回复风格)[：:])/;
const rule = /^(?:用户(?:明确)?(?:要求|规定|禁止|强调)|长期规则|全局(?:约束|规则)|始终|永远|严禁)/;

/** Legacy rows are inferred conservatively; explicit metadata always wins. */
export function inferMemoryCategory(item: Categorized): MemoryCategory {
	if (validMemoryCategory(item.category)) return item.category;
	if (validMemoryCategory(item.meta?.category)) return item.meta.category;
	const kind = item.kind ?? item.meta?.kind;
	if (kind === "note") return "note";
	const text = (item.text ?? "").trim();
	if (item.meta?.core === true || ((item.scope === "user" || item.bank === "user") && kind === "fact")) {
		if (rule.test(text)) return "rule";
		if (item.meta?.core === true || (text.length <= 100 && profile.test(text))) return "profile";
	}
	return "project";
}

/** New explicit writes have scope/kind intent, unlike unclassified legacy imports. */
export function newMemoryCategory(scope: string, kind: string, explicit?: unknown): MemoryCategory {
	return validMemoryCategory(explicit) ? explicit : kind === "note" ? "note" : scope === "user" && kind === "fact" ? "profile" : "project";
}
