/** Stream a compacted session into a smaller sibling; the original remains the archive. */
import { createReadStream } from "node:fs";
import { open, stat, rename, unlink } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";

type Entry = { type: string; id: string; parentId: string | null; [key: string]: any };
export async function trimOversizedSessionFile(sessionFile: string, opts: { minBytes?: number; minSavingsRatio?: number } = {}): Promise<string> {
 let tmp: string | undefined;
 try {
  const before = await stat(sessionFile);
  if (before.size < (opts.minBytes ?? 16 * 1024 * 1024)) return sessionFile;
  const rows = new Map<string, { entry: Entry; raw: string }>();
  let header: Record<string, unknown> | undefined, leaf: Entry | undefined, count = 0;
  const stream = createReadStream(sessionFile, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
   for await (const raw of lines) {
    if (!raw.trim()) continue;
    const entry = JSON.parse(raw);
    if (!header) {
     if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) return sessionFile;
     header = entry;
    } else {
     if (typeof entry.id !== "string" || !entry.id || typeof entry.type !== "string" ||
      !(entry.parentId === null || typeof entry.parentId === "string") || rows.has(entry.id)) return sessionFile;
     // Keep only branch/settings metadata; old images must not accumulate in memory.
     const meta = { ...entry, message: entry.message ? { role: entry.message.role, provider: entry.message.provider, model: entry.message.model } : undefined };
     delete meta.details; delete meta.summary; delete meta.replacement; delete meta.content;
     rows.set(entry.id, { entry: meta, raw: "" }); leaf = meta;
    }
    if (++count % 256 === 0) await yieldTurn();
   }
  } finally { lines.close(); stream.destroy(); }
  if (!header || !leaf) return sessionFile;
  const path: Entry[] = [], seen = new Set<string>();
  for (let e: Entry | undefined = leaf; e;) {
   if (seen.has(e.id)) return sessionFile;
   seen.add(e.id); path.push(e);
   if (e.parentId && !rows.has(e.parentId)) return sessionFile;
   e = e.parentId ? rows.get(e.parentId)?.entry : undefined;
  }
  path.reverse();
  const ci = path.findLastIndex(e => e.type === "compaction");
  if (ci < 0) return sessionFile;
  const first = path.slice(0, ci).findIndex(e => e.id === path[ci].firstKeptEntryId);
  const start = first < 0 ? ci : first;
  const prefix = path.slice(0, start);
  const model = prefix.findLast(e => e.type === "model_change" || (e.type === "message" && e.message?.role === "assistant"));
  const state = [model, prefix.findLast(e => e.type === "thinking_level_change"), prefix.findLast(e => e.type === "session_info")]
   .filter((e): e is Entry => !!e).sort((a, b) => prefix.indexOf(a) - prefix.indexOf(b));
  // An assistant can override an earlier model_change. Preserve that state without its large content.
  const kept = state.map(e => e === model && e.type === "message"
   ? { type: "model_change", id: e.id, parentId: e.parentId, timestamp: e.timestamp, provider: e.message.provider, modelId: e.message.model } as Entry : { ...e });
  for (let i = 0; i < kept.length; i++) kept[i].parentId = i ? kept[i - 1].id : null;
  const tail = path.slice(start);
  const selected = new Set(tail.map(e => e.id));
  const reread = createReadStream(sessionFile, { encoding: "utf8" });
  const again = createInterface({ input: reread, crlfDelay: Infinity });
  try { for await (const raw of again) {
   if (!raw.trim()) continue;
   const e = JSON.parse(raw);
   if (e.type !== "session" && selected.has(e.id)) rows.get(e.id)!.raw = raw;
   if (++count % 256 === 0) await yieldTurn();
  } } finally { again.close(); reread.destroy(); }
  const output = [JSON.stringify({ ...header, parentSession: sessionFile }),
   ...kept.map(e => JSON.stringify(e)),
   ...tail.map((e, i) => i ? rows.get(e.id)!.raw : JSON.stringify({ ...JSON.parse(rows.get(e.id)!.raw), parentId: kept.at(-1)?.id ?? null }))];
  const size = output.reduce((n, line) => n + Buffer.byteLength(line) + 1, 0);
  if (size > before.size * (1 - (opts.minSavingsRatio ?? 0.5))) return sessionFile;
  const after = await stat(sessionFile);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return sessionFile;
  const dest = join(dirname(sessionFile), new Date().toISOString().replace(/:/g, "-") + "_" + randomUUID() + ".jsonl");
  tmp = dest + ".tmp";
  const file = await open(tmp, "wx", 0o600);
  try { for (const line of output) await file.writeFile(line + "\n"); await file.sync(); } finally { await file.close(); }
  await rename(tmp, dest); tmp = undefined;
  return dest;
 } catch { return sessionFile; }
 finally { if (tmp) await unlink(tmp).catch(() => {}); }
}
