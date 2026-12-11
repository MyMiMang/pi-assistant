import { markdownToPlain } from "./channels/caps.ts";
import { stripThinking } from "./thinking.ts";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { ensureChannelHandlesSchema } from "./pi-adapter/cli-models/handle-store.ts";
import { migrateMemoryCategories } from "./memory/category-schema.ts";

export const db = new DatabaseSync(config.dbPath);
db.exec(`
PRAGMA busy_timeout = 10000;
PRAGMA journal_mode = WAL;
PRAGMA wal_autocheckpoint = 1000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA cache_size = -32768;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 134217728;
`);
const schemaVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
export const now = () => Date.now();
export const uid = (p: string) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
if (schemaVersion < 1) {
db.exec("BEGIN IMMEDIATE");
try {
db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL, color TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT '', model_provider TEXT, model_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle', session_file TEXT, unread INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_id TEXT, role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'done',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_agent ON messages(agent_id, created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT NOT NULL,
  status TEXT NOT NULL, session_file TEXT, result TEXT, error TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_id TEXT, kind TEXT NOT NULL, tool_name TEXT,
  payload TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, resolved_by TEXT,
  created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  stored_path TEXT NOT NULL, workspace_path TEXT, direction TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT, token_hash TEXT, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_seen_at INTEGER, last_ip TEXT, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS pair_codes (
  code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY, device_id TEXT, sub TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage (
  agent_id TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, day, provider, model));
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', session_file TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS conversations_agent ON conversations(agent_id, updated_at);
CREATE TABLE IF NOT EXISTS conversation_forks (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL, source_message_id TEXT NOT NULL, source_entry_id TEXT NOT NULL,
  parent_session TEXT, client_id TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_forks_conv ON conversation_forks(conversation_id);
DROP INDEX IF EXISTS conversation_forks_idem;
CREATE UNIQUE INDEX IF NOT EXISTS conversation_forks_idem ON conversation_forks(source_conversation_id, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY, bank TEXT NOT NULL, text TEXT NOT NULL, kind TEXT, document_id TEXT,
  created_at TEXT NOT NULL, occurred_at TEXT, source_json TEXT, meta_json TEXT, embedding BLOB);
CREATE INDEX IF NOT EXISTS memory_items_bank ON memory_items(bank, created_at);
CREATE TABLE IF NOT EXISTS memory_banks (bank TEXT PRIMARY KEY, profile_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(text, id UNINDEXED, bank UNINDEXED, tokenize = 'trigram');
CREATE TABLE IF NOT EXISTS memory_sync (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, bank TEXT NOT NULL, item_id TEXT, op TEXT NOT NULL,
  created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
CREATE TABLE IF NOT EXISTS hindsight_banks (bank TEXT PRIMARY KEY, signature TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, agent_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}', secret TEXT, bind_code TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS proactive_items (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, importance INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, conversation_id TEXT, delivered_via TEXT, delivered_at INTEGER,
  deliver_after INTEGER, source_run TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS proactive_items_agent ON proactive_items(agent_id, created_at);
CREATE TABLE IF NOT EXISTS proactive_followups (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT, due_at INTEGER NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS proactive_runs (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, reason TEXT NOT NULL, task_id TEXT, status TEXT NOT NULL, surfaced INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS channel_outbox (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, peer_id TEXT NOT NULL, text TEXT NOT NULL, files TEXT, reason TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_peers (
  channel_id TEXT NOT NULL, peer_id TEXT NOT NULL, display TEXT, allowed INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT, ctx TEXT, last_at INTEGER, PRIMARY KEY (channel_id, peer_id));
CREATE INDEX IF NOT EXISTS channel_peers_conv ON channel_peers(conversation_id);
CREATE TABLE IF NOT EXISTS channel_room_cards (
  channel_id TEXT NOT NULL, peer_id TEXT NOT NULL, request_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (channel_id, peer_id, request_id));
CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY, agent_id TEXT, name TEXT NOT NULL, address TEXT NOT NULL, preset TEXT NOT NULL,
  config TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS email_drafts (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, agent_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, sent_at INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS action_log (
  id TEXT PRIMARY KEY, call_id TEXT NOT NULL, agent_id TEXT NOT NULL, task_id TEXT, target TEXT NOT NULL, tool TEXT NOT NULL,
  input TEXT NOT NULL, summary TEXT NOT NULL, outcome TEXT NOT NULL, approval TEXT, detail TEXT, shot TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS action_log_a ON action_log(agent_id, started_at);
CREATE INDEX IF NOT EXISTS action_log_c ON action_log(call_id);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT, name TEXT NOT NULL, prompt TEXT NOT NULL,
  trigger TEXT NOT NULL, cron TEXT, tz TEXT NOT NULL DEFAULT 'Asia/Shanghai', quiet TEXT, webhook_secret TEXT,
  status TEXT NOT NULL DEFAULT 'active', next_run_at INTEGER, last_run_at INTEGER, created_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS routine_runs (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL, task_id TEXT,
  payload TEXT, result TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS routine_runs_r ON routine_runs(routine_id, started_at);
CREATE TABLE IF NOT EXISTS skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, version INTEGER NOT NULL,
  description TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL,
  UNIQUE(name, version));
CREATE TABLE IF NOT EXISTS task_patterns (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT, user_text TEXT NOT NULL,
  tools TEXT NOT NULL, steps INTEGER NOT NULL, used_skill TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS task_patterns_a ON task_patterns(agent_id, created_at);
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  agents TEXT, status TEXT, tools TEXT, error TEXT, checked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pi_packages (
  id TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, agents TEXT,
  status TEXT NOT NULL, installed_path TEXT, resources TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS skill_suggestions (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT, kind TEXT NOT NULL, skill TEXT,
  topic TEXT NOT NULL, purpose TEXT, status TEXT NOT NULL, request_id TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', manager_id TEXT, caps TEXT NOT NULL DEFAULT '{}',
  unread INTEGER NOT NULL DEFAULT 0, paused TEXT, sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT, cursor INTEGER, name TEXT NOT NULL, avatar TEXT NOT NULL, color TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, left_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room_id, agent_id));
CREATE TABLE IF NOT EXISTS room_turns (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL, round_id TEXT NOT NULL, agent_id TEXT NOT NULL, reason TEXT NOT NULL, task TEXT, depth INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, error TEXT, tokens INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS room_turns_r ON room_turns(room_id, created_at);
-- 长期任务在负责人自己的隐藏会话里执行；这张表把会话映射回任务和来源群（消息归群、规则、工具都靠它）
CREATE TABLE IF NOT EXISTS work_exec_conversations (
  conversation_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, agent_id TEXT NOT NULL, room_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS work_exec_item ON work_exec_conversations(work_item_id, agent_id);
-- 转到后台的长命令（bg-jobs.ts）：只记状态，不记输出；服务重启时「在跑」的标成「中断」，下一轮告诉助理
CREATE TABLE IF NOT EXISTS bg_jobs (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT, command TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, exit_code INTEGER, told INTEGER NOT NULL DEFAULT 1);
`);

// ---------------------------------------------------------------- 轻量迁移：给旧库补列
for (const [table, col, ddl] of [
	["agents", "description", "TEXT NOT NULL DEFAULT ''"],
	["pair_codes", "pre_approved", "INTEGER NOT NULL DEFAULT 0"],
	["pair_codes", "short_hash", "TEXT"],
	["pair_codes", "owner", "INTEGER NOT NULL DEFAULT 0"],
	["pair_codes", "grant_owner", "INTEGER NOT NULL DEFAULT 0"],
	["devices", "owner", "INTEGER NOT NULL DEFAULT 0"],
	["agents", "conversation_id", "TEXT"],
	["agents", "memory_provider", "TEXT"],
	["messages", "conversation_id", "TEXT"],
	["messages", "subagent_id", "TEXT"],
	["tasks", "conversation_id", "TEXT"],
	["tasks", "routine_run_id", "TEXT"],
	["requests", "conversation_id", "TEXT"],
	["agents", "thinking", "TEXT"],
	["agents", "thinking_explicit", "INTEGER NOT NULL DEFAULT 0"],
	// 请求级 Fast（OpenAI service_tier=priority）：0/1，默认关；与 thinking 完全独立
	["agents", "fast", "INTEGER NOT NULL DEFAULT 0"],
	["agents", "proactivity", "TEXT"],
	["agents", "proactive_cfg", "TEXT"],
	["tasks", "kind", "TEXT"],
	// 续跑方式（和 subagents.resume 同义）：0 新跑 / 1 重启安全续跑 / 2 中断后手动继续
	["tasks", "resume", "INTEGER NOT NULL DEFAULT 0"],
	["conversations", "hidden", "INTEGER NOT NULL DEFAULT 0"],
	["channel_peers", "is_group", "INTEGER NOT NULL DEFAULT 0"],
	["messages", "room_id", "TEXT"],
	["messages", "reply_to_id", "TEXT"],
	["messages", "reply_snapshot", "TEXT"],
	["messages", "client_id", "TEXT"],
	["room_turns", "source_message_id", "TEXT"],
	["skill_suggestions", "purpose", "TEXT"],
	["requests", "room_id", "TEXT"],
	["agents", "scope", "TEXT NOT NULL DEFAULT 'user'"],
	["agents", "room_id", "TEXT"],
	["agents", "folder_id", "TEXT REFERENCES agent_folders(id) ON DELETE SET NULL CHECK (folder_id IS NULL OR scope = 'user')"],
	["files", "room_id", "TEXT"],
	// 旧版「自主推进」留下的列：只给启动时的 migrateAutonomy 读（老库升级成进行中的项目），新数据不再写
	["rooms", "autonomy", "TEXT"],
] as const) {
	const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
	if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}
migrateMemoryCategories(db);
ensureChannelHandlesSchema(db);
db.exec("CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, created_at)");
db.exec("CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id)");
db.exec(`CREATE INDEX IF NOT EXISTS messages_conv_client ON messages(conversation_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_room_client ON messages(room_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_conv_role_time ON messages(conversation_id, role, created_at);
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to_id) WHERE reply_to_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_subagent ON messages(subagent_id) WHERE subagent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_task ON messages(task_id) WHERE task_id IS NOT NULL;`);

// 旧库：每个助理把已有消息归到一个“默认对话”（沿用原来的 Pi 会话文件）
for (const a of db.prepare("SELECT id, session_file, created_at FROM agents WHERE conversation_id IS NULL").all() as { id: string; session_file: string | null; created_at: number }[]) {
	const id = uid("c");
	const last = (db.prepare("SELECT MAX(created_at) AS t FROM messages WHERE agent_id = ?").get(a.id) as { t: number | null }).t ?? a.created_at;
	db.prepare("INSERT INTO conversations(id, agent_id, title, session_file, created_at, updated_at) VALUES(?,?,?,?,?,?)").run(id, a.id, "", a.session_file, a.created_at, last);
	db.prepare("UPDATE agents SET conversation_id = ? WHERE id = ?").run(id, a.id);
	db.prepare("UPDATE messages SET conversation_id = ? WHERE agent_id = ? AND conversation_id IS NULL").run(id, a.id);
	db.prepare("UPDATE tasks SET conversation_id = ? WHERE agent_id = ? AND conversation_id IS NULL").run(id, a.id);
}

db.exec(`CREATE TABLE IF NOT EXISTS remote_peers (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, server_id TEXT NOT NULL UNIQUE,
 public_key TEXT NOT NULL, base_url TEXT NOT NULL, entry_origin TEXT,
 device_id TEXT NOT NULL, sealed_token TEXT NOT NULL,
 owner INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used_at INTEGER
)`);

db.exec("PRAGMA user_version = 1; COMMIT");
} catch (error) { db.exec("ROLLBACK"); throw error; }
}
if (schemaVersion < 2) {
 try {
 db.exec(`BEGIN IMMEDIATE;
 CREATE INDEX IF NOT EXISTS messages_request_card ON messages(json_extract(meta, '$.requestId')) WHERE role = 'card';
 CREATE INDEX IF NOT EXISTS messages_subagent_card ON messages(json_extract(meta, '$.subagentId'), conversation_id) WHERE role = 'card' AND json_extract(meta, '$.kind') = 'subagent';
 CREATE INDEX IF NOT EXISTS messages_task_card ON messages(json_extract(meta, '$.taskId'), conversation_id) WHERE role = 'card' AND json_extract(meta, '$.kind') = 'task';
 CREATE INDEX IF NOT EXISTS room_members_conversation ON room_members(conversation_id);
 CREATE INDEX IF NOT EXISTS devices_token_hash ON devices(token_hash);
 PRAGMA user_version = 2; COMMIT;`);
 } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}
if (schemaVersion < 3) {
 db.exec("BEGIN IMMEDIATE");
 try {
  const columns = new Set((db.prepare("PRAGMA table_info(messages)").all() as {name:string}[]).map(r=>r.name));
  if (!columns.has("search_text")) db.exec("ALTER TABLE messages ADD COLUMN search_text TEXT");
  if (!columns.has("search_ready")) db.exec("ALTER TABLE messages ADD COLUMN search_ready INTEGER NOT NULL DEFAULT 0");
  const update = db.prepare("UPDATE messages SET search_text=?,search_ready=1 WHERE rowid=?");
  for (const row of db.prepare("SELECT rowid,content FROM messages WHERE role='assistant' AND task_id IS NULL AND subagent_id IS NULL AND content!=''").all() as {rowid:number;content:string}[]) {
   const plain=markdownToPlain(stripThinking(row.content),{visibleLabelsOnly:true});
   update.run(plain===row.content?null:plain,row.rowid);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS messages_unready_assistant ON messages(conversation_id,room_id,created_at) WHERE role='assistant' AND task_id IS NULL AND subagent_id IS NULL AND search_ready=0 AND content!='';
   CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, tokenize='trigram');
   DELETE FROM messages_fts;
   INSERT INTO messages_fts(rowid,body) SELECT rowid,COALESCE(search_text,content) FROM messages WHERE task_id IS NULL AND subagent_id IS NULL AND role IN ('user','assistant') AND content!='';`);
  const searchable=(r:string)=>`${r}.task_id IS NULL AND ${r}.subagent_id IS NULL AND ${r}.role IN ('user','assistant') AND ${r}.content!=''`;
  db.exec(`DROP TRIGGER IF EXISTS messages_fts_insert; DROP TRIGGER IF EXISTS messages_fts_delete; DROP TRIGGER IF EXISTS messages_fts_update;
   CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages WHEN ${searchable("NEW")} BEGIN
   INSERT INTO messages_fts(rowid,body) VALUES(NEW.rowid,COALESCE(NEW.search_text,NEW.content)); END;
   CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages WHEN ${searchable("OLD")} BEGIN DELETE FROM messages_fts WHERE rowid=OLD.rowid; END;
   CREATE TRIGGER messages_fts_update AFTER UPDATE OF content,search_text,role,task_id,subagent_id ON messages BEGIN
   DELETE FROM messages_fts WHERE rowid=OLD.rowid AND ${searchable("OLD")};
   INSERT INTO messages_fts(rowid,body) SELECT NEW.rowid,COALESCE(NEW.search_text,NEW.content) WHERE ${searchable("NEW")}; END;
   PRAGMA user_version=3; COMMIT;`);
 } catch(error) { if(db.isTransaction) db.exec("ROLLBACK"); throw error; }
}
const settings = new Map<string, string | null>();
const externalListeners = new Set<() => void>();
export function onExternalDbChange(listener: () => void) {
 externalListeners.add(listener);
 return () => { externalListeners.delete(listener); };
}
const readDataVersion = db.prepare("PRAGMA data_version");
let dataVersion = readDataVersion.get()!.data_version, dvChecked = false;
function checkExternalChanges() {
 // Do not advance the observed version from a transaction's older snapshot.
 if (db.isTransaction || dvChecked) return;
 dvChecked = true;
 queueMicrotask(() => { dvChecked = false; });
 const current = readDataVersion.get()!.data_version;
 if (current === dataVersion) return;
 dataVersion = current;
 settings.clear();
 for (const listener of externalListeners) listener();
}

export function invalidateSettingsCache(key?: string) { if (key === undefined) settings.clear(); else settings.delete(key); }
// TEMP triggers also invalidate direct SQL writers on this connection. Transaction reads never populate the cache.
db.function("invalidate_setting", (key) => { invalidateSettingsCache(String(key)); return null; });
for (const [event, row] of [["INSERT", "NEW"], ["DELETE", "OLD"], ["UPDATE", "OLD"]]) {
 db.exec(`CREATE TEMP TRIGGER settings_cache_${event} AFTER ${event} ON main.settings BEGIN SELECT invalidate_setting(${row}.key); ${event === "UPDATE" ? "SELECT invalidate_setting(NEW.key);" : ""} END`);
}
const readSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const writeSetting = db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
export function getSetting<T>(key: string, fallback: T): T {
 checkExternalChanges();
 let raw = !db.isTransaction ? settings.get(key) : undefined;
 if (raw === undefined) {
  raw = (readSetting.get(key) as { value: string } | undefined)?.value ?? null;
  if (!db.isTransaction) settings.set(key, raw);
 }
 return raw === null ? fallback : JSON.parse(raw) as T;
}
export function setSetting(key: string, value: unknown) { writeSetting.run(key, JSON.stringify(value)); }
