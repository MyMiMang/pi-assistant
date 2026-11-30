import { db } from "../db.ts";
import { runtimes } from "./agent-runtime.ts";

export const DEFAULT_IDLE_SESSION_MS = 30 * 60_000;
const INTERVAL_MS = 5 * 60_000;

export function reapIdleRuntimes(opts: { idleMs?: number; now?: number } = {}): string[] {
	const configured = Number(process.env.PIA_IDLE_SESSION_MS ?? DEFAULT_IDLE_SESSION_MS);
	const idleMs = opts.idleMs ?? (Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_IDLE_SESSION_MS);
	const cutoff = (opts.now ?? Date.now()) - idleMs;
	const advancing = db.prepare("SELECT 1 FROM proactive_advances WHERE conversation_id = ? AND status IN ('queued','started') LIMIT 1");
	const released: string[] = [];
	for (const [id, runtime] of runtimes) {
		if (runtime.lastActiveAt > cutoff || advancing.get(id) || !runtime.releaseIfIdle(cutoff)) continue;
		runtimes.delete(id);
		released.push(id);
	}
	return released;
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startIdleSessionReaper() {
	timer ??= setInterval(() => {
		try { reapIdleRuntimes(); }
		catch (error) { console.warn("[idle-session] reaper failed", error); }
	}, INTERVAL_MS).unref();
}
