import { estimateMessageTokens } from "./budget-meter.ts";
import { type AgentSession, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerHistoryTool } from "@pi-assistant/ext-delivery";
import { HISTORY_TOOL, readHistoryRecord, workingContextPlan, workingMessages } from "./working-context.ts";

/** Measure effective LLM context after persisting recoverable archival edits. */
export function archiveIdleWorkingContext(session: AgentSession, contextWindow: number): number {
	const manager = session.sessionManager;
	if (session.getActiveToolNames().includes(HISTORY_TOOL)) {
		const { edits } = workingContextPlan(manager.buildSessionProjection().entries, contextWindow);
		for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement);
		if (edits.length) session.refreshContext();
	}
	return manager.buildSessionProjection().messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/** All sessions/channels share one projection and one public boundary persistence path. */
export const workingContextExtension: ExtensionFactory = pi => {
	registerHistoryTool(pi, (input, ctx) => readHistoryRecord(ctx.sessionManager.getBranch(), input));
	const enabled = () => pi.getActiveTools().includes(HISTORY_TOOL);
	pi.on("context", (event, ctx) => {
		if (!enabled() || !ctx.model) return;
		if (!workingContextPlan(ctx.sessionManager.buildSessionProjection().entries, ctx.model.contextWindow).triggered) return;
		return { messages: workingMessages(event.messages, ctx.sessionManager.buildSessionProjection().entries, ctx.model.contextWindow) };
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (!enabled() || !ctx.model || event.outcome !== "completed") return;
		const { edits } = workingContextPlan(event.context.contextEntries, ctx.model.contextWindow);
		if (edits.length) return { entries: [...event.entries, ...edits] };
	});
};
