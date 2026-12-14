/** The SDK owns the single compaction commit. This hook owns all summary calls. */
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { SessionManager, estimateTokens, convertToLlm, findCutPoint, type AgentSession, type ExtensionContext, type ExtensionFactory, type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens } from "./budget-meter.ts";
import { channelCapabilities, channelCapacity } from "./channel-capabilities.ts";
import { planCompactionSlice, verifyCompactedContextFit } from "./compaction-tail.ts";
import { compactionFileAppendix as fileAppendix, describeCompactionFiles as describeFiles, splitCompactionFiles } from "./compaction-files.ts";
import { workingMessages } from "./working-context.ts";
import { finalPayloadOverBudget, maxSummaryReserve, observeInputLimit, requireSummaryOutputCap, SUMMARY_INPUT_TOO_LARGE, summaryPlan } from "./compaction-budget.ts";
import { compactionAnchor, compactionModelRoute as route } from "./compaction-checkpoint.ts";
import { BLOCK_CHECKPOINT_TYPE, blockSourceScope, planBlockCompaction } from "./compaction-blocks.ts";
import { runBlockCompaction } from "./compaction-runner.ts";

type ModelRef = { provider: string; id: string };
export type CompactionTrigger = "preflight" | "overflow" | "manual";
export class CompactionCardError extends Error {}
type ManualCompaction = { cancelled?: boolean; error?: string; handled?: boolean; operationId?: string; trigger?: CompactionTrigger };
const manual = new Map<string, ManualCompaction>();
const pending = new WeakMap<AgentSession, Promise<{ tokensBefore: number; summary: string }>>();
export const pendingCompaction = (s: AgentSession) => pending.get(s);
export function cancelCompaction(s: AgentSession) {
	const slot = manual.get(s.sessionId);
	if (slot) slot.cancelled = true;
	s.abortCompaction();
}
const managed = new WeakSet<object>();
export const resetManagedCompaction = (s: AgentSession) => managed.delete(s.sessionManager);
export const isManagedCompaction = (s: AgentSession) => managed.has(s.sessionManager);

export function explicitContextOverflow(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	const e = message.errorMessage ?? "";
	return message.stopReason === "error" && !/\b(?:401|403|429)\b|内容审计|content.filter|rate.limit|unauthorized/i.test(e)
		&& (/prompt too long\s*:?\s*\d+\s*>\s*\d+|codex.*input exceeds.*context/i.test(e) || isContextOverflow(message as AssistantMessage));
}

export type CompactionProgress = {
	completed: number; total: number; resumed: number; needsReduction: boolean; model: string; operationId: string;
	status: "running" | "done" | "interrupted" | "error";
	trigger?: CompactionTrigger; errorReason?: string; summary?: string; tokensBefore?: number; canResume?: boolean; focus?: string;
};
type SummaryOptions = {
	committed?: (entry: { id: string; summary: string }) => void;
	selection?: () => AbortSignal;
	progress?: (progress: CompactionProgress) => void;
	usage?: (model: ModelRef, usage: AssistantMessage["usage"]) => void;
};

const tailLimitFor = (model: Model<string>) => Math.min(20_000, Math.floor(channelCapacity(model).tokenBudget * 0.35));
/** The SDK preparation and the summary hook must agree on the same persisted tail budget. */
function planTail(model: Model<string>, entries: readonly ProjectedSessionEntry[], branch: readonly SessionEntry[], firstKeptId: string, systemPrompt: string, tools: unknown) {
	return planCompactionSlice(entries, firstKeptId, (tail, _moved, kept) => {
		const details = describeFiles(branch, kept[0].sourceEntry.id);
		return verifyCompactedContextFit(model, maxSummaryReserve(model, fileAppendix(details).length), tail, systemPrompt, tools);
	}, tailLimitFor(model), model);
}

/** 校准会重建整个渠道，Pi 还会重新包装 streamSimple。比较实际注册的发送函数和线路，
 * 不比较包装对象、模型目录或展示名；不解析凭据，也不把请求头写入检查点/错误。 */
function transportOf(registry: ExtensionContext["modelRegistry"], model: ModelRef, registered?: Pick<Model<string>, "headers">) {
	const id = model.provider;
	const provider = registry.getProvider?.(id);
	const config = registry.getRegisteredProviderConfig?.(id);
	const auth = registry.getProviderAuthStatus?.(id);
	const headers = (h?: object) => Object.entries(h ?? {}).sort(([a], [b]) => a.localeCompare(b));
	const selected = config?.models?.find(m => m.id === model.id);
	return {
		stream: config?.streamSimple ?? registry.getRegisteredNativeProvider?.(id)?.streamSimple ?? provider?.streamSimple,
		route: JSON.stringify([!!provider, provider?.id, provider?.baseUrl, headers(provider?.headers), headers(registered?.headers),
			provider && "api" in provider ? provider.api : undefined, provider && "authHeader" in provider ? provider.authHeader : undefined,
			!!config, config?.api, config?.baseUrl, config?.authHeader, headers(config?.headers), headers(selected?.headers),
			auth?.source, auth?.configured]),
	};
}

/** 只允许同一路线维持或放宽本次计划依据的容量；从注册表拷贝数值以防就地修改。 */
type RouteBudget = Pick<Model<string>, "provider" | "id" | "api" | "baseUrl" | "contextWindow" | "maxTokens">;
function fitsRoute(original: RouteBudget, current?: RouteBudget) {
	return !!current && current.provider === original.provider && current.id === original.id &&
		current.api === original.api && current.baseUrl === original.baseUrl &&
		current.contextWindow >= original.contextWindow && current.maxTokens >= original.maxTokens;
}

export const boundedCompaction = (options: SummaryOptions = {}): ExtensionFactory => pi => {
	let active: AbortController | undefined;
	let progress: CompactionProgress | undefined;
	const notifyProgress = (value: CompactionProgress): boolean => {
		try { if (options.progress) { options.progress(value); return true; } } catch { /* Notifications must never enable SDK summary fallback. */ }
		return false;
	};
	const finish = (status: "done" | "interrupted" | "error", activeModel: Model<string> | undefined, fields?: Pick<CompactionProgress, "summary" | "errorReason">) => {
		const current = progress;
		progress = undefined;
		return !!current && notifyProgress({ ...current, ...fields, status,
			canResume: status !== "done" && !!activeModel && channelCapabilities(activeModel).supportsSummary });
	};
	pi.on("model_select", () => { active?.abort(new Error("整理期间模型已切换，请按新选择重新整理。")); });
	pi.on("session_shutdown", (_event, ctx) => { active?.abort(); finish("interrupted", ctx.model); });
	pi.on("session_compact", (event, ctx) => {
		finish("done", ctx.model, { summary: event.compactionEntry.summary.slice(0, 4000) });
		try { options.committed?.(event.compactionEntry); } catch { console.warn("[memory] 整理沉淀通知失败"); }
	});
	pi.on("session_compact_failed", (event, ctx) => {
		const slot = manual.get(ctx.sessionManager.getSessionId());
		if (finish(event.aborted ? "interrupted" : "error", ctx.model, { errorReason: event.errorMessage })) {
			managed.add(ctx.sessionManager);
			if (slot) Object.assign(slot, { error: event.errorMessage, handled: true });
		}
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const slot = manual.get(id);
		const controller = new AbortController();
		active = controller;
		const manager = ctx.sessionManager;
		const model = ctx.model;
		const p = event.preparation;
		let signal = event.signal;
		progress = { completed: 0, total: 0, resumed: 0, needsReduction: false, model: model?.name || model?.id || "未知模型",
			operationId: slot?.operationId ?? crypto.randomUUID(), status: "running", tokensBefore: p.tokensBefore,
			trigger: slot?.trigger ?? (event.reason === "threshold" ? "preflight" : event.reason ?? "manual"),
			focus: event.customInstructions?.trim() || undefined };
		try {
			if (slot?.cancelled) throw new Error("整理已取消");
			if (!model) throw new Error("没有可用的整理模型。");
			const selectedRoute = route(model);
			const selection = options.selection?.();
			signal = AbortSignal.any([event.signal, controller.signal, ...(selection ? [selection] : [])]);
			if (!channelCapabilities(model).supportsSummary) throw new Error("当前编程工具尚不支持仅生成摘要的请求，原对话已保留。");
			if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error("当前模型尚未登录或配置，原对话已保留。");
			const anchor = compactionAnchor(manager.getBranch?.() ?? []);
			const registry = ctx.modelRegistry;
			const registered = registry.find(model.provider, model.id);
			if (!registered) throw new Error("整理期间会话或模型线路已变化，请重新整理。");
			const initial = { ...registered };
			const transport = transportOf(registry, model, initial);
			const entries = manager.buildSessionProjection().entries;
			const systemPrompt = ctx.getSystemPrompt();
			const activeTools = new Set(pi.getActiveTools?.() ?? []);
			const tools = (pi.getAllTools?.() ?? []).filter(t => activeTools.has(t.name));
			const branch = manager.getBranch?.() ?? [];
			const slice = planTail(model, entries, branch, p.firstKeptEntryId, systemPrompt, tools);
			if (!slice) throw new Error("摘要和保留的近期消息仍无法放进当前模型，未发送整理请求。");
			const history = workingMessages([...p.messagesToSummarize, ...p.turnPrefixMessages, ...slice.moved], entries, model.contextWindow, { mode: "compact" });
			const previous = branch.findLast(e => e.type === "compaction");
			const focus = event.customInstructions ?? "";
			const plan = planBlockCompaction(history, splitCompactionFiles(p.previousSummary ?? "", previous?.details).summary, focus,
				summaryPlan(model, [], "", focus), manager.getBranch?.() ?? [], blockSourceScope(branch));
			const validateHistory = () => {
				if (ctx.sessionManager !== manager || manager.getSessionId() !== id || compactionAnchor(manager.getBranch?.() ?? []) !== anchor)
					throw new Error("整理期间会话历史已变化，请重新整理。");
			};
			const validate = () => {
				signal.throwIfAborted(); validateHistory();
				const latest = registry.find(model.provider, model.id);
				const current = transportOf(registry, model, latest);
				if (route(ctx.model) !== selectedRoute || !fitsRoute(initial, latest) ||
					current.stream !== transport.stream || current.route !== transport.route || !registry.hasConfiguredAuth(model))
					throw new Error("整理期间会话或模型线路已变化，请重新整理。");
			};
			validate();
			progress = { ...progress, total: plan.direct ? 1 : plan.blocks.length + 1 };
			if (notifyProgress(progress)) managed.add(manager);
			const result = await runBlockCompaction(plan, signal,
				(context, maxTokens, requestSignal) => {
					validate();
					const streamOptions = { maxTokens, signal: requestSignal, piaContextSummary: true, piaModelSelection: signal, maxRetries: 0, cacheRetention: "none" as const,
						onPayload: (payload: unknown, actual: typeof model) => {
							validate();
							requireSummaryOutputCap(actual, payload, maxTokens);
							if (!fitsRoute(model, actual) || finalPayloadOverBudget(model, payload, maxTokens)) throw new Error(SUMMARY_INPUT_TOO_LARGE);
							return payload;
						} };
					return ctx.modelRegistry.streamSimple(model, context, streamOptions).result();
				},
				response => {
					if (response.errorMessage) observeInputLimit(model, response.errorMessage);
					if (response.usage?.totalTokens > 0) {
						if (manager instanceof SessionManager) manager.appendUsage("compaction", model.provider, model.id, response.usage);
						try { options.usage?.(model, response.usage); } catch { /* An optional accounting notification cannot discard a saved reply. */ }
					}
					validate();
				}, checkpoint => {
					// Content identity is model-independent; changed branches cannot receive late replies.
					validateHistory();
					pi.appendEntry(BLOCK_CHECKPOINT_TYPE, checkpoint);
				}, state => {
					if (progress) {
						progress = { ...progress, ...state };
						if (notifyProgress(progress)) managed.add(manager);
					}
				});
			const details = describeFiles(branch, slice.firstKeptEntryId);
			const summary = result.summary + fileAppendix(details);
			if (!verifyCompactedContextFit(model, summary, slice.tail, systemPrompt, tools)) throw new Error("摘要和保留的近期消息仍无法放进当前模型，未保存摘要。");
			validate();
			return { compaction: { summary, firstKeptEntryId: slice.firstKeptEntryId, tokensBefore: p.tokensBefore, details } };
		} catch (error) {
			const reason = event.signal.aborted ? "整理已取消" : error instanceof Error ? error.message : "整理未完成";
			const handled = finish(signal.aborted ? "interrupted" : "error", ctx.model, { errorReason: reason });
			if (handled) managed.add(manager);
			if (slot) Object.assign(slot, { error: reason, handled });
			ctx.abort();
			return { cancel: true };
		} finally {
			if (active === controller) active = undefined;
		}
	});
};

export function compactSession(s: AgentSession, instructions?: string, operationId?: string, options?: { trigger: CompactionTrigger }) {
	if (pending.has(s)) return Promise.reject(new Error("此对话正在整理。"));
	const operation = performCompaction(s, instructions, operationId, options);
	pending.set(s, operation);
	void operation.finally(() => { if (pending.get(s) === operation) pending.delete(s); }).catch(() => {});
	return operation;
}
async function performCompaction(s: AgentSession, instructions?: string, operationId?: string, options?: { trigger: CompactionTrigger }) {
	if (manual.has(s.sessionId)) throw new Error("此对话正在整理。");
	const slot: ManualCompaction = { operationId, trigger: options?.trigger };
	manual.set(s.sessionId, slot);
	let restore: (() => void) | undefined;
	try {
		const model = s.model;
		if (model && typeof s.settingsManager?.getCompactionSettings === "function"
			&& typeof s.settingsManager?.applyOverrides === "function"
			&& typeof s.sessionManager?.buildSessionProjection === "function") {
			const current = s.settingsManager.getCompactionSettings(model);
			const projection = s.sessionManager.buildSessionProjection();
			const boundary = projection.entries.findLastIndex(e => e.sourceEntry.type === "compaction" && e.messages.length > 0);
			const messages = projection.entries.slice(boundary + 1).flatMap(e => e.messages);
			const sdkTokens = messages.reduce((sum, message) => sum + estimateTokens(message), 0);
			const tailLimit = tailLimitFor(model);
			const tools = s.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
			// Pi 1.7 prepares from the edited projection, not raw context entries.
			// Feed that same public view to its cut-point helper; retain source IDs for
			// the persisted-tail check. Omitted tool results must not inflate this cut.
			const contextEntries: SessionEntry[] = projection.entries.slice(boundary + 1).flatMap(e =>
				e.messages.map(message => ({ ...e.sourceEntry, type: "message" as const, message })));
			const cut = findCutPoint(contextEntries, 0, contextEntries.length, current.keepRecentTokens);
			// A total above keepRecentTokens does not guarantee a non-empty prefix:
			// the message crossing that budget can still be the first retained entry.
			const emptyPrefix = !contextEntries.slice(0, cut.firstKeptEntryIndex).some(e => e.type === "message" && e.message.role !== "system");
			const firstKeptId = contextEntries[cut.firstKeptEntryIndex]?.id;
			const oversizedTail = !!firstKeptId && !planTail(model, projection.entries, s.sessionManager.getBranch(), firstKeptId, s.systemPrompt, tools);
			const hasHistory = messages.filter(m => m.role !== "system").length > 1;
			if (hasHistory && sdkTokens > 0 && (emptyPrefix || oversizedTail)
				&& (options?.trigger === "preflight" || options?.trigger === "overflow"
					|| oversizedTail || estimateContextTokens({ messages: convertToLlm(projection.messages), systemPrompt: s.systemPrompt, tools }, model) > tailLimit)) {
				const modelKey = `${model.provider}/${model.id}`;
				const override = s.settingsManager.getSettings?.().compaction?.modelOverrides?.[modelKey]?.keepRecentTokens;
				// Update the existing resolution level; restore its effective value even
				// when the original value came from SDK defaults (overrides merge only).
				const applyKeep = (keepRecentTokens: number) => s.settingsManager.applyOverrides({ compaction:
					override === undefined ? { keepRecentTokens } : { modelOverrides: { [modelKey]: { keepRecentTokens } } } });
				restore = () => applyKeep(current.keepRecentTokens);
				const keepRecentTokens = Math.max(1, Math.min(current.keepRecentTokens, Math.floor(sdkTokens * 0.35), Math.max(1, Math.floor(tailLimit / 4))));
				applyKeep(keepRecentTokens);
			}
		}
		const r = await s.compact(instructions);
		return { tokensBefore: r.tokensBefore, summary: r.summary };
	} catch (error) {
		if (slot.handled) throw new CompactionCardError(slot.error ?? (error instanceof Error ? error.message : String(error)), { cause: error });
		throw slot.error ? new Error(slot.error) : error;
	} finally {
		try { restore?.(); } finally { manual.delete(s.sessionId); }
	}
}
