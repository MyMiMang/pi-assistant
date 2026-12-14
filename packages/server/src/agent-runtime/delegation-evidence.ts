/** 回执证据只取本次执行。写入时带触发消息，旧库和无归属的历史输出按行号封口。 */
import { db } from "../db.ts";
import { owner, pending, turnSource, type AgentReceipt } from "./delegation-store.ts";

export function receiptWindow(r: AgentReceipt) {
	const where = `conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?)
		AND task_id IS NULL AND subagent_id IS NULL
		AND (json_extract(meta,'$.turnSource')=? OR (
			json_extract(meta,'$.turnSource') IS NULL AND role<>'user'
			AND (SELECT json_extract(meta,'$.delegationId') FROM messages WHERE id=?) IS NULL AND NOT EXISTS (
				SELECT 1 FROM messages u WHERE u.conversation_id=messages.conversation_id AND u.role='user'
				AND u.task_id IS NULL AND u.subagent_id IS NULL AND u.rowid>(SELECT rowid FROM messages WHERE id=?)
				AND u.rowid<messages.rowid AND COALESCE(json_extract(u.meta,'$.delegated'),0)=0)))
		AND (json_extract(meta,'$.delegationId') IS NULL OR json_extract(meta,'$.delegationId')=?)
		AND (? IS NULL OR rowid<=(SELECT rowid FROM messages WHERE id=?))`;
	const end = r.terminal_message_id ?? (r.status !== "pending" ? r.source_message_id : null);
	return { where, args: [r.target_conversation_id,r.source_message_id,r.source_message_id,r.source_message_id,r.source_message_id,r.id,end,end] };
}

type Output = { id: string; role: string; status: string; content: string; meta: string };
export function result(r: AgentReceipt) {
	const { where, args } = receiptWindow(r);
	const latest = (filter: string) => db.prepare(`SELECT id,role,status,content,meta FROM messages WHERE ${where}
		AND (${filter}) ORDER BY rowid DESC LIMIT 1`).get(...args) as Output | undefined;
	const valid = `(role='assistant' AND status='done' AND json_extract(meta,'$.system') IS NULL
		AND coalesce(json_extract(meta,'$.toolStep'),0)=0 AND (trim(content)!='' OR json_array_length(meta,'$.attachments')>0))
		OR (role='card' AND json_extract(meta,'$.kind')='project-delivery')`;
	const terminal = latest(`(role IN ('assistant','system') AND status IN ('error','interrupted')
		AND coalesce(json_extract(meta,'$.retried'),0)=0 AND coalesce(json_extract(meta,'$.supersededByCompaction'),0)=0) OR ${valid}`);
	const meta = JSON.parse(terminal?.meta ?? "{}");
	const error = terminal?.status === "error" ? String(meta.error || terminal.content || "目标执行失败") : undefined;
	const interrupted = terminal?.status === "interrupted";
	const recovery = latest("role='assistant' AND json_extract(meta,'$.compactionRecovering')=1");
	const recovering = !!(error && meta.retry && !meta.retryFailed) || (!error && !!recovery);
	const partial = error || interrupted ? terminal?.content || latest(valid)?.content : terminal?.content || meta.summary;
	const evidence = terminal ?? latest("role IN ('assistant','tool','system','card')");
	return {
		error, interrupted, recovering, terminalId: evidence?.id ?? r.source_message_id,
		done: terminal?.status === "done",
		summary: digest(partial || "") || "（对方未输出最终正文回复）",
	};
}

type WaitKind = NonNullable<AgentReceipt["waiting_kind"]>;
export type Waiting = { kind: WaitKind; ref: string; card: string | null };
const hasTable = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

/** 卡片有自己的身份；替换、撤销及重启均以真实请求和项目状态为准，不能只看等待文案。 */
export function pendingCard(r: AgentReceipt): Waiting | undefined {
	const { where,args } = receiptWindow(r);
	const card = db.prepare(`SELECT id, json_extract(meta,'$.requestId') AS requestId, json_extract(meta,'$.projectId') AS projectId
		FROM messages WHERE ${where} AND role='card' AND json_extract(meta,'$.status')='pending'
		AND json_extract(meta,'$.taskId') IS NULL ORDER BY rowid`).all(...args);
	for (const m of card) {
		if (m.requestId) {
			const req = db.prepare("SELECT kind FROM requests WHERE id=? AND conversation_id=? AND task_id IS NULL AND status='pending'")
				.get(m.requestId, r.target_conversation_id);
			if (req) return { kind: req.kind as WaitKind, ref: String(m.requestId), card: String(m.id) };
		}
		if (m.projectId && hasTable("chat_projects") && db.prepare(`SELECT 1 FROM chat_projects WHERE id=? AND conversation_id=? AND card_message_id=?
			AND (status='proposed' OR (status='active' AND draft IS NOT NULL))`).get(m.projectId,r.target_conversation_id,m.id))
			return { kind: "chat_project", ref: String(m.projectId), card: String(m.id) };
	}
	// 极早版本没有卡片指针。不能拿旧项目挡住新任务。
	if (hasTable("chat_projects")) {
		const p = db.prepare(`SELECT id FROM chat_projects WHERE conversation_id=? AND status='proposed' AND card_message_id IS NULL
			AND created_at>=(SELECT created_at FROM messages WHERE id=?) LIMIT 1`).get(r.target_conversation_id,r.source_message_id);
		if (p) return { kind: "chat_project", ref: String(p.id), card: null };
	}
}

/** 在执行的触发消息上记录真实依赖的 ID。它随消息一起清理，换代天然隔离。 */
export function linkWork(cid: string | null, id: string, source?: string) {
	if (!cid || !pending(cid).length) return;
	const r = owner(cid,source ?? turnSource(cid));
	if (!r?.started_at) return;
	db.prepare("UPDATE messages SET meta=json_set(meta,'$.delegationWork',json_insert(coalesce(json_extract(meta,'$.delegationWork'),'[]'),'$[#]',?)) WHERE id=?")
		.run(id,r.source_message_id);
}

export function workOwner(cid: string, id: string) {
	if (!pending(cid).length) return;
	const source = db.prepare(`SELECT m.id FROM messages m JOIN agent_receipts r ON r.source_message_id=m.id
		WHERE r.status='pending' AND r.target_conversation_id=? AND EXISTS
			(SELECT 1 FROM json_each(m.meta,'$.delegationWork') WHERE value=?) LIMIT 1`).get(cid,id);
	return source ? owner(cid,String(source.id)) : undefined;
}

function dependency(r: AgentReceipt) {
	const source = db.prepare(`SELECT created_at, json_extract(meta,'$.delegationWork') work,
		json_extract(meta,'$.delegated') linked FROM messages WHERE id=?`).get(r.source_message_id);
	const ids = new Set<string>(JSON.parse(String(source?.work ?? "[]")));
	// 旧库及补关联之前启动的作业没有来源标识，只允许同一时间窗内没有被别单认领的依赖。
	const legacy = !source?.linked;
	return (id:string, at:number) => ids.has(id) || (legacy && at >= Number(source?.created_at ?? r.created_at)
		&& !workOwner(r.target_conversation_id,id));
}

const blockers = {
	bg_jobs: "status='running'",
	subagents: "status IN ('queued','running','stalled') AND kind IS NULL",
	task_waits: "(status='waiting' OR (status='fired' AND delivery_status='pending'))",
	agent_receipts: "(status='pending' OR (status='fired' AND delivery_status='pending'))",
};
function matches(cid: string, table: keyof typeof blockers, clause:string, belongs?: ReturnType<typeof dependency>) {
	if (!hasTable(table)) return false;
	const conv = table === "agent_receipts" ? "caller_conversation_id" : "conversation_id";
	const time = table === "bg_jobs" ? "started_at" : "created_at";
	const sql = "SELECT id,"+time+" AS at FROM "+table+" WHERE "+conv+"=? AND "+clause;
	if (!belongs) return !!db.prepare(sql+" LIMIT 1").get(cid);
	return db.prepare(sql).all(cid).some(row => belongs(String(row.id),Number(row.at)));
}
export function hasPendingConversationWork(cid: string, r?: AgentReceipt, jobsOnly = false) {
	const belongs = r ? dependency(r) : undefined;
	for (const table of Object.keys(blockers) as (keyof typeof blockers)[]) {
		if (jobsOnly && table !== "bg_jobs") continue;
		if (matches(cid,table,blockers[table],belongs)) return true;
	}
	return false;
}
export function blockedDelivery(r: AgentReceipt) {
	return matches(r.target_conversation_id,"agent_receipts",
		"delivery_status='failed' AND handled_at IS NULL AND superseded_by IS NULL",dependency(r));
}

/** 归档工具记录行：整行丢弃，避免把真正的结论挤出摘要。 */
const ARCHIVED_LINE = /^\s*(\[Archived tool records?:[^\]]*\]|调用参数原文：.*|-\s.*->\s(ok|error)\b.*)$/;
/** 取正文里最后 2000 字作为摘要；先剔掉归档记录，保证末尾结论不被前段长文本截掉。 */
function digest(raw: string) {
	const kept = raw.split("\n").filter(l => !ARCHIVED_LINE.test(l)).join("\n").trim();
	const body = kept || raw.trim();
	return body.length > 2000 ? body.slice(-2000) : body;
}
