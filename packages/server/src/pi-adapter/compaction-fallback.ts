/** The SDK owns the single compaction commit. This hook owns all summary calls. */
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { SessionManager, type AgentSession, type ExtensionFactory, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { channelCapabilities } from "./channel-capabilities.ts";
import { extractFileOps, planCompactionSlice, verifyCompactedContextFit } from "./compaction-tail.ts";
import { workingMessages } from "./working-context.ts";
import { finalPayloadOverBudget, maxSummaryReserve, observeInputLimit, requireSummaryOutputCap, runSummaryPlan, SUMMARY_INPUT_TOO_LARGE, summaryPlan } from "./compaction-budget.ts";
import { CHECKPOINT_TYPE, compactionAnchor, compactionModelRoute as route, summaryCheckpoints } from "./compaction-checkpoint.ts";

type ModelRef = { provider: string; id: string };
type ManualCompaction = { error?: string; operationId?: string };
const manual = new Map<string, ManualCompaction>();

function describeFiles(entries: readonly SessionEntry[], endId: string) {
	const moved = extractFileOps(entries, endId);
	const prior = entries.findLast(e => e.type === "compaction");
	const old = (prior?.details ?? {}) as Record<string, unknown>;
	const strings = (x: unknown): string[] => Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : [];
	const legacy = (label: string) => (prior?.summary ?? "").split("\n\n文件操作记录（来自已发生的调用）：\n")[1]?.split("\n").flatMap(line => line.startsWith(label) ? [line.slice(label.length)] : []) ?? [];
	return {
		readFiles: [...new Set([...strings(old.readFiles), ...legacy("读取："), ...moved.readFiles])],
		writtenFiles: [...new Set([...strings(old.writtenFiles), ...legacy("写入："), ...moved.writtenFiles])],
		editedFiles: [...new Set([...strings(old.editedFiles), ...legacy("编辑："), ...moved.editedFiles])],
		modifiedFiles: strings(old.modifiedFiles),
	};
}
function fileAppendix(details: ReturnType<typeof describeFiles>) {
	const lines = Object.entries(details).flatMap(([kind, paths]) => paths.map(path => `${({ readFiles: "读取", writtenFiles: "写入", editedFiles: "编辑", modifiedFiles: "修改（旧记录）" })[kind]}：${path}`));
	return lines.length ? `\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n${lines.join("\n")}` : "";
}
export function explicitContextOverflow(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	const e = message.errorMessage ?? "";
	return message.stopReason === "error" && !/\b(?:401|403|429)\b|内容审计|content.filter|rate.limit|unauthorized/i.test(e)
		&& (/prompt too long\s*:?\s*\d+\s*>\s*\d+|codex.*input exceeds.*context/i.test(e) || isContextOverflow(message as AssistantMessage));
}

export type CompactionProgress = { completed: number; total: number; resumed: number; model: string; operationId?: string; status: "running" | "done" | "interrupted" };
type SummaryOptions = {
	selection?: () => AbortSignal;
	confirm?: (batches: number, targets: readonly ModelRef[], signal: AbortSignal, operationId?: string, resumed?: number) => Promise<boolean>;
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
			const plan = summaryPlan(model, history, p.previousSummary ?? "", event.customInstructions ?? "");
			const checkpoints = summaryCheckpoints(model, plan, manager.getBranch?.() ?? []);
			const validate = () => {
				signal.throwIfAborted();
				if (route(ctx.model) !== selectedRoute || ctx.sessionManager !== manager || manager.getSessionId() !== id ||
					compactionAnchor(manager.getBranch?.() ?? []) !== anchor || route(registry.find(model.provider, model.id)) !== registeredRoute || registry.getProvider?.(model.provider) !== provider)
					throw new Error("整理期间会话或模型线路已变化，请重新整理。");
			};
			const remainingBatches = plan.parts.length - checkpoints.resume.completed;
			const confirmed = remainingBatches <= 1 || await options.confirm?.(remainingBatches, [model], signal, slot?.operationId, checkpoints.resume.completed);
			validate();
			if (!confirmed) throw new Error("分段整理已取消，未发送。");
			progress = { total: plan.parts.length, completed: checkpoints.resume.completed, resumed: checkpoints.resume.completed,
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
						options.usage?.(model, response.usage);
					}
					validate();
				}, checkpoints.resume, (completed, summary) => {
					validate();
					pi.appendEntry(CHECKPOINT_TYPE, checkpoints.checkpoint(completed, summary));
					progress = { ...progress!, completed };
					notifyProgress(progress);
				});
			if (!result.summary) throw new Error("摘要渠道未完成整理；没有保存摘要。" + (result.error ? ` ${result.error.slice(0, 240)}` : ""));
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
