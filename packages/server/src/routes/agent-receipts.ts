import type { Env } from "./common.ts";
import type { Hono } from "hono";
import { db } from "../db.ts";
import { roomHooks } from "../agent-runtime/room-hooks.ts";
import { currentConversation, getConversation } from "../conversations.ts";
import { cancelAgentReceipt, getAgentReceipt, observeReceiptSend, reopenDelegation, type AgentReceipt } from "../agent-receipts.ts";
import { insertMessage } from "../messages.ts";
import { runtime } from "../agent-runtime/agent-runtime.ts";
export function validateReceipt(input: unknown, targetAgent: string, targetConv: string) {
	const invalid = (code: string, status: 400 | 429 = 400) => ({ error: { code, error: code }, status } as const);
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) return invalid("invalid_receipt");
	const b = input as Record<string, unknown>;
	if (Object.keys(b).some(k => !["agentId","conversationId","correlationId"].includes(k)) ||
		typeof b.agentId !== "string" || !b.agentId.trim() || b.agentId.length > 128 ||
		(b.conversationId !== undefined && (typeof b.conversationId !== "string" || !b.conversationId.trim() || b.conversationId.length > 128)) ||
		(b.correlationId !== undefined && (typeof b.correlationId !== "string" || !b.correlationId.trim() || b.correlationId.trim().length > 120))) return invalid("invalid_receipt");
	if (!db.prepare("SELECT 1 FROM agents WHERE id = ? AND COALESCE(scope, 'user') = 'user'").get(b.agentId)) return invalid("invalid_receipt_target");
	const cid = (b.conversationId as string | undefined) ?? currentConversation(b.agentId);
	const conv = getConversation(cid);
	if (!conv || conv.agent_id !== b.agentId || db.prepare("SELECT 1 FROM conversations WHERE id=? AND COALESCE(hidden,0)<>0").get(cid) || roomHooks?.info(b.agentId,cid)) return invalid("invalid_receipt_target");
	if (b.agentId === targetAgent && cid === targetConv) return invalid("receipt_self_loop");
	if (db.prepare(`WITH RECURSIVE reachable(cid) AS (SELECT ? UNION SELECT r.caller_conversation_id FROM agent_receipts r JOIN reachable p ON r.target_conversation_id=p.cid WHERE r.status='pending') SELECT 1 FROM reachable WHERE cid=? LIMIT 1`).get(cid,targetConv)) return invalid("receipt_cycle_detected");
	const count = (col: string, value: string) => (db.prepare(`SELECT COUNT(*) AS n FROM agent_receipts WHERE ${col}=? AND status='pending'`).get(value) as {n:number}).n;
	if (count("target_conversation_id",targetConv) >= 20 || count("caller_conversation_id",cid) >= 50) return invalid("receipt_limit_exceeded",429);
	return { value: { agentId: b.agentId, conversationId: cid, correlationId: (b.correlationId as string | undefined)?.trim() } };
}
export function mountAgentReceiptRoutes(app: Hono<Env>) {
	app.get("/api/agents/:id/receipts", c => {
		const role = c.req.query("role");
		const status = c.req.query("status");
		const limit = Number(c.req.query("limit") ?? 50);
		if ((role && !["caller","target"].includes(role)) || (status && !["pending","fired","cancelled"].includes(status)) || !Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({error:"invalid_query"},400);
		const id = c.req.param("id");
		const args: (string | number)[] = role ? [id] : [id, id];
		if (status) args.push(status);
		args.push(limit);
		return c.json(db.prepare(`SELECT * FROM agent_receipts WHERE ${role ? role+"_agent_id=?" : "(caller_agent_id=? OR target_agent_id=?)"} ${status ? "AND status=?" : ""} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...args));
	});
	app.get("/api/receipts/:rid", c => {
		const r = getAgentReceipt(c.req.param("rid"));
		return r ? c.json(r) : c.json({ error: "not_found" }, 404);
	});
	app.post("/api/receipts/:rid/cancel", c => {
		if (!getAgentReceipt(c.req.param("rid"))) return c.json({error:"not_found"},404);
		return c.json({ok:cancelAgentReceipt(c.req.param("rid"))});
	});

	const row = (id: string) => db.prepare("SELECT * FROM agent_receipts WHERE id=?").get(id) as unknown as AgentReceipt | undefined;
	const view = (r: AgentReceipt) => {
		const who = (aid: string) => db.prepare("SELECT name,avatar FROM agents WHERE id=?").get(aid) as { name?: string; avatar?: string } | undefined;
		const c = who(r.caller_agent_id), t = who(r.target_agent_id);
		return {
			delegationId: r.id, phase: r.phase, status: r.status, outcome: r.outcome,
			callerAgentId: r.caller_agent_id, callerAgentName: c?.name ?? null, callerAvatar: c?.avatar ?? null, callerConversationId: r.caller_conversation_id,
			targetAgentId: r.target_agent_id, targetAgentName: t?.name ?? null, targetAvatar: t?.avatar ?? null, targetConversationId: r.target_conversation_id,
			title: r.task_title, doneCriteria: r.done_criteria, correlationId: r.correlation_id,
			failureClass: r.failure_class, retryCount: r.retry_count, maxRetries: r.max_retries,
			waitingReason: r.waiting_reason, lastActivityAt: r.last_activity_at, stalledNotifiedAt: r.stalled_notified_at,
			summary: r.summary, error: r.error, deliveryStatus: r.delivery_status,
			createdAt: r.created_at, startedAt: r.started_at, updatedAt: r.updated_at,
		};
	};
	app.get("/api/agents/:id/delegations", c => {
		const id = c.req.param("id");
		const conv = c.req.query("conversationId");
		const scope = c.req.query("scope") ?? "caller";
		const limit = Number(c.req.query("limit") ?? 30);
		if (!["caller","target","all"].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "invalid_query" }, 400);
		const role = scope === "caller" ? "caller_agent_id=?" : scope === "target" ? "target_agent_id=?" : "(caller_agent_id=? OR target_agent_id=?)";
		const args: (string | number)[] = scope === "all" ? [id, id] : [id];
		let where = role;
		if (conv) { where += " AND (caller_conversation_id=? OR target_conversation_id=?)"; args.push(conv, conv); }
		args.push(limit);
		const rows = db.prepare(`SELECT * FROM agent_receipts WHERE ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`).all(...args) as unknown as AgentReceipt[];
		return c.json({ delegations: rows.map(view) });
	});
	app.post("/api/delegations/:id/cancel", c => {
		const r = row(c.req.param("id"));
		if (!r) return c.json({ error: "not_found" }, 404);
		const ok = cancelAgentReceipt(r.id, "已取消");
		if (ok) {
			try { runtime(r.target_agent_id, r.target_conversation_id).abort({ scope: "conversation" }); } catch { /* 目标已不在，取消已完成。 */ }
		}
		return c.json({ ok, delegation: view(row(r.id) ?? r) });
	});
	app.post("/api/delegations/:id/resume", async c => {
		const r = row(c.req.param("id"));
		if (!r) return c.json({ error: "not_found" }, 404);
		if (!["failed","interrupted","stalled"].includes(r.phase)) return c.json({ error: `当前状态是 ${r.phase}，只有失败、中断或疑似卡住的委派可以续跑` }, 400);
		if (r.retry_count >= r.max_retries) return c.json({ error: `这条委派已续跑 ${r.retry_count} 次，超过上限 ${r.max_retries}；请改用返工或新派一单` }, 409);
		const body = c.req.header("content-type")?.includes("json") ? await c.req.json().catch(() => ({})) as { note?: string } : {};
		const text = body.note?.trim() || "继续把这件事做完，并说明这次的关键结论。";
		const m = insertMessage({ agentId: r.target_agent_id, conversationId: r.target_conversation_id, role: "user", content: text });
		const reopened = reopenDelegation(r.id, "resume", m.id, body.note);
		observeReceiptSend(reopened.id, runtime(r.target_agent_id, r.target_conversation_id).send(text, [], { messageId: m.id, delegated: true }));
		return c.json({ ok: true, delegation: view(row(r.id) ?? reopened) });
	});
}
