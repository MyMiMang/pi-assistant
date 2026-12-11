import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { config } from "./config.ts";
import { db } from "./db.ts";
import { copyDatabase, type BackupOptions } from "./db-backup-worker.ts";
/** Explicit synchronous entry for small maintenance tests; runtime housekeeping uses the worker. */
export function backupDatabase(options: Partial<BackupOptions> = {}) {
 if (active) throw new Error("数据库备份正在进行");
 return copyDatabase(db, { dataDir: config.dataDir, ...options });
}
type Result = ReturnType<typeof backupDatabase>;
let active: { worker: Worker; promise: Promise<Result>; temporary: string } | undefined;
export function backupDatabaseAsync(options: Partial<BackupOptions> = {}): Promise<Result> {
 if (active) return active.promise;
 const dataDir = options.dataDir ?? config.dataDir;
 const temporary = join(dataDir, "backups", `data-worker-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
 const worker = new Worker(new URL("./db-backup-worker.ts", import.meta.url), { execArgv: [], workerData: { source: config.dbPath, options: { ...options, dataDir, temporary } } });
 const promise = new Promise<Result>((resolve, reject) => {
  let result: Result | undefined;
  worker.on("message", value => { result = value; });
  worker.once("error", reject);
  worker.once("exit", code => result && code === 0 ? resolve(result) : reject(new Error("数据库备份已中止")));
 }).finally(() => { rmSync(temporary, { force: true }); if (active?.worker === worker) active = undefined; });
 active = { worker, promise, temporary };
 return promise;
}
/** Server shutdown waits for worker termination before deleting its private partial file. */
export async function stopDatabaseBackup() {
 const job = active; if (!job) return;
 const settled = job.promise.catch(() => {});
 await job.worker.terminate(); await settled;
}
process.once("exit", () => { if (active) { void active.worker.terminate(); rmSync(active.temporary, { force: true }); } });
