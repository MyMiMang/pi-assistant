import type { Env } from "./common.ts";
import type { Hono } from "hono";
import { db } from "../db.ts";
import { roomHooks } from "../agent-runtime/room-hooks.ts";
import { currentConversation, getConversation } from "../conversations.ts";
import { cancelAgentReceipt, getAgentReceipt } from "../agent-receipts.ts";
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
}
