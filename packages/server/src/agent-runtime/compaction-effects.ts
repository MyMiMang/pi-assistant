import { insertMessage } from "../messages.ts";
import { recordUsage } from "../usage/index.ts";
import type { boundedCompaction } from "../pi-adapter/compaction-fallback.ts";

export function compactionEffects(agentId: string, conversationId: string | null, taskId: string | null, subagentId?: string): Pick<NonNullable<Parameters<typeof boundedCompaction>[0]>, "failure" | "usage"> {
	return {
		failure: reason => { insertMessage({ agentId, conversationId, taskId, subagentId, role: "system", content: `整理上下文失败，已停止发送：${reason}`, status: "error" }); },
		usage: (model, usage) => { recordUsage({ agentId, conversationId, subagentId, provider: model.provider, model: model.id, ...usage }); },
	};
}
