/** 所有发起、续跑、补关联共用同一组写入边界。异步模型调用只在提交之后发生。 */
import { bus } from "../bus.ts";
import { db, now, uid } from "../db.ts";
import { getMessage, insertMessage, updateMessage, type Message } from "../messages.ts";
import { isStopCommand } from "../interject.ts";
import { replacements, assertCanReopenDelegation, cancelAgentReceipt, getAgentReceipt, markReceiptStarted, observeReceiptSend,
	onReceiptTargetSettled, syncDelegationCards, receiptForMessage, registerAgentReceipt, reopenDelegation, type AgentReceipt } from "../agent-receipts.ts";
import { afterCommit, checkedReceipt, DelegationConflict, liveConversation, patchReceipt, pending, receiptTransaction } from "./delegation-store.ts";
import { result } from "./delegation-evidence.ts";
import { runtime, runtimes } from "./agent-runtime.ts";

type Input = Parameters<typeof insertMessage>[0] & {conversationId: string};
type LinkedMessage = { msg: Message; receipt: AgentReceipt };
const publish = (message: Message) => afterCommit(() => bus.emit({type:"message.created",message}));
const delegated = (input: Input, id: string, gen: number) => insertMessage({
	...input, meta:{...input.meta, delegated:true, delegationId:id, executionGen:gen},
},publish);

export function createDispatch(input: Input, caller: Parameters<typeof registerAgentReceipt>[0], options?: Parameters<typeof registerAgentReceipt>[4]): LinkedMessage {
	return receiptTransaction(() => {
		if (!liveConversation(input.agentId,input.conversationId)) throw new DelegationConflict("目标对话不可用",400);
		if (options?.supersedesDelegationId !== undefined) replacements(caller,input.agentId,input.conversationId,options.supersedesDelegationId);
		const id = uid("rcpt");
		const msg = delegated(input,id,1);
		const receipt = registerAgentReceipt(caller,input.agentId,input.conversationId,msg.id,options,id);
		return {msg,receipt};
	});
}

export function resumeDispatch(id: string, mode: "resume" | "rework", input: Input, version?: number): LinkedMessage {
	return receiptTransaction(() => {
		const r = checkedReceipt(id,version);
		if (r.target_agent_id !== input.agentId || r.target_conversation_id !== input.conversationId)
			throw new DelegationConflict("委派不属于当前目标对话");
		if (input.clientId && db.prepare("SELECT 1 FROM messages WHERE conversation_id=? AND client_id=?").get(input.conversationId,input.clientId))
			throw new DelegationConflict("这条消息已经发出");
		assertCanReopenDelegation(r,mode);
		const msg = delegated(input,id,r.execution_gen+1);
		const receipt = reopenDelegation(id,mode,msg.id,undefined,r.state_version);
		return {msg,receipt};
	});
}

export function sendDispatch({msg,receipt:r}: LinkedMessage) {
	const rt = runtime(r.target_agent_id,r.target_conversation_id);
	observeReceiptSend(r.id,rt.send(msg.content,[],{messageId:msg.id,receiptSource:msg.id,delegated:true}),r.execution_gen);
}

type Send = ReturnType<typeof runtime>["send"];
type Options = NonNullable<Parameters<Send>[2]>;
const preparing = new Map<string,{ send:ReturnType<Send>; options:Options }>();

/** 从发出到会话/附件准备完毕之间也允许联动。复用原 send，不重放输入。 */
export function sendUserInput(rt: ReturnType<typeof runtime>, text:string, files:Parameters<Send>[1],
	options:Options & {messageId:string}, receipt?:AgentReceipt) {
	const send = rt.send(text,files,options);
	if (receipt) return observeReceiptSend(receipt.id,send,receipt.execution_gen);
	const mid = options.messageId;
	preparing.set(mid,{send,options});
	const release = () => { preparing.delete(mid); };
	void send.then(release,release);
}

/** 已经发出的真实用户消息只能补关联，不能再次发送。用 rowid 消除同毫秒歧义。 */
export function attachMessage(id: string, mid: string, version?: number) {
	const linked = receiptTransaction(() => {
		const r = checkedReceipt(id,version);
		const cid = r.target_conversation_id;
		if (r.phase !== "failed" && r.phase !== "interrupted") throw new DelegationConflict();
		assertCanReopenDelegation(r,"resume");
		const m = getMessage(mid);
		const recent = now() - 24*60*60_000;
		if (!m || m.agent_id !== r.target_agent_id || m.conversation_id !== cid || m.role !== "user" ||
			m.room_id || m.task_id || m.subagent_id || m.meta.delegated || m.meta.delegationId || typeof m.meta.from !== "string" ||
			m.created_at < recent || isStopCommand(m.content) || m.meta.recalled || ["stop","stopped","failed"].includes(String(m.meta.delivery)) ||
			receiptForMessage(mid) || pending(cid).length)
			throw new DelegationConflict("只能关联同一对话内近期、未关联的真实用户消息");
		const candidates = db.prepare(`SELECT id FROM agent_receipts WHERE target_conversation_id=? AND status='fired'
			AND phase IN ('failed','interrupted') AND handled_at IS NULL AND superseded_by IS NULL AND updated_at>=?`).all(cid,recent);
		if (candidates.length !== 1 || candidates[0].id !== id) throw new DelegationConflict("没有唯一可关联的异常委派");
		const row = db.prepare(`SELECT m.id FROM messages m WHERE m.conversation_id=? AND m.role='user'
			AND m.task_id IS NULL AND m.subagent_id IS NULL AND m.rowid>(SELECT rowid FROM messages WHERE id=?) ORDER BY m.rowid LIMIT 2`)
			.all(cid,r.terminal_message_id ?? r.source_message_id);
		if (row.length !== 1 || row[0].id !== mid) throw new DelegationConflict("这次执行已经有其他输入，不能安全关联");
		const rt = runtimes.get(cid);
		const inFlight = preparing.get(mid);
		const executing = rt?.ownsInput(mid);
		const queued = !executing && (!!inFlight || rt?.queuedInput(mid));
		const proof = result({...r,status:"pending",source_message_id:mid,terminal_message_id:null});
		if (!queued && !executing && (rt?.busy || (!proof.done && !proof.error && !proof.interrupted)
			|| getMessage(proof.terminalId)?.meta.turnSource !== mid))
			throw new DelegationConflict("无法确认这条消息的执行结果");
		const reopened = reopenDelegation(id,"resume",mid,undefined,r.state_version);
		const marked = updateMessage(mid,{meta:{delegationId:id,executionGen:reopened.execution_gen}},false);
		if (marked) afterCommit(()=>bus.emit({type:"message.updated",message:marked}));
		return {reopened,queued,executing,inFlight};
	});
	const {reopened:r,queued,executing,inFlight} = linked;
	if (inFlight) {
		inFlight.options.receiptSource = mid;
		inFlight.options.delegated = true;
		observeReceiptSend(id,inFlight.send,r.execution_gen);
	}
	if (!queued) {
		markReceiptStarted(id,r.execution_gen);
		syncDelegationCards(r.target_conversation_id);
	}
	if (!queued && !executing) onReceiptTargetSettled(r.target_agent_id,r.target_conversation_id,false,mid);
	return getAgentReceipt(id)!;
}

export function handleReceipt(id: string, handled: boolean, version?: number) {
	const r = checkedReceipt(id,version);
	if (r.status === "pending") throw new DelegationConflict("不能将进行中的委派标记为已处理");
	if (handled === (r.handled_at !== null)) return r;
	const next = patchReceipt(r,{handled_at:handled ? now() : null});
	if (!next) throw new DelegationConflict();
	return next;
}

export async function cancelDispatch(r: AgentReceipt, reason: string, stop = true) {
	const cid = r.target_conversation_id, mid = r.source_message_id;
	const rt = runtimes.get(cid);
	const owned = rt?.ownsInput(mid);
	const ok = cancelAgentReceipt(r.id,reason,r.execution_gen);
	if (!ok || !stop || !rt) return {ok,stopped:false};
	try {
		if (r.phase === "queued" || !owned) {
			const recalled = rt.recallSteering(mid);
			if (recalled) updateMessage(mid,{meta:{delivery:"stopped"}});
			return {ok,stopped:false,recalled};
		}
		if (pending(cid).length || !rt.exclusiveInput(mid)) return {ok,stopped:false};
		await rt.abort({scope:"conversation"});
		return {ok,stopped:true};
	} catch (e) {
		return {ok:false,stopped:false,error:"已取消委派，但未能停止目标："+String(e)};
	}
}
