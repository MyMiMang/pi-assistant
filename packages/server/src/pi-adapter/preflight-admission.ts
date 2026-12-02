import { normalizeContext } from "@earendil-works/pi-ai";
import { convertToLlm, type AgentSession } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens } from "./budget-meter.ts";
import { channelCapabilities, channelCapacity } from "./channel-capabilities.ts";
import { compactSession, CompactionCardError } from "./compaction-fallback.ts";
import { inputChars, predictCliFrame } from "./cli-models/context-input.ts";
import { renderFreshInput } from "./cli-models/convert.ts";
import { sessionCodexSandbox } from "./context-send-budget.ts";
import { archiveIdleWorkingContext } from "./working-context-extension.ts";

type Image = { type: "image"; data: string; mimeType: string };
export type AdmissionInput = { text: string; images?: Image[]; customType?: string };

export function admitTurn(s: AgentSession, input: AdmissionInput, cancelled: () => boolean): boolean | Promise<boolean> {
	const model = s.model;
	if (!model || s.isStreaming || s.isCompacting) return !cancelled();
	const caps = channelCapabilities(model);
	archiveIdleWorkingContext(s, model.contextWindow);
	if (!caps.supportsSummary) return !cancelled();
	const overBudget = () => {
		const content = [{ type: "text" as const, text: input.text }, ...input.images ?? []];
		const timestamp = Date.now();
		const messages = convertToLlm([...s.sessionManager.buildSessionProjection().messages, input.customType
			? { role: "custom", customType: input.customType, display: false, content, timestamp }
			: { role: "user", content, timestamp }]);
		const tools = s.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
		const { tokenBudget, charBudget } = channelCapacity(model);
		const frame = { messages, tools, systemPrompt: s.systemPrompt };
		// The projection already carries SDK system/tool deltas. Prepending the rendered
		// prompt would duplicate it and change the CLI thread's composite fingerprint.
		const transcript = normalizeContext(messages.some(message => message.role === "system") ? { messages } : frame);
		const cli = caps.ownsContext ? predictCliFrame(model, transcript, {
			sessionId: s.sessionId, piaSandbox: sessionCodexSandbox(s), piaCompactionEntry: s.sessionManager.getBranch().findLast(e => e.type === "compaction")?.id,
		}) : undefined;
		return (cli?.tokens ?? estimateContextTokens(frame, model)) > tokenBudget
			|| (cli?.mode !== "continuation" && Number.isFinite(charBudget) && (cli?.chars ?? inputChars(renderFreshInput(messages))) > charBudget);
	};
	if (!overBudget()) return !cancelled();
	return compactSession(s, undefined, undefined, { trigger: "preflight" }).then(
		() => {
			if (cancelled() || s.model !== model) return false;
			if (overBudget()) throw new Error("历史已整理，但本次输入仍超出当前模型容量，尚未发送。");
			return true;
		},
		error => {
			if (error instanceof CompactionCardError) return false;
			if (error instanceof Error && /Nothing to compact|Already compacted/i.test(error.message)) {
				if (cancelled() || s.model !== model) return false;
				if (!overBudget()) return true;
				throw new Error("当前历史无法继续整理，且本次输入超出当前模型容量，尚未发送。", { cause: error });
			}
			throw error;
		},
	);
}
