import type { Env } from "./common.ts";
import type { Hono } from "hono";
import { db, now } from "../db.ts";
import { roomHooks } from "../agent-runtime/room-hooks.ts";
import { currentConversation, getConversation } from "../conversations.ts";
import { cancelAgentReceipt, delegationView, getAgentReceipt, redeliverReceipt, type AgentReceipt } from "../agent-receipts.ts";
import { attachMessage, cancelDispatch, handleReceipt, resumeDispatch, sendDispatch } from "../agent-runtime/delegation-actions.ts";
import { canReachCaller, checkedReceipt, DelegationConflict, overLimit } from "../agent-runtime/delegation-store.ts";

export const validVersion = (v: unknown) => v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v > 0);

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
	if (canReachCaller(cid,targetConv)) return invalid("receipt_cycle_detected");
	if (overLimit(cid,targetConv)) return invalid("receipt_limit_exceeded",429);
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

	app.get("/api/agents/:id/delegations", c => {
		const id = c.req.param("id");
		const conv = c.req.query("conversationId");
		const scope = c.req.query("scope") ?? "caller";
		const limit = Number(c.req.query("limit") ?? 30);
		if (!["caller","target","all"].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "invalid_query" }, 400);
		const roles = scope === "all" ? ["caller","target"] : [scope];
		const where = roles.map(prefix => `(${prefix}_agent_id=?${conv ? " AND "+prefix+"_conversation_id=?" : ""})`).join(" OR ");
		const args = roles.flatMap(() => conv ? [id,conv] : [id]);
		// limit 只截短普通历史；近期异常与目标侧可补关联的 24 小时窗口一致。
		const recent = now() - 24 * 60 * 60_000;
		const priority = `CASE WHEN status='pending' THEN 0
			WHEN (delivery_status='failed' AND handled_at IS NULL)
				OR (phase IN ('failed','interrupted') AND handled_at IS NULL AND superseded_by IS NULL AND updated_at>=?)
			THEN 1 ELSE 2 END`;
		const rows = db.prepare(`SELECT * FROM agent_receipts WHERE (${where}) ORDER BY ${priority}, updated_at DESC, rowid DESC
			LIMIT max(?, (SELECT COUNT(*) FROM agent_receipts WHERE (${where}) AND (${priority})<2))`)
			.all(...args, recent, limit, ...args, recent) as unknown as AgentReceipt[];
		return c.json({ delegations: rows.map(delegationView) });
	});

	for (const action of ["cancel", "resume", "attach-message", "redeliver", "handle"] as const) {
		app.post(`/api/delegations/:id/${action}`, async c => {
			const id = c.req.param("id");
			const initial = getAgentReceipt(id);
			if (!initial) return c.json({ error:"not_found" },404);
			const raw = await c.req.text();
			let body: { expectedVersion?: number; messageId?: string; note?: string; handled?: boolean };
			try { body = raw ? JSON.parse(raw) : {}; }
			catch { return c.json({ error:"invalid_json" },400); }
			if (!body || typeof body !== "object" || Array.isArray(body) || !validVersion(body.expectedVersion)
				|| (body.note !== undefined && typeof body.note !== "string")
				|| (body.handled !== undefined && typeof body.handled !== "boolean"))
				return c.json({ error:"invalid_parameters" },400);
			try {
				const r = checkedReceipt(id,body.expectedVersion);
				if (r.execution_gen !== initial.execution_gen) throw new DelegationConflict();
				let updated: AgentReceipt;
				switch (action) {
					case "cancel": {
						const result = await cancelDispatch(r,"已取消");
						return c.json({ ...result, delegation:delegationView(getAgentReceipt(id) ?? r) });
					}
					case "attach-message":
						if (typeof body.messageId !== "string" || !body.messageId.trim()) return c.json({error:"invalid_message"},400);
						updated = attachMessage(id,body.messageId,r.state_version);
						break;
					case "resume": {
						const dispatch = resumeDispatch(id,"resume",{
							agentId:r.target_agent_id, conversationId:r.target_conversation_id, role:"user",
							content:body.note?.trim() || "继续把这件事做完，并说明这次的关键结论。",
						},r.state_version);
						sendDispatch(dispatch);
						updated = dispatch.receipt;
						break;
					}
					case "handle": updated = handleReceipt(id,body.handled ?? true,r.state_version); break;
					case "redeliver": updated = redeliverReceipt(id,r.state_version); break;
				}
				return c.json({ok:true,delegation:delegationView(updated)});
			} catch (e) {
				if (e instanceof DelegationConflict) return c.json({error:e.message},e.status);
				throw e;
			}
		});
	}
}
