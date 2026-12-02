import { type Model, type Context } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { serializeCompactionRecords, splitBlockText } from "./compaction-blocks.ts";

import { channelCapacity, WRAPPER_RESERVE } from "./channel-capabilities.ts";
import { estimatePayloadTokens, measureUnifiedTokens, estimateContextTokens } from "./budget-meter.ts";
import { summaryPrompt as prompt } from "./compaction-output.ts";
export { AGY_INPUT_MAX_CHARS, observeInputLimit } from "./channel-capabilities.ts";

type SummaryMessages = Parameters<typeof convertToLlm>[0];
export const SUMMARY_INPUT_TOO_LARGE = "单次整理请求超出渠道容量，尚未发送。";
const SUMMARY_BYTES_PER_OUTPUT_TOKEN = 8;
const MIN_OUTPUT_TOKENS = 128;
export const inputBudget = (model: Model<string>, output?: number) => channelCapacity(model, output).tokenBudget;

export function requestSize(context: Context): number {
	return estimateContextTokens(context);
}

export { estimatePayloadTokens as estimatedSummaryTokens, estimatePayloadTokens as estimatedPayloadTokens };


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
	const reserve = effectiveOutputCap(model, payload) ?? output;
	return estimatePayloadTokens({ messages: p.messages, input: p.input, instructions: p.instructions,
		system: p.system, systemPrompt: p.systemPrompt, tools: p.tools, response_format: p.response_format, text: p.text,
		contents: p.contents, systemInstruction: config.systemInstruction, googleTools: config.tools, toolConfig: config.toolConfig, responseSchema: config.responseSchema, responseJsonSchema: config.responseJsonSchema }) > inputBudget(model, reserve);
}

export const summaryOutputBudget = (model: Model<string>) => Math.min(model.maxTokens, model.contextWindow >= 256_000 ? 3072 : model.contextWindow >= 128_000 ? 2048 : Math.min(Math.max(MIN_OUTPUT_TOKENS, Math.floor(model.contextWindow / 32)), 1024));
const summaryCarryBudget = (model: Model<string>, output: number) => Math.min(output * SUMMARY_BYTES_PER_OUTPUT_TOKEN, Math.floor(channelCapacity(model).charBudget * 0.28));

/** In the worst case, every allowed summary byte is one character. */
export const maxSummaryReserve = (model: Model<string>, extraAppendixChars: number) =>
	"x".repeat(summaryCarryBudget(model, summaryOutputBudget(model)) + extraAppendixChars);

export function summaryPlan(model: Model<string>, messages: SummaryMessages, previous: string, focus: string) {
	const output = summaryOutputBudget(model);
	// Login and CLI protocols may not encode maxTokens. Use the same conservative
	// output reservation before splitting and at the final payload boundary.
	const budget = inputBudget(model, output);
	// The character-limited AGY protocol must satisfy both dimensions, including escapes.
	const encodedSize = (s: string, fragment = false) => {
		const encoded = JSON.stringify(s).slice(1, -1);
		return Math.max(measureUnifiedTokens(encoded, fragment), Number.isFinite(channelCapacity(model).charBudget) ? encoded.length : 0);
	};
	// The existing 128-unit envelope also covers the short explicit length instruction.
	const overhead = encodedSize(prompt("", "", focus)) + 128;
	const carry = summaryCarryBudget(model, output);
	// Leave room for channel framing and the prior summary, without assuming an output cap.
	const charCap = channelCapacity(model).charBudget - WRAPPER_RESERVE;
	const limit = Math.min(budget, charCap) - overhead - carry;
	if (output < MIN_OUTPUT_TOKENS || limit <= 0) throw new Error("所选摘要模型没有足够空间整理这段历史。");
	const text = (previous ? `<earlier-summary>\n${previous}\n</earlier-summary>\n\n` : "") + serializeCompactionRecords(messages);
	const parts = splitBlockText(text, limit, Number.isFinite(charCap) ? limit : Infinity, true);
	return { parts, output, carry, budget, charBudget: charCap, focus, limit };
}
