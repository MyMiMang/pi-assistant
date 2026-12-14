import { createHash } from "node:crypto";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { Api, Message, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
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

const stateSections = ["active_projects", "runtime_handles", "memory"] as const;
type StateSection = typeof stateSections[number];
export const unknownTurnState: TurnStateBaseline = { active_projects: null, runtime_handles: null, memory: null };
export type TurnStateHashes = Partial<Record<StateSection, string>>;
/** `null` means the last attempted send may have changed this section, but was not confirmed. */
export type TurnStateBaseline = Partial<Record<StateSection, string | null>>;

/** Only look at the leading block of new user messages, not inside replay or arbitrary user text. */
export function leadingCliTurnContext(messages: readonly Message[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") break;
		if (typeof message.content === "string") continue;
		const first = message.content[0];
		if (first?.type === "text" && first.text.startsWith("<turn_context>\n")) return first.text;
	}
}

/** Shared by wire projection and read-only callers. Without `resume`, preserve full input. */
export function projectCliTurnState(input: ClaudeBlock[], leading: string | undefined, resume?: { baseline?: TurnStateBaseline }): { input: ClaudeBlock[]; hashes?: TurnStateHashes } {
	const index = leading === undefined ? -1 : input.findLastIndex(block => block.type === "text" && block.text === leading);
	if (leading !== undefined && index < 0) return { input };
	const text = index < 0 ? "" : String(input[index].text);
	const envelope = /^<turn_context>\n([\s\S]*?)\n<\/turn_context>$/.exec(text);
	if (text && !envelope) return { input };
	const sections = new Map<StateSection, string>();
	const rest = envelope?.[1].trim() ?? "";
	let unknown = "";
	let cursor = 0;
	for (const match of rest.matchAll(/\s*<([\w-]+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gy)) {
		cursor = match.index + match[0].length;
		const name = stateSections.find(name => name === match[1]);
		if (name) {
			if (sections.has(name)) return { input };
			sections.set(name, match[0].trim());
		} else unknown += match[0];
	}
	// Leave ambiguous envelopes untouched and don't claim we know what state was sent.
	if (cursor !== rest.length) return { input };
	const hashes: TurnStateHashes = {};
	for (const [name, block] of sections) hashes[name] = createHash("sha256").update(block).digest("hex");
	if (!resume) return { input, hashes };
	const changes = stateSections.flatMap(name => {
		const before = resume.baseline?.[name];
		if (before === hashes[name] || (!resume.baseline && !hashes[name])) return [];
		return [sections.get(name) ?? `<removed name="${name}" />`];
	});
	const delta = changes.length ? `<state_delta>\n${changes.join("\n\n")}\n</state_delta>` : "";
	if (!envelope) return { input: delta ? [{ type: "text", text: delta }, ...input] : input, hashes };
	const remaining = unknown.trim() ? `<turn_context>\n${unknown.trim()}\n</turn_context>` : "";
	const replacement = [delta, remaining].filter(Boolean).map(text => ({ type: "text", text }));
	return { input: [...input.slice(0, index), ...replacement, ...input.slice(index + 1)], hashes };
}

export type CliFrameOptions = SimpleStreamOptions & { codexEffort?: string; agyEffort?: string; piaDeferredTools?: ReadonlySet<string>; piaTightenFreshMessages?: (messages: readonly Message[]) => Message[]; piaSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'; piaContextRecovery?: object; piaContextSummary?: boolean; piaModelSelection?: AbortSignal; piaCompactionEntry?: string };
export interface CliFramePrediction {
	mode: "fresh" | "resume" | "continuation";
	chars: number;
	tokens: number;
	/** Core budget frame before onPayload and backend-specific RPC framing. */
	frame: unknown;
}
export type CliFramePredictor = (model: Model<Api>, context: TranscriptContext, options?: CliFrameOptions) => CliFramePrediction | undefined;
// The SDK clones model metadata. Carry the registered wire mode in the local
// channel URI (not a network endpoint), rather than keying by model identity/API.
const agyLocalUrl = "antigravity://local";
const separatePromptFragment = "#separate-system-prompt";
const agySeparatePromptUrl = agyLocalUrl + separatePromptFragment;
export function cliWireBaseUrl(url: string, separate?: boolean): string {
	let base = url;
	while (base.endsWith(separatePromptFragment)) base = base.slice(0, -separatePromptFragment.length);
	if (base !== agyLocalUrl) return url;
	return separate === true ? agySeparatePromptUrl : agyLocalUrl;
}
export const hasSeparateSystemPrompt = (model: Model<Api>) => model.baseUrl === agySeparatePromptUrl;
const framePredictors = new Map<Api, CliFramePredictor>();

export function registerCliFramePredictor(api: Api, predictor: CliFramePredictor): () => void {
	framePredictors.set(api, predictor);
	return () => { if (framePredictors.get(api) === predictor) framePredictors.delete(api); };
}

export const predictCliFrame: CliFramePredictor = (model, context, options) => framePredictors.get(model.api)?.(model, context, options);

export const inputChars = (blocks: readonly ClaudeBlock[]): number => blocks.reduce((n, b) => n + (b.type === "text" ? String(b.text).length : "[图片]".length), 0);
export const withTurnMemory = (blocks: ClaudeBlock[], memory: string): ClaudeBlock[] => memory ? [{ type: "text", text: memory }, ...blocks] : blocks;
