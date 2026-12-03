import { createHash } from "node:crypto";
import { db } from "../db.ts";
import { agentBank, memory, type WriteContext } from "./index.ts";

export type SettlementContext = WriteContext & { agentId: string; conversationId: string | null; actor: NonNullable<WriteContext["actor"]> };
const pending = new Map<string, Promise<void>>();

/** Only the two approved sections, not arbitrary generated facts or historical instructions. */
export function compactionMemory(summary: string): string {
	const selected: string[] = [];
	let keep = false;
	for (const line of summary.split("\n")) {
		const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
		if (heading) {
			keep = /^(?:用户约束与明确停止项|已完成与已核验结论)$/.test(heading[1].trim());
			continue;
		}
		const text = line.trim().replace(/^[-*]\s+/, "");
		if (keep && text.length >= 8 && !/^(?:无|暂无|没有|无新增)[。.!！\s]*$/.test(text)) selected.push(text);
	}
	return selected.length ? "整理已核验要点：\n" + selected.join("\n").slice(0, 1800) : "";
}

/** Durable ledger + same-process singleflight. Never invokes an LLM, never writes user bank. */
export function retainSettlement(ctx: SettlementContext, evidenceRef: string, content: string): Promise<void> {
	const text = content.trim();
	if (text.length < 8) return Promise.resolve();
	const privileged = ctx.actor === "main" || ctx.actor === "user";
	const taskId = privileged ? null : ctx.taskId ?? ctx.subagentId ?? ctx.conversationId ?? evidenceRef;
	const bank = agentBank(ctx.agentId);
	const keys = [["text", text], ["entry", evidenceRef]].map(value => createHash("sha256").update(JSON.stringify([bank, ctx.actor, taskId, value])).digest("hex"));
	const previous = keys.map(key => pending.get(key)).find(Boolean);
	if (previous) return previous;
	const work = Promise.resolve().then(async () => {
		const exists = db.prepare(`SELECT id FROM memory_items WHERE bank = ? AND (text = ? OR json_extract(meta_json, '$.origin.evidenceRef') = ?)
			AND json_extract(meta_json, '$.origin.actor') = ?
			AND json_extract(meta_json, '$.origin.taskId') IS ?
			AND json_extract(meta_json, '$.source') = 'structured-settlement' LIMIT 1`).get(bank, text, evidenceRef, ctx.actor, taskId);
		if (exists) return;
		await memory.remember(ctx.agentId, ctx.conversationId, {
			content: text, dedupe: false, kind: "experience", category: "project", scope: privileged ? "agent" : "task",
			actor: ctx.actor, taskId, subagentId: ctx.subagentId, source: "structured-settlement", evidenceRef,
		});
	}).finally(() => { for (const key of keys) pending.delete(key); });
	for (const key of keys) pending.set(key, work);
	return work;
}

/** Defer the entire operation so delivery/compaction never waits for the backend. */
export function scheduleSettlement(ctx: SettlementContext, evidenceRef: string, content: string) {
	setImmediate(() => void retainSettlement(ctx, evidenceRef, content).catch(() => console.warn("[memory] 结构化沉淀未写入，交付与整理结果不受影响")));
}
