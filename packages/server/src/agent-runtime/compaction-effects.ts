import { insertMessage, updateMessage, toMessage, type MessageRow } from "../messages.ts";
import { db } from "../db.ts";
import { compactionMemory, scheduleSettlement } from "../memory/settlement.ts";
import type { MemoryActor } from "../memory/index.ts";
import { recordUsage } from "../usage/index.ts";
import type { boundedCompaction } from "../pi-adapter/compaction-fallback.ts";

export function compactionEffects(agentId: string, conversationId: string | null, taskId: string | null, subagentId?: string, actor: MemoryActor = subagentId ? "subagent" : taskId ? "background" : "main"): Pick<NonNullable<Parameters<typeof boundedCompaction>[0]>, "usage" | "progress" | "committed"> {
	let latest: { operationId: string; messageId: string; terminal: boolean } | undefined;
	return {
		committed: entry => scheduleSettlement({ agentId, conversationId, taskId, subagentId, actor }, entry.id, compactionMemory(entry.summary)),
		progress: progress => {
			let current = latest?.operationId === progress.operationId ? latest : undefined;
			if (!current) {
				const row = db.prepare(`SELECT id, status FROM messages WHERE agent_id = ? AND conversation_id IS ? AND task_id IS ? AND subagent_id IS ?
					AND role = 'card' AND json_extract(meta, '$.kind') = 'compaction-progress' AND json_extract(meta, '$.operationId') = ? ORDER BY rowid DESC LIMIT 1`)
					.get(agentId, conversationId, taskId, subagentId ?? null, progress.operationId) as { id: string; status: string } | undefined;
				if (row) current = { operationId: progress.operationId, messageId: row.id, terminal: row.status !== "streaming" };
			}
			if (current?.terminal) return;
			const status = progress.status === "running" ? "streaming" : progress.status;
			const patch = { status, meta: { ...progress, status, kind: "compaction-progress", summary: progress.summary?.slice(0, 4000) } };
			const messageId = current?.messageId ?? insertMessage({ agentId, conversationId, taskId, subagentId, role: "card", ...patch }).id;
			if (current) updateMessage(messageId, patch);
			latest = { operationId: progress.operationId, messageId, terminal: status !== "streaming" };
		},
		usage: (model, usage) => { recordUsage({ agentId, conversationId, subagentId, provider: model.provider, model: model.id, ...usage }); },
	};
}

/** Same persisted card as the chat, addressed by manual operation instead of page position. */
export function compactionProgressMessage(agentId: string, conversationId: string, operationId: string) {
	const row = db.prepare(`SELECT * FROM messages WHERE agent_id = ? AND conversation_id = ? AND task_id IS NULL AND subagent_id IS NULL
		AND role = 'card' AND json_extract(meta, '$.kind') = 'compaction-progress' AND json_extract(meta, '$.operationId') = ? ORDER BY rowid DESC LIMIT 1`)
		.get(agentId, conversationId, operationId) as MessageRow | undefined;
	return row ? toMessage(row) : null;
}
