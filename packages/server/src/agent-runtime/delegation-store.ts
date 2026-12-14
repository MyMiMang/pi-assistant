/** Durable cross-agent completion receipts. Delivery is at-least-once across crashes. */
import { onExternalDbChange, db, now } from "../db.ts";
import { bus } from "../bus.ts";
import { getAgent } from "./rows.ts";
import { DEFAULT_MAX_RETRIES, canTransitionDelegation, delegationFailureAdvice, isActiveDelegationPhase, isTerminalDelegationPhase, phaseFromLegacy, phaseFromOutcome, type DelegationFailureClass, type DelegationPhase } from "../agent-delegation-fsm.ts";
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
	execution_gen: number;
	state_version: number;
	waiting_kind: "approval" | "question" | "chat_project" | null;
	waiting_ref_id: string | null;
	waiting_card_message_id: string | null;
	terminal_message_id: string | null;
	handled_at: number | null;
	superseded_by: string | null;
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
export function migrateDelegations() {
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
		["execution_gen", "INTEGER NOT NULL DEFAULT 1"], ["state_version", "INTEGER NOT NULL DEFAULT 1"],
		["waiting_kind", "TEXT"], ["waiting_ref_id", "TEXT"], ["waiting_card_message_id", "TEXT"],
		["terminal_message_id", "TEXT"], ["handled_at", "INTEGER"], ["superseded_by", "TEXT"],
	];
	for (const [name, ddl] of add) if (!cols.has(name)) db.exec(`ALTER TABLE agent_receipts ADD COLUMN ${name} ${ddl}`);
	if (!cols.has("phase")) {
		for (const r of db.prepare("SELECT id,status,outcome,started_at FROM agent_receipts").all() as { id: string; status: string; outcome: string | null; started_at: number | null }[]) {
			db.prepare("UPDATE agent_receipts SET phase=? WHERE id=?").run(phaseFromLegacy(r.status, r.outcome, r.started_at), r.id);
		}
	}
	// 不更改投递账本、不创建任何运行或唤醒。
	const torn = db.prepare("SELECT id,outcome FROM agent_receipts WHERE status='fired' AND phase IN ('queued','running','waiting_user','stalled')").all();
	for (const r of torn) db.prepare("UPDATE agent_receipts SET phase=?,state_version=state_version+1 WHERE id=?")
		.run(r.outcome ? phaseFromOutcome(String(r.outcome)) : "interrupted", r.id);
}
migrateDelegations();
export const getAgentReceipt = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE id=?").get(id) as AgentReceipt | undefined;
export const receiptForMessage = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE source_message_id=?").get(id) as AgentReceipt | undefined;
export const delegationView = (r: AgentReceipt) => {
	const c = getAgent(r.caller_agent_id), t = getAgent(r.target_agent_id);
	return {
		delegationId: r.id, phase: r.phase, status: r.status, outcome: r.outcome,
		callerAgentId: r.caller_agent_id, callerAgentName: c?.name ?? null, callerAvatar: c?.avatar ?? null, callerConversationId: r.caller_conversation_id,
		targetAgentId: r.target_agent_id, targetAgentName: t?.name ?? null, targetAvatar: t?.avatar ?? null, targetConversationId: r.target_conversation_id,
		title: r.task_title, doneCriteria: r.done_criteria, correlationId: r.correlation_id,
		failureClass: r.failure_class, retryCount: r.retry_count, maxRetries: r.max_retries,
		waitingReason: r.waiting_reason, lastActivityAt: r.last_activity_at, stalledNotifiedAt: r.stalled_notified_at,
		summary: r.summary, error: r.error, deliveryStatus: r.delivery_status,
		executionGen: r.execution_gen, stateVersion: r.state_version, advice: delegationFailureAdvice(r.failure_class),
		deliveryAttempts: r.delivery_attempts, lastDeliveryError: r.last_delivery_error, nextDeliveryAt: r.next_delivery_at,
		waitingKind: r.waiting_kind, waitingRefId: r.waiting_ref_id, waitingCardMessageId: r.waiting_card_message_id,
		handledAt: r.handled_at, supersededBy: r.superseded_by, sourceMessageId: r.source_message_id,
		terminalMessageId: r.terminal_message_id, createdAt: r.created_at, startedAt: r.started_at, updatedAt: r.updated_at,
	};
};
export const receiptView = (r: AgentReceipt) => ({ id: r.id, status: r.status, outcome: r.outcome, deliveryStatus: r.delivery_status, phase: r.phase });


/** 只缓存活跃单。直接 SQL、事务回滚、其他连接写入都不能让 token 热路径读到过期代次。 */
const active = new Map<string, AgentReceipt[]>();
const dirty = new Set<string>();
export function loadActiveReceipts() {
	active.clear();
	dirty.clear();
	for (const r of db.prepare("SELECT * FROM agent_receipts WHERE status='pending'").all() as unknown as AgentReceipt[]) {
		const cid = r.target_conversation_id;
		active.set(cid, [...(active.get(cid) ?? []), r]);
	}
}
loadActiveReceipts();
onExternalDbChange(loadActiveReceipts);
db.function("dirty_receipt", cid => { dirty.add(String(cid)); return null; });
for (const event of ["INSERT","UPDATE","DELETE"]) {
	const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"];
	db.exec(`CREATE TEMP TRIGGER receipt_activity_${event} AFTER ${event} ON main.agent_receipts BEGIN ${rows.map(row => `SELECT dirty_receipt(${row}.target_conversation_id);`).join(" ")} END`);
}
export function pending(cid: string): readonly AgentReceipt[] {
	if (dirty.has(cid)) {
		const rows = db.prepare("SELECT * FROM agent_receipts WHERE target_conversation_id=? AND status='pending'").all(cid) as unknown as AgentReceipt[];
		if (rows.length) active.set(cid, rows);
		else active.delete(cid);
		if (!db.isTransaction) dirty.delete(cid);
	}
	return active.get(cid) ?? [];
}

/** 运行时明确传入触发消息；无精确身份的旧调用只允许唯一候选。null 表示已知无归属。 */
export function owner(cid: string, source?: string | null) {
	if (source === null) return;
	const rows = pending(cid);
	if (source !== undefined) return rows.find(r => r.source_message_id === source);
	if (rows.length === 1) return rows[0];
	const started = rows.filter(r => r.phase !== "queued");
	return started.length === 1 ? started[0] : undefined;
}

// 当前用户输入也可能不是委派。不能用对话里恰好有一张旧单来推断它的输出归属。
let currentSource: (cid: string) => string | undefined = () => undefined;
export function setTurnSourceReader(read: typeof currentSource) {
	const previous = currentSource;
	currentSource = read;
	return previous;
}
export function turnSource(cid: string) {
	const mid = currentSource(cid);
	if (mid) return mid;
	const only = owner(cid);
	return only?.started_at ? only.source_message_id : undefined;
}

let effects: Array<() => void> | undefined;
export function afterCommit(fn: () => void) {
	if (effects) effects.push(fn);
	else fn();
}
/** 同步写事务：先校验、再插入、再切换代次；提交前不向 WS 发布。 */
export function receiptTransaction<T>(fn: () => T): T {
	const queue: Array<() => void> = [];
	db.exec("BEGIN IMMEDIATE");
	effects = queue;
	let result: T;
	try {
		result = fn();
		db.exec("COMMIT");
	} finally {
		effects = undefined;
		if (db.isTransaction) db.exec("ROLLBACK");
	}
	for (const send of queue) send();
	return result;
}
export function changed(r: AgentReceipt) {
	afterCommit(() => {
		pending(r.target_conversation_id);
		const delegation = delegationView(r);
		bus.emit({
			type: "agent_receipt.updated", receipt: r, phase: r.phase, delegationId: r.id, delegation,
			stateVersion: r.state_version, executionGen: r.execution_gen,
			callerAgentId: r.caller_agent_id, callerConversationId: r.caller_conversation_id,
			targetAgentId: r.target_agent_id, targetConversationId: r.target_conversation_id,
		});
	});
}

/** 所有生命周期与投递写入使用同一版本栅栏，不接受部分转换。 */
export function patchReceipt(r: AgentReceipt, patch: Partial<AgentReceipt>) {
	const status = patch.status ?? r.status, phase = patch.phase ?? r.phase;
	if (phase !== r.phase && !canTransitionDelegation(r.phase, phase)) return;
	if (r.status !== "pending" && status !== "pending" && (phase !== r.phase || status !== r.status)) return;
	if (status === "pending" ? !isActiveDelegationPhase(phase)
		: status === "fired" ? !isTerminalDelegationPhase(phase) : phase !== "cancelled") return;
	if (r.status !== "pending" && status === "pending" && (phase !== "queued" || patch.execution_gen !== r.execution_gen + 1)) return;
	const fields = Object.keys(patch).map(k => k + "=?").join(",");
	const next = db.prepare(`UPDATE agent_receipts SET ${fields}, updated_at=?,state_version=state_version+1
		WHERE id=? AND status=? AND phase=? AND execution_gen=? AND state_version=? RETURNING *`)
		.get(...Object.values(patch),now(),r.id,r.status,r.phase,r.execution_gen,r.state_version) as AgentReceipt | undefined;
	if (next) changed(next);
	return next;
}

export const clearWait = { waiting_kind: null, waiting_ref_id: null, waiting_card_message_id: null, waiting_reason: null };
export const clearDelivery = { delivery_attempts: 0, delivery_status: null, delivered_at: null, last_delivery_error: null, next_delivery_at: null };

export class DelegationConflict extends Error {
	constructor(message = "委派状态已更新，请刷新后再试", readonly status: 400 | 409 = 409) { super(message); }
}
export function checkedReceipt(id: string, expectedVersion?: number) {
	const r = getAgentReceipt(id);
	if (!r || (expectedVersion !== undefined && expectedVersion !== r.state_version)) throw new DelegationConflict();
	return r;
}

export function canReachCaller(caller: string, target: string) {
	return !!db.prepare(`WITH RECURSIVE reachable(cid) AS (SELECT ? UNION SELECT r.caller_conversation_id FROM agent_receipts r
		JOIN reachable p ON r.target_conversation_id=p.cid WHERE r.status='pending') SELECT 1 FROM reachable WHERE cid=? LIMIT 1`).get(caller,target);
}
export function overLimit(caller: string, target: string, ignore = "") {
	const count = (column: string, id: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM agent_receipts WHERE ${column}=? AND status='pending' AND id<>?`).get(id,ignore)?.n);
	return count("target_conversation_id",target) >= 20 || count("caller_conversation_id",caller) >= 50;
}
export function liveConversation(agentId: string, cid: string) {
	return !!db.prepare(`SELECT 1 FROM conversations c JOIN agents a ON a.id=c.agent_id WHERE a.id=? AND c.id=?
		AND COALESCE(c.hidden,0)=0 AND COALESCE(a.scope,'user')='user'
		AND NOT EXISTS (SELECT 1 FROM room_members WHERE conversation_id=c.id)`).get(agentId,cid);
}
