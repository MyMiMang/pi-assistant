/** 单聊发送：普通消息、派单、显式关联续跑共用幂等、引用、附件和技能校验。 */
import type { Hono } from "hono";
import { by, type Env } from "./common.ts";
import { validateReceipt, validVersion } from "./agent-receipts.ts";
import { withReceipt } from "../agent-receipts.ts";
import { createDispatch, resumeDispatch, sendUserInput } from "../agent-runtime/delegation-actions.ts";
import { DelegationConflict } from "../agent-runtime/delegation-store.ts";
import { isSessionCompacting } from "../pi-adapter/index.ts";
import { isStopCommand } from "../interject.ts";
import { attachmentInputFor, fileInfo, getFile } from "../files.ts";
import { getMessageByClientId, insertMessage, listMessages } from "../messages.ts";
import { currentConversation, getConversation } from "../conversations.ts";
import { getAgent, runtime } from "../runtime.ts";
import { resolveSelectedSkills } from "../skill-scope.ts";
import { buildReplySnapshot, formatQuotedContext, ReplyError, resolveReplyTarget } from "../replies.ts";

export function mountAgentMessageRoutes(app: Hono<Env>) {
	app.get("/api/agents/:id/messages", (c) => {
		const before = c.req.query("before");
		const beforeSeq = c.req.query("beforeSeq");
		const after = c.req.query("after");
		const afterSeq = c.req.query("afterSeq");
		return c.json(
			listMessages(c.req.param("id"), { compact: c.req.query("compact")==="1",
				conversationId: c.req.query("conversation") || undefined,
				before: before ? Number(before) : undefined,
				// 稳定游标：同一毫秒的多条消息不会被分页边界跳过 / 重复；不传时保持旧行为
				beforeSeq: beforeSeq ? Number(beforeSeq) : undefined,
				// 前向分页（历史窗口「加载较新消息」）：与 before 对称的复合游标，不传时保持旧行为
				after: after ? Number(after) : undefined,
				afterSeq: afterSeq ? Number(afterSeq) : undefined,
				limit: Number(c.req.query("limit") ?? 200),
			}),
		);
	});
	app.post("/api/agents/:id/messages", async (c) => {
		const id = c.req.param("id");
		if (!getAgent(id)) return c.json({ error: "not_found" }, 404);
		const b = await c.req.json<{ text: string; attachments?: string[]; conversationId?: string; replyToId?: string; clientId?: string; skills?: unknown; receipt?: unknown; delegated?: boolean; continueDelegationId?: string; expectedVersion?: number }>().catch(() => null);
		if (!b || typeof b !== "object" || Array.isArray(b) || !validVersion(b.expectedVersion)
			|| [b.text,b.clientId,b.conversationId,b.replyToId].some(x => x != null && typeof x !== "string")
			|| (b.attachments != null && (!Array.isArray(b.attachments) || b.attachments.some(x => typeof x !== "string"))))
			return c.json({error:"invalid_parameters"},400);
		const link = b.continueDelegationId;
		if (link !== undefined && ((b.clientId != null && !b.clientId.trim()) || typeof link !== "string" || !link.trim() || b.receipt !== undefined))
			return c.json({error:"invalid_delegation"},400);
		if (link && b.conversationId !== undefined && (!b.conversationId || getConversation(b.conversationId)?.agent_id !== id))
			return c.json({error:"委派不属于当前目标对话"},409);
		if (b.delegated !== undefined && typeof b.delegated !== "boolean") return c.json({ error: "invalid_delegated" }, 400);
		const conv = b.conversationId && getConversation(b.conversationId)?.agent_id === id ? b.conversationId : currentConversation(id);
		// 幂等：同 clientId 重复投递直接返回已存在的那条，不再唤醒（也不再校验技能，重试幂等优先）
		if (b.clientId) {
			const dup = getMessageByClientId({ conversationId: conv, clientId: b.clientId });
			if (dup && link && dup.meta.delegationId !== link) return c.json({error:"消息已用于其他任务"},409);
			if (dup) return c.json(withReceipt(dup));
		}
		const receipt = b.receipt === undefined ? undefined : validateReceipt(b.receipt, id, conv);
		if (receipt && "error" in receipt) return c.json(receipt.error, receipt.status);
		// 本次选用技能：只接受 canonical id，服务端按该助理分配表重新校验（fail closed，不自动启用、不接受路径 / 正文）
		let selectedSkills: NonNullable<ReturnType<typeof resolveSelectedSkills>> = [];
		if (b.skills !== undefined) {
			if (!Array.isArray(b.skills) || !b.skills.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200)) return c.json({ error: "invalid_skills" }, 400);
			// 第一版一次只选一个：Pi 原生 `/skill:` 只展开开头一个命令
			if (b.skills.length > 1) return c.json({ error: "本次只能选一个技能", code: "too_many_skills" }, 400);
			const resolved = resolveSelectedSkills(id, b.skills as string[]);
			if (!resolved) return c.json({ error: "技能未启用或不存在", code: "skill_not_enabled" }, 400);
			selectedSkills = resolved;
		}
		// 引用：服务端解析，失败 fail closed（不落库、不唤醒）
		let snapshot = null;
		if (b.replyToId) {
			try {
				const target = resolveReplyTarget({ scope: { kind: "conversation", id: conv }, messageId: b.replyToId });
				snapshot = buildReplySnapshot(target, { kind: "conversation", id: conv });
			} catch (e) {
				if (e instanceof ReplyError) return c.json({ error: e.message, code: e.code }, e.status as 400 | 403 | 404);
				throw e;
			}
		}
		const files = (b.attachments ?? []).map(getFile).filter((f) => f && f.agent_id === id) as NonNullable<ReturnType<typeof getFile>>[];
		if (files.length !== (b.attachments?.length ?? 0)) return c.json({ error: "部分附件已不可用；本次未送达。" }, 400);
		const text = (b.text ?? "").slice(0, 100_000);
		if (!text.trim() && !files.length) return c.json({ error: "empty" }, 400);
		if (isSessionCompacting(runtime(id, conv).session) && (!isStopCommand(text) || files.length)) return c.json({ error: "正在整理上下文，本次未发送。请等整理结束后再发送。" }, 409);
		if (link && !files.length && isStopCommand(text)) return c.json({error:"停止指令不能用于续跑"},400);
		const delegated = !!(receipt || link || (b.delegated ?? /^【[^】]*(?:总管|派单|审查|整改)[^】]*】/.test(text.trimStart())));
		const input = { agentId:id, conversationId:conv, role:"user" as const, content:text, replyToId:b.replyToId ?? null,
			replySnapshot:snapshot, clientId:b.clientId ?? null, meta: { attachments:files.map(fileInfo), from:by(c),
				...(b.replyToId ? { replyTo:b.replyToId } : {}), ...(delegated ? {delegated:true} : {}) } };
		let dispatch;
		try {
			if (link) dispatch = resumeDispatch(link,"resume",input,b.expectedVersion);
			else if (receipt?.value) dispatch = createDispatch(input,receipt.value);
		} catch (e) {
			if (e instanceof DelegationConflict) return c.json({error:e.message},link ? 409 : e.status);
			throw e;
		}
		const msg = dispatch?.msg ?? insertMessage(input);
		const registered = dispatch?.receipt;
		const r = runtime(id,conv);
		const busy = r.busy;
		sendUserInput(r,text,files.map(f => attachmentInputFor(id,f)), {
			messageId:msg.id, receiptSource:registered?.source_message_id, delegated,
			quote:snapshot ? formatQuotedContext(snapshot) : undefined, skills:selectedSkills.length ? selectedSkills : undefined,
		},registered);
		return c.json(withReceipt(busy ? { ...msg, meta: { ...msg.meta, delivery: isStopCommand(text) && !files.length ? "stop" : "queued" } } : msg));
	});
}
