import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, openSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

const DAY = 86_400_000;
const dateOf = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });

/** Backup a live WAL database through SQLite, never by copying the backing file. */
export interface BackupOptions { dataDir: string; keepDays?: number; now?: number; force?: boolean; temporary?: string }
export function copyDatabase(db: DatabaseSync, { dataDir, keepDays = 7, now = Date.now(), force = false, temporary }: BackupOptions) {
	if (!Number.isSafeInteger(keepDays) || keepDays < 1) throw new Error("备份保留份数必须是正整数");
	const dir = join(dataDir, "backups");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("备份目录不能是符号链接");
	const path = join(dir, `data-${dateOf.format(now)}.db`);
	const tmp = temporary ?? `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
	const current = lstatSync(path, { throwIfNoEntry: false });
	if (current && !current.isFile()) throw new Error("备份目标不是普通文件");
	const skipped = !force && !!current;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !/^data-(?:\d{4}-\d{2}-\d{2}\.db\.\d+(?:\.\d+\.[0-9a-f]{8})?|worker-\d+-[0-9a-f]{16})\.tmp$/.test(entry.name)) continue;
		const file = join(dir, entry.name);
		if (now - lstatSync(file).mtimeMs >= DAY) rmSync(file, { force: true });
	}
	if (!skipped) {
		if (lstatSync(tmp, { throwIfNoEntry: false })) throw new Error("临时备份文件已存在");
		try {
			// Precreate an empty 0600 file: VACUUM INTO accepts it, with no window of broad permissions.
			closeSync(openSync(tmp, "wx", 0o600));
			db.prepare("VACUUM INTO ?").run(tmp);
			const check = new DatabaseSync(tmp, { readOnly: true });
			try {
				if (check.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("备份完整性校验失败");
			} finally { check.close(); }
			chmodSync(tmp, 0o600);
			const destination = lstatSync(path, { throwIfNoEntry: false });
			if (destination && !destination.isFile()) throw new Error("备份目标不是普通文件");
			renameSync(tmp, path);
		} catch (error) {
			if (lstatSync(tmp, { throwIfNoEntry: false })?.isFile()) rmSync(tmp, { force: true });
			throw error;
		}
	}
	const files = readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort().reverse();
	for (const name of files.filter(n => /^data-\d{4}-\d{2}-\d{2}\.db$/.test(n)).slice(keepDays)) rmSync(join(dir, name), { force: true });
	return { skipped, path };
}

if (!isMainThread) {
 const source = new DatabaseSync(workerData.source, { readOnly: true });
 try {
  source.exec("PRAGMA busy_timeout=10000");
  parentPort!.postMessage(copyDatabase(source, workerData.options));
 } finally { source.close(); }
}
