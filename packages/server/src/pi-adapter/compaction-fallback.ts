/** The SDK owns the single compaction commit. This hook owns all summary calls. */
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { SessionManager, type AgentSession, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { channelCapabilities } from "./channel-capabilities.ts";
import { planCompactionSlice, verifyCompactedContextFit } from "./compaction-tail.ts";
import { compactionFileAppendix as fileAppendix, describeCompactionFiles as describeFiles, splitCompactionFiles } from "./compaction-files.ts";
import { workingMessages } from "./working-context.ts";
import { finalPayloadOverBudget, maxSummaryReserve, observeInputLimit, requireSummaryOutputCap, SUMMARY_INPUT_TOO_LARGE, summaryPlan } from "./compaction-budget.ts";
import { CHECKPOINT_TYPE, compactionAnchor, compactionModelRoute as route, summaryCheckpoints } from "./compaction-checkpoint.ts";
import { summaryBytes } from "./compaction-output.ts";
import { runSummaryPlan } from "./compaction-runner.ts";

type ModelRef = { provider: string; id: string };
type ManualCompaction = { error?: string; operationId?: string };
const manual = new Map<string, ManualCompaction>();

export function explicitContextOverflow(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	const e = message.errorMessage ?? "";
	return message.stopReason === "error" && !/\b(?:401|403|429)\b|内容审计|content.filter|rate.limit|unauthorized/i.test(e)
		&& (/prompt too long\s*:?\s*\d+\s*>\s*\d+|codex.*input exceeds.*context/i.test(e) || isContextOverflow(message as AssistantMessage));
}

export type CompactionProgress = { completed: number; total: number; resumed: number; needsReduction?: boolean; model: string; operationId?: string; status: "running" | "done" | "interrupted" };
type SummaryOptions = {
	selection?: () => AbortSignal;
	progress?: (progress: CompactionProgress) => void;
	failure?: (reason: string) => void;
	usage?: (model: ModelRef, usage: AssistantMessage["usage"]) => void;
};

export const boundedCompaction = (options: SummaryOptions = {}): ExtensionFactory => pi => {
	let active: AbortController | undefined;
	let progress: CompactionProgress | undefined;
	const notifyProgress = (value: CompactionProgress) => {
		try { options.progress?.(value); } catch { /* UI failures must never enable the SDK's default summary fallback. */ }
	};
	const finish = (status: "done" | "interrupted") => {
		if (progress) notifyProgress({ ...progress, status });
		progress = undefined;
	};
	pi.on("model_select", () => { active?.abort(new Error("整理期间模型已切换，请按新选择重新整理。")); });
	pi.on("session_shutdown", () => { active?.abort(); finish("interrupted"); });
	pi.on("session_compact", () => finish("done"));
	pi.on("session_compact_failed", () => finish("interrupted"));
	pi.on("session_before_compact", async (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const slot = manual.get(id);
		const controller = new AbortController();
		active = controller;
		try {
			const model = ctx.model;
			if (!model) throw new Error("没有可用的整理模型。");
			const p = event.preparation;
			const selectedRoute = route(model);
			const selection = options.selection?.();
			const signal = AbortSignal.any([event.signal, controller.signal, ...(selection ? [selection] : [])]);
			if (!channelCapabilities(model).supportsSummary) throw new Error("当前编程工具尚不支持仅生成摘要的请求，原对话已保留。");
			if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error("当前模型尚未登录或配置，原对话已保留。");
			const manager = ctx.sessionManager;
			const anchor = compactionAnchor(manager.getBranch?.() ?? []);
			const registry = ctx.modelRegistry;
			const registeredRoute = route(registry.find(model.provider, model.id));
			const provider = registry.getProvider?.(model.provider);
			const entries = manager.buildSessionProjection().entries;
			const systemPrompt = ctx.getSystemPrompt();
			const activeTools = new Set(pi.getActiveTools?.() ?? []);
			const tools = (pi.getAllTools?.() ?? []).filter(t => activeTools.has(t.name));
			const branch = manager.getBranch?.() ?? [];
			const slice = planCompactionSlice(entries, p.firstKeptEntryId, (tail, _moved, kept) => {
				const details = describeFiles(branch, kept[0].sourceEntry.id);
				// Only persisted edits survive the compaction and reopening the session.
				return verifyCompactedContextFit(model, maxSummaryReserve(model, fileAppendix(details).length), tail, systemPrompt, tools);
			});
			if (!slice) throw new Error("摘要和保留的近期消息仍无法放进当前模型，未发送整理请求。");
			const history = workingMessages([...p.messagesToSummarize, ...p.turnPrefixMessages, ...slice.moved], entries, model.contextWindow, { mode: "compact" });
			const previous = branch.findLast(e => e.type === "compaction");
			const plan = summaryPlan(model, history, splitCompactionFiles(p.previousSummary ?? "", previous?.details).summary, event.customInstructions ?? "");
			const checkpoints = summaryCheckpoints(model, plan, manager.getBranch?.() ?? []);
			const validateHistory = () => {
				if (ctx.sessionManager !== manager || manager.getSessionId() !== id || compactionAnchor(manager.getBranch?.() ?? []) !== anchor)
					throw new Error("整理期间会话历史已变化，请重新整理。");
			};
			const validate = () => {
				signal.throwIfAborted(); validateHistory();
				if (route(ctx.model) !== selectedRoute || route(registry.find(model.provider, model.id)) !== registeredRoute || registry.getProvider?.(model.provider) !== provider)
					throw new Error("整理期间会话或模型线路已变化，请重新整理。");
			};
			validate();
			progress = { total: plan.parts.length, completed: checkpoints.resume.completed, resumed: checkpoints.resume.completed,
				needsReduction: summaryBytes(checkpoints.resume.summary) > plan.carry,
				model: model.name || model.id, operationId: slot?.operationId, status: "running" };
			notifyProgress(progress);
			const result = await runSummaryPlan(plan, signal,
				(context, maxTokens, requestSignal) => {
					validate();
					const streamOptions = { maxTokens, signal: requestSignal, piaContextSummary: true, piaModelSelection: signal, maxRetries: 0, cacheRetention: "none" as const,
						onPayload: (payload: unknown, actual: typeof model) => {
							validate();
							requireSummaryOutputCap(actual, payload, maxTokens);
							if (route(actual) !== route(model) || finalPayloadOverBudget(actual, payload, maxTokens)) throw new Error(SUMMARY_INPUT_TOO_LARGE);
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
				}, checkpoints.resume, (completed, summary) => {
					// Persist complete replies even if a stop/model switch raced the response.
					// Identity still binds them to the original route; changed branches cannot receive them.
					validateHistory();
					pi.appendEntry(CHECKPOINT_TYPE, checkpoints.checkpoint(completed, summary));
					if (progress) {
						progress = { ...progress, completed, needsReduction: summaryBytes(summary) > plan.carry };
						notifyProgress(progress);
					}
				});
			const details = describeFiles(branch, slice.firstKeptEntryId);
			const summary = result.summary + fileAppendix(details);
			if (!verifyCompactedContextFit(model, summary, slice.tail, systemPrompt, tools)) throw new Error("摘要和保留的近期消息仍无法放进当前模型，未保存摘要。");
			validate();
			return { compaction: { summary, firstKeptEntryId: slice.firstKeptEntryId, tokensBefore: p.tokensBefore, details } };
		} catch (error) {
			finish("interrupted");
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

export async function compactSession(s: AgentSession, instructions?: string, operationId?: string) {
	if (manual.has(s.sessionId)) throw new Error("此对话正在整理。");
	const slot: ManualCompaction = { operationId };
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
