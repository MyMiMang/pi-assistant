import { channelCapabilities } from "./channel-capabilities.ts";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { observeInputLimit } from "./compaction-budget.ts";
import { cliOwnsContext, cliRecoveryGeneration } from "./context-ownership.ts";

import type { CliFrameOptions } from "./cli-models/context-input.ts";

type CodexSandbox = NonNullable<CliFrameOptions["piaSandbox"]>;
const codexSandboxReaders = new WeakMap<AgentSession, () => CodexSandbox>();

/** Read the host's current permission without caching its value. */
export function sessionCodexSandbox(session: AgentSession): CodexSandbox | undefined {
	return codexSandboxReaders.get(session)?.();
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
		const recovery = cliOwnsContext(model) ? cliRecoveryGeneration(session) : undefined;
		const capabilities = channelCapabilities(model);
		const guarded = cliOwnsContext(model) ? {
			...options, piaSandbox: sessionCodexSandbox(session), piaContextRecovery: recovery, piaModelSelection: capabilities.abortsOnModelSwitch ? modelSelectionSignal?.() : undefined,
			piaCompactionEntry: capabilities.tracksCompactionEntry ? session.sessionManager.getBranch().findLast(e => e.type === "compaction")?.id : undefined,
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
