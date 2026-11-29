import type { Hono } from "hono";
import type { Env } from "./common.ts";
import { getConversation } from "../conversations.ts";
import { requests } from "../requests.ts";
import { runtime } from "../runtime.ts";
import { compactionProgressMessage } from "../agent-runtime/compaction-effects.ts";

const validCompactOperation = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,80}$/.test(id);

export function mountCompactionRoutes(app: Hono<Env>) {
	/** 手动整理上下文（Pi compaction）。可选 body { instructions }：只影响摘要请求（希望保留什么），
	 *  不进主会话 system prompt、不改变权限 / 安全策略；缺省 / 空串 = 原行为。 */
	app.post("/api/conversations/:cid/compact/cancel", (c) => {
		const conv = getConversation(c.req.param("cid"));
		if (!conv) return c.json({ error: "not_found" }, 404);
		runtime(conv.agent_id, conv.id).session?.abortCompaction();
		return c.json({ ok: true });
	});
	app.get("/api/conversations/:cid/compact/question", (c) => {
		const conv = getConversation(c.req.param("cid"));
		if (!conv) return c.json({ error: "not_found" }, 404);
		const operationId = c.req.query("operationId");
		if (!validCompactOperation(operationId)) return c.json({ error: "invalid_operation_id" }, 400);
		c.header("Cache-Control", "no-store");
		return c.json({ question: requests.manualCompactionQuestion(conv.agent_id, conv.id, operationId), progress: compactionProgressMessage(conv.agent_id, conv.id, operationId) });
	});
	app.post("/api/conversations/:cid/compact", async (c) => {
		const conv = getConversation(c.req.param("cid"));
		if (!conv) return c.json({ error: "not_found" }, 404);
		const b = await c.req.json<{ instructions?: unknown; operationId?: unknown }>().catch(() => ({}) as { instructions?: unknown; operationId?: unknown });
		if (b.operationId !== undefined && !validCompactOperation(b.operationId)) return c.json({ error: "invalid_operation_id" }, 400);
		if (b.instructions !== undefined && b.instructions !== null && typeof b.instructions !== "string") return c.json({ error: "invalid_instructions" }, 400);
		const raw = typeof b.instructions === "string" ? b.instructions : "";
		if (raw.length > 2000) return c.json({ error: "instructions_too_long" }, 400);
		try {
			return c.json({ ok: true, ...(await runtime(conv.agent_id, conv.id).compact(raw, b.operationId)) });
		} catch (e) {
			return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
		}
	});
}
