import { db, now } from "../db.ts";
import { bus } from "../bus.ts";
import { insertMessage } from "../messages.ts";
import { afterCommit } from "../agent-runtime/delegation-store.ts";
import { homeConfig } from "./home.ts";
export { afterCommit, receiptTransaction as atomic } from "../agent-runtime/delegation-store.ts";

/** 广播只携带变更定位；持久游标独立于进程内临时总线序号。 */
export function emitOneAgentEvent(kind: string, payload: Record<string, unknown>) {
	const row = db.prepare("INSERT INTO one_agent_events(kind,payload,created_at) VALUES(?,?,?)").run(kind, JSON.stringify(payload), now());
	const eventSeq = Number(row.lastInsertRowid);
	afterCommit(() => bus.emit({ type: "one_agent.event", eventSeq, kind, payload }));
	return eventSeq;
}
export function eventsAfter(after: number) {
	const rows = db.prepare("SELECT seq,kind,payload FROM one_agent_events WHERE seq>? ORDER BY seq LIMIT 201").all(after);
	const events = rows.slice(0, 200).map(r => ({ type: "one_agent.event", seq: Number(r.seq), kind: r.kind, payload: JSON.parse(String(r.payload)) }));
	return { events, hasMore: rows.length > 200, nextSeq: events.at(-1)?.seq ?? after, lastEventSeq: homeConfig().lastEventSeq };
}
export function append(role: "system" | "user" | "assistant", content: string, meta: Record<string, unknown>, clientId?: string) {
	const h = homeConfig();
	const msg = insertMessage({ agentId: h.agentId!, conversationId: h.conversationId!, roomId: null, role, content,
		meta: { segmentId: h.activeSegmentId, ephemeral: h.ephemeralMode, ...meta }, clientId },
		m => afterCommit(() => bus.emit({ type: "message.created", message: m })));
	emitOneAgentEvent("timeline.appended", { messageId: msg.id, workId: meta.workId, commandId: meta.commandId });
	return msg;
}
