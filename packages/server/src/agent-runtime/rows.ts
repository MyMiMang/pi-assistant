import { isHomeAgent } from "../one-agent/home.ts";
/** 助理 / 后台任务的库表行与读写（runtime 各模块共用）。 */
import { findTaskCard } from "../card-location.ts";
import { createHash } from "node:crypto";
import { bus } from "../bus.ts";
import { db } from "../db.ts";
import { updateMessage } from "../messages.ts";

export interface AgentRow {
	id: string;
	name: string;
	avatar: string;
	color: string;
	persona: string;
	description: string;
	model_provider: string | null;
	model_id: string | null;
	thinking: string | null;
	thinking_explicit?: number;
	/** 请求级 Fast（0/1）：主会话 / 群成员 / 后台 / 定时都用它，与 thinking 独立 */
	fast: number | null;
	status: string;
	session_file: string | null;
	unread: number;
	sort: number;
	created_at: number;
	conversation_id: string | null;
	memory_provider: string | null;
	folder_id: string | null;
}
export interface TaskRow {
	id: string;
	agent_id: string;
	title: string;
	instructions: string;
	status: string;
	session_file: string | null;
	result: string | null;
	error: string | null;
	created_at: number;
	started_at: number | null;
	finished_at: number | null;
	conversation_id: string | null;
	routine_run_id: string | null;
	kind?: string | null;
	/** 旧 tasks 表的续跑方式（迁移时带进 subagents.resume） */
	resume?: number;
}

export const getAgent = (id: string) => db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as AgentRow | undefined;
export const getClassicAgent = (id: string) => isHomeAgent(id) ? undefined : getAgent(id);
export const listAgents = () => db.prepare("SELECT * FROM agents WHERE id IS NOT (SELECT agent_id FROM one_agent_home WHERE id=1) ORDER BY sort, created_at").all() as unknown as AgentRow[];

export function setAgentStatus(id: string, status: string) {
	db.prepare("UPDATE agents SET status = ? WHERE id = ?").run(status, id);
	bus.emit({ type: "agent.status", agentId: id, status });
}
/** 帮手状态变了：同步聊天里 kind=task 卡片（旧后台任务 / 主会话派的帮手卡片）上的状态（界面列表直接听 subagent.updated）。 */
const MAX_CARD_SYNC = 500;
const lastCardSync = new Map<string, string>();
const lastCardIds = new Map<string, string>();
export const _cardSyncSnapshot = () => new Map(lastCardSync);
export const _resetCardSync = () => { lastCardSync.clear(); lastCardIds.clear(); };
export function syncTaskCard(t: TaskRow) {
	const card = findTaskCard("task", t.id, t.conversation_id);
	// 帮手每次有动静都会发 subagent.updated：复用卡片定位缓存；卡片和状态 / 结果 / 错误都没变就不重复写卡片
	const sig = createHash("sha256").update(t.status).update("\u0000").update(t.result ?? "").update("\u0000").update(t.error ?? "").digest("hex");
	if (lastCardSync.get(t.id) === sig && lastCardIds.get(t.id) === card) {
		lastCardSync.delete(t.id);
		lastCardSync.set(t.id, sig);
		return;
	}
	lastCardSync.delete(t.id);
	lastCardSync.set(t.id, sig);
	if (card) lastCardIds.set(t.id, card); else lastCardIds.delete(t.id);
	if (lastCardSync.size > MAX_CARD_SYNC) { const oldest = lastCardSync.keys().next().value!; lastCardSync.delete(oldest); lastCardIds.delete(oldest); }
	if (card) updateMessage(card, { meta: { status: t.status, result: t.result, error: t.error } });
}
