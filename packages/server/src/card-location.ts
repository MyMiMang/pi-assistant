/** Indexed card lookup; the durable subagent pointer survives restarts, while deleted/replaced cards invalidate memory. */
import { onExternalDbChange, db } from "./db.ts";
const cache = new Map<string, string>();
onExternalDbChange(() => { cache.clear(); });
function remember(key: string, id: string) {
 if (db.isTransaction) return;
 cache.delete(key); cache.set(key, id);
 if (cache.size > 2000) cache.delete(cache.keys().next().value!);
}
db.function("invalidate_card_location", () => { cache.clear(); return null; });
for (const event of ["DELETE", "UPDATE OF meta, role, conversation_id"]) db.exec(`CREATE TEMP TRIGGER card_location_${event.startsWith("DELETE") ? "delete" : "update"} AFTER ${event} ON main.messages WHEN OLD.role = 'card' ${event.startsWith("DELETE") ? "" : "AND (OLD.role IS NOT NEW.role OR OLD.conversation_id IS NOT NEW.conversation_id OR json_extract(OLD.meta,'$.kind') IS NOT json_extract(NEW.meta,'$.kind') OR json_extract(OLD.meta,'$.taskId') IS NOT json_extract(NEW.meta,'$.taskId') OR json_extract(OLD.meta,'$.subagentId') IS NOT json_extract(NEW.meta,'$.subagentId'))"} BEGIN SELECT invalidate_card_location(); END`);
export function bindSubagentCard(id: string, messageId: string, conversationId: string) {
 db.prepare("UPDATE subagents SET card_message_id=? WHERE id=?").run(messageId, id);
 remember(JSON.stringify(["subagent", id, conversationId]), messageId);
}
export function findTaskCard(kind: "task" | "subagent", id: string, conversationId?: string | null, savedId?: string | null): string | undefined {
 const key = JSON.stringify([kind, id, conversationId ?? null]);
 const cached = !db.isTransaction && cache.get(key);
 if (cached) return cached;
 const field = kind === "task" ? "taskId" : "subagentId";
 const predicate = `role = 'card' AND json_extract(meta, '$.kind') = '${kind}' AND json_extract(meta, '$.${field}') = ?${conversationId ? " AND conversation_id = ?" : ""}`;
 const args = conversationId ? [id, conversationId] : [id];
 const row = (savedId ? db.prepare(`SELECT id FROM messages WHERE id = ? AND ${predicate}`).get(savedId, ...args) : undefined) ?? db.prepare(`SELECT id FROM messages WHERE ${predicate} ORDER BY rowid DESC LIMIT 1`).get(...args);
 const found = (row as { id: string } | undefined)?.id;
 if (kind === "subagent" && found !== savedId) db.prepare("UPDATE subagents SET card_message_id=? WHERE id=?").run(found ?? null, id);
 if (found) remember(key, found);
 return found;
}
