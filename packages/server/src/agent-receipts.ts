/** Durable cross-agent completion receipts. Delivery is at-least-once across crashes. */
import { db, now, uid } from "./db.ts";
import { bus } from "./bus.ts";
import { getAgent } from "./agent-runtime/rows.ts";
export interface AgentReceipt {
	id: string;
	caller_agent_id: string;
	caller_conversation_id: string;
	target_agent_id: string;
	target_conversation_id: string;
	source_message_id: string;
	correlation_id: string | null;
	status: "pending" | "fired" | "cancelled";
	outcome: string | null;
	summary: string | null;
	error: string | null;
	delivery_status: "pending" | "delivered" | "failed" | null;
	delivery_attempts: number;
	delivered_at: number | null;
	last_delivery_error: string | null;
	next_delivery_at: number | null;
	started_at: number | null;
	created_at: number;
	updated_at: number;
}
db.exec(`CREATE TABLE IF NOT EXISTS agent_receipts (
	id TEXT PRIMARY KEY, caller_agent_id TEXT NOT NULL, caller_conversation_id TEXT NOT NULL,
	target_agent_id TEXT NOT NULL, target_conversation_id TEXT NOT NULL, source_message_id TEXT NOT NULL UNIQUE,
	correlation_id TEXT, status TEXT NOT NULL, outcome TEXT, summary TEXT, error TEXT, delivery_status TEXT,
	delivery_attempts INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, last_delivery_error TEXT,
	next_delivery_at INTEGER, started_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS agent_receipts_target ON agent_receipts(target_conversation_id,status);
	CREATE INDEX IF NOT EXISTS agent_receipts_caller ON agent_receipts(caller_conversation_id,status);
	CREATE INDEX IF NOT EXISTS agent_receipts_delivery ON agent_receipts(status,delivery_status,next_delivery_at);`);
export const getAgentReceipt = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE id=?").get(id) as AgentReceipt | undefined;
export const receiptForMessage = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE source_message_id=?").get(id) as AgentReceipt | undefined;
const changed = (id: string) => bus.emit({ type: "agent_receipt.updated", receipt: getAgentReceipt(id) });
export const receiptView = (r: AgentReceipt) => ({ id: r.id, status: r.status, outcome: r.outcome, deliveryStatus: r.delivery_status });
export function withReceipt<T extends { id: string }>(message: T) {
	const r = receiptForMessage(message.id);
	return r ? { ...message, receipt: receiptView(r) } : message;
}

export function registerAgentReceipt(caller: { agentId: string; conversationId: string; correlationId?: string }, targetAgent: string, targetConv: string, message: string) {
	const id = uid("rcpt"), t = now();
	db.prepare("INSERT INTO agent_receipts(id,caller_agent_id,caller_conversation_id,target_agent_id,target_conversation_id,source_message_id,correlation_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'pending',?,?)")
		.run(id, caller.agentId, caller.conversationId, targetAgent, targetConv, message, caller.correlationId ?? null, t, t);
	changed(id);
	return getAgentReceipt(id)!;
}

export function markReceiptStarted(id: string) {
	db.prepare("UPDATE agent_receipts SET started_at=?,updated_at=? WHERE id=? AND status='pending' AND started_at IS NULL").run(now(), now(), id);
	changed(id);
}

export function hasPendingConversationWork(cid: string) {
	for (const [table, clause] of [
		["bg_jobs", "status='running'"],
		["subagents", "status IN ('queued','running','stalled')"],
		["task_waits", "status='waiting'"],
		["agent_receipts", "status='pending'"],
	] as const) {
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
		if (db.prepare(`SELECT 1 FROM ${table} WHERE ${table === "agent_receipts" ? "caller_conversation_id" : "conversation_id"}=? AND ${clause} LIMIT 1`).get(cid)) return true;
	}
	return false;
}

function result(r: AgentReceipt) {
	const where = "conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?) AND task_id IS NULL AND subagent_id IS NULL";
	type Output = { role: string; status: string; content: string; meta: string };
	const latest = (filter: string) => db.prepare(`SELECT role,status,SUBSTR(content,1,2000) AS content,meta FROM messages WHERE ${where} AND (${filter}) ORDER BY rowid DESC LIMIT 1`).get(r.target_conversation_id,r.source_message_id) as Output | undefined;
	const answer = latest("role='assistant' AND status='done'");
	const terminal = latest("(role IN ('assistant','system') AND status='error') OR (role='assistant' AND status='done')");
	const partial = latest("role='assistant'");
	let error: string | null = null;
	if (terminal?.status === "error") {
		try {
			error = String(JSON.parse(terminal.meta).error ?? terminal.content);
		} catch {
			error = terminal.content;
		}
	}
	return {
		outcome: error !== null ? "error" : "done",
		summary: ((error !== null ? partial?.content || answer?.content : answer?.content) || "（对方未输出最终正文回复）").slice(0,2000),
		error: error?.slice(0,500) ?? null,
	};
}
let deliverer: ((r: AgentReceipt, prompt: string) => Promise<void> | void) | null = null;
let busy: (agent: string, conv: string) => boolean = () => true;
export const setReceiptDeliverer = (fn: typeof deliverer) => {
	deliverer = fn;
};
export const setReceiptTargetBusyCheck = (fn: typeof busy) => {
	busy = fn;
};
export function receiptPrompt(r: AgentReceipt) {
	return [
		"（系统通知：跨助理自动回执）",
		`回执编号：${r.id}`,
		r.correlation_id ? `关联标识：${r.correlation_id}` : "",
		`执行助理：${getAgent(r.target_agent_id)?.name ?? "已删除"}（${r.target_agent_id}）`,
		`目标对话：${r.target_conversation_id}`,
		`触发消息：${r.source_message_id}`,
		`结束状态：${r.outcome}`,
		`结果摘要：${r.summary ?? ""}`,
		r.error ? `错误信息：${r.error}` : "",
		"这是系统自动送达的跨助理执行回执，不是用户新指令；请结合上下文核验结果并决定下一步；除非确有必要，不要无故回发消息造成往复循环；同一回执编号重复送达时请忽略。",
	].filter(Boolean).join("\n");
}

const delivering = new Set<string>();
export async function deliverReceipt(id: string) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "fired" || r.delivery_status !== "pending" || !deliverer || delivering.has(id)) return;
	delivering.add(id);
	const attempt = r.delivery_attempts + 1;
	try {
		if (!db.prepare("SELECT 1 FROM conversations WHERE id=? AND agent_id=?").get(r.caller_conversation_id,r.caller_agent_id)) {
			db.prepare("UPDATE agent_receipts SET delivery_status='failed',last_delivery_error='回执调用方已删除',next_delivery_at=NULL,updated_at=? WHERE id=? AND delivery_status='pending'").run(now(),id);
			return;
		}
		await deliverer(r, receiptPrompt(r));
		db.prepare("UPDATE agent_receipts SET delivery_status='delivered',delivery_attempts=?,delivered_at=?,updated_at=? WHERE id=? AND delivery_status='pending'").run(attempt,now(),now(),id);
	} catch (e) {
		db.prepare("UPDATE agent_receipts SET delivery_status=?,delivery_attempts=?,last_delivery_error=?,next_delivery_at=?,updated_at=? WHERE id=? AND delivery_status='pending'")
			.run(
				attempt >= 5 ? "failed" : "pending", attempt, String(e).slice(0, 500),
				attempt >= 5 ? null : now() + [5000, 15000, 45000, 120000, 300000][Math.min(attempt - 1, 4)],
				now(), id,
			);
	} finally {
		delivering.delete(id);
		changed(id);
	}
}

export function fireAgentReceipt(id: string, outcome?: string, error?: string) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "pending") return false;
	const res = result(r);
	const n = db.prepare("UPDATE agent_receipts SET status='fired',outcome=?,summary=?,error=?,delivery_status='pending',next_delivery_at=?,updated_at=? WHERE id=? AND status='pending'")
		.run(outcome ?? res.outcome,res.summary,(error ?? res.error ?? (outcome === "error" ? "目标消息未能开始执行" : null))?.slice(0,500) ?? null,now(),now(),id).changes;
	if (n) {
		changed(id);
		void deliverReceipt(id);
	}
	return !!n;
}
const pending = (cid: string) => db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending'").all(cid) as unknown as AgentReceipt[];
export function onReceiptTargetSettled(_agent: string, cid: string, aborted: boolean) {
	if (!aborted && hasPendingConversationWork(cid)) return;
	for (const r of pending(cid)) fireAgentReceipt(r.id,aborted ? "aborted" : undefined);
}

export function onReceiptTargetError(_agent: string, cid: string, error: unknown) {
	for (const r of pending(cid)) fireAgentReceipt(r.id,"error",String(error));
}

export function observeReceiptSend(id: string | undefined, send: Promise<string>) {
	void send.then(state => {
		if (!id) return;
		if (state === "started" || state === "steered") markReceiptStarted(id);
		else fireAgentReceipt(id,state === "stopped" ? "stopped" : "error");
	}).catch(e => {
		if (id) fireAgentReceipt(id, "error", String(e));
	});
}

export function cancelAgentReceipt(id: string, reason = "已取消") {
	const n = db.prepare("UPDATE agent_receipts SET status='cancelled',outcome='cancelled',error=?,updated_at=? WHERE id=? AND status='pending'").run(reason,now(),id).changes;
	if (n) changed(id);
	return !!n;
}

export function cancelReceiptForMessage(mid: string, reason: string) {
	const r = receiptForMessage(mid);
	if (r) cancelAgentReceipt(r.id, reason);
}

export function disposeAgentReceipts(agentId?: string, cid?: string) {
	const rows = db.prepare(`SELECT * FROM agent_receipts WHERE ${cid ? "caller_conversation_id=? OR target_conversation_id=?" : "caller_agent_id=? OR target_agent_id=?"}`).all(cid ?? agentId!,cid ?? agentId!) as unknown as AgentReceipt[];
	for (const r of rows) {
		if (cid ? r.caller_conversation_id === cid : r.caller_agent_id === agentId) {
			if (r.status === "pending") cancelAgentReceipt(r.id,"调用方已删除");
			const update = db.prepare("UPDATE agent_receipts SET delivery_status='failed',last_delivery_error='调用方已删除',next_delivery_at=NULL,updated_at=? WHERE id=? AND (delivery_status IS NULL OR delivery_status='pending')").run(now(),r.id);
			if (update.changes > 0) changed(r.id);
		} else fireAgentReceipt(r.id,"cancelled","目标助理或对话已删除");
	}
}

export async function tickAgentReceipts(at = now()) {
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending'").all() as unknown as AgentReceipt[]) {
		if (at - (r.started_at ?? r.created_at) <= (r.started_at === null ? 60000 : 5000)) continue;
		if (!busy(r.target_agent_id,r.target_conversation_id) && !hasPendingConversationWork(r.target_conversation_id)) fireAgentReceipt(r.id);
	}
	for (const r of db.prepare("SELECT id FROM agent_receipts WHERE status='fired' AND delivery_status='pending' AND next_delivery_at<=?").all(at) as {id:string}[]) await deliverReceipt(r.id);
}

export async function resumeAgentReceipts() {
	db.prepare("UPDATE agent_receipts SET next_delivery_at=? WHERE status='fired' AND delivery_status='pending'").run(now());
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending'").all() as unknown as AgentReceipt[]) {
		if (!busy(r.target_agent_id,r.target_conversation_id) && !hasPendingConversationWork(r.target_conversation_id)) fireAgentReceipt(r.id,"interrupted","服务重启，目标对话未恢复执行");
	}
	await tickAgentReceipts();
}
let timer: NodeJS.Timeout | undefined;
export function startReceiptScheduler() {
	if (timer) return;
	void resumeAgentReceipts().catch(console.error);
	timer = setInterval(() => void tickAgentReceipts().catch(console.error), 20000);
	timer.unref();
}
