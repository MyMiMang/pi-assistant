import { getCurrentSystemPrompt, getCurrentTools, getSystemMessageText, type Message, type Model, type SystemMessage } from "@earendil-works/pi-ai";

type TargetModel = Pick<Model<string>, "provider" | "id" | "api">;

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const punctuation = /[{}\[\]<>:;="`\\(),]/u;

export function measureUnifiedTokens(text: string, forceCode = false): number {
	let ascii = 0, marks = 0, other = 0;
	for (const char of text) {
		if (char.charCodeAt(0) < 128) { ascii++; if (punctuation.test(char)) marks++; }
		else other += cjk.test(char) ? 1.5 : 1;
	}
	return other + ascii * (forceCode || marks * 12 >= ascii ? 35 : 28) / 100;
}

export const estimateUnifiedTokens = (text: string) => Math.ceil(measureUnifiedTokens(text));

export function estimatePayloadTokens(value: unknown): number {
	let images = 0;
	const encoded = JSON.stringify(value, function (key, item) {
		if (["thinkingSignature", "textSignature", "thoughtSignature", "encrypted_content"].includes(key)) return undefined;
		if ((this?.type === "thinking" && key === "signature") || (this?.type === "redacted_thinking" && key === "data")) return undefined;
		if (!["image", "image_url", "input_image", "inputImage"].includes(item?.type) && !/^image\//.test(item?.inlineData?.mimeType ?? item?.inline_data?.mime_type ?? "")) return item;
		images++;
		return null;
	});
	return estimateUnifiedTokens(encoded ?? "") + images * 1200;
}

type BudgetMessage = { role: string; content?: unknown; summary?: string; command?: string; output?: string;
	provider?: string; model?: string; api?: string; toolName?: string };

export function estimateMessageTokens(message: BudgetMessage, targetModel?: TargetModel): number {
	if (message.role === "compactionSummary" || message.role === "branchSummary") return estimateUnifiedTokens(message.summary ?? "");
	if (message.role === "bashExecution") return estimateUnifiedTokens(message.command ?? "") + estimateUnifiedTokens(message.output ?? "");
	if (message.role === "system") return estimateUnifiedTokens(getSystemMessageText(message as SystemMessage))
		+ estimatePayloadTokens((message as SystemMessage).toolsAdded ?? []);
	let tokens = message.role === "toolResult" ? estimateUnifiedTokens(message.toolName ?? "") : 0;
	if (typeof message.content === "string") return tokens + estimateUnifiedTokens(message.content);
	if (!Array.isArray(message.content)) return tokens;
	const crossModel = targetModel && message.provider && message.model && !(message.provider === targetModel.provider
		&& (!message.api || !targetModel.api || message.api === targetModel.api) && message.model === targetModel.id);
	for (const block of message.content) {
		if (block?.type === "text") tokens += estimateUnifiedTokens(block.text ?? "");
		else if (block?.type === "image") tokens += 1200;
		else if (message.role === "assistant" && block?.type === "thinking" && !crossModel) tokens += estimateUnifiedTokens(block.thinking ?? "");
		else if (message.role === "assistant" && block?.type === "toolCall") tokens += estimateUnifiedTokens(block.name ?? "") + estimatePayloadTokens(block.arguments);
	}
	return tokens;
}

/** One request, one effective system prompt and tool set; local ledger data never counts. */
export function estimateContextTokens(context: { messages: readonly Message[]; systemPrompt?: string; tools?: readonly unknown[] }, targetModel?: TargetModel): number {
	const prompt = context.systemPrompt || getCurrentSystemPrompt(context.messages);
	const tools = context.tools !== undefined ? context.tools : getCurrentTools(context.messages);
	return context.messages.reduce((n, m) => n + (m.role === "system" ? 0 : estimateMessageTokens(m, targetModel)), 0)
		+ estimateUnifiedTokens(prompt) + estimatePayloadTokens(tools);
}

const capped = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "google-vertex", "azure-openai-responses"]);
export function reservedOutputTokens(model: Pick<Model<string>, "api" | "maxTokens">, plannedOutput?: number): number {
	if (!capped.has(model.api)) return Math.min(model.maxTokens, 32768);
	return plannedOutput === undefined ? Math.min(model.maxTokens, 8192) : plannedOutput + 512;
}
