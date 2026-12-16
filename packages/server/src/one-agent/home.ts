import { db, now, uid } from "../db.ts";
import "./schema.ts";

export class HomeError extends Error {
	constructor(message: string, readonly status: 400 | 404 | 409 | 403 = 400, readonly code = "invalid_parameters") { super(message); }
}
export function conflict(message = "状态已更新，请刷新后再操作。", code = "stale_revision"): never {
	throw new HomeError(message, 409, code);
}
export function required(value: unknown, max = 100_000): string {
	if (typeof value !== "string" || !value.trim() || value.length > max) throw new HomeError("输入为空或过长。");
	return value.trim();
}
export function flag(value: unknown): boolean {
	if (typeof value !== "boolean") throw new HomeError("开关值无效。");
	return value;
}
const binding = db.prepare("SELECT conversation_id,agent_id FROM one_agent_home WHERE id=1");
// 关闭后仍归新入口所有；不能退回普通聊天授权、自动恢复或群聊路径。
export function isOneAgentHomeConversation(id?: string | null) {
	return !!id && binding.get()?.conversation_id === id;
}
export function isHomeAgent(id?: string | null) {
	return !!id && binding.get()?.agent_id === id;
}
export const lastEventSeq = () => Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM one_agent_events").get()!.n);
export function homeConfig() {
	const r = db.prepare("SELECT * FROM one_agent_home WHERE id=1").get()!;
	return {
		enabled: !!r.enabled, agentId: r.agent_id as string | null, conversationId: r.conversation_id as string | null,
		reportMode: String(r.report_mode), mergedProgressCount: Number(r.merged_progress_count),
		ephemeralMode: !!r.ephemeral_mode, habitGen: Number(r.habit_gen),
		activeSegmentId: r.active_segment_id as string | null, lastEventSeq: lastEventSeq(),
	};
}
export function requireOpen() {
	const h = homeConfig();
	if (!h.enabled) conflict("唯一主会话入口已关闭，仍可查看和暂停在途事项。", "home_disabled");
	return h;
}

/** 只在配置短事务里调用。不征用默认助理、群成员或渠道当前对话。 */
export function setEnabled(enabled: boolean) {
	const h = homeConfig();
	if (enabled && !h.agentId) {
		const a = uid("home"), c = uid("c"), t = now();
		db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,conversation_id) VALUES(?,'Pi','Pi','#444444',?,?)").run(a,t,c);
		db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at,hidden) VALUES(?,?,'Pi',?,?,1)").run(c,a,t,t);
		db.prepare("UPDATE one_agent_home SET agent_id=?,conversation_id=? WHERE id=1").run(a,c);
	} else if (enabled && !db.prepare(`SELECT 1 FROM conversations c JOIN agents a ON a.id=c.agent_id
		WHERE c.id=? AND a.id=? AND c.hidden=1 AND a.conversation_id=c.id`).get(h.conversationId,h.agentId)) {
		conflict("私人入口绑定异常，请先核对原始记录。", "home_binding");
	}
	db.prepare("UPDATE one_agent_home SET enabled=? WHERE id=1").run(+enabled);
}
