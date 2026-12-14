import { modelErrorMessage } from "./models-registry.ts";
import { contextRejectionOf } from "./context-rejection.ts";
import { estimateContextTokens } from "./budget-meter.ts";
/** 编程工具拥有上下文；Pi 只在明确溢出时整理一次，并继续已有输入。 */
import { calculateContextTokens, convertToLlm, type AgentSession, type ExtensionFactory, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { channelCapabilities } from "./channel-capabilities.ts";
import { compactSession, pendingCompaction, CompactionCardError, explicitContextOverflow } from "./compaction-fallback.ts";
import { subscribeSession, type AgentEvent } from "./session-events.ts";

type ContextModel = { provider: string; id: string; api?: string; contextWindow?: number };
/** native 注册允许宿主提供动态 provider；只认注册入口的精确协议，不按名字猜。 */
export const cliOwnsContext = (m: ContextModel | undefined): boolean => channelCapabilities(m).ownsContext;
export function syncContextOwnership(s: Pick<AgentSession, "model" | "settingsManager">) {
	s.settingsManager.setCompactionEnabled(!cliOwnsContext(s.model));
}
export const contextOwnershipExtension = (settingsManager: SettingsManager): ExtensionFactory => (pi) => {
	pi.on("model_select", (event) => { settingsManager.setCompactionEnabled(!cliOwnsContext(event.model)); });
};

import { admitTurn, turnOverBudget, type AdmissionInput } from "./preflight-admission.ts";

type WaitingInput = { text?: string; resume: () => void; reject: (e: Error) => void; recall?: () => void };
type Run = { started?: boolean; waiting?: Set<WaitingInput>; cancelled: boolean; recovering?: boolean; settled?: Extract<AgentEvent, { type: "settled" }> };
const runs = new WeakMap<AgentSession, Run>();
/** 包括 SDK 尚未进入 isStreaming 的异步 preflight / 准入 / 恢复窗口。 */
export function hasActiveContextRun(s: AgentSession): boolean { return runs.has(s); }
const listeners = new WeakMap<AgentSession, Set<(event: AgentEvent) => void>>();
const emit = (s: AgentSession, event: AgentEvent) => { for (const fn of listeners.get(s) ?? []) fn(event); };
export const cliRecoveryGeneration = (s: AgentSession) => {
	const run = runs.get(s);
	return run?.recovering ? run : undefined;
};
/** 拦住恢复过程中的中间 settled，避免运行时提前释放会话 / 宣布任务完成。 */
export function subscribeContextSession(s: AgentSession, fn: (event: AgentEvent) => void): () => void {
	let callbacks = listeners.get(s);
	if (!callbacks) listeners.set(s, callbacks = new Set());
	callbacks.add(fn);
	const off = subscribeSession(s, (event) => {
		const run = runs.get(s);
		if (run && event.type === "settled") run.settled = event;
		else fn(event);
	});
	return () => { off(); callbacks.delete(fn); };
}
// SDK 在异步预检、整理恢复和 settled 回调之间可能既不 streaming 也未释放本轮。
// 这些窗口直接入 SDK 队列会无人消费。等公开消息开始事件或本轮真正释放，再同步重判。
const lifetimes = new WeakMap<AgentSession, AbortController>();
const stopped = () => new DOMException("会话已停止", "AbortError");
export function sessionStopSignal(s: AgentSession) {
	let controller = lifetimes.get(s);
	if (!controller) lifetimes.set(s, controller = new AbortController());
	return controller.signal;
}
function releaseInputs(run: Run, error?: Error) {
	const waiting = run.waiting;
	run.waiting = undefined;
	for (const input of waiting ?? []) {
		if (error) input.reject(error);
		else input.resume();
	}
}

export function whenSessionReady<T>(s: AgentSession, send: () => Promise<T>, steer?: { text: string; recalled: T }): Promise<T> {
	const run = runs.get(s);
	if (run?.cancelled || lifetimes.get(s)?.signal.aborted) return Promise.reject(stopped());
	if (run && (!run.started || !s.isStreaming)) {
		const waiting = run.waiting ??= new Set();
		return new Promise<T>((resolve, reject) => {
			const input: WaitingInput = {
				text: steer?.text, reject,
				resume: () => resolve(whenSessionReady(s, send, steer)),
				recall: steer && (() => { waiting.delete(input); resolve(steer.recalled); }),
			};
			waiting.add(input);
		});
	}
	const pending = !run && pendingCompaction(s);
	if (pending) {
		// SDK 可能仍在等待上一轮退出，还没有建立可取消的整理控制器。
		const signal = sessionStopSignal(s);
		return new Promise<void>((resolve, reject) => {
			const cancel = () => reject(signal.reason);
			signal.addEventListener("abort", cancel, { once: true });
			void pending.then(() => resolve(), reject).finally(() => signal.removeEventListener("abort", cancel));
		}).then(() => { signal.throwIfAborted(); return whenSessionReady(s, send, steer); });
	}
	return send();
}

/** 尚未交给 SDK 的用户输入也必须能精确撤回；通知不占用户的 FIFO 序号。 */
export function recallWaitingInput(s: AgentSession, text: string, position?: { index: number; count: number }) {
	const users = [...runs.get(s)?.waiting ?? []].filter(input => input.recall);
	if (!users.length) return undefined;
	const input = position ? users.length === position.count && users[position.index] : users.find(x => x.text === text);
	if (!input || input.text !== text) return false;
	input.recall!();
	return true;
}

export function cancelContextRecovery(s: AgentSession, dispose = false) {
	const run = runs.get(s);
	if (run) {
		run.cancelled = true;
		releaseInputs(run, stopped());
	}
	if (dispose) sessionStopSignal(s);
	const lifetime = lifetimes.get(s);
	if (!lifetime || lifetime.signal.aborted) return;
	if (!dispose) lifetimes.delete(s);
	lifetime.abort(stopped());
}

/** 忙时使用 SDK 公开队列，空闲才新开轮。准入未通过不能把空返回当成投递成功。 */
export async function sendContextMessage(s: AgentSession, customType: string, text: string, deliverAs: "followUp" | "steer") {
	const message = { customType, content: text, display: false };
	if (s.isStreaming) return s.sendCustomMessage(message, { triggerTurn: true, deliverAs });
	let submitted = false;
	await runWithContextRecovery(s, () => {
		submitted = true;
		return s.sendCustomMessage(message, { triggerTurn: true });
	}, { text, customType });
	if (!submitted) throw new Error("会话未通过发送前检查，消息未送达");
}

/** 当前模型最后一次有效工具回报；没有回报就未知，绝不估算 Pi 历史或借用别的模型。 */
export function reportedContextTokens(s: Pick<AgentSession, "model" | "messages">): number | null {
	for (let i = s.messages.length - 1; i >= 0; i--) {
		const m = s.messages[i];
		if (m.role !== "assistant" || m.provider !== s.model?.provider || m.model !== s.model?.id || m.stopReason === "error" || m.stopReason === "aborted") continue;
		const tokens = calculateContextTokens(m.usage);
		if (Number.isFinite(tokens) && tokens > 0 && (!s.model?.contextWindow || tokens <= s.model.contextWindow)) return tokens;
	}
	return null;
}

/** submit 只调用一次：恢复用公开隐藏消息启动新轮，不重放用户文字 / 附件 / 技能。 */
export async function runWithContextRecovery(s: AgentSession, submit: () => Promise<void>, input?: AdmissionInput, once = false): Promise<void> {
	syncContextOwnership(s);
	// 插话归已有轮次所有；不能为排队消息再开启恢复循环。
	if (s.isStreaming || runs.has(s)) return submit();
	const run: Run = { cancelled: false };
	runs.set(s, run); // 必须在任何 await 前占位，promptSession 返回时宿主已可观察到忙状态。
	const model = s.model;
	let recoveryEntry: string | undefined;
	let lastAssistantEntry: string | undefined;
	let outcome: "recovered" | "handed_off" = "handed_off";
	const startRecovery = (entryId: string) => {
		if (recoveryEntry) return;
		recoveryEntry = entryId;
		emit(s, { type: "context_recovery", entryId, recovering: true });
		s.sessionManager.appendContextEdit(entryId, null);
	};
	const offEntry = subscribeSession(s, event => {
		if (event.type === "settled") run.started = false;
		if (!run.started && s.isStreaming && (event.type === "user_start" || event.type === "custom_start" || event.type === "assistant_start")) {
			run.started = true;
			if (run.waiting) releaseInputs(run);
		}
		if (event.type === "entry_id" && event.role === "assistant") lastAssistantEntry = event.entryId;
		// SDK 自行接管 overflow 时也使用同一状态契约，不等 submit 返回后再标记。
		if (event.type === "compaction_start" && event.reason === "overflow" && lastAssistantEntry) {
			const entry = s.sessionManager.getBranch().find(e => e.id === lastAssistantEntry);
			if (entry?.type === "message" && entry.message.role === "assistant" && explicitContextOverflow(entry.message) &&
				!entry.message.content.some(b => b.type === "toolCall" || ((b.type === "text" || b.type === "thinking") && (b.type === "text" ? b.text : b.thinking).trim()))) startRecovery(entry.id);
		}
		if (event.type === "compaction_end" && recoveryEntry) outcome = event.ok && !event.aborted ? "recovered" : "handed_off";
	});
	let admitted = false;
	let rejection: string | undefined;
	try {
		const admission = !input || admitTurn(s, input, () => run.cancelled);
		admitted = typeof admission === "boolean" ? admission : await admission;
		if (!admitted) return;
		await submit();
		const last = s.messages.at(-1);
		if (!cliOwnsContext(model) || once || run.cancelled || run.settled?.aborted || !s.model || !channelCapabilities(s.model).supportsSummary || s.model !== model || last?.role !== "assistant" || last.provider !== model?.provider || last.model !== model.id || last.stopReason !== "error" || !(contextRejectionOf(last)?.recoverable ?? explicitContextOverflow(last))) return;
		// 明确溢出的请求没有正文或工具调用才可安全重试。已发生的步骤保留，不重放。
		if (last.content.some((b) => b.type === "toolCall" || (b.type === "text" && b.text.trim()) || (b.type === "thinking" && b.thinking.trim()))) return;
		const failed = s.sessionManager.getBranch().findLast(e => e.type === "message" && (e.message === last ||
			(e.id === lastAssistantEntry && e.message.role === "assistant" && e.message.provider === last.provider && e.message.model === last.model && e.message.stopReason === "error")));
		if (failed) {
			startRecovery(failed.id);
			s.refreshContext();
		}
		try { await compactSession(s, undefined, undefined, { trigger: "overflow" }); }
		catch (error) { if (error instanceof CompactionCardError) return; throw error; }
		if (run.cancelled || s.model !== model) return;
		run.recovering = true;
		outcome = "handed_off";
		const content = "（系统通知）上下文已整理。请继续完成上文尚未回答的用户请求；已完成的步骤不要重做，状态不明的操作先核实。";
		if (turnOverBudget(s, { text: content, customType: "cli-context-recovery" })) throw new Error("历史已整理，恢复请求仍超出当前渠道容量，尚未发送。");
		await s.sendCustomMessage({
			customType: "cli-context-recovery", content,
			display: false,
		}, { triggerTurn: true });
		const final = s.messages.at(-1);
		if (!run.cancelled && s.model === model && final?.role === "assistant" && final.stopReason !== "error" && final.stopReason !== "aborted") outcome = "recovered";
	} catch (error) {
		rejection = modelErrorMessage(error);
		throw error;
	} finally {
		offEntry();
		runs.delete(s); // 最终 settled 的监听器必须已经能读到空闲状态。
		if (recoveryEntry) {
			s.refreshContext();
			emit(s, { type: "context_recovery", entryId: recoveryEntry, recovering: false, outcome: run.cancelled || s.model !== model ? "handed_off" : outcome });
		}
		// 预检抛错时尚未提交，调用方先落库再结算；已经提交过的轮次必须转交 SDK 的结束事件。
		// 整理阶段随后抛错时附带失败事实，不允许先把前面的部分回复结算成成功。
		if (admitted ? run.settled : !rejection || run.cancelled) {
			const aborted = run.cancelled || !!run.settled?.aborted;
			emit(s, { type: "settled", aborted, ...(rejection && !aborted ? { error: rejection } : {}) });
		}
		if (run.waiting) {
			const failed = !admitted || rejection || run.cancelled || run.settled?.aborted;
			releaseInputs(run, failed ? new Error(rejection || "上一轮未启动或已停止，消息未送达") : undefined);
		}
	}
}

export function contextUsage(s: AgentSession): { tokens: number | null; contextWindow: number | null } {
	if (cliOwnsContext(s.model)) return { tokens: reportedContextTokens(s), contextWindow: s.model?.contextWindow ?? null };
	const projection = s.sessionManager.buildSessionProjection();
	const branch = s.sessionManager.getBranch();
	const boundary = branch.findLastIndex(e => e.type === "model_change" || e.type === "compaction" || e.type === "context_edit");
	const latest = projection.entries.findLast(e => e.messages.some(m => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" && calculateContextTokens(m.usage) > 0));
	const matches = latest?.messages.some(m => m.role === "assistant" && m.provider === s.model?.provider && m.model === s.model?.id);
	const fresh = matches && branch.findIndex(e => e.id === latest?.sourceEntry.id) > boundary;
	const tokens = fresh ? s.getContextUsage()?.tokens ?? null : !projection.messages.some(m => m.role !== "system") ? 0
		: estimateContextTokens({ messages: convertToLlm(projection.messages), systemPrompt: s.systemPrompt || undefined,
			tools: s.state?.tools?.length ? s.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) : undefined }, s.model);
	return { tokens, contextWindow: s.model?.contextWindow ?? null };
}

/** 输入框圆环与模型详情共用；累计账本继续由 Pi 统计。 */
export function sessionStats(s: AgentSession) {
	const ctx = contextUsage(s);
	const st = s.getSessionStats();
	return {
		...ctx,
		percent: ctx.tokens != null && ctx.contextWindow ? Math.min(100, Math.round((ctx.tokens / ctx.contextWindow) * 1000) / 10) : null,
		model: s.model ? { provider: s.model.provider, id: s.model.id, name: s.model.name } : null,
		session: st ? { tokens: st.tokens, cost: st.cost, userMessages: st.userMessages, assistantMessages: st.assistantMessages, toolCalls: st.toolCalls } : null,
	};
}
