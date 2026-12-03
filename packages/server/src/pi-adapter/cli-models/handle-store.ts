import { DatabaseSync } from "node:sqlite";
import { closeSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "../../config.ts";
import { db } from "../../db.ts";
import type { SyncEntry } from "./sync-map.ts";

export const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const MAX_ENTRIES = 500;
export interface HandleStore {
	get(key: string): SyncEntry | undefined;
	set(key: string, entry: SyncEntry): void;
	delete(key: string): void;
	close?(): void;
}
export function ensureChannelHandlesSchema(database: DatabaseSync) {
	database.exec(`
		CREATE TABLE IF NOT EXISTS channel_handles (
			channel TEXT NOT NULL, session_key TEXT NOT NULL, remote_id TEXT NOT NULL,
			last_seen TEXT NOT NULL, model TEXT NOT NULL, summary_hash TEXT, updated_at INTEGER NOT NULL,
			PRIMARY KEY (channel, session_key));
		CREATE INDEX IF NOT EXISTS channel_handles_updated ON channel_handles(channel, updated_at DESC);
		CREATE TABLE IF NOT EXISTS channel_handle_migrations (channel TEXT PRIMARY KEY, migrated_at INTEGER NOT NULL);
	`);
}
type Row = { remote_id: string; last_seen: string; model: string; summary_hash: string | null; updated_at: number };
function legacyEntries(file: string | undefined): [string, SyncEntry][] {
	if (!file) return [];
	try {
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
		return Object.entries(raw).filter((pair): pair is [string, SyncEntry] => {
			const v = pair[1];
			return !!v && typeof v.claudeSessionId === "string" && typeof v.lastSeen === "string"
				&& typeof v.model === "string" && typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt)
				&& Date.now() - v.updatedAt < MAX_AGE_MS && (v.summaryHash === undefined || typeof v.summaryHash === "string");
		}).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_ENTRIES);
	} catch { return []; }
}
function migrate(database: DatabaseSync, channel: string, file?: string) {
	database.exec("SAVEPOINT channel_handle_migration");
	try {
		if (!database.prepare("SELECT 1 FROM channel_handle_migrations WHERE channel = ?").get(channel)) {
			const insert = database.prepare("INSERT OR IGNORE INTO channel_handles VALUES(?,?,?,?,?,?,?)");
			for (const [key, e] of legacyEntries(file)) insert.run(channel, key, e.claudeSessionId, e.lastSeen, e.model, e.summaryHash ?? null, e.updatedAt);
			database.prepare("INSERT INTO channel_handle_migrations VALUES(?,?)").run(channel, Date.now());
		}
		database.exec("RELEASE channel_handle_migration");
	} catch (error) {
		database.exec("ROLLBACK TO channel_handle_migration; RELEASE channel_handle_migration");
		throw error;
	}
}

/** Main runtime shares its connection; temporary data directories own a separate WAL database. */
export function openChannelHandleStore(opts: { dataDir: string; channel: string; legacyJson?: string; db?: DatabaseSync }): HandleStore {
	const owned = !opts.db && resolve(opts.dataDir) !== resolve(config.dataDir);
	if (owned) mkdirSync(join(opts.dataDir, "cli-models"), { recursive: true });
	let database = opts.db ?? (owned ? new DatabaseSync(join(opts.dataDir, "cli-models", "channel-handles.sqlite")) : db);
	try {
		if (owned) database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
		ensureChannelHandlesSchema(database);
		migrate(database, opts.channel, opts.legacyJson);
	} catch (error) { if (owned) database.close(); throw error; }
	let closed = false;
	// Preserve SyncStore entry identity for the channel core\'s ephemeral WeakMap baseline.
	const entries = new Map<string, SyncEntry>();
	const remove = (key: string) => { entries.delete(key); if (closed) return; database.prepare("DELETE FROM channel_handles WHERE channel = ? AND session_key = ?").run(opts.channel, key); };
	return {
		get(key) {
			if (closed) {
				if (owned) { database = new DatabaseSync(join(opts.dataDir, "cli-models", "channel-handles.sqlite")); database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000"); }
				closed = false; // Existing channel objects may be reused after disposing their processes.
			}
			const r = database.prepare("SELECT * FROM channel_handles WHERE channel = ? AND session_key = ?").get(opts.channel, key) as Row | undefined;
			if (!r) { entries.delete(key); return; }
			if (Date.now() - r.updated_at >= MAX_AGE_MS) { remove(key); return; }
			const cached = entries.get(key);
			if (cached && cached.claudeSessionId === r.remote_id && cached.lastSeen === r.last_seen && cached.model === r.model && cached.updatedAt === r.updated_at && cached.summaryHash === (r.summary_hash ?? undefined)) return cached;
			const entry = { claudeSessionId: r.remote_id, lastSeen: r.last_seen, model: r.model, updatedAt: r.updated_at, ...(r.summary_hash === null ? {} : { summaryHash: r.summary_hash }) };
			if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
			entries.set(key, entry);
			return entry;
		},
		set(key, e) {
			if (closed) return; // A disposed channel may still drain its aborted stream.
			if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
			entries.set(key, e);
			database.prepare(`INSERT INTO channel_handles VALUES(?,?,?,?,?,?,?) ON CONFLICT(channel, session_key) DO UPDATE SET
				remote_id=excluded.remote_id, last_seen=excluded.last_seen, model=excluded.model, summary_hash=excluded.summary_hash, updated_at=excluded.updated_at`)
				.run(opts.channel, key, e.claudeSessionId, e.lastSeen, e.model, e.summaryHash ?? null, e.updatedAt);
			database.prepare("DELETE FROM channel_handles WHERE channel = ? AND updated_at <= ?").run(opts.channel, Date.now() - MAX_AGE_MS);
			database.prepare(`DELETE FROM channel_handles WHERE channel = ? AND session_key NOT IN
				(SELECT session_key FROM channel_handles WHERE channel = ? ORDER BY updated_at DESC, session_key DESC LIMIT ?)`).run(opts.channel, opts.channel, MAX_ENTRIES);
		},
		delete: remove,
		close() { if (!closed) { closed = true; entries.clear(); if (owned) database.close(); } },
	};
}

export function deleteChannelHandlesBySession(sessionKey: string, database = db) {
	database.prepare("DELETE FROM channel_handles WHERE session_key = ?").run(sessionKey);
}

/** Bounded header read: no transcript loading, no writes; invalid/missing headers are harmless. */
export function readSessionIdFromFile(sessionFile: string | null): string | null {
	if (!sessionFile) return null;
	let fd: number | undefined;
	try {
		fd = openSync(sessionFile, "r");
		const chunks: Buffer[] = [];
		for (let size = 0; size < 65536; size += 512) {
			const buffer = Buffer.alloc(512), count = readSync(fd, buffer, 0, 512, null);
			const end = buffer.subarray(0, count).indexOf(10);
			chunks.push(buffer.subarray(0, end < 0 ? count : end));
			if (end < 0 && count === 512) continue;
			const header = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			return header?.type === "session" && typeof header.id === "string" && header.id.trim() ? header.id : null;
		}
	} catch { /* Invalid or unreadable files do not block conversation deletion. */ }
	finally { if (fd !== undefined) closeSync(fd); }
	return null;
}
