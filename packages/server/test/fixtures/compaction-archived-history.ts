import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
	role: "assistant", api: "antigravity-cli", provider: "antigravity", model: "gemini-4-argon", timestamp: 2,
	content, stopReason, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

/** Synthetic raw/projected size disagreement; never reads a user's session. */
export function seedArchivedToolHistory(manager: SessionManager) {
	for (let i = 0; i < 4; i++) {
		manager.appendMessage({ role: "user", content: "历史任务：保留约束，不要发布。" + "old ".repeat(3000), timestamp: 1 });
		manager.appendMessage(reply([{ type: "text", text: "先前任务已完成。" }]));
	}
	const user = manager.appendMessage({ role: "user", content: "当前任务：继续验收，停止部署。", timestamp: 3 });
	const archived: string[] = [];
	for (let i = 0; i < 24; i++) {
		const id = `synthetic-tool-${i}`;
		const call = manager.appendMessage(reply([{ type: "toolCall", id, name: "read", arguments: { path: `${i}.ts`, note: "x".repeat(i === 20 ? 45_000 : i > 20 ? 1000 : 4000) } }], "toolUse"));
		const result = manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: id, timestamp: i + 4,
			content: [{ type: "text", text: "synthetic result ".repeat(i >= 20 ? 250 : 500) }], isError: false });
		if (i < 20) {
			manager.appendContextEdit(call, { content: [{ type: "text", text: `已归档工具记录 ${call}；history_read 可回查。` }] });
			manager.appendContextEdit(result, null);
			archived.push(call, result);
		}
	}
	manager.appendMessage({ ...reply([], "error"), errorMessage: "synthetic quota exhausted" });
	manager.appendCustomEntry("synthetic-status", {});
	return { user, archived };
}

/** Tail just over the SDK keep budget, but its first cut still retains everything. */
export function seedCutBoundaryHistory(manager: SessionManager) {
	const first = manager.appendMessage({ role: "user", content: "a".repeat(400), timestamp: 1 });
	manager.appendCompaction("旧摘要：保留约束，停止部署。", first, 100);
	for (let i = 0; i < 20; i++) {
		manager.appendMessage({ role: "user", content: "b".repeat(3900), timestamp: i + 3 });
		manager.appendMessage(reply([{ type: "text", text: "done" }]));
	}
	manager.appendMessage({ role: "user", content: "c".repeat(1652), timestamp: 25 });
	manager.appendMessage({ ...reply([], "error"), errorMessage: "synthetic budget rejection" });
}
