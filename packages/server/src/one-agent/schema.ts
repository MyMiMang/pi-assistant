/** 入口与投影自己的持久数据。任务、尝试、事件、消息仍使用原账本。 */
import { db } from "../db.ts";

export function ensureOneAgentSchema() {
	db.exec(`
	CREATE TABLE IF NOT EXISTS one_agent_home (
		id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
		agent_id TEXT UNIQUE, conversation_id TEXT UNIQUE, report_mode TEXT NOT NULL DEFAULT 'default',
		merged_progress_count INTEGER NOT NULL DEFAULT 0, ephemeral_mode INTEGER NOT NULL DEFAULT 0,
		habit_gen INTEGER NOT NULL DEFAULT 0, active_segment_id TEXT);
	INSERT OR IGNORE INTO one_agent_home(id) VALUES(1);
	CREATE TABLE IF NOT EXISTS one_agent_segments (
		id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, ephemeral INTEGER NOT NULL,
		focus_work_id TEXT, opened_at INTEGER NOT NULL, closed_at INTEGER, divider_id TEXT, client_id TEXT UNIQUE);
	CREATE UNIQUE INDEX IF NOT EXISTS oa_open_segment ON one_agent_segments((1)) WHERE closed_at IS NULL;
	CREATE TABLE IF NOT EXISTS one_agent_commands (
		id TEXT PRIMARY KEY, client_id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, segment_id TEXT NOT NULL,
		message_id TEXT NOT NULL UNIQUE, reply_id TEXT, ephemeral INTEGER NOT NULL, kind TEXT NOT NULL,
		status TEXT NOT NULL, work_id TEXT, revision INTEGER, prev_id TEXT, prev_revision INTEGER,
		rollback_json TEXT, fix TEXT, external_effects TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS oa_commands_work ON one_agent_commands(work_id, revision);
	CREATE INDEX IF NOT EXISTS oa_commands_pending ON one_agent_commands(status, created_at);
	CREATE TABLE IF NOT EXISTS one_agent_deliverables (
		id TEXT PRIMARY KEY, work_id TEXT NOT NULL, revision INTEGER NOT NULL, parent_id TEXT,
		title TEXT NOT NULL, outline TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL,
		standards TEXT NOT NULL, reuse INTEGER NOT NULL DEFAULT 0, ephemeral INTEGER NOT NULL,
		created_at INTEGER NOT NULL, UNIQUE(work_id,revision));
	CREATE INDEX IF NOT EXISTS oa_delivered ON one_agent_deliverables(created_at);
	CREATE INDEX IF NOT EXISTS oa_sample ON one_agent_deliverables(kind,standards) WHERE reuse=1 AND ephemeral=0;
	CREATE TABLE IF NOT EXISTS one_agent_habits (
		id TEXT PRIMARY KEY, text TEXT NOT NULL, enabled INTEGER NOT NULL, system_key TEXT UNIQUE,
		generation INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
	INSERT OR IGNORE INTO one_agent_habits VALUES
		('reportMode','合并中间进展',0,'reportMode',0,0,NULL),
		('conclusionFirst','先说结论，再讲过程',1,'conclusionFirst',0,0,NULL),
		('deliverableFirst','默认交付可直接使用的成品',1,'deliverableFirst',0,0,NULL);
	CREATE TABLE IF NOT EXISTS one_agent_autonomy (
		id TEXT PRIMARY KEY, label TEXT NOT NULL, level TEXT NOT NULL);
	INSERT OR IGNORE INTO one_agent_autonomy VALUES ('draft','整理和起草','auto'), ('evidence','只读核对','brief');
	CREATE TABLE IF NOT EXISTS one_agent_leases (
		resource TEXT PRIMARY KEY, run_id TEXT, fence_token INTEGER NOT NULL, acquired_at INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS oa_lease_run ON one_agent_leases(run_id);
	CREATE TABLE IF NOT EXISTS one_agent_events (
		seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS one_agent_habit_tombstones (
		norm_text TEXT PRIMARY KEY, habit_id TEXT NOT NULL, created_at INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS one_agent_playbook_checks (
		evolution_id TEXT PRIMARY KEY, work_kind TEXT NOT NULL, instruction TEXT NOT NULL, UNIQUE(work_kind,instruction));
	CREATE TABLE IF NOT EXISTS one_agent_evolution_evidence (
		ref TEXT PRIMARY KEY, evolution_id TEXT NOT NULL);
	CREATE INDEX IF NOT EXISTS oa_evidence_owner ON one_agent_evolution_evidence(evolution_id);
	CREATE TABLE IF NOT EXISTS one_agent_evolutions (
		id TEXT PRIMARY KEY, evidence_ref TEXT NOT NULL, proposal TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS one_agent_guardian (
		id INTEGER PRIMARY KEY CHECK(id=1), active_id TEXT, active_snapshot_ref TEXT,
		last_check_at INTEGER, last_rollback_reason TEXT, restored_head TEXT);
	INSERT OR IGNORE INTO one_agent_guardian(id) VALUES(1);
	CREATE TABLE IF NOT EXISTS one_agent_self_patches (
		id TEXT PRIMARY KEY, proposal TEXT NOT NULL, status TEXT NOT NULL, snapshot_ref TEXT, created_at INTEGER NOT NULL);
	`);
}
ensureOneAgentSchema();
