import { insertMessage, updateMessage, toMessage, type MessageRow } from "../messages.ts";
import { db } from "../db.ts";
import { recordUsage } from "../usage/index.ts";
import type { boundedCompaction } from "../pi-adapter/compaction-fallback.ts";

export function compactionEffects(agentId: string, conversationId: string | null, taskId: string | null, subagentId?: string): Pick<NonNullable<Parameters<typeof boundedCompaction>[0]>, "failure" | "usage" | "progress"> {
	let progressId: string | undefined;
	return {
		progress: progress => {
			const patch = { status: progress.status === "running" ? "streaming" : progress.status, meta: { ...progress, kind: "compaction-progress" } };
			if (progressId) updateMessage(progressId, patch);
			else progressId = insertMessage({ agentId, conversationId, taskId, subagentId, role: "card", ...patch }).id;
			if (progress.status !== "running") progressId = undefined;
		},
		failure: reason => { insertMessage({ agentId, conversationId, taskId, subagentId, role: "system", content: `整理上下文失败，已停止发送：${reason}`, status: "error" }); },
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
