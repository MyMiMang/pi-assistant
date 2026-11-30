import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { db } from "./db.ts";

const DAY = 86_400_000;
const dateOf = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });

/** Backup a live WAL database through SQLite, never by copying the backing file. */
export function backupDatabase({ dataDir = config.dataDir, keepDays = 7, now = Date.now(), force = false } = {}) {
	if (!Number.isSafeInteger(keepDays) || keepDays < 1) throw new Error("备份保留份数必须是正整数");
	const dir = join(dataDir, "backups");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("备份目录不能是符号链接");
	const path = join(dir, `data-${dateOf.format(now)}.db`);
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
	const current = lstatSync(path, { throwIfNoEntry: false });
	if (current && !current.isFile()) throw new Error("备份目标不是普通文件");
	const skipped = !force && !!current;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !/^data-\d{4}-\d{2}-\d{2}\.db\.\d+(?:\.\d+\.[0-9a-f]{8})?\.tmp$/.test(entry.name)) continue;
		const file = join(dir, entry.name);
		if (now - lstatSync(file).mtimeMs >= DAY) rmSync(file, { force: true });
	}
	if (!skipped) {
		if (lstatSync(tmp, { throwIfNoEntry: false })) throw new Error("临时备份文件已存在");
		try {
			// Bind the destination, including quote characters in user-configured data paths.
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
