import { codexFrameEffort } from "./send-intent.ts";
import { channelCapabilities } from "./channel-capabilities.ts";
import { convertToLlm, type AgentSession } from "@earendil-works/pi-coding-agent";
import { observeInputLimit } from "./compaction-budget.ts";
import { cliOwnsContext, cliRecoveryGeneration } from "./context-ownership.ts";

import { collectDeferredTools } from "./cli-models/tool-gateway.ts";
import { HISTORY_TOOL, workingMessages } from "./working-context.ts";
import type { Message, Model } from "@earendil-works/pi-ai";
import type { CliFrameOptions } from "./cli-models/context-input.ts";

type CodexSandbox = NonNullable<CliFrameOptions["piaSandbox"]>;
const codexSandboxReaders = new WeakMap<AgentSession, () => CodexSandbox>();

/** Read the host's current permission without caching its value. */
export function sessionCodexSandbox(session: AgentSession): CodexSandbox | undefined {
	return codexSandboxReaders.get(session)?.();
}

/** Prediction and sending share the same tools, permission, recovery and working-view inputs. */
export function sessionCliFrameOptions(session: AgentSession, model: Model<string>, modelSelectionSignal?: () => AbortSignal): CliFrameOptions {
	const capabilities = channelCapabilities(model);
	return {
		...(capabilities.passthroughExtendedEffort && { codexEffort: codexFrameEffort(session, model) }),
		piaDeferredTools: typeof session.getAllTools === "function" ? collectDeferredTools(session.getAllTools()) : undefined,
		piaTightenFreshMessages: capabilities.freshInputMaxChars === undefined ? undefined : (messages: readonly Message[]) =>
			typeof session.getActiveToolNames === "function" && session.getActiveToolNames().includes(HISTORY_TOOL)
				? convertToLlm(workingMessages(messages, session.sessionManager.buildSessionProjection().entries, model.contextWindow, { mode: "tight" })) : [...messages],
		piaSandbox: sessionCodexSandbox(session), piaContextRecovery: cliRecoveryGeneration(session), piaModelSelection: capabilities.abortsOnModelSwitch ? modelSelectionSignal?.() : undefined,
		piaCompactionEntry: capabilities.tracksCompactionEntry ? session.sessionManager.getBranch().findLast(e => e.type === "compaction")?.id : undefined,
	};
}

/** Public stream boundary: after SDK projection and send-intent filtering, before provider I/O. */
export function attachContextSendBudget(session: AgentSession, modelSelectionSignal?: () => AbortSignal, codexSandbox?: () => CodexSandbox) {
	if (codexSandbox) codexSandboxReaders.set(session, codexSandbox);
	else codexSandboxReaders.delete(session);
	const agent = session.agent;
	const next = agent.streamFunction;
	agent.streamFunction = async (model, context, options) => {
		// Ordinary API turns use the SDK's token estimates and upstream overflow handling.
		// The summary path separately bounds its controlled payloads; its UTF-8 estimate
		// is not a normal-send token count. CLI adapters keep their own channel limits.
		const guarded: CliFrameOptions = cliOwnsContext(model) ? {
			...options, ...sessionCliFrameOptions(session, model, modelSelectionSignal),
		} : {
			...options,
			onPayload: async (payload: unknown, target: typeof model) => {
				const effective = await options?.onPayload?.(payload, target) ?? payload;
				options?.signal?.throwIfAborted();
				return effective;
			},
		};
		const stream = await next(model, context, guarded);
		void stream.result().then(result => {
			if (result.stopReason === "error" && result.errorMessage && result.provider === model.provider && result.model === model.id) observeInputLimit(model, result.errorMessage);
		}, () => {});
		return stream;
	};
}
