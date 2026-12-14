import { modelErrorMessage } from "./models-registry.ts";
import { contextRejectionOf } from "./context-rejection.ts";
import { estimateContextTokens } from "./budget-meter.ts";
/** 编程工具拥有上下文；Pi 只在明确溢出时整理一次，并继续已有输入。 */
import { calculateContextTokens, convertToLlm, type AgentSession, type ExtensionFactory, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { channelCapabilities } from "./channel-capabilities.ts";
import { compactSession, CompactionCardError, explicitContextOverflow } from "./compaction-fallback.ts";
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

type Run = { cancelled: boolean; recovering?: boolean; settled?: Extract<AgentEvent, { type: "settled" }> };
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
export function cancelContextRecovery(s: AgentSession) {
	const run = runs.get(s);
	if (run) run.cancelled = true;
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
