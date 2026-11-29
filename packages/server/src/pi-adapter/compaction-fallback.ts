/** The SDK owns the single compaction commit. This hook owns all summary calls. */
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { convertToLlm, SessionManager, type AgentSession, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CLI_PROVIDER_IDS } from "./cli-models/provider.ts";
import { finalPayloadOverBudget, inputBudget, MAX_SUMMARY_CALLS, observeInputLimit, requestSize, requireSummaryOutputCap, runSummaryPlan, SUMMARY_INPUT_TOO_LARGE, SUMMARY_OUTPUT_CAP_MISSING, summaryPlan } from "./compaction-budget.ts";

type ModelRef = { provider: string; id: string };
type ManualCompaction = { fallback?: ModelRef; error?: string; operationId?: string };
const manual = new Map<string, ManualCompaction>();
const native = (model: Model<string>) => model.api === `${model.provider}-acp-native`;
const cli = (model: Model<string>) => CLI_PROVIDER_IDS.includes(model.provider) || native(model);
// Only encoders with a verified per-request output ceiling. No CLI/native or virtual routing.
const summaryApis = new Set(["openai-completions", "openai-responses", "azure-openai-responses", "anthropic-messages", "google-generative-ai", "google-vertex"]);
const safe = (m: Model<string>) => !cli(m) && summaryApis.has(m.api) && !(m.api === "openai-responses" && (m.compat as { supportsMaxOutputTokens?: boolean } | undefined)?.supportsMaxOutputTokens === false);
const route = (m: Model<string> | undefined) => m && JSON.stringify([m.provider, m.id, m.api, m.baseUrl, m.contextWindow, m.maxTokens]);
export function explicitContextOverflow(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	const e = message.errorMessage ?? "";
	return message.stopReason === "error" && !/\b(?:401|403|429)\b|内容审计|content.filter|rate.limit|unauthorized/i.test(e)
		&& (/prompt too long\s*:?\s*\d+\s*>\s*\d+|codex.*input exceeds.*context/i.test(e) || isContextOverflow(message as AssistantMessage));
}

type SummaryOptions = {
	fallback?: () => ModelRef | null;
	choose?: (models: readonly Model<string>[], signal: AbortSignal, operationId?: string) => Promise<ModelRef | undefined>;
	selection?: (usesDefault: boolean) => AbortSignal;
	confirm?: (batches: number, targets: readonly ModelRef[], signal: AbortSignal, operationId?: string) => Promise<boolean>;
	failure?: (reason: string) => void;
	usage?: (model: ModelRef, usage: AssistantMessage["usage"]) => void;
};

export const boundedCompaction = (options: SummaryOptions = {}): ExtensionFactory => pi => {
	let active: AbortController | undefined;
	pi.on("model_select", () => { active?.abort(new Error("整理期间模型已切换，请按新选择重新整理。")); });
	pi.on("session_shutdown", () => { active?.abort(); });
	pi.on("session_before_compact", async (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const slot = manual.get(id);
		const controller = new AbortController();
		active = controller;
		try {
			const model = ctx.model;
			if (!model) throw new Error("没有可用的整理模型。");
			const p = event.preparation;
			const history = [...p.messagesToSummarize, ...p.turnPrefixMessages];
			const selectedRoute = route(model);
			const selection = options.selection?.(false);
			const signal = AbortSignal.any([event.signal, controller.signal, AbortSignal.timeout(90_000), ...(selection ? [selection] : [])]);
			const candidates = !safe(model) && options.choose ? ctx.modelRegistry.getAvailable().filter(m => safe(m) && ctx.modelRegistry.hasConfiguredAuth(m)) : [];
			const selected = slot?.fallback ?? options.fallback?.() ?? (candidates.length ? await options.choose?.(candidates, signal, slot?.operationId) : undefined);
			signal.throwIfAborted();
			if (route(ctx.model) !== selectedRoute) throw new Error("整理期间模型已切换，请按新选择重新整理。");
			if (!selected && candidates.length) throw new Error("没有选择整理模型，未发送任何整理请求。");
			const fallback = selected && (selected.provider !== model.provider || selected.id !== model.id)
				? ctx.modelRegistry.find(selected.provider, selected.id) : undefined;
			const targets = [model, fallback].filter((m): m is typeof model => !!m && safe(m) && ctx.modelRegistry.hasConfiguredAuth(m));
			if (!targets.length) throw new Error("没有已配置且支持无工具、可限制输出的整理模型，未发送任何整理请求。");
			const manager = ctx.sessionManager;
			const anchor = manager.getBranch?.().findLast(e => e.type !== "usage")?.id;
			const registry = ctx.modelRegistry;
			const placements = targets.map(m => [m, route(registry.find(m.provider, m.id)), registry.getProvider?.(m.provider)] as const);
			const focus = event.customInstructions ?? "";
			let initial: ReturnType<typeof summaryPlan>;
			try { initial = summaryPlan(targets[0], history, p.previousSummary ?? "", focus); }
			catch (error) {
				if (!targets[1]) throw error;
				targets.shift();
				initial = summaryPlan(targets[0], history, p.previousSummary ?? "", focus);
			}
			const backup = targets[1] && (() => {
				try { return summaryPlan(targets[1], history, p.previousSummary ?? "", focus); } catch { return undefined; }
			})();
			const permittedBackup = backup && initial.parts.length + backup.parts.length <= MAX_SUMMARY_CALLS ? backup : undefined;
			const backupSelection = !options.choose && fallback && (targets[0] === fallback || permittedBackup) ? options.selection?.(true) : undefined;
			const validate = () => {
				signal.throwIfAborted();
				backupSelection?.throwIfAborted();
				if (route(ctx.model) !== selectedRoute || ctx.sessionManager !== manager || manager.getSessionId() !== id ||
					manager.getBranch?.().findLast(e => e.type !== "usage")?.id !== anchor || placements.some(([m, before, provider]) => route(registry.find(m.provider, m.id)) !== before || registry.getProvider?.(m.provider) !== provider))
					throw new Error("整理期间会话或模型线路已变化，请重新整理。");
			};
			const calls = initial.parts.length + (permittedBackup?.parts.length ?? 0);
			const crossModel = targets[0] !== model || !!permittedBackup;
			const runSignal = backupSelection ? AbortSignal.any([signal, backupSelection]) : signal;
			const confirmed = (!crossModel && calls <= 1) || await options.confirm?.(calls, permittedBackup ? targets : targets.slice(0, 1), runSignal, slot?.operationId);
			validate();
			if (!confirmed) throw new Error("额外摘要请求未获确认，未发送。");
			let attempted = 0;
			const attempt = async (target: typeof model, plan: typeof initial) => runSummaryPlan(plan, runSignal,
				(context, maxTokens, requestSignal) => {
					validate();
					const streamOptions = { maxTokens, signal: requestSignal, maxRetries: 0, cacheRetention: "none" as const,
						onPayload: (payload: unknown, actual: typeof target) => {
							validate();
							requireSummaryOutputCap(actual, payload, maxTokens);
							if (route(actual) !== route(target) || finalPayloadOverBudget(actual, payload, maxTokens)) throw new Error(SUMMARY_INPUT_TOO_LARGE);
							return payload;
						} };
					if (++attempted > MAX_SUMMARY_CALLS) throw new Error("已达到整理请求总上限。");
					return ctx.modelRegistry.streamSimple(target, context, streamOptions).result();
				},
				response => {
					if (response.errorMessage) observeInputLimit(target, response.errorMessage);
					if (response.usage?.totalTokens > 0) {
						if (manager instanceof SessionManager) manager.appendUsage("compaction", target.provider, target.id, response.usage);
						options.usage?.(target, response.usage);
					}
					validate();
				});
			let result = await attempt(targets[0], initial);
			const capacityFailure = result.error && (result.error === SUMMARY_INPUT_TOO_LARGE || result.error === SUMMARY_OUTPUT_CAP_MISSING || explicitContextOverflow({ stopReason: "error", errorMessage: result.error }));
			if (capacityFailure && permittedBackup) result = await attempt(targets[1], permittedBackup);
			else if (capacityFailure && !crossModel && options.choose && attempted < MAX_SUMMARY_CALLS) {
				const remaining = MAX_SUMMARY_CALLS - attempted;
				const alternatives = registry.getAvailable().flatMap(m => {
					if ((m.provider === model.provider && m.id === model.id) || !safe(m) || !registry.hasConfiguredAuth(m)) return [];
					try {
						const plan = summaryPlan(m, history, p.previousSummary ?? "", focus);
						return plan.parts.length <= remaining ? [{ model: m, plan, provider: registry.getProvider?.(m.provider) }] : [];
					} catch { return []; }
				});
				if (alternatives.length) {
					validate();
					const pick = await options.choose(alternatives.map(x => x.model), runSignal, slot?.operationId);
					validate();
					const next = alternatives.find(x => x.model.provider === pick?.provider && x.model.id === pick?.id);
					if (!next) throw new Error("没有选择备用整理模型，未向其他模型发送。");
					const m = next.model;
					placements.push([m, route(m), next.provider]);
					validate();
					if (!await options.confirm?.(next.plan.parts.length, [m], runSignal, slot?.operationId)) throw new Error("备用摘要未获确认，未向其他模型发送。");
					validate();
					result = await attempt(m, next.plan);
				}
			}
			if (!result.summary) throw new Error("摘要渠道未完成整理；没有保存摘要。" + (result.error ? ` ${result.error.slice(0, 240)}` : ""));
			const prior = event.branchEntries?.findLast(e => e.type === "compaction");
			const old = (prior?.details ?? {}) as Record<string, unknown>;
			const strings = (x: unknown): string[] => Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : [];
			const legacy = (label: string) => (prior?.summary ?? "").split("\n\n文件操作记录（来自已发生的调用）：\n")[1]?.split("\n").flatMap(line => line.startsWith(label) ? [line.slice(label.length)] : []) ?? [];
			const details = {
				readFiles: [...new Set([...strings(old.readFiles), ...legacy("读取："), ...p.fileOps.read])],
				writtenFiles: [...new Set([...strings(old.writtenFiles), ...legacy("写入："), ...p.fileOps.written])],
				editedFiles: [...new Set([...strings(old.editedFiles), ...legacy("编辑："), ...p.fileOps.edited])],
				modifiedFiles: strings(old.modifiedFiles),
			};
			const files = Object.entries(details).flatMap(([kind, paths]) => paths.map(path => `${({ readFiles: "读取", writtenFiles: "写入", editedFiles: "编辑", modifiedFiles: "修改（旧记录）" })[kind]}：${path}`));
			const summary = result.summary + (files.length ? `\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n${files.join("\n")}` : "");
			const projection = ctx.sessionManager.buildSessionProjection();
			const index = projection.entries.findIndex(e => e.sourceEntry.id === p.firstKeptEntryId);
			if (index < 0) throw new Error("会话内容已变化，未保存摘要。");
			const tail = projection.entries.slice(index).flatMap(e => e.messages);
			const messages = convertToLlm(tail);
			messages.push({ role: "user", content: summary, timestamp: Date.now() });
			if (!cli(model) && requestSize({ messages, systemPrompt: ctx.getSystemPrompt() }) > inputBudget(model)) throw new Error("摘要和保留的近期消息仍无法放进当前模型，未保存摘要。");
			validate();
			return { compaction: { summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore, details } };
		} catch (error) {
			const cancelled = event.signal.aborted;
			const reason = cancelled ? "整理已取消" : error instanceof Error ? error.message : "整理未完成";
			if (slot) slot.error = reason;
			ctx.abort();
			if (!slot && !cancelled) {
				try { options.failure?.(reason); } catch { /* notification must not enable SDK fallback */ }
			}
			return { cancel: true };
		} finally {
			if (active === controller) active = undefined;
		}
	});
};

export async function compactSessionWithFallback(s: AgentSession, instructions?: string, fallback?: ModelRef, operationId?: string) {
	if (manual.has(s.sessionId)) throw new Error("此对话正在整理。");
	const slot: ManualCompaction = { fallback, operationId };
	manual.set(s.sessionId, slot);
	try {
		const r = await s.compact(instructions);
		return { tokensBefore: r.tokensBefore, summary: r.summary };
	} catch (error) {
		throw slot.error ? new Error(slot.error) : error;
	} finally {
		manual.delete(s.sessionId);
	}
}
