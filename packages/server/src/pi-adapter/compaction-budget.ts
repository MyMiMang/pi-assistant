import { getCurrentTools, type Model, type Context } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, serializeConversation } from "@earendil-works/pi-coding-agent";

import { channelCapacity, WRAPPER_RESERVE } from "./channel-capabilities.ts";
import { summaryPrompt as prompt } from "./compaction-output.ts";
export { AGY_INPUT_MAX_CHARS, observeInputLimit } from "./channel-capabilities.ts";

type SummaryMessages = Parameters<typeof convertToLlm>[0];
export const SUMMARY_INPUT_TOO_LARGE = "单次整理请求超出渠道容量，尚未发送。";
const SUMMARY_BYTES_PER_OUTPUT_TOKEN = 8;
const MIN_OUTPUT_TOKENS = 128;
const bytes = (value: string) => Buffer.byteLength(value);
export const inputBudget = (model: Model<string>, output?: number) => channelCapacity(model, output).tokenBudget;

/** Code/log ASCII gets twice Pi's usual token estimate. Non-ASCII keeps its
 * UTF-8 upper bound; this avoids treating a Chinese character as 1/4 token.
 * Not a tokenizer: real route limits remain observable and final encoding is checked. */
function summaryTextTokens(text: string): number {
	let ascii = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
	return bytes(text) - ascii / 2;
}

export function requestSize(context: Context): number {
	return estimatedSummaryTokens(context.messages.map(m => m.role === "assistant" ? { role: m.role, content: m.content } : m))
		+ summaryTextTokens(context.systemPrompt ?? "") + estimatedSummaryTokens(context.tools ?? getCurrentTools(context.messages));
}

function payloadContent(value: unknown) {
	let pictures = 0;
	const encoded = JSON.stringify(value, (_key, item) => {
		if (!["image", "image_url", "input_image"].includes(item?.type) && !/^image\//.test(item?.inlineData?.mimeType ?? "")) return item;
		pictures++;
		return { type: "image" };
	});
	return { encoded: encoded ?? "", pictures };
}

export function estimatedSummaryTokens(value: unknown): number {
	const { encoded, pictures } = payloadContent(value);
	return summaryTextTokens(encoded) + pictures * 1200;
}

/** Ordinary CLI frames include history, system text and tool schemas. Compare
 * tokens with the model window; summaries use the more conservative estimate above. */
export function estimatedPayloadTokens(value: unknown): number {
	const { encoded, pictures } = payloadContent(value);
	return estimateTokens({ role: "user", content: encoded, timestamp: 0 }) + pictures * 1200;
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const googleShape = (api: string) => api === "google-generative-ai" || api === "google-vertex";
export function effectiveOutputCap(model: Model<string>, payload: unknown): number | undefined {
	const p = record(payload);
	const cap = googleShape(model.api) ? record(p.config).maxOutputTokens : model.api === "openai-completions"
		? p.max_completion_tokens ?? p.max_tokens : model.api === "anthropic-messages" ? p.max_tokens : p.max_output_tokens;
	return typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0 ? cap : undefined;
}

/** Some login/CLI protocols deliberately omit a wire output cap. Request maxTokens
 * where supported; otherwise reserve the model's output window and validate the result.
 * Remove this workaround when Pi's public adapters expose a uniform output limit. */
export function requireSummaryOutputCap(model: Model<string>, payload: unknown, planned: number) {
	const cap = effectiveOutputCap(model, payload);
	if (cap !== undefined && cap > planned) throw new Error("摘要请求的输出上限超出计划，未发送。");
}

export function finalPayloadOverBudget(model: Model<string>, payload: unknown, output?: number): boolean {
	const p = record(payload);
	const config = googleShape(model.api) ? record(p.config) : {};
	const reserve = effectiveOutputCap(model, payload) ?? Math.max(output ?? 0, model.maxTokens);
	return estimatedSummaryTokens({ messages: p.messages, input: p.input, instructions: p.instructions,
		system: p.system, systemPrompt: p.systemPrompt, tools: p.tools, response_format: p.response_format, text: p.text,
		contents: p.contents, systemInstruction: config.systemInstruction, googleTools: config.tools, toolConfig: config.toolConfig, responseSchema: config.responseSchema, responseJsonSchema: config.responseJsonSchema }) > inputBudget(model, reserve);
}

export const summaryOutputBudget = (model: Model<string>) => Math.min(model.maxTokens, Math.max(MIN_OUTPUT_TOKENS, Math.floor(model.contextWindow / 32)), 1024);
const summaryCarryBudget = (output: number) => output * SUMMARY_BYTES_PER_OUTPUT_TOKEN;

/** In the worst case, every allowed summary byte is one character. */
export const maxSummaryReserve = (model: Model<string>, extraAppendixChars: number) =>
	"x".repeat(summaryCarryBudget(summaryOutputBudget(model)) + extraAppendixChars);

export function summaryPlan(model: Model<string>, messages: SummaryMessages, previous: string, focus: string) {
	const output = summaryOutputBudget(model);
	// Login and CLI protocols may not encode maxTokens. Use the same conservative
	// output reservation before splitting and at the final payload boundary.
	const budget = inputBudget(model, model.maxTokens);
	// The character-limited AGY protocol must satisfy both dimensions, including escapes.
	const encodedSize = (s: string) => {
		const encoded = JSON.stringify(s).slice(1, -1);
		return Math.max(summaryTextTokens(encoded), Number.isFinite(channelCapacity(model).charBudget) ? encoded.length : 0);
	};
	// The existing 128-unit envelope also covers the short explicit length instruction.
	const overhead = encodedSize(prompt("", "", focus)) + 128;
	const carry = summaryCarryBudget(output);
	// Leave room for channel framing and the prior summary, without assuming an output cap.
	const charCap = channelCapacity(model).charBudget - WRAPPER_RESERVE;
	const limit = Math.min(budget, charCap) - overhead - carry;
	if (output < MIN_OUTPUT_TOKENS || limit <= 0) throw new Error("所选摘要模型没有足够空间整理这段历史。");
	const parts: string[] = [];
	let part = "", size = 0;
	const flush = () => {
		if (!size) return;
		// The finite transcript determines the exact call count, confirmed before any
		// request. An arbitrary eight-call ceiling stranded older, very long chats.
		parts.push(part); part = ""; size = 0;
	};
	const push = (block: string) => {
		const n = encodedSize(block);
		if (n <= limit) {
			if (size + n > limit) flush();
			part += block; size += n;
			return;
		}
		// Split without dropping content or breaking a Unicode scalar. Quotes/control characters
		// count by their JSON representation, not raw UTF-16 length.
		for (const ch of block) {
			const b = encodedSize(ch);
			if (b > limit) throw new Error("整理模型窗口太小，未发送摘要请求。");
			if (size + b > limit) flush();
			part += ch; size += b;
		}
	};
	if (previous) push(`<earlier-summary>\n${previous}\n</earlier-summary>\n\n`);
	const tool = (metadata: Record<string, unknown>, source: string) => {
		let start = 0, end = 0, encoded = 0, fragment = 1;
		const frame = (text: string, to: number) => `${JSON.stringify({ ...metadata, fragment, start, end: to, text })}\n`;
		// Both the record encoding and its enclosing prompt's JSON encoding count.
		const room = limit - encodedSize(frame("", source.length)) - 32;
		if (room < 16) throw new Error("工具记录包装超过整理预算，未发送。");
		const emit = () => { push(frame(source.slice(start, end), end)); start = end; encoded = 0; fragment++; };
		for (const ch of source) {
			const n = encodedSize(JSON.stringify(ch).slice(1, -1));
			if (encoded + n > room) emit();
			encoded += n; end += ch.length;
		}
		emit();
	};
	for (const [messageIndex, message] of convertToLlm(messages).entries()) {
		if (message.role === "toolResult") {
			tool({ role: message.role, messageIndex, toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError },
				JSON.stringify(message.content.map(b => b.type === "text" ? b : { type: "image" })));
		} else if (message.role === "assistant" && message.content.some(b => b.type === "toolCall")) {
			for (const [blockIndex, block] of message.content.entries()) {
				if (block.type === "toolCall") tool({ role: message.role, messageIndex, blockIndex, toolName: block.name, toolCallId: block.id }, JSON.stringify(block.arguments));
				else if (block.type === "text") push(`${serializeConversation([{ ...message, content: [block] }])}\n\n`);
			}
		} else push(`${serializeConversation([message])}\n\n`);
	}
	flush();
	return { parts, output, carry, budget, charBudget: charCap, focus };
}
