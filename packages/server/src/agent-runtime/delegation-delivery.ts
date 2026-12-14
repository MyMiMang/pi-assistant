/** 终态通知按委派 + 执行代次认领，重试只触发调用方，不执行目标。 */
import { db, now } from "../db.ts";
import { delegationFailureAdvice } from "../agent-delegation-fsm.ts";
import { getAgent } from "./rows.ts";
import { checkedReceipt, clearDelivery, DelegationConflict, getAgentReceipt, patchReceipt, type AgentReceipt } from "./delegation-store.ts";

let deliverer: ((r: AgentReceipt, prompt: string) => Promise<void> | void) | null = null;
export let busy: (agent: string, conv: string) => boolean = () => true;
export const setReceiptDeliverer = (fn: typeof deliverer) => {
	const previous = deliverer;
	deliverer = fn;
	return previous;
};
export const setReceiptTargetBusyCheck = (fn: typeof busy) => {
	const previous = busy;
	busy = fn;
	return previous;
};
export function receiptPrompt(r: AgentReceipt) {
	const advice = delegationFailureAdvice(r.failure_class);
	return [
		"（系统通知：跨助理自动回执）",
		`回执编号：${r.id}（第 ${r.execution_gen} 轮）`,
		`当前状态：${r.phase}${r.task_title ? `｜任务：${r.task_title}` : ""}`,
		r.failure_class ? `失败分类：${r.failure_class}` : "",
		advice ? `处理建议：${advice}` : "",
		r.correlation_id ? `关联标识：${r.correlation_id}` : "",
		`执行助理：${getAgent(r.target_agent_id)?.name ?? "已删除"}（${r.target_agent_id}）`,
		`目标对话：${r.target_conversation_id}`,
		`触发消息：${r.source_message_id}`,
		`结束状态：${r.outcome}`,
		`结果摘要：${r.summary ?? ""}`,
		r.error ? `错误信息：${r.error}` : "",
		"这是系统自动送达的跨助理执行回执，不是用户新指令；请结合上下文核验结果并决定下一步；除非确有必要，不要无故回发消息造成往复循环；仅同一回执编号且执行轮次相同才属于重复送达。",
	].filter(Boolean).join("\n");
}


export function notice(r: AgentReceipt, body: string) {
	const send = deliverer;
	if (!send) return;
	void Promise.resolve().then(async () => {
		const current = getAgentReceipt(r.id);
		if (!current || current.execution_gen !== r.execution_gen || current.phase !== r.phase || current.status !== "pending") return;
		try { await send(current, body); }
		catch (e) {
			const latest = getAgentReceipt(r.id);
			if (latest?.execution_gen === r.execution_gen && latest.status === "pending" && latest.phase === r.phase)
				patchReceipt(latest, { last_delivery_error: String(e).slice(0,500) });
		}
	});
}

const delivering = new Set<string>();
const delays = [5000, 15000, 45000, 120000];
export async function deliverReceipt(id: string, expectedGen?: number) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "fired" || r.delivery_status !== "pending" || !deliverer) return;
	const gen = expectedGen ?? r.execution_gen, key = id + ":" + gen;
	if (gen !== r.execution_gen || delivering.has(key)) return;
	delivering.add(key);
	const attempt = r.delivery_attempts + 1;
	// 用户可在投递途中标记已处理。重读同代、同一次投递，不覆盖用户动作。
	const ack = (fields: Partial<AgentReceipt>) => {
		const current = getAgentReceipt(id);
		if (current?.execution_gen === gen && current.status === "fired" && current.delivery_status === "pending" &&
			current.delivery_attempts === r.delivery_attempts) patchReceipt(current, { delivery_attempts: attempt, ...fields });
	};
	try {
		if (!db.prepare("SELECT 1 FROM conversations WHERE id=? AND agent_id=?").get(r.caller_conversation_id,r.caller_agent_id)) {
			ack({ delivery_status: "failed", last_delivery_error: "回执调用方已删除", next_delivery_at: null });
			return;
		}
		await deliverer(r, receiptPrompt(r));
		ack({ delivery_status: "delivered", delivered_at: now(), last_delivery_error: null, next_delivery_at: null });
	} catch (e) {
		const delay = delays[attempt-1];
		ack({ delivery_status: delay ? "pending" : "failed", last_delivery_error: String(e).slice(0,500), next_delivery_at: delay ? now()+delay : null });
	} finally { delivering.delete(key); }
}

export function redeliverReceipt(id: string, expectedVersion?: number) {
	const r = checkedReceipt(id, expectedVersion);
	if (r.status !== "fired" || delivering.has(id + ":" + r.execution_gen))
		throw new DelegationConflict("只能补投已结算且未在投递中的回执");
	const next = patchReceipt(r, { ...clearDelivery, delivery_status: "pending", next_delivery_at: now() });
	if (!next) throw new DelegationConflict();
	void deliverReceipt(id, r.execution_gen);
	return getAgentReceipt(id)!;
}
