import { estimateMessageTokens } from "./budget-meter.ts";
import { convertToLlm, type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { channelCapacity } from "./channel-capabilities.ts";
import { estimatedPayloadTokens } from "./compaction-budget.ts";
import { AGY_IMAGE_HINT, blocksToPlainText, renderFreshInput } from "./cli-models/convert.ts";
import { hasSeparateSystemPrompt, splitTurnMemory, withTurnMemory } from "./cli-models/context-input.ts";

type Message = ProjectedSessionEntry["messages"][number];
export function verifyCompactedContextFit(model: Model<string>, summary: string, tail: Message[], systemPrompt: string, tools: unknown) {
	const { tokenBudget, charBudget } = channelCapacity(model);
	const summaryMessage = { role: "compactionSummary" as const, summary, tokensBefore: 0, timestamp: 0 };
	const tokens = estimateMessageTokens(summaryMessage, model) + tail.reduce((n, m) => n + estimateMessageTokens(m, model), 0) + estimatedPayloadTokens({ systemPrompt, tools });
	if (tokens > tokenBudget) return false;
	if (Number.isFinite(charBudget)) {
		const { systemPrompt: basePrompt, memory } = splitTurnMemory(systemPrompt);
		const blocks = renderFreshInput(convertToLlm([summaryMessage, ...tail]));
		return blocksToPlainText(withTurnMemory(blocks, memory), AGY_IMAGE_HINT).length + (hasSeparateSystemPrompt(model) ? 0 : basePrompt?.length ?? 0) + 2048 <= charBudget;
	}
	return true;
}

/** Cuts cannot split a tool group, even when results are separated by other entries. */
export function planCompactionSlice(entries: readonly ProjectedSessionEntry[], firstKeptEntryId: string, fits: (tail: Message[], movedEntries: readonly ProjectedSessionEntry[], tailEntries: readonly ProjectedSessionEntry[]) => boolean, tailTokenLimit = Infinity, model?: Pick<Model<string>, "provider" | "id" | "api">) {
	const start = entries.findIndex(e => e.sourceEntry.id === firstKeptEntryId);
	if (start < 0) return;
	const groups = new Map<string, [number, number]>();
	const mark = (id: string, i: number) => { const range = groups.get(id); if (range) range[1] = i; else groups.set(id, [i, i]); };
	entries.forEach((e, i) => e.messages.forEach(m => {
		if (m.role === "toolResult") mark(m.toolCallId, i);
		if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") mark(b.id, i);
	}));
	const lastUser = entries.findLastIndex(e => e.sourceEntry.type === "message" && e.messages.some(m => m.role === "user"));
	const last = entries.findLast(e => e.messages.length)?.messages.at(-1);
	const completedTurn = last?.role === "assistant" && last.stopReason === "stop" && !last.content.some(b => b.type === "toolCall");
	const lastCut = Number.isFinite(tailTokenLimit) && completedTurn ? entries.length - 1 : lastUser >= start ? lastUser : entries.length - 1;
	let fallback: { firstKeptEntryId: string; tail: Message[]; moved: Message[]; tailEntries: readonly ProjectedSessionEntry[]; movedEntries: readonly ProjectedSessionEntry[] } | undefined;
	for (let i = start; i <= lastCut; i++) {
		const first = entries[i].messages[0];
		if (first?.role !== "user" && first?.role !== "assistant") continue;
		if ([...groups.values()].some(([lo, hi]) => lo < i && hi >= i)) continue;
		const tailEntries = entries.slice(i), movedEntries = entries.slice(start, i);
		const tail = tailEntries.flatMap(e => e.messages);
		if (!fits(tail, movedEntries, tailEntries)) continue;
		const slice = { firstKeptEntryId: entries[i].sourceEntry.id, tail, moved: movedEntries.flatMap(e => e.messages), tailEntries, movedEntries };
		// For a completed turn with an oversized final reply, retain the shortest safe
		// tail rather than the SDK's near-full first candidate. Pending input stays kept.
		fallback = slice;
		if (tail.reduce((n, m) => n + estimateMessageTokens(m, model), 0) <= tailTokenLimit) return slice;
	}
	// A huge indivisible message may exceed the soft target, never the hard wire budget.
	return fallback;
}

/** Only record completed, unambiguous file operations; read originals even if context_edit hides them. */
export function extractFileOps(branch: readonly SessionEntry[], endId: string) {
	const readFiles = new Set<string>(), writtenFiles = new Set<string>(), editedFiles = new Set<string>();
	const prior = branch.findLast(e => e.type === "compaction");
	// Kept messages can precede the compaction entry in the append-only file.
	const start = prior ? branch.findIndex(e => e.id === prior.firstKeptEntryId) : 0;
	const end = branch.findIndex(e => e.id === endId);
	if (start < 0 || end <= start) return { readFiles, writtenFiles, editedFiles };
	const calls = new Map<string, number>(), results = new Map<string, { at: number; ok: boolean }[]>();
	branch.forEach((e, at) => {
		if (e.type !== "message") return;
		const m = e.message;
		if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") calls.set(b.id, (calls.get(b.id) ?? 0) + 1);
		if (m.role === "toolResult") {
			const group = results.get(m.toolCallId) ?? [];
			group.push({ at, ok: !m.isError }); results.set(m.toolCallId, group);
		}
	});
	const targets = { read: readFiles, write: writtenFiles, edit: editedFiles };
	for (let i = start; i < end; i++) {
		const e = branch[i];
		if (e.type !== "message" || e.message.role !== "assistant") continue;
		for (const b of e.message.content) {
			if (b.type !== "toolCall" || (b.name !== "read" && b.name !== "write" && b.name !== "edit") || calls.get(b.id) !== 1) continue;
			const settled = results.get(b.id);
			if (settled?.length !== 1 || !settled[0].ok || settled[0].at <= i || settled[0].at >= end) continue;
			const path = b.arguments.path ?? b.arguments.file_path;
			if (typeof path === "string" && path) targets[b.name].add(path);
		}
	}
	return { readFiles, writtenFiles, editedFiles };
}
