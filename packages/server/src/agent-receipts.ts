/** 跨助理委派生命周期。运行时按触发消息归属上报；结算、重启和巡检共享最终判定。 */
import { db, now, uid } from "./db.ts";
import { classifyDelegationError, DEFAULT_MAX_RETRIES, DEFAULT_STALL_MS, phaseFromOutcome, type DelegationPhase } from "./agent-delegation-fsm.ts";
import { afterCommit, canReachCaller, changed, checkedReceipt, clearDelivery, clearWait, DelegationConflict, delegationView,
	getAgentReceipt, liveConversation, loadActiveReceipts, overLimit, owner, patchReceipt, pending, receiptForMessage, receiptView, type AgentReceipt } from "./agent-runtime/delegation-store.ts";
import { busy, deliverReceipt, notice } from "./agent-runtime/delegation-delivery.ts";
import { blockedDelivery, hasPendingConversationWork, linkWork, pendingCard, result, type Waiting } from "./agent-runtime/delegation-evidence.ts";

export { getAgentReceipt, receiptForMessage, receiptView, delegationView, hasPendingConversationWork, type AgentReceipt };
export { deliverReceipt, receiptPrompt, redeliverReceipt, setReceiptDeliverer, setReceiptTargetBusyCheck } from "./agent-runtime/delegation-delivery.ts";

export function withReceipt<T extends { id: string }>(message: T) {
	const r = receiptForMessage(message.id);
	return r ? { ...message, receipt: receiptView(r), delegation: delegationView(r) } : message;
}

type Caller = { agentId: string; conversationId: string; correlationId?: string };
type Descriptor = { title?: string; doneCriteria?: string; supersedesDelegationId?: string };

export function replacements(caller: Caller, target: string, cid: string, explicit?: string) {
	if (explicit === undefined && !caller.correlationId?.trim()) return [];
	const rows = db.prepare(`SELECT * FROM agent_receipts WHERE caller_agent_id=? AND caller_conversation_id=?
		AND target_agent_id=? AND target_conversation_id=? AND status='fired' AND phase IN ('failed','interrupted')
		AND handled_at IS NULL AND superseded_by IS NULL AND (id=? OR correlation_id=?)`)
		.all(caller.agentId,caller.conversationId,target,cid,explicit ?? null,caller.correlationId?.trim() || null) as unknown as AgentReceipt[];
	if (explicit !== undefined && !rows.some(r => r.id === explicit)) throw new DelegationConflict("不能替代其他对话或已处理的委派");
	return rows;
}
export function registerAgentReceipt(caller: Caller, targetAgent: string, targetConv: string, message: string, meta: Descriptor = {}, id = uid("rcpt")) {
	const old = replacements(caller, targetAgent, targetConv, meta.supersedesDelegationId);
	const t = now();
	db.prepare(`INSERT INTO agent_receipts(id,caller_agent_id,caller_conversation_id,target_agent_id,target_conversation_id,source_message_id,
		correlation_id,status,phase,last_activity_at,task_title,done_criteria,max_retries,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,'pending','queued',?,?,?,?,?,?)`)
		.run(id,caller.agentId,caller.conversationId,targetAgent,targetConv,message,caller.correlationId?.trim() || null,t,meta.title ?? null,meta.doneCriteria ?? null,DEFAULT_MAX_RETRIES,t,t);
	const r = getAgentReceipt(id)!;
	linkWork(caller.conversationId,id);
	changed(r);
	for (const prev of old) patchReceipt(prev, { superseded_by: id });
	return r;
}

export function markReceiptStarted(id: string, expectedGen?: number) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "pending" || r.phase !== "queued" || (expectedGen !== undefined && expectedGen !== r.execution_gen)) return;
	const t = now();
	patchReceipt(r, { phase: "running", started_at: t, last_activity_at: t });
}

const touchedAt = new Map<string,number>();
export function resetDelegationTouchThrottle() { touchedAt.clear(); loadActiveReceipts(); }

/** 热路径只读活跃索引；排队中的别单不能解除本单的 5 秒节流或抢占本轮。 */
export function touchDelegationActivity(cid: string, at = now(), source?: string | null) {
	const r = owner(cid, source);
	if (!r || (r.phase === "queued" && source !== r.source_message_id) || (r.phase === "waiting_user" && r.waiting_kind)) return;
	if (r.phase === "running" && at - (touchedAt.get(r.id) ?? 0) < 5000) return;
	if (patchReceipt(r, { phase:"running", started_at:r.started_at ?? at, last_activity_at:at, stalled_notified_at:null, ...clearWait })) touchedAt.set(r.id, at);
}

const reasons = { approval:"等待用户审批", question:"等待用户回答问题", chat_project:"等待用户确认方案卡" };
function waitFor(r: AgentReceipt, reason: string, card?: Waiting) {
	if (r.phase === "queued") return;
	if (r.phase === "waiting_user" && r.waiting_reason === reason && r.waiting_card_message_id === (card?.card ?? null)) return;
	const next = patchReceipt(r, { phase:"waiting_user", waiting_reason: reason, last_activity_at:now(), stalled_notified_at:null,
		waiting_kind:card?.kind ?? null, waiting_ref_id:card?.ref ?? null, waiting_card_message_id:card?.card ?? null });
	if (next) notice(next, `（系统通知：委派仍在进行，暂未完工）\n委派编号：${r.id}（第 ${r.execution_gen} 轮）\n当前状态：等待用户（${reason}）\n请等待正式回执，不要宣布完成。`);
}
export function markDelegationWaitingUser(cid: string, reason: string) {
	const r = owner(cid);
	if (r) waitFor(r, reason);
}

/** 新卡写入或旧卡解决后，重新选取仍有效的首张卡。只处理该执行，拒绝旧代卡片。 */
export function syncDelegationCards(cid: string, ref?: string, action?: "dismiss" | "stop" | "expired") {
	for (const r of pending(cid)) {
		if (!r.started_at) continue;
		const matched = ref && (r.waiting_ref_id === ref || (action === "expired" && !r.waiting_ref_id &&
			r.phase === "waiting_user" && db.prepare(`SELECT 1 FROM messages WHERE role='card' AND conversation_id=?
			AND json_extract(meta,'$.requestId')=? AND rowid>(SELECT rowid FROM messages WHERE id=?)`)
				.get(cid,ref,r.source_message_id)));
		const card = pendingCard(r);
		if (card) {
			waitFor(r,reasons[card.kind],card);
			continue;
		}
		if (matched && action) {
			const dismiss = action === "dismiss";
			fireAgentReceipt(r.id, dismiss ? "cancelled" : "interrupted", dismiss ? "用户未采用方案" : action === "expired" ? "服务重启，原请求已过期" : "用户已停止项目", undefined,r.execution_gen);
		} else if (r.phase === "waiting_user" && matched) {
			patchReceipt(r, { phase:"running", ...clearWait, last_activity_at:now() });
		}
	}
}
export function projectOwner(cid: string, cardId: string | null) {
	if (!cardId) return;
	const mid = db.prepare("SELECT json_extract(meta,'$.turnSource') mid FROM messages WHERE id=? AND conversation_id=?").get(cardId,cid)?.mid;
	const r = owner(cid,mid ? String(mid) : undefined);
	if (!r?.started_at) return;
	if (db.prepare(`SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?)
		AND (json_extract(meta,'$.turnSource') IS NULL OR json_extract(meta,'$.turnSource')=?)`).get(cardId,cid,r.source_message_id,r.source_message_id)) return r;
}

export function fireAgentReceipt(id: string, outcome?: string, error?: string, phase?: DelegationPhase, expectedGen?: number) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "pending" || (expectedGen !== undefined && r.execution_gen !== expectedGen)) return false;
	if (outcome !== undefined && !["done","error","aborted","interrupted","stopped","cancelled"].includes(outcome)) return false;
	const evidence = result(r);
	const final = outcome ?? (evidence.interrupted ? "interrupted" : evidence.done ? "done" : "error");
	const next = phaseFromOutcome(final);
	if (phase !== undefined && phase !== next) return false;
	const message = error ?? (next === "failed" ? evidence.error ?? (r.started_at ? "目标执行结束，未取得有效结果" : "目标消息未能开始执行") : undefined);
	const changedRow = patchReceipt(r, {
		status:"fired", phase:next, outcome:final, summary:evidence.summary, error:message?.slice(0,500) ?? null,
		failure_class:next === "failed" ? classifyDelegationError(message).failureClass : next === "interrupted" ? "tool_or_runtime" : null,
		terminal_message_id:evidence.terminalId, ...clearWait, ...clearDelivery, delivery_status:"pending", next_delivery_at:now(),
	});
	if (!changedRow) return false;
	touchedAt.delete(id);
	afterCommit(() => void deliverReceipt(id,r.execution_gen));
	return true;
}

/** 只接受执行完成信号或已确认空闲的巡检；明确错误先于所有背景依赖。 */
function reconcile(r: AgentReceipt, restart = false) {
	const evidence = result(r);
	const finish = (outcome: string, error?: string) => fireAgentReceipt(r.id,outcome,error,undefined,r.execution_gen);
	if (evidence.interrupted && !restart) return finish("interrupted","执行已中断");
	if (evidence.error && !evidence.recovering) return finish("error",evidence.error);
	if (evidence.recovering) {
		if (restart) return finish("interrupted","重启前的重试或上下文恢复未完成");
		return;
	}
	const card = pendingCard(r);
	if (card && r.started_at) return waitFor(r,reasons[card.kind],card);
	if (r.phase === "waiting_user") {
		if (!r.waiting_kind) return; // 旧库无关联标识，不能自动替用户做决定
		return finish("interrupted","等待的卡片已经失效，请核验后继续");
	}
	if (hasPendingConversationWork(r.target_conversation_id,r)) return;
	if (blockedDelivery(r)) return finish("interrupted","下游委派通知未送达，请核验下游结果");
	if (evidence.done && (r.started_at || (!restart && !db.prepare("SELECT 1 FROM messages WHERE id=? AND json_extract(meta,'$.delegated')=1").get(r.source_message_id)))) return finish("done");
	if (restart) return finish("interrupted","服务重启，目标对话未恢复执行");
	return finish("error", r.started_at ? "目标执行结束，未取得有效结果" : "目标消息未能开始执行");
}

/** 依赖已解除时复核此前挂起的结果，不把触发复核的另一轮用户输入当成执行依据。 */
export function reconcileReleasedWork(cid:string, consumed:ReadonlySet<string>) {
	for (const r of pending(cid)) {
		if (r.phase !== "running" || consumed.has(r.source_message_id)) continue;
		const evidence = result(r);
		if (evidence.done && !evidence.recovering && !hasPendingConversationWork(cid,r)) reconcile(r);
	}
}

export function onReceiptTargetSettled(agent: string, cid: string, aborted: boolean, source?: string | null) {
	const r = owner(cid,source);
	if (!r || r.target_agent_id !== agent) return;
	if (aborted) fireAgentReceipt(r.id,"aborted","执行已停止",undefined,r.execution_gen);
	else reconcile(r);
}
export function onReceiptTargetError(agent: string, cid: string, error: unknown, source?: string | null) {
	const r = owner(cid,source);
	if (r?.target_agent_id === agent) fireAgentReceipt(r.id,"error",error instanceof Error ? error.message : String(error),"failed",r.execution_gen);
}

export function observeReceiptSend(id: string | undefined, send: Promise<string>, expectedGen?: number) {
	const gen = expectedGen ?? (id ? getAgentReceipt(id)?.execution_gen : undefined);
	void send.then(state => {
		if (!id || gen === undefined) return;
		// started 仅代表 SDK 已受理，真正进入上下文由 user_start 确认，steered 仍可撤回。
		if (state !== "started" && state !== "steered") fireAgentReceipt(id,state === "stopped" ? "stopped" : "error",undefined,undefined,gen);
	}, e => {
		if (id && gen !== undefined) fireAgentReceipt(id,"error",String(e),"failed",gen);
	});
}

export function cancelAgentReceipt(id: string, reason = "已取消", expectedGen?: number) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "pending" || (expectedGen !== undefined && expectedGen !== r.execution_gen)) return false;
	const next = patchReceipt(r,{ status:"cancelled", outcome:"cancelled",phase:"cancelled",error:reason,
		terminal_message_id:result(r).terminalId, ...clearWait });
	if (next) touchedAt.delete(id);
	return !!next;
}
export function cancelReceiptForMessage(mid: string, reason: string) {
	const r = receiptForMessage(mid);
	if (r) cancelAgentReceipt(r.id,reason,r.execution_gen);
}
export function disposeAgentReceipts(agentId?: string, cid?: string) {
	const where = cid ? "caller_conversation_id=? OR target_conversation_id=?" : "caller_agent_id=? OR target_agent_id=?";
	const rows = db.prepare("SELECT * FROM agent_receipts WHERE "+where).all(cid ?? agentId!,cid ?? agentId!) as unknown as AgentReceipt[];
	for (const r of rows) {
		if (cid ? r.caller_conversation_id === cid : r.caller_agent_id === agentId) {
			if (r.status === "pending") cancelAgentReceipt(r.id,"调用方已删除",r.execution_gen);
			const latest = getAgentReceipt(r.id)!;
			if (!latest.delivery_status || latest.delivery_status === "pending") patchReceipt(latest,{delivery_status:"failed",last_delivery_error:"调用方已删除",next_delivery_at:null});
		} else fireAgentReceipt(r.id,"cancelled","目标助理或对话已删除",undefined,r.execution_gen);
	}
}

const allPending = () => db.prepare("SELECT * FROM agent_receipts WHERE status='pending'").all() as unknown as AgentReceipt[];
export async function tickAgentReceipts(at = now()) {
	for (const r of allPending()) {
		const cid = r.target_conversation_id;
		if (r.phase === "waiting_user") {
			if (r.waiting_kind && !pendingCard(r) && !busy(r.target_agent_id,cid)) reconcile(r);
			continue;
		}
		if (busy(r.target_agent_id,cid)) {
			if (r.phase === "queued" && at - (r.last_activity_at ?? r.created_at) > 60000) {
				const msg = db.prepare("SELECT json_extract(meta,'$.delivery') delivery FROM messages WHERE id=?").get(r.source_message_id);
				if (msg?.delivery !== "queued") fireAgentReceipt(r.id,"error","目标消息启动超时",undefined,r.execution_gen);
				continue;
			}
			if (r.phase !== "running" || at - (r.last_activity_at ?? r.started_at ?? r.created_at) < DEFAULT_STALL_MS) continue;
			if (hasPendingConversationWork(cid,r,true)) continue;
			const next = patchReceipt(r,{phase:"stalled",stalled_notified_at:at});
			if (next) notice(next,`（系统通知：委派疑似卡住，尚未完工）\n委派编号：${r.id}（第 ${r.execution_gen} 轮）\n已超过 ${Math.round(DEFAULT_STALL_MS/60000)} 分钟没有活动，请先核验现场。`);
			continue;
		}
		if (at - (r.started_at ?? r.last_activity_at ?? r.created_at) > (r.started_at ? 5000 : 60000)) reconcile(r);
	}
	const due = db.prepare("SELECT id,execution_gen FROM agent_receipts WHERE status='fired' AND delivery_status='pending' AND next_delivery_at<=?").all(at);
	await Promise.all(due.map(r => deliverReceipt(String(r.id),Number(r.execution_gen))));
}

export type RestoreTarget = (r: AgentReceipt) => Promise<string> | undefined;
export async function resumeAgentReceipts(restore?: RestoreTarget, waitForDelivery = true) {
	loadActiveReceipts();
	const unsent = db.prepare("SELECT id,execution_gen FROM agent_receipts WHERE status='fired' AND delivery_status='pending'").all();
	for (const saved of allPending()) {
		const r = getAgentReceipt(saved.id);
		if (r?.status !== "pending" || r.execution_gen !== saved.execution_gen || busy(r.target_agent_id,r.target_conversation_id)) continue;
		const proof = result(r);
		if (restore && r.started_at && r.phase !== "waiting_user" && !proof.done && !proof.error && !proof.recovering && !pendingCard(r) &&
			!db.prepare(`SELECT 1 FROM messages WHERE conversation_id=? AND role='user' AND task_id IS NULL AND subagent_id IS NULL
				AND rowid>(SELECT rowid FROM messages WHERE id=?) AND COALESCE(json_extract(meta,'$.delegationId'),'')<>? LIMIT 1`)
				.get(r.target_conversation_id,r.source_message_id,r.id) &&
			!hasPendingConversationWork(r.target_conversation_id,r) && liveConversation(r.target_agent_id,r.target_conversation_id)) {
			try {
				const recovery = restore(r);
				if (recovery) {
					const state = await recovery;
					if (state === "started" || state === "steered") continue;
					fireAgentReceipt(r.id,"interrupted","原任务没有恢复执行",undefined,r.execution_gen);
					continue;
				}
			} catch (err) {
				fireAgentReceipt(r.id,"error",String(err),undefined,r.execution_gen);
				continue;
			}
		}
		reconcile(r,true);
	}
	const deliveries = Promise.all(unsent.map(r=>deliverReceipt(String(r.id),Number(r.execution_gen))));
	if (waitForDelivery) await deliveries;
	else void deliveries.catch(console.error);
}
let timer: NodeJS.Timeout | undefined;
export async function startReceiptScheduler(restore?: RestoreTarget) {
	if (timer) return;
	// 启动时恢复执行优先；历史补投可能正等忙碌的调用方消费，不能卡住其余调度器。
	await resumeAgentReceipts(restore,false);
	timer = setInterval(() => void tickAgentReceipts().catch(console.error),20000);
	timer.unref();
}

export function assertCanReopenDelegation(r: AgentReceipt, mode: "resume" | "rework") {
	if (mode === "resume") {
		if (!["failed","interrupted","stalled"].includes(r.phase))
			throw new DelegationConflict(`当前状态（${r.phase}）不能续跑；只能续跑失败、中断或卡住的委派`,r.phase === "cancelled" ? 400 : 409);
		if (r.retry_count >= r.max_retries) throw new DelegationConflict(`续跑次数已达上限（${r.max_retries} 次），请纠正问题后重新派单`);
		if (r.phase === "stalled" && busy(r.target_agent_id,r.target_conversation_id)) throw new DelegationConflict("原执行尚未停止，请先查看现场或补充要求");
	} else if (r.phase !== "completed") throw new DelegationConflict("当前状态不能返工；只有已完成的委派可以返工");
	if (r.superseded_by || r.handled_at !== null) throw new DelegationConflict("该委派已处理或已被替代");
	if (!liveConversation(r.target_agent_id,r.target_conversation_id) || !liveConversation(r.caller_agent_id,r.caller_conversation_id))
		throw new DelegationConflict("委派关联的助理或对话已不可用");
	if (canReachCaller(r.caller_conversation_id,r.target_conversation_id)) throw new DelegationConflict("续跑将造成循环等待");
	if (overLimit(r.caller_conversation_id,r.target_conversation_id,r.id)) throw new DelegationConflict("待处理委派数量已达上限");
}
export function reopenDelegation(id: string, mode: "resume" | "rework", sourceMessageId: string, note?: string, expectedVersion?: number) {
	const r = checkedReceipt(id,expectedVersion);
	assertCanReopenDelegation(r,mode);
	const source = db.prepare("SELECT 1 FROM messages WHERE id=? AND agent_id=? AND conversation_id=? AND role='user'").get(sourceMessageId,r.target_agent_id,r.target_conversation_id);
	if (!source || receiptForMessage(sourceMessageId)) throw new DelegationConflict("触发消息不可用");
	const next = patchReceipt(r,{
		status:"pending", phase:"queued", execution_gen:r.execution_gen+1, source_message_id:sourceMessageId,
		started_at:null, last_activity_at:now(), outcome:null, summary:null, error:null, failure_class:null,
		retry_count:r.retry_count + (mode === "resume" ? 1 : 0), handled_at:null, terminal_message_id:null,
		stalled_notified_at:null,...clearDelivery,...clearWait,
	});
	if (!next) throw new DelegationConflict();
	touchedAt.delete(id);
	return { ...next, note };
}
