import { db, now, uid } from "../db.ts";
import { dayKey } from "../proactive-policy.ts";
import { listMessages } from "../messages.ts";
import { itemRow } from "../work-items/store.ts";
import { append, atomic, emitOneAgentEvent } from "./events.ts";
import { flag, homeConfig, HomeError, requireOpen, setEnabled } from "./home.ts";
import { canChange, planOf } from "./work-view.ts";
import { reportMode } from "./habits.ts";

export function clientKey(value: unknown): string {
	if (typeof value !== "string" || !/^[\w.:-]{1,128}$/.test(value)) throw new HomeError("请提供有效的收件标识。");
	return value;
}
function roll(reason: string, key?: string) {
	const h = homeConfig(), id = uid("seg"), t = now();
	let divider = null;
	if (h.activeSegmentId) {
		db.prepare("UPDATE one_agent_segments SET closed_at=?,focus_work_id=NULL WHERE id=?").run(t,h.activeSegmentId);
		divider = append("system",reason,{ kind: "turn_page", segmentId: id }).id;
	}
	db.prepare(`INSERT INTO one_agent_segments(id,ordinal,ephemeral,opened_at,divider_id,client_id)
		VALUES(?,(SELECT COALESCE(MAX(ordinal),-1)+1 FROM one_agent_segments),?,?,?,?)`).run(id,+h.ephemeralMode,t,divider,key ?? null);
	db.prepare("UPDATE one_agent_home SET active_segment_id=? WHERE id=1").run(id);
	emitOneAgentEvent("segment.opened",{ segmentId: id, dividerId: divider });
	return id;
}
export function configure(b: Record<string,unknown>) {
	return atomic(() => {
		const prior = homeConfig();
		if (b.enabled !== undefined) setEnabled(flag(b.enabled));
		if (b.reportMode !== undefined) reportMode(b.reportMode);
		if (b.ephemeralMode !== undefined) db.prepare("UPDATE one_agent_home SET ephemeral_mode=? WHERE id=1").run(+flag(b.ephemeralMode));
		const h = homeConfig();
		if (h.agentId && (!h.activeSegmentId || prior.ephemeralMode !== h.ephemeralMode)) {
			roll(h.ephemeralMode ? "只聊这一次 · 不记入关于我" : "临时聊天已结束");
		}
		emitOneAgentEvent("config.changed",{ enabled: h.enabled });
		return homeConfig();
	});
}
export function turnPage(key?: unknown) {
	return atomic(() => {
		const k = key === undefined ? undefined : clientKey(key);
		const old = k && db.prepare("SELECT id FROM one_agent_segments WHERE client_id=?").get(k);
		if (old) return { segmentId: old.id, config: homeConfig() };
		requireOpen();
		return { segmentId: roll("翻篇 · 后台事项继续",k), config: homeConfig() };
	});
}
export function focus(segmentId: string) {
	return db.prepare("SELECT focus_work_id FROM one_agent_segments WHERE id=?").get(segmentId)?.focus_work_id as string | null;
}
export function focusOn(segmentId: string, id: string | null) {
	db.prepare("UPDATE one_agent_segments SET focus_work_id=? WHERE id=? AND closed_at IS NULL").run(id,segmentId);
}

export interface Command {
	id:string; client_id:string; digest:string; message_id:string; segment_id:string; ephemeral:number; created_at:number;
	kind:string; status:string; work_id:string|null; revision:number|null; reply_id:string|null;
	prev_id:string|null; prev_revision:number|null; rollback_json:string|null; external_effects:string; fix:string|null;
}
export type Fix = "separate_task" | "merge_prev" | "draft_only";
type FixInputs = Pick<Command,"id"|"kind"|"work_id"|"fix"|"revision"|"prev_id"|"prev_revision"|"ephemeral"|"external_effects"> &
	{rollback_json:string|number|null};
/** 收件、重投、时间线和纠错写事务共用；不信任客户端回传的按钮列表。 */
export function availableFixes(c:FixInputs, work = c.work_id ? itemRow(c.work_id) : undefined): Fix[] {
	if (c.fix || JSON.parse(c.external_effects).length || !c.work_id || !work || work.scope_kind !== "private" ||
		!canChange(work) || work.revision !== c.revision || planOf(work).commandId !== c.id ||
		!["new","supplement","revise_deliverable"].includes(c.kind)) return [];
	const fixes: Fix[] = [];
	if (c.kind === "supplement" && c.rollback_json) fixes.push("separate_task");
	if (c.kind === "new" && c.prev_id && c.prev_id !== c.work_id) {
		const prev = itemRow(c.prev_id);
		if (prev?.scope_kind === "private" && prev.conversation_id === work.conversation_id && prev.revision === c.prev_revision &&
			canChange(prev) && planOf(prev).ephemeral === !!c.ephemeral) fixes.push("merge_prev");
	}
	return [...fixes,"draft_only"];
}

export function timeline(beforeSeq?: number, limit = 50) {
	const { agentId, conversationId } = homeConfig();
	if (!agentId || !conversationId) return { messages: [], hasMore: false, nextBeforeSeq: null };
	const before = beforeSeq === undefined ? undefined : db.prepare("SELECT created_at FROM messages WHERE rowid=? AND conversation_id=?").get(beforeSeq,conversationId);
	if (beforeSeq !== undefined && !before) throw new HomeError("这不是主会话的分页位置。");
	const batch = listMessages(agentId,{ conversationId, before: before ? Number(before.created_at) : undefined, beforeSeq, limit: limit+1 });
	const messages = batch.slice(-limit).map(m => {
		const cmd = m.role === "user" ? db.prepare(`SELECT id,kind,work_id,fix,revision,
			prev_id,prev_revision,ephemeral,external_effects,length(rollback_json) AS rollback_json
			FROM one_agent_commands WHERE message_id=?`).get(m.id) as FixInputs | undefined : undefined;
		const workId = cmd ? cmd.work_id : m.meta?.workId;
		const task = typeof workId === "string" && itemRow(workId);
		const revision = cmd?.revision ?? m.meta?.revision;
		const valid = task && task.scope_kind === "private";
		const current = valid && task.revision === revision;
		const ref = valid && db.prepare("SELECT id,title FROM one_agent_deliverables WHERE work_id=? AND revision=?").get(task.id,Number(revision));
		return { ...m, createdAt: m.created_at, day: dayKey(m.created_at), text: m.content,
			command: cmd && { id: cmd.id, kind: cmd.kind, workId: cmd.work_id, fix: cmd.fix, revision: cmd.revision, availableFixes: availableFixes(cmd,task || undefined) },
			workItem: valid ? { id: task.id, title: task.title, status: task.status, revision: task.revision } : null,
			pendingDecision: current && task.needs_user ? JSON.parse(task.needs_user) : null, deliverable: ref || null };
	});
	return { messages, hasMore: batch.length > limit, nextBeforeSeq: batch.length > limit ? messages[0].seq : null };
}
