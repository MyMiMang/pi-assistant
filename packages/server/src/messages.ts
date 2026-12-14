import { markdownToPlain } from "./channels/caps.ts";
import { stripThinking } from "./thinking.ts";
import { bus } from "./bus.ts";
import { currentConversation, touchConversation } from "./conversations.ts";
import { onExternalDbChange, db, now, uid } from "./db.ts";

/**
 * 引用快照（服务端生成，客户端只读）。见 docs/design/message-replies.md §3。
 * 只包含引用时刻的有界子集，不是原消息的完整复制；原消息删除时会被 scrub。
 */
export interface ReplySnapshot {
	messageId: string;
	/** 作者：user 的 id 为空串；assistant 的 id 为 agentId */
	author: { id: string; name: string; role: "user" | "assistant"; avatar?: string };
	/** 来源容器：群或单聊对话 */
	source: { kind: "room" | "conversation"; id: string };
	/** 原文摘录，≤2000 字符；不含 tool / system / 密钥 / 二进制 */
	excerpt: string;
	truncated: boolean;
	/** 快照生成后，原消息被编辑过 */
	edited: boolean;
	attachments?: { fileId: string; name: string; mime: string; size: number }[];
	createdAt: number;
	/** 原消息已被删除：excerpt / attachments 清空，仅保留“不可用”标记 */
	unavailable?: boolean;
}

/** 会话上一次调用读入了多少 token（取最近一条带用量的助理消息）。 */
export function lastContextTokens(conversationId: string, contextWindow?: number | null) {
	const u = (db.prepare("SELECT json_extract(meta, '$.usage') AS u FROM messages WHERE conversation_id = ? AND role = 'assistant' AND json_extract(meta, '$.usage') IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1").get(conversationId) as { u: string | null } | undefined)?.u;
	if (!u) return 0;
	const x = JSON.parse(u) as { input?: number; cacheRead?: number; cacheWrite?: number };
	const tokens = (x.input ?? 0) + (x.cacheRead ?? 0) + (x.cacheWrite ?? 0);
	return contextWindow && tokens > contextWindow ? 0 : tokens;
}

export interface MessageRow {
 search_text?: string | null;
 search_ready?: number;
	id: string;
	agent_id: string;
	conversation_id: string | null;
	task_id: string | null;
	subagent_id?: string | null;
	role: "user" | "assistant" | "tool" | "system" | "card";
	content: string;
	room_id?: string | null;
	meta: string;
	status: string;
	created_at: number;
	updated_at: number;
	reply_to_id?: string | null;
	reply_snapshot?: string | null;
	client_id?: string | null;
}
export type Message = Omit<MessageRow, "search_text" | "search_ready" | "meta" | "reply_to_id" | "reply_snapshot" | "client_id"> & {
	meta: Record<string, unknown>;
	clientId?: string | null;
	/** 被引用消息 id（无引用为 null） */
	replyToId?: string | null;
	/** 引用快照（无引用为 null） */
	reply?: ReplySnapshot | null;
};

const safeParse = <T>(s: string | null | undefined, fallback: T): T => {
	if (!s) return fallback;
	try {
		return JSON.parse(s) as T;
	} catch {
		return fallback;
	}
};

export const toMessage = (r: MessageRow): Message => {
	const { search_text, search_ready, reply_snapshot, client_id, reply_to_id, ...rest } = r;
	return { ...rest, clientId: client_id ?? null, meta: safeParse(r.meta, {}), replyToId: reply_to_id ?? null, reply: safeParse<ReplySnapshot | null>(reply_snapshot, null) };
};

/** 对话 → 群（成员的群内隐藏对话）。缓存：对话归属不会变（有界 LRU） */
const MAX_ROOM_OF_CONV = 2000;
const roomOfConv = new Map<string, string | null>();
onExternalDbChange(() => { roomOfConv.clear(); });
export const forgetRoomConversation = (conv: string | null | undefined) => void (conv && roomOfConv.delete(conv));
// Every SQL membership writer (including recovery and tests) invalidates both old and new bindings.
db.function("forget_room_conversation", (conv) => { forgetRoomConversation(conv == null ? null : String(conv)); return null; });
for (const table of ["room_members", "work_exec_conversations"]) for (const event of ["INSERT", "UPDATE", "DELETE"]) {
 const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"];
 db.exec(`CREATE TEMP TRIGGER room_cache_${table}_${event} AFTER ${event} ON main.${table} BEGIN ${rows.map(row => `SELECT forget_room_conversation(${row}.conversation_id);`).join(" ")} END`);
}
export const _roomOfConvSize = () => roomOfConv.size;
export function roomOfConversation(conv: string | null | undefined): string | null {
	if (!conv) return null;
	if (!db.isTransaction && roomOfConv.has(conv)) {
		const cached = roomOfConv.get(conv)!;
		roomOfConv.delete(conv);
		roomOfConv.set(conv, cached);
		return cached;
	}
	// 群成员的群内会话，或长期任务在负责人自己会话里的执行（进展发回来源群）
	const r =
		(db.prepare("SELECT room_id FROM room_members WHERE conversation_id = ?").get(conv) as { room_id: string } | undefined)?.room_id ??
		(db.prepare("SELECT room_id FROM work_exec_conversations WHERE conversation_id = ?").get(conv) as { room_id: string | null } | undefined)?.room_id ??
		null;
	if (!db.isTransaction) {
		roomOfConv.set(conv, r);
		if (roomOfConv.size > MAX_ROOM_OF_CONV) roomOfConv.delete(roomOfConv.keys().next().value!);
	}
	return r;
}

function searchFields(role: string, content: string, task?: string | null, subagent?: string | null) {
 if (role !== "assistant" || task || subagent || !content) return { search_text: null, search_ready: 0 };
 const plain=markdownToPlain(stripThinking(content),{visibleLabelsOnly:true});
 return { search_text: plain===content?null:plain, search_ready:1 };
}
export function compactToolMessage<T extends Message>(m:T):T {
 if(m.role!=="tool" || m.status==="running") return m;
 const {args,result,nativeContent,locations,...rest}=m.meta;
 if([args,result,nativeContent,locations].every(v=>v===undefined)) return m;
 const a=args && typeof args==="object" ? args as Record<string,unknown> : {};
 const brief=String(a.command??a.path??a.url??a.title??a.question??a.pattern??"").slice(0,80);
 return {...m,meta:{...rest,detailCompact:true,...(brief?{brief}:{})}};
}

export function insertMessage(m: {
	agentId: string;
	/** 默认进入助理的当前对话 */
	conversationId?: string | null;
	taskId?: string | null;
	subagentId?: string | null;
	role: MessageRow["role"];
	content?: string;
	meta?: Record<string, unknown>;
	status?: string;
	/** 直接写进群（用户消息 / 群系统消息）；不传 = 按对话自动判断 */
	roomId?: string | null;
	/** 引用：被引用消息 id + 服务端生成的快照 */
	replyToId?: string | null;
	replySnapshot?: ReplySnapshot | null;
	/** 幂等键：同一容器内重复投递只落一条 */
	clientId?: string | null;
}, publish?: (message: Message) => void): Message {
	const t = now();
	const row: MessageRow = {
		id: uid("m"),
		agent_id: m.agentId,
		conversation_id: m.conversationId !== undefined || m.roomId ? (m.conversationId ?? null) : currentConversation(m.agentId),
		task_id: m.taskId ?? null,
		subagent_id: m.subagentId ?? null,
		role: m.role,
		content: m.content ?? "",
		meta: JSON.stringify(m.meta ?? {}),
		status: m.status ?? "done",
		created_at: t,
		updated_at: t,
		reply_to_id: m.replyToId ?? null,
		reply_snapshot: m.replySnapshot ? JSON.stringify(m.replySnapshot) : null,
		client_id: m.clientId ?? null,
	};
	Object.assign(row,searchFields(row.role,row.content,row.task_id,row.subagent_id));
	// 后台任务里产生的卡片也显示在群里（任务的 conversation_id 就是成员的群内对话）
	row.room_id = m.roomId !== undefined ? m.roomId : roomOfConversation(row.conversation_id);
	if (row.subagent_id) row.room_id = null;
	if (row.room_id && row.task_id && row.role !== "card") row.room_id = null;
	db.prepare(
		"INSERT INTO messages(id, agent_id, conversation_id, task_id, role, content, meta, status, created_at, updated_at, room_id, subagent_id, reply_to_id, reply_snapshot, client_id, search_text, search_ready) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	).run(
		row.id, row.agent_id, row.conversation_id, row.task_id, row.role, row.content, row.meta, row.status,
		row.created_at, row.updated_at, row.room_id ?? null, row.subagent_id ?? null,
		row.reply_to_id ?? null, row.reply_snapshot ?? null, row.client_id ?? null, row.search_text ?? null, row.search_ready ?? 0,
	);
	if (!row.task_id && !row.subagent_id && row.conversation_id && row.role !== "tool") touchConversation(row.conversation_id, row.role === "user" ? row.content : undefined);
	const msg = toMessage(row);
	if (publish) publish(msg);
	else bus.emit({ type: "message.created", message: msg });
	if (row.room_id) {
		if (row.role === "assistant" || row.role === "card") db.prepare("UPDATE rooms SET unread = unread + 1, updated_at = ? WHERE id = ?").run(t, row.room_id);
		else db.prepare("UPDATE rooms SET updated_at = ? WHERE id = ?").run(t, row.room_id);
	} else if (!row.task_id && !row.subagent_id && (row.role === "assistant" || row.role === "card")) db.prepare("UPDATE agents SET unread = unread + 1 WHERE id = ?").run(row.agent_id);
	return msg;
}

export function getMessage(id: string): Message | undefined {
	const r = db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
	return r ? toMessage(r) : undefined;
}

/** 幂等：同一容器（群 / 对话）+ clientId 已存在则返回那一条 */
export function getMessageByClientId(o: { roomId?: string | null; conversationId?: string | null; clientId: string }): Message | undefined {
	const r = o.roomId
		? (db.prepare("SELECT * FROM messages WHERE room_id = ? AND client_id = ? ORDER BY rowid DESC LIMIT 1").get(o.roomId, o.clientId) as MessageRow | undefined)
		: o.conversationId
			? (db.prepare("SELECT * FROM messages WHERE conversation_id = ? AND client_id = ? ORDER BY rowid DESC LIMIT 1").get(o.conversationId, o.clientId) as MessageRow | undefined)
			: undefined;
	return r ? toMessage(r) : undefined;
}

export function updateMessage(id: string, patch: { content?: string; meta?: Record<string, unknown>; status?: string }, emit = true) {
	const cur = getMessage(id);
	if (!cur) return;
	const meta = patch.meta ? { ...cur.meta, ...patch.meta } : cur.meta;
 const updatedAt=now(),serializedMeta=JSON.stringify(meta);
 if(patch.content !== undefined && patch.content !== cur.content) {
  const search=searchFields(cur.role,patch.content,cur.task_id,cur.subagent_id);
  db.prepare("UPDATE messages SET content=?,meta=?,status=?,updated_at=?,search_text=?,search_ready=? WHERE id=?")
   .run(patch.content,serializedMeta,patch.status??cur.status,updatedAt,search.search_text,search.search_ready,id);
 }else{
  db.prepare("UPDATE messages SET meta=?,status=?,updated_at=? WHERE id=?")
   .run(serializedMeta,patch.status??cur.status,updatedAt,id);
 }

	// 正文被改过：引用它的快照保留原版本，但标记 edited（用户可见）
	if ((cur.status === "streaming" && patch.status && patch.status !== "streaming") || (patch.content !== undefined && patch.content !== cur.content && cur.status !== "streaming")) markRepliesEdited(id);
	const next = emit ? getMessage(id)! : { ...cur, content: patch.content ?? cur.content, meta: JSON.parse(serializedMeta), status: patch.status ?? cur.status, updated_at: updatedAt };
	if (emit) bus.emit({ type: "message.updated", message: next });
	return next;
}

/** 把引用了某条消息的快照统一标记为“已编辑”（保留原摘录）。 */
export function markRepliesEdited(messageId: string) {
	const rows = db.prepare("SELECT id, reply_snapshot FROM messages WHERE reply_to_id = ?").all(messageId) as { id: string; reply_snapshot: string }[];
	for (const r of rows) {
		const snap = safeParse<ReplySnapshot | null>(r.reply_snapshot, null);
		if (!snap || snap.edited) continue;
		db.prepare("UPDATE messages SET reply_snapshot = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ ...snap, edited: true }), now(), r.id);
	}
}

/** 真删除一条消息：引用它的快照被 scrub，不保留已删除正文。 */
function scrubRepliesOf(messageId: string) {
	const rows = db.prepare("SELECT id, reply_snapshot FROM messages WHERE reply_to_id = ?").all(messageId) as { id: string; reply_snapshot: string }[];
	for (const r of rows) {
		const snap = safeParse<ReplySnapshot | null>(r.reply_snapshot, null);
		if (!snap) continue;
		const scrubbed: ReplySnapshot = { messageId: snap.messageId, author: snap.author, source: snap.source, excerpt: "", truncated: false, edited: snap.edited, createdAt: snap.createdAt, unavailable: true };
		db.prepare("UPDATE messages SET reply_snapshot = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(scrubbed), now(), r.id);
	}
}

export function deleteMessage(id: string) {
	const cur = getMessage(id);
	if (!cur) return;
	scrubRepliesOf(id);
	db.prepare("DELETE FROM messages WHERE id = ?").run(id);
	bus.emit({ type: "message.deleted", id, agentId: cur.agent_id, taskId: cur.task_id });
}

/**
 * 群消息（按插入顺序，稳定游标 before = rowid）。
 * rowid 单调递增，不受 created_at 相同影响：同一毫秒的多条消息不会在分页边界被跳过 / 重复。
 *
 * 前向分页（历史窗口「加载较新消息」）：`after=seq`，`rowid > after` 升序取回，不含游标本身。
 */
export function listRoomMessages(roomId: string, opts: { compact?: boolean; before?: number; after?: number; limit?: number } = {}) {
	const limit = Math.min(opts.limit ?? 200, 500);
	if (opts.after !== undefined) {
		const rows = db.prepare("SELECT rowid AS seq, * FROM messages WHERE room_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?").all(roomId, opts.after, limit) as unknown as (MessageRow & { seq: number })[];
		return rows.map((r) => (opts.compact ? compactToolMessage({ ...toMessage(r), seq:r.seq }) : { ...toMessage(r), seq:r.seq }));
	}
	const rows = db.prepare("SELECT rowid AS seq, * FROM messages WHERE room_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?").all(roomId, opts.before ?? Number.MAX_SAFE_INTEGER, limit) as unknown as (MessageRow & { seq: number })[];
	return rows.reverse().map((r) => (opts.compact ? compactToolMessage({ ...toMessage(r), seq:r.seq }) : { ...toMessage(r), seq:r.seq }));
}

/**
 * 单聊 / 后台任务消息。倒序取回后反转为正序展示。
 *
 * 游标语义：
 *  - 传 `beforeSeq`（推荐，新客户端）：按 `(created_at, rowid)` 复合游标，稳定，不跳不重；
 *  - 只传 `before`（旧客户端 / 旧接口契约）：沿用 `created_at < before`，行为不变；
 *  - 传 `after` / `afterSeq`：**前向分页**（历史窗口「加载较新消息」），同一复合游标升序取更新的，不含游标本身；
 *  - 都不传：从最新一页开始。
 * 每条返回带 `seq`（rowid），供客户端下一页复用。
 */
export function listMessages(agentId: string, opts: { compact?: boolean; taskId?: string | null; conversationId?: string; before?: number; beforeSeq?: number; after?: number; afterSeq?: number; limit?: number }) {
	const conv = opts.conversationId ?? currentConversation(agentId);
	const limit = Math.min(opts.limit ?? 200, 500);
	if (opts.taskId) {
		const rows = db.prepare("SELECT rowid AS seq, * FROM messages WHERE (task_id = ? OR subagent_id = ?) AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(opts.taskId, opts.taskId, opts.before ?? Number.MAX_SAFE_INTEGER, limit) as unknown as (MessageRow & { seq: number })[];
		return rows.reverse().map((r) => (opts.compact ? compactToolMessage({ ...toMessage(r), seq:r.seq }) : { ...toMessage(r), seq:r.seq }));
	}
	if (opts.after !== undefined || opts.afterSeq !== undefined) {
		const fwdComposite = opts.afterSeq !== undefined;
		const fwdFilter = fwdComposite ? "(created_at > ? OR (created_at = ? AND rowid > ?))" : "created_at > ?";
		const fwdParams: number[] = fwdComposite ? [opts.after ?? 0, opts.after ?? 0, opts.afterSeq!] : [opts.after ?? 0];
		const fwdRows = db
			.prepare(`SELECT rowid AS seq, * FROM messages WHERE agent_id = ? AND conversation_id = ? AND task_id IS NULL AND subagent_id IS NULL AND ${fwdFilter} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
			.all(agentId, conv, ...fwdParams, limit) as unknown as (MessageRow & { seq: number })[];
		return fwdRows.map((r) => (opts.compact ? compactToolMessage({ ...toMessage(r), seq:r.seq }) : { ...toMessage(r), seq:r.seq }));
	}
	const composite = opts.beforeSeq !== undefined;
	const filter = composite ? "(created_at < ? OR (created_at = ? AND rowid < ?))" : "created_at < ?";
	const params: number[] = composite ? [opts.before ?? Number.MAX_SAFE_INTEGER, opts.before ?? Number.MAX_SAFE_INTEGER, opts.beforeSeq!] : [opts.before ?? Number.MAX_SAFE_INTEGER];
	const rows = db
		.prepare(`SELECT rowid AS seq, * FROM messages WHERE agent_id = ? AND conversation_id = ? AND task_id IS NULL AND subagent_id IS NULL AND ${filter} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
		.all(agentId, conv, ...params, limit) as unknown as (MessageRow & { seq: number })[];
	return rows.reverse().map((r) => (opts.compact ? compactToolMessage({ ...toMessage(r), seq:r.seq }) : { ...toMessage(r), seq:r.seq }));
}

/**
 * 用户撤回了一条还没送达的消息：原地变成一条灰色系统提示（role=system，meta.recalled），原文放进 meta.recalledText 供「重新编辑」。
 * 变成 system 后，群转录 / 最近用户消息 / 预览这些按 role='user' 读消息的地方自然不再看到它。
 */
export function markRecalled(id: string) {
	const cur = getMessage(id);
	if (!cur) return;
	const meta = { recalled: true, kind: "recalled", recalledText: cur.content, from: cur.meta.from };
	db.prepare("UPDATE messages SET search_text=NULL, search_ready=0, role = 'system', content = ?, meta = ?, status = 'done', updated_at = ? WHERE id = ?").run("用户撤回了一条消息", JSON.stringify(meta), now(), id);
	const next = getMessage(id)!;
	bus.emit({ type: "message.updated", message: next });
	return next;
}
