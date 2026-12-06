import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { codexVault, type CodexVault } from "../codex-accounts/vault.ts";
import { readPassiveQuota } from "../provider-quota/passive.ts";

const authFailure = /\b401\b|invalid_grant|refresh_token_reused|unauthorized/i;
const quotaFailure = /\b429\b|usage_limit_reached|rate_limit_exceeded|insufficient_quota|usage limit|rate limit|quota exceeded|额度/i;
function resetTime(message: string) {
	const reset = Number(message.match(/\b(?:resets_at|reset_at)["']?\s*[:=]\s*["']?(\d{10,13})/i)?.[1]);
	if (Number.isFinite(reset)) return reset < 1e12 ? reset * 1000 : reset;
	const seconds = Number(message.match(/\b(?:resets_in_seconds|retry.after)["']?\s*[:=]\s*["']?(\d+)/i)?.[1]);
	if (Number.isFinite(seconds)) return Date.now() + seconds * 1000;
}

export function installCodexFailover(session: Pick<AgentSession, "agent">, getVault: () => CodexVault | undefined = () => codexVault) {
	const next = session.agent.streamFunction;
	session.agent.streamFunction = async (model, context, options) => {
		const vault = getVault();
		if (!vault || !["codex", "openai-codex"].includes(model.provider)) return next(model, context, options);
		const initial = vault.snapshot();
		if (!initial.activeId) return next(model, context, options);
		const output = createAssistantMessageEventStream();
		const attempted = new Set<string>();
		let id = initial.activeId;
		let started = false;
		let pendingStart: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
		const flushStart = () => {
			if (!started && pendingStart) { output.push(pendingStart); started = true; }
			pendingStart = undefined;
		};
		const run = async () => {
			while (true) {
				attempted.add(id);
				const attemptId = id;
				let emitted = false;
				const source = await next(model, context, {
					...options,
					...(attempted.size > 1 && model.provider === "openai-codex" ? { apiKey: await session.agent.getApiKey?.(model.provider) } : {}),
					onResponse: async (response, responseModel) => {
						const value = await options?.onResponse?.(response, responseModel);
						if (model.provider === "openai-codex") vault.observeQuota(attemptId, readPassiveQuota(model.provider));
						return value;
					},
				});
				let retry = false;
				for await (const event of source) {
					if (event.type === "start") { pendingStart = event; continue; }
					if (event.type !== "error") {
						flushStart();
						emitted = true;
						output.push(event);
						continue;
					}
					const message = event.error.errorMessage ?? "";
					const invalid = authFailure.test(message);
					const limited = quotaFailure.test(message);
					if (!emitted && !event.error.content.length && event.reason === "error" && !options?.signal?.aborted &&
						initial.autoFailoverOnRateLimit && (invalid || limited)) {
						const selected = await vault.failoverFrom(attemptId, { invalid, resetAt: resetTime(message), reason: message, exclude: attempted });
						if (selected && attempted.size < initial.accounts.length && !options?.signal?.aborted) {
							id = selected;
							pendingStart = undefined;
							retry = true;
							break;
						}
					}
					flushStart();
					output.push(invalid || limited ? { ...event, error: { ...event.error, errorMessage:
						`Codex ${invalid ? "认证失效" : "额度不足"}${initial.autoFailoverOnRateLimit && !emitted ? "，没有可重试的账号" : ""}` } } : event);
				}
				if (!retry) { flushStart(); output.end(); return; }
			}
		};
		void run().catch(() => output.push({ type: "error", reason: "error", error: {
			role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			content: [], stopReason: "error", errorMessage: "Codex 请求或账号切换失败",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		} }));
		return output;
	};
}
