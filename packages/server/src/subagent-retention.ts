import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db.ts";

const existsDirectory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const safeSegment = (id: string) => /^[\w-]+$/.test(id);

export function pruneSubagentHistory(dataDir: string, cutoff: number) {
	const root = join(dataDir, "agents");
	const hasRoot = existsDirectory(root);
	const removed: string[] = [];
	const old = db.prepare(`SELECT id, agent_id FROM subagents AS s
		WHERE status IN ('done','failed','stopped','timeout','lost')
		AND COALESCE(finished_at,last_activity_at,created_at) < ?
		AND NOT EXISTS (SELECT 1 FROM task_waits WHERE target_kind = 'subagent' AND target_ref = s.id AND status = 'waiting')
		AND NOT EXISTS (SELECT 1 FROM subagent_events WHERE subagent_id = s.id AND delivered_at IS NULL AND created_at >= ?)`)
		.all(cutoff, cutoff) as { id: string; agent_id: string }[];
	const del = db.prepare("DELETE FROM subagents WHERE id = ?");
	const events = db.prepare("DELETE FROM subagent_events WHERE subagent_id = ?");
	const claims = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'subagent_wake_claims'").get()
		? db.prepare("DELETE FROM subagent_wake_claims WHERE subagent_id = ?") : undefined;
	for (const { id, agent_id } of old) {
		if (!safeSegment(agent_id) || !safeSegment(id)) continue;
		const agent = join(root, agent_id), helpers = join(agent, "subagents"), path = join(helpers, id);
		if (hasRoot && existsDirectory(agent) && existsDirectory(helpers) && existsDirectory(path)) {
			rmSync(path, { recursive: true, force: true });
			removed.push(path);
		}
		events.run(id);
		claims?.run(id);
		del.run(id);
	}
	if (!hasRoot) return removed;
	const known = db.prepare("SELECT 1 FROM subagents WHERE id = ?");
	for (const agent of readdirSync(root, { withFileTypes: true })) {
		if (!agent.isDirectory() || !safeSegment(agent.name)) continue;
		const helpers = join(root, agent.name, "subagents");
		if (!existsDirectory(helpers)) continue;
		for (const entry of readdirSync(helpers, { withFileTypes: true })) {
			if (!entry.isDirectory() || !safeSegment(entry.name) || known.get(entry.name)) continue;
			const path = join(helpers, entry.name);
			if ((lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >= cutoff) continue;
			rmSync(path, { recursive: true, force: true });
			removed.push(path);
		}
	}
	return removed;
}
