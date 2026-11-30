import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { renderTranscript, userContentToClaude, type ClaudeBlock } from "./convert.ts";

/** 只拆公开记忆块；其他系统规则仍参与续用指纹。 */
export function splitTurnMemory(prompt: string | undefined): { systemPrompt: string | undefined; memory: string } {
	const blocks: string[] = [];
	const stable = prompt?.replace(/\n{0,2}<memory>\s*[\s\S]*?<\/memory>/g, (block) => {
		blocks.push(block.trim());
		return "";
	});
	return { systemPrompt: stable || undefined, memory: blocks.length ? `本轮相关记忆：\n${blocks.join("\n\n")}` : "" };
}

/** 从 Pi 公开转换 API 取得摘要包装，不依赖私有常量。 */
const probe = convertToLlm([{ role: "compactionSummary", summary: "pia-compaction-probe", tokensBefore: 0, timestamp: 0 }])[0];
const prefix = probe?.role === "user" && Array.isArray(probe.content) && probe.content[0]?.type === "text"
	? probe.content[0].text.split("pia-compaction-probe")[0] : "";
export const summaryOf = (messages: readonly Message[]): string => summaryMessageOf(messages)?.text ?? "";
export function summaryMessageOf(messages: readonly Message[]): { text: string; timestamp: number } | undefined {
	if (!prefix) return;
	for (const m of messages) {
		if (m.role !== "user") continue;
		const text = typeof m.content === "string" ? m.content : m.content.find((b) => b.type === "text")?.text ?? "";
		if (text.startsWith(prefix)) return { text, timestamp: m.timestamp };
	}
}

/** 用户原始输入保留图片；期间其他模型的回答和工具按共用转录规则渲染。 */
export function renderDelta(messages: readonly Message[], summarized = false): ClaudeBlock[] {
	const conversation = messages.filter(m => m.role !== "system");
	const lastHistory = conversation.findLastIndex(m => m.role !== "user");
	const split = Math.max(lastHistory + 1, summarized ? 1 : 0);
	const history = conversation.slice(0, split);
	const current = conversation.slice(split).flatMap(m => m.role === "user" ? userContentToClaude(m.content) : []);
	if (!history.length) return current;
	const heading = summarized ? "期间的摘要及后续对话：\n\n" : "";
	const boundary = current.length ? "\n\n以下是用户的新消息：" : "";
	return [{ type: "text", text: `${heading}以下是你不在时由其他模型/引擎完成的对话记录（已执行完成，请承接上下文、不要重复执行已完成的步骤）：\n\n${renderTranscript(history)}${boundary}` }, ...current];
}

export const inputChars = (blocks: readonly ClaudeBlock[]): number => blocks.reduce((n, b) => n + (b.type === "text" ? String(b.text).length : "[图片]".length), 0);
export const withTurnMemory = (blocks: ClaudeBlock[], memory: string): ClaudeBlock[] => memory ? [{ type: "text", text: memory }, ...blocks] : blocks;
