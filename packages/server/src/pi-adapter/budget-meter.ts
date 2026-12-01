import type { Model } from "@earendil-works/pi-ai";

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const punctuation = /[{}\[\]<>:;="`\\(),]/u;

export function measureUnifiedTokens(text: string, forceCode = false): number {
	let ascii = 0, marks = 0, other = 0;
	for (const char of text) {
		if (char.charCodeAt(0) < 128) { ascii++; if (punctuation.test(char)) marks++; }
		else other += cjk.test(char) ? 0.85 : 1;
	}
	return other + ascii * (forceCode || marks * 12 >= ascii ? 35 : 28) / 100;
}

export const estimateUnifiedTokens = (text: string) => Math.ceil(measureUnifiedTokens(text));

export function estimatePayloadTokens(value: unknown): number {
	let images = 0;
	const encoded = JSON.stringify(value, (_key, item) => {
		if (!["image", "image_url", "input_image"].includes(item?.type) && !/^image\//.test(item?.inlineData?.mimeType ?? "")) return item;
		images++;
		return null;
	});
	return estimateUnifiedTokens(encoded ?? "") + images * 1200;
}

export function estimateMessageTokens(message: { role: string; content?: unknown; summary?: string; command?: string; output?: string }): number {
	if (message.role === "compactionSummary" || message.role === "branchSummary") return estimateUnifiedTokens(message.summary ?? "");
	if (message.role === "bashExecution") return estimateUnifiedTokens(message.command ?? "") + estimateUnifiedTokens(message.output ?? "");
	return typeof message.content === "string" ? estimateUnifiedTokens(message.content) : estimatePayloadTokens(message.content);
}

const capped = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "google-vertex", "azure-openai-responses"]);
export function reservedOutputTokens(model: Pick<Model<string>, "api" | "maxTokens">, plannedOutput?: number): number {
	if (!capped.has(model.api)) return Math.min(model.maxTokens, 32768);
	return plannedOutput === undefined ? Math.min(model.maxTokens, 8192) : plannedOutput + 512;
}
