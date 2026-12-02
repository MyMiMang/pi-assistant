import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateMessageTokens } from "./budget-meter.ts";
type Message = ProjectedSessionEntry["messages"][number];

/** Only generated attachment delimiters; preserve prose, paths and non-text blocks. */
export function archiveAttachmentExcerpt(message: Message, entryId: string): Message | undefined {
 if (message.role !== "user") return;
 const replace = (text: string) => text.replace(/<<<文件内容 ([^\r\n]+)\n[\s\S]*?\n文件内容>>>/g, block => {
  if (block.length < 4000) return block;
  const name = block.slice("<<<文件内容 ".length, block.indexOf("\n")).slice(0, 160);
  return `[Archived attachment excerpt: ${name} (${block.length}字) -> history_read(entry_id="${entryId}")]`;
 });
 const content = typeof message.content === "string" ? replace(message.content) : message.content.map(b => b.type === "text" ? { ...b, text: replace(b.text) } : b);
 return JSON.stringify(content) === JSON.stringify(message.content) ? undefined : { ...message, content };
}

/** Preserve the result message and pairing; only oversized text becomes a recoverable preview. */
export function archiveLargeResult(message: Message, entryId: string): Message | undefined {
 if (message.role !== "toolResult") return;
 let changed = false;
 const content = message.content.map(b => {
  if (b.type !== "text" || estimateMessageTokens({ ...message, content: [b] }) <= 12000) return b;
  changed = true;
  return { ...b, text: `${b.text.slice(0, 800)}\n[Archived large tool output (${b.text.length}字) -> history_read(entry_id="${entryId}")]\n${b.text.slice(-400)}` };
 });
 return changed ? { ...message, content } : undefined;
}
