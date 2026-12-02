/** Model-independent records and content-addressed plans. Never calls a model or edits history. */
import { createHash } from "node:crypto";
import { convertToLlm, serializeConversation, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { measureUnifiedTokens } from "./budget-meter.ts";

export const BLOCK_CHECKPOINT_TYPE = "pia-block-summary-v1";
export const BLOCK_SCHEMA_V1 = "pia-block-text-v1";
export const STANDARD_BLOCK_TOKENS = 14_000;
export const STANDARD_BLOCK_CHARS = 26_000;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const blockHash = (text: string, focus: string) => hash(BLOCK_SCHEMA_V1 + "\0" + focus + "\0" + text);
type Messages = Parameters<typeof convertToLlm>[0];

/** Tool text is not JSON-wrapped. Arguments require exactly one JSON serialization. */
export function serializeCompactionRecords(messages: Messages): string {
 const records: string[] = [];
 for (const message of convertToLlm(messages)) {
  if (message.role === "toolResult") {
   records.push(`[toolResult ${message.toolName} id=${message.toolCallId} ${message.isError ? "error" : "ok"}]\n` +
    message.content.map(b => b.type === "text" ? b.text : "[image]").join("\n") + "\n\n");
  } else if (message.role === "assistant" && message.content.some(b => b.type === "toolCall")) {
   for (const block of message.content) {
    if (block.type === "toolCall") records.push(`[toolCall ${block.name} id=${block.id}]\n${JSON.stringify(block.arguments)}\n\n`);
    else if (block.type === "text") records.push(serializeConversation([{ ...message, content: [block] }]) + "\n\n");
   }
  } else records.push(serializeConversation([message]) + "\n\n");
 }
 return records.join("");
}

/** Additive conservative code accounting, Unicode scalar safe and lossless. */
export function splitBlockText(text: string, tokens = STANDARD_BLOCK_TOKENS, chars = STANDARD_BLOCK_CHARS, wire = false): string[] {
 if (tokens <= 0 || chars < 2) throw new Error("整理模型窗口太小，未发送。");
 const parts: string[] = []; let part = "", size = 0, length = 0;
 for (const ch of text) {
  const encoded = wire ? JSON.stringify(ch).slice(1, -1) : ch;
  const n = measureUnifiedTokens(encoded, true);
  if (n > tokens || encoded.length > chars) throw new Error("整理模型窗口太小，未发送。");
  if (size + n > tokens || length + encoded.length > chars) { parts.push(part); part = ""; size = length = 0; }
  part += ch; size += n; length += encoded.length;
 }
 if (part) parts.push(part);
 return parts;
}

export type BlockCheckpoint = { version: 1; sourceHash: string; blockHash: string; summary: string };
export function blockCheckpoints(entries: readonly SessionEntry[], sourceHash: string) {
 const cache = new Map<string, string>();
 for (let i = entries.length - 1; i >= 0; i--) {
  const entry = entries[i]; if (entry.type === "compaction") break;
  if (entry.type !== "custom" || entry.customType !== BLOCK_CHECKPOINT_TYPE) continue;
  const d = entry.data as Partial<BlockCheckpoint> | null;
  if (d?.version !== 1 || d.sourceHash !== sourceHash || typeof d.blockHash !== "string" ||
   !/^[a-f0-9]{64}$/.test(d.blockHash) || typeof d.summary !== "string" || !d.summary.trim()) continue;
  if (!cache.has(d.blockHash)) cache.set(d.blockHash, d.summary);
 }
 return cache;
}
/** Scope follows factual history, not model-selection or usage/checkpoint bookkeeping. */
export function blockSourceScope(entries: readonly SessionEntry[]): string {
 const start = entries.findLastIndex(e => e.type === "compaction");
 return JSON.stringify(entries.slice(Math.max(0, start)).filter(e => e.type === "message" || e.type === "compaction" || e.type === "context_edit"));
}
export type BlockLimits = { limit: number; budget: number; charBudget: number; output: number; carry: number; focus: string };
export function planBlockCompaction(messages: Messages, previous: string, focus: string, limits: BlockLimits, entries: readonly SessionEntry[], sourceScope?: string) {
 const text = serializeCompactionRecords(messages);
 const sourceHash = blockHash(sourceScope ?? JSON.stringify([previous, text]), focus);
 const cache = blockCheckpoints(entries, sourceHash);
 const directText = previous ? `<earlier-summary>\n${previous}\n</earlier-summary>\n\n${text}` : text;
 const directKey = blockHash("direct\0" + directText, focus);
 const fits = (s: string) => splitBlockText(s, limits.limit, Number.isFinite(limits.charBudget) ? limits.limit : Infinity, true).length <= 1;
 // A saved direct candidate must be repaired without reading history, even after a model switch.
 const direct = cache.has(directKey) || (cache.size === 0 && fits(directText));
 return { ...limits, focus, sourceHash, cache, direct, directText, directKey, previous,
  blocks: splitBlockText(text).map(text => ({ text, hash: blockHash(text, focus) })) };
}
export type BlockPlan = ReturnType<typeof planBlockCompaction>;
