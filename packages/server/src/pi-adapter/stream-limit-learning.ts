import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { isCliQuotaError } from "./cli-models/provider.ts";
import { learnFromError } from "./model-limits.ts";
import { observeQuotaHeaders } from "../provider-quota/passive.ts";

type Learn = (provider: string, model: string, limits: { maxTokens?: number; contextWindow?: number }) => Promise<boolean>;

export function installStreamLimitLearning(session: AgentSession, getLearner: () => Learn | null) {
	const next = session.agent.streamFunction;
	session.agent.streamFunction = async (model, context, options) => {
		const originalOnResponse = options?.onResponse;
		const observedOptions = { ...options, onResponse: (response: import("@earendil-works/pi-ai").ProviderResponse, responseModel: typeof model) => {
			try { observeQuotaHeaders(model.provider, response.headers); } catch { /* 额度观察不能影响模型响应。 */ }
			return originalOnResponse?.(response, responseModel);
		} };
		const source = await next(model, context, observedOptions);
		const output = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of source) {
				if (event.type !== "error") { output.push(event); continue; }
				const message = event.error;
				if (message.stopReason !== "error" || message.provider !== model.provider || message.model !== model.id) { output.push(event); continue; }
				if (isCliQuotaError(message.errorMessage)) {
					// Use the SDK's public retry classifier's documented quota code.
					output.push({ ...event, error: { ...message, errorMessage: `${message.errorMessage} (insufficient_quota)` } });
					continue;
				}
				const learn = getLearner();
				const active = session.model;
				const limits = learn && active?.provider === model.provider && active.id === model.id ? learnFromError(message.errorMessage, active) : null;
				if (limits && active) {
					const { maxTokens, contextWindow } = limits;
					if (maxTokens) active.maxTokens = maxTokens;
					if (contextWindow) active.contextWindow = contextWindow;
					void learn?.(active.provider, active.id, { maxTokens, contextWindow }).catch(() => {});
					if (limits.retry && session.autoRetryEnabled && options?.maxRetries !== 0 && !options?.signal?.aborted && !message.content.length) {
						const retry = await next({ ...model, ...maxTokens && { maxTokens }, ...contextWindow && { contextWindow } }, context, { ...observedOptions, ...maxTokens && { maxTokens } });
						for await (const retried of retry) output.push(retried);
						break;
					}
				}
				output.push(event);
			}
		})().catch((error) => {
			const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error" as const, errorMessage: error instanceof Error ? error.message : String(error) };
			output.push({ type: "error", reason: "error", error: message });
		});
		return output;
	};
}
