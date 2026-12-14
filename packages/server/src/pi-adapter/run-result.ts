import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { hasToolCallInThinking, splitThinking } from "@pi-assistant/shared";
import { messageText } from "./session-fork.ts";
import { modelErrorMessage } from "./models-registry.ts";

export const INTERJECTION_PREFIX = "（你工作时用户发来的新消息）";

/** 事件订阅（含帮手）和历史回看共用；普通思考不算已交付的正文。 */
export function assistantOutput(message: { content?: unknown }, streamed = "") {
	const text = messageText(message);
	const parts = Array.isArray(message.content) ? message.content : [];
	const hasToolCalls = parts.some(b => b.type === "toolCall");
	const thinking = parts.filter(b => b.type === "thinking").map(b => b.thinking).join("\n\n").trim() || streamed.trim();
	const inline = splitThinking(text);
	const delivered = hasToolCalls || !!inline.text.trim();
	const error = !delivered && (hasToolCallInThinking(thinking) || hasToolCallInThinking(inline.thinking))
		? "模型把工具调用写进了思考过程里，未能实际执行；请重试或更换支持标准工具调用的模型/中转" : undefined;
	return { text, hasToolCalls, thinking, delivered, error };
}

/** 一条 assistant 消息的内容里有没有用户看得见的东西（正文 / 思考 / 工具调用）。 */
function hasVisibleContent(content: unknown): boolean {
	return Array.isArray(content) && content.some((b: { type?: string; text?: string; thinking?: string }) => b.type === "toolCall" || (b.type === "text" && !!b.text?.trim()) || (b.type === "thinking" && !!b.thinking?.trim()));
}

/** 用户停止时中止信号的原文（整句精确匹配；「…due to timeout」这类超时不算） */
const ABORT_TEXT = /^(?:this|the) operation was aborted\.?$|^request was aborted\.?$|^aborterror(?::.*)?$/i;

/**
 * 这条 assistant 消息是不是「被停止」：Pi 1.3.0 在用户停止时有时把中止记成 `stopReason: "error"` + `This operation was aborted`
 * （停在工具执行中、下一次模型请求带着已中止的信号发出去时；各渠道都会），界面会显示成红色错误。按停止处理；上游改成 `aborted` 后可删掉文字判断。
 */
export function isAbortedMessage(m: { stopReason?: string; errorMessage?: string }): boolean {
	return m.stopReason === "aborted" || (m.stopReason === "error" && ABORT_TEXT.test(m.errorMessage?.trim() ?? ""));
}

/**
 * prompt()正常resolve不代表服务成功；从公开messages检查最终模型结果，不能把失败标成后台任务完成。
 * 「收尾空回复」（同一轮前面已有正文 / 思考 / 工具调用，最后一次模型请求正常 stop 却什么都没输出）是正常结束，不算失败；
 * 「同一轮」= 最近一条真正的用户消息（插话不算）之后的所有消息。
 */
export function lastAssistantError(session: AgentSession): string | undefined {
	const all = session.messages;
	let from = 0;
	for (let i = all.length - 1; i >= 0; i--) {
		const m = all[i];
		if (m.role === "user" && !messageText(m).startsWith(INTERJECTION_PREFIX)) { from = i + 1; break; }
	}
	const run = all.slice(from);
	const assistants = run.filter((m) => m.role === "assistant");
	const message = assistants.at(-1);
	if (!message || message.role !== "assistant") return "这次未收到回复，服务未提供具体原因";
	if (isAbortedMessage(message)) return undefined;
	if (message.stopReason === "error" || message.errorMessage) return modelErrorMessage(message.errorMessage);
	const { error } = assistantOutput(message);
	if (error && !run.some(m => m.role === "toolResult" || (m.role === "assistant" && m.stopReason !== "error" && assistantOutput(m).delivered))) return error;
	if (!hasVisibleContent(message.content) && !assistants.some((m) => m.role === "assistant" && m.stopReason !== "error" && hasVisibleContent(m.content))) return "这次未收到回复，服务未提供具体原因";
	return undefined;
}
