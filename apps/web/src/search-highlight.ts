/**
 * 聊天记录搜索摘要多词高亮纯逻辑（无 React / DOM 依赖，便于 node:test 单测）。
 * 浏览器兼容基线：macOS 12+ WKWebView（Safari 15.4+），不依赖 ES2023+ 新方法或 RegExp.escape。
 */

export type HighlightSegment = {
	text: string;
	match: boolean;
};

type MatchRange = {
	start: number;
	end: number;
};

const RE_META = /[.*+?^${}()|[\]\\]/g;
const WHITESPACE_SPLIT = /[\s\u3000]+/;

/** 转义正则元字符，避免查询词中的特殊符号被当成正则语法。 */
export function escapeRegExp(value: string): string {
	return value.replace(RE_META, "\\$&");
}

function addUniqueTerms(raw: string, out: string[], seen: Set<string>) {
	const trimmed = raw.trim();
	if (!trimmed) return;
	for (const part of trimmed.split(WHITESPACE_SPLIT)) {
		if (!part) continue;
		const key = part.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(part);
	}
}

/** 按半角/全角空白字符拆分查询词，并按大小写不敏感去重（保留首次出现顺序）。 */
export function splitSearchTerms(query: string): string[] {
	const terms: string[] = [];
	addUniqueTerms(query, terms, new Set<string>());
	return terms;
}

function normalizeTerms(query: string | readonly string[]): string[] {
	if (typeof query === "string") return splitSearchTerms(query);
	const terms: string[] = [];
	const seen = new Set<string>();
	for (const item of query) addUniqueTerms(item, terms, seen);
	return terms;
}

function insertIfDisjoint(selected: MatchRange[], candidate: MatchRange): boolean {
	let lo = 0;
	let hi = selected.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (selected[mid].start < candidate.start) lo = mid + 1;
		else hi = mid;
	}
	if (lo > 0 && selected[lo - 1].end > candidate.start) return false;
	if (lo < selected.length && selected[lo].start < candidate.end) return false;
	selected.splice(lo, 0, candidate);
	return true;
}

/**
 * 将摘要切分为普通文本与命中片段：
 * - 大小写不敏感，保留摘要原文大小写；
 * - 存在包含或重叠时，按「长词优先 + 位置靠前优先」做无重叠切分；
 * - 空输入或无命中时安全返回原文本。
 */
export function splitHighlightSegments(text: string, query: string | readonly string[]): HighlightSegment[] {
	if (!text) return [];
	const terms = normalizeTerms(query);
	if (!terms.length) return [{ text, match: false }];

	const candidates: MatchRange[] = [];
	for (const term of terms) {
		const re = new RegExp(escapeRegExp(term), "gi");
		let match: RegExpExecArray | null;
		while ((match = re.exec(text)) !== null) {
			const len = match[0].length;
			if (!len) break;
			candidates.push({ start: match.index, end: match.index + len });
			// 从下一字符继续探测，防止部分重叠吃掉紧随其后的命中（如 "baaa" 搜 "ba aa"）。
			re.lastIndex = match.index + 1;
		}
	}
	if (!candidates.length) return [{ text, match: false }];

	candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
	const selected: MatchRange[] = [];
	for (const candidate of candidates) insertIfDisjoint(selected, candidate);

	const segments: HighlightSegment[] = [];
	let cursor = 0;
	for (const range of selected) {
		if (range.start > cursor) segments.push({ text: text.slice(cursor, range.start), match: false });
		segments.push({ text: text.slice(range.start, range.end), match: true });
		cursor = range.end;
	}
	if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false });
	return segments;
}
