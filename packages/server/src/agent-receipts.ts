/** Durable cross-agent completion receipts. Delivery is at-least-once across crashes. */
import { onExternalDbChange, db, now, uid } from "./db.ts";
import { bus } from "./bus.ts";
import { getAgent } from "./agent-runtime/rows.ts";
import { canTransitionDelegation, classifyDelegationError, DEFAULT_MAX_RETRIES, DEFAULT_STALL_MS, phaseFromLegacy, phaseFromOutcome, type DelegationFailureClass, type DelegationPhase } from "./agent-delegation-fsm.ts";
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
	phase: DelegationPhase;
	failure_class: DelegationFailureClass | null;
	last_activity_at: number | null;
	stalled_notified_at: number | null;
	retry_count: number;
	max_retries: number;
	task_title: string | null;
	done_criteria: string | null;
	waiting_reason: string | null;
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

// 幂等迁移：只补缺列；旧行按原 status/outcome 回填 phase 一次。
{
	const cols = new Set((db.prepare("PRAGMA table_info(agent_receipts)").all() as { name: string }[]).map(c => c.name));
	const add: [string, string][] = [
		["phase", "TEXT NOT NULL DEFAULT 'queued'"],
		["failure_class", "TEXT"],
		["last_activity_at", "INTEGER"],
		["stalled_notified_at", "INTEGER"],
		["retry_count", `INTEGER NOT NULL DEFAULT 0`],
		["max_retries", `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_RETRIES}`],
		["task_title", "TEXT"],
		["done_criteria", "TEXT"],
		["waiting_reason", "TEXT"],
	];
	for (const [name, ddl] of add) if (!cols.has(name)) db.exec(`ALTER TABLE agent_receipts ADD COLUMN ${name} ${ddl}`);
	if (!cols.has("phase")) {
		for (const r of db.prepare("SELECT id,status,outcome,started_at FROM agent_receipts").all() as { id: string; status: string; outcome: string | null; started_at: number | null }[]) {
			db.prepare("UPDATE agent_receipts SET phase=? WHERE id=?").run(phaseFromLegacy(r.status, r.outcome, r.started_at), r.id);
		}
	}
}
export const getAgentReceipt = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE id=?").get(id) as AgentReceipt | undefined;
export const receiptForMessage = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE source_message_id=?").get(id) as AgentReceipt | undefined;
// Counts, not a boolean: settling one receipt must not hide another pending receipt on the same conversation.
const activeCounts = new Map<string, number>();
const urgentCounts = new Map<string, number>();
const dirtyReceipts = new Map<string, Set<string>>();
const trackedReceipts = new Map<string, { conv: string; urgent: boolean }>();
function trackReceipt(r: AgentReceipt) {
 const old = trackedReceipts.get(r.id);
 const bump = (map: Map<string, number>, conv: string, n: number) => { const count = (map.get(conv) ?? 0) + n; if (count > 0) map.set(conv, count); else map.delete(conv); };
 if (old) { bump(activeCounts, old.conv, -1); if (old.urgent) bump(urgentCounts, old.conv, -1); trackedReceipts.delete(r.id); }
 if (r.status !== "pending" || !["queued", "running", "waiting_user", "stalled"].includes(r.phase)) return;
 const conv = r.target_conversation_id, urgent = r.phase !== "running";
 trackedReceipts.set(r.id, { conv, urgent }); bump(activeCounts, conv, 1); if (urgent) bump(urgentCounts, conv, 1);
}
function loadActiveReceipts() {
 activeCounts.clear(); urgentCounts.clear(); trackedReceipts.clear(); dirtyReceipts.clear();
 for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending'").all() as unknown as AgentReceipt[]) trackReceipt(r);
}
loadActiveReceipts();
onExternalDbChange(loadActiveReceipts);
db.function("dirty_receipt", (conv, id) => { const key = String(conv); const ids = dirtyReceipts.get(key) ?? new Set<string>(); ids.add(String(id)); dirtyReceipts.set(key, ids); return null; });
for (const event of ["INSERT", "UPDATE", "DELETE"]) {
 const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"];
 db.exec(`CREATE TEMP TRIGGER receipt_activity_${event} AFTER ${event} ON main.agent_receipts BEGIN ${rows.map(row => `SELECT dirty_receipt(${row}.target_conversation_id, ${row}.id);`).join(" ")} END`);
}
const changed = (id: string) => {
	const r = getAgentReceipt(id);
	if (!r) return;
	trackReceipt(r);
	if (!db.isTransaction) { const ids = dirtyReceipts.get(r.target_conversation_id); ids?.delete(id); if (!ids?.size) dirtyReceipts.delete(r.target_conversation_id); }
	bus.emit({
		type: "agent_receipt.updated", receipt: r, phase: r.phase,
		callerAgentId: r.caller_agent_id, callerConversationId: r.caller_conversation_id,
		targetAgentId: r.target_agent_id, targetConversationId: r.target_conversation_id,
	});
};
export const receiptView = (r: AgentReceipt) => ({ id: r.id, status: r.status, outcome: r.outcome, deliveryStatus: r.delivery_status, phase: r.phase });

/** 从当前阶段安全转到目标阶段（不合法就保持原状）。返回是否真的变了。 */
function movePhase(id: string, to: DelegationPhase, extra: Record<string, string | number | null> = {}) {
	const r = getAgentReceipt(id);
	if (!r || !canTransitionDelegation(r.phase, to)) return false;
	const keys = ["phase", ...Object.keys(extra)];
	const values = [to, ...Object.values(extra)];
	db.prepare(`UPDATE agent_receipts SET ${keys.map(k => `${k}=?`).join(",")},updated_at=? WHERE id=?`).run(...values, now(), id);
	changed(id);
	return true;
}

/** 非终态系统提醒：不结束回执、不计投递次数。 */
function notice(r: AgentReceipt, body: string) {
	if (!deliverer) return;
	void Promise.resolve().then(() => deliverer!(r, body)).catch(() => {});
}
export function withReceipt<T extends { id: string }>(message: T) {
	const r = receiptForMessage(message.id);
	return r ? { ...message, receipt: receiptView(r) } : message;
}

export function registerAgentReceipt(caller: { agentId: string; conversationId: string; correlationId?: string }, targetAgent: string, targetConv: string, message: string, meta: { title?: string; doneCriteria?: string } = {}) {
	const id = uid("rcpt"), t = now();
	db.prepare("INSERT INTO agent_receipts(id,caller_agent_id,caller_conversation_id,target_agent_id,target_conversation_id,source_message_id,correlation_id,status,phase,last_activity_at,task_title,done_criteria,max_retries,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'pending','queued',?,?,?,?,?,?)")
		.run(id, caller.agentId, caller.conversationId, targetAgent, targetConv, message, caller.correlationId ?? null, t, meta.title ?? null, meta.doneCriteria ?? null, DEFAULT_MAX_RETRIES, t, t);
	changed(id);
	return getAgentReceipt(id)!;
}

export function markReceiptStarted(id: string) {
	db.prepare("UPDATE agent_receipts SET started_at=?,last_activity_at=?,updated_at=? WHERE id=? AND status='pending' AND started_at IS NULL").run(now(), now(), now(), id);
	movePhase(id, "running");
	changed(id);
}

/** 活跃度写库节流：流式增量很密（text_delta / thinking_delta），5 秒内不重复写 SQLite。 */
const TOUCH_THROTTLE_MS = 5_000;
const touchedAt = new Map<string, number>();
/** 单测重置：避免上一个用例的节流时间戳污染下一个用例。 */
export function resetDelegationTouchThrottle() { touchedAt.clear(); loadActiveReceipts(); }

/** 目标对话有工具调用、流式文本或用户回复：刷新活跃时间；stalled/waiting_user 平滑回 running。 */
export function touchDelegationActivity(targetConvId: string, at = now()) {
	if (dirtyReceipts.has(targetConvId)) {
  for (const [id, old] of trackedReceipts) if (old.conv === targetConvId) trackedReceipts.delete(id);
  activeCounts.delete(targetConvId); urgentCounts.delete(targetConvId);
  for (const r of db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending'").all(targetConvId) as unknown as AgentReceipt[]) trackReceipt(r);
  if (!db.isTransaction) dirtyReceipts.delete(targetConvId);
 }
 if (!activeCounts.has(targetConvId)) return;
	if (!urgentCounts.has(targetConvId) && at - (touchedAt.get(targetConvId) ?? 0) < TOUCH_THROTTLE_MS) return;
	const rows = db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending' AND phase IN ('queued','running','waiting_user','stalled')").all(targetConvId) as unknown as AgentReceipt[];
	if (!rows.length) return;
	// 只有全是「正常进行中」且 5 秒内刚刷新过才跳过写库；queued/stalled/waiting_user 一律立即处理。
	const needMove = rows.some(r => r.phase !== "running");
	if (!needMove && at - (touchedAt.get(targetConvId) ?? 0) < TOUCH_THROTTLE_MS) return;
	touchedAt.set(targetConvId, at);
	for (const r of rows) {
		db.prepare("UPDATE agent_receipts SET last_activity_at=?,updated_at=? WHERE id=?").run(at, at, r.id);
		if (r.phase === "waiting_user" || r.phase === "stalled") movePhase(r.id, "running", { waiting_reason: null });
		else changed(r.id);
	}
}

/** ask_user / 审批 / 方案卡停等：转 waiting_user，并立刻给调用方一条非终态提醒。 */
export function markDelegationWaitingUser(targetConvId: string, reason: string) {
	const rows = db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending' AND phase IN ('queued','running','stalled','waiting_user')").all(targetConvId) as unknown as AgentReceipt[];
	for (const r of rows) {
		const same = r.phase === "waiting_user" && r.waiting_reason === reason;
		const moved = r.phase === "waiting_user" ? (db.prepare("UPDATE agent_receipts SET waiting_reason=?,last_activity_at=?,updated_at=? WHERE id=?").run(reason, now(), now(), r.id), changed(r.id), true) : movePhase(r.id, "waiting_user", { waiting_reason: reason });
		if (!moved || same) continue;
		notice(r, [
			"（系统通知：委派仍在进行，暂未完工）",
			`委派编号：${r.id}`,
			`执行助理：${getAgent(r.target_agent_id)?.name ?? r.target_agent_id}（${r.target_agent_id}）`,
			`当前状态：等待用户（${reason}）`,
			"目标助理停在需要用户决定的地方，尚未完工；这不是完成回执。请勿据此刻宣布完成，等它继续执行后的正式回执。",
		].join("\n"));
	}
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

/** 归档工具记录行：整行丢弃，避免把真正的结论挤出摘要。 */
const ARCHIVED_LINE = /^\s*(\[Archived tool records?:[^\]]*\]|调用参数原文：.*|-\s.*->\s(ok|error)\b.*)$/;
/** 取正文里最后 2000 字作为摘要；先剔掉归档记录，保证末尾结论不被前段长文本截掉。 */
function digest(raw: string) {
	const kept = raw.split("\n").filter(l => !ARCHIVED_LINE.test(l)).join("\n").trim();
	const body = kept || raw.trim();
	return body.length > 2000 ? body.slice(-2000) : body;
}

function result(r: AgentReceipt) {
	const where = "conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?) AND task_id IS NULL AND subagent_id IS NULL";
	type Output = { role: string; status: string; content: string; meta: string };
	const latest = (filter: string) => db.prepare(`SELECT role,status,content,meta FROM messages WHERE ${where} AND (${filter}) ORDER BY rowid DESC LIMIT 1`).get(r.target_conversation_id,r.source_message_id) as Output | undefined;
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
		summary: digest((error !== null ? partial?.content || answer?.content : answer?.content) || "") || "（对方未输出最终正文回复）",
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
	const cls = r.failure_class ? classifyDelegationError(r.failure_class) : null;
	return [
		"（系统通知：跨助理自动回执）",
		`回执编号：${r.id}`,
		`当前状态：${r.phase}${r.task_title ? `｜任务：${r.task_title}` : ""}`,
		r.failure_class ? `失败分类：${r.failure_class}` : "",
		cls ? `处理建议：${cls.advice}` : "",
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

export function fireAgentReceipt(id: string, outcome?: string, error?: string, phase?: DelegationPhase) {
	const r = getAgentReceipt(id);
	if (!r || r.status !== "pending") return false;
	const res = result(r);
	const final = outcome ?? res.outcome;
	const next = phase ?? phaseFromOutcome(final);
	const finalError = (error ?? res.error ?? (final === "error" ? "目标消息未能开始执行" : null))?.slice(0, 500) ?? null;
	// 失败收口必须带失败分类：调用方续跑/返工与回执建议都靠它判断。
	const failureClass = next === "failed" && !r.failure_class ? classifyDelegationError(finalError).failureClass : r.failure_class;
	const n = db.prepare("UPDATE agent_receipts SET status='fired',outcome=?,summary=?,error=?,failure_class=?,phase=?,delivery_status='pending',next_delivery_at=?,updated_at=? WHERE id=? AND status='pending'")
		.run(final,res.summary,finalError,failureClass,canTransitionDelegation(r.phase, next) ? next : r.phase,now(),now(),id).changes;
	if (n) {
		changed(id);
		void deliverReceipt(id);
	}
	return !!n;
}
const pending = (cid: string) => db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending'").all(cid) as unknown as AgentReceipt[];
const proposedCard = (cid: string) =>
	!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_projects'").get() &&
	!!db.prepare("SELECT 1 FROM chat_projects WHERE conversation_id=? AND status='proposed' LIMIT 1").get(cid);

export function onReceiptTargetSettled(_agent: string, cid: string, aborted: boolean) {
	if (!aborted && hasPendingConversationWork(cid)) return;
	// 目标停在「方案卡等用户确认」：不能误判成完成，转 waiting_user 提醒调用方。
	if (!aborted && proposedCard(cid) && pending(cid).length) return markDelegationWaitingUser(cid, "等待用户确认方案卡");
	for (const r of pending(cid)) fireAgentReceipt(r.id,aborted ? "aborted" : undefined);
}

export function onReceiptTargetError(_agent: string, cid: string, error: unknown) {
	const text = error instanceof Error ? error.message : String(error);
	const failure = classifyDelegationError(text).failureClass;
	for (const r of pending(cid)) {
		db.prepare("UPDATE agent_receipts SET failure_class=? WHERE id=?").run(failure, r.id);
		fireAgentReceipt(r.id,"error",text,"failed");
	}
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
	const n = db.prepare("UPDATE agent_receipts SET status='cancelled',outcome='cancelled',phase='cancelled',error=?,updated_at=? WHERE id=? AND status='pending'").run(reason,now(),id).changes;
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

const runningBg = (cid: string) =>
	!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bg_jobs'").get() &&
	!!db.prepare("SELECT 1 FROM bg_jobs WHERE conversation_id=? AND status='running' LIMIT 1").get(cid);

export async function tickAgentReceipts(at = now()) {
	// 卡住预警：running 且目标还在忙、但长时间没有活动、也没有运行中的后台命令。
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending' AND phase='running'").all() as unknown as AgentReceipt[]) {
		const last = r.last_activity_at ?? r.started_at ?? r.created_at;
		if (at - last < DEFAULT_STALL_MS || !busy(r.target_agent_id, r.target_conversation_id) || runningBg(r.target_conversation_id)) continue;
		if (!movePhase(r.id, "stalled")) continue;
		const cur = getAgentReceipt(r.id);
		if (cur?.stalled_notified_at) continue;
		db.prepare("UPDATE agent_receipts SET stalled_notified_at=? WHERE id=?").run(at, r.id);
		notice(r, [
			"（系统通知：委派疑似卡住，尚未完工）",
			`委派编号：${r.id}`,
			`执行助理：${getAgent(r.target_agent_id)?.name ?? r.target_agent_id}（${r.target_agent_id}）`,
			`已超过 ${Math.round(DEFAULT_STALL_MS / 60000)} 分钟没有任何活动。可先用 agent_delegation_status 看现场，再决定补充要求、续跑或取消；恢复活动会自动回到进行中。`,
		].join("\n"));
	}
	// 兜底结算跳过 waiting_user：目标停在等用户确认，不能被巡检误判完成。
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending' AND phase!='waiting_user'").all() as unknown as AgentReceipt[]) {
		if (at - (r.started_at ?? r.created_at) <= (r.started_at === null ? 60000 : 5000)) continue;
		if (!busy(r.target_agent_id,r.target_conversation_id) && !hasPendingConversationWork(r.target_conversation_id)) fireAgentReceipt(r.id);
	}
	for (const r of db.prepare("SELECT id FROM agent_receipts WHERE status='fired' AND delivery_status='pending' AND next_delivery_at<=?").all(at) as {id:string}[]) await deliverReceipt(r.id);
}

export async function resumeAgentReceipts() {
	loadActiveReceipts();
	db.prepare("UPDATE agent_receipts SET next_delivery_at=? WHERE status='fired' AND delivery_status='pending'").run(now());
	// 重启恢复同样跳过 waiting_user：等用户确认的单不是中断。
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending' AND phase!='waiting_user'").all() as unknown as AgentReceipt[]) {
		if (!busy(r.target_agent_id,r.target_conversation_id) && !hasPendingConversationWork(r.target_conversation_id)) {
			db.prepare("UPDATE agent_receipts SET failure_class='tool_or_runtime' WHERE id=?").run(r.id);
			fireAgentReceipt(r.id,"interrupted","服务重启，目标对话未恢复执行","interrupted");
		}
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

/** 返工 / 续跑：把终态或卡住的委派重新挂回 running，并换一条新的触发消息。 */
/** 续跑 / 返工的前置校验：内置工具、HTTP 接口与 reopenDelegation 共用，先校验再插消息，避免留下脏消息。 */
export function assertCanReopenDelegation(r: AgentReceipt, mode: "resume" | "rework") {
	if (mode === "resume") {
		if (!["failed", "interrupted", "stalled"].includes(r.phase)) throw new Error(`当前状态（${r.phase}）不能续跑；只能续跑失败、中断或卡住的委派`);
		if (r.retry_count >= r.max_retries) throw new Error(`续跑次数已达上限（${r.max_retries} 次），请纠正问题后重新派单`);
	} else if (r.phase !== "completed") throw new Error(`当前状态（${r.phase}）不能返工；只有已完成的委派可以返工`);
}

export function reopenDelegation(id: string, mode: "resume" | "rework", sourceMessageId: string, note?: string) {
	const r = getAgentReceipt(id);
	if (!r) throw new Error("委派不存在");
	assertCanReopenDelegation(r, mode);
	const t = now();
	db.prepare("UPDATE agent_receipts SET status='pending',phase='running',delivery_status=NULL,outcome=NULL,summary=NULL,error=NULL,failure_class=NULL,stalled_notified_at=NULL,waiting_reason=NULL,source_message_id=?,last_activity_at=?,started_at=?,retry_count=?,updated_at=?,next_delivery_at=NULL WHERE id=?")
		.run(sourceMessageId, t, t, mode === "resume" ? r.retry_count + 1 : r.retry_count, t, id);
	changed(id);
	return { ...getAgentReceipt(id)!, note };
}
