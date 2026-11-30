import "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";
import { backupDatabase } from "../src/db-backup.ts";
import { housekeeping } from "../src/housekeeping.ts";
import "../src/task-waits.ts";
import "../src/subagents.ts";

const DAY = 86_400_000;
const now = Date.parse("2026-12-01T16:01:00Z");

test("在线备份包含 WAL 已提交写入、只读校验、同日跳过和七份轮转", () => {
 assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout,10000);
 assert.equal(db.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint,1000);
 const writer = new DatabaseSync(config.dbPath);
 try {
  writer.prepare("INSERT INTO settings(key,value) VALUES('backup-fixture','old')").run();
  const dir = join(config.dataDir,"quote'backup");
  const first = backupDatabase({dataDir:dir,now});
  assert.match(first.path,/data-2026-12-02\.db$/);
  assert.equal(statSync(first.path).mode & 0o777,0o600);
  writer.prepare("UPDATE settings SET value='next' WHERE key='backup-fixture'").run();
  assert.deepEqual(backupDatabase({dataDir:dir,now}),{...first, skipped:true});
  const readonly = new DatabaseSync(first.path,{readOnly:true});
  try {
   assert.equal(readonly.prepare("PRAGMA quick_check").get()?.quick_check,"ok");
   assert.equal(readonly.prepare("SELECT value FROM settings WHERE key='backup-fixture'").get()?.value,"old");
  } finally { readonly.close(); }
  for (let i=1;i<=7;i++) backupDatabase({dataDir:dir,now:now+i*DAY});
  assert.equal(existsSync(first.path),false);
  assert.equal(readdirSync(join(dir,"backups")).length,7);
 } finally {writer.close();}
});

test("同日残留临时文件不阻塞备份，旧临时文件会清理，最终路径不覆盖符号链接", () => {
 const dataDir = join(config.dataDir,"backup-collision");
 const dir = join(dataDir,"backups");
 mkdirSync(dir,{recursive:true});
 const dest = join(dir,"data-2026-12-02.db");
 const legacy = `${dest}.${process.pid}.tmp`;
 const random = `${dest}.${process.pid}.123.abcdef01.tmp`;
 writeFileSync(legacy,"残留");
 writeFileSync(random,"过期残留");
 utimesSync(legacy,now/1000,now/1000);
 utimesSync(random,(now-DAY)/1000,(now-DAY)/1000);
 assert.deepEqual(backupDatabase({dataDir,now}),{path:dest,skipped:false});
 assert.ok(existsSync(legacy));
 assert.ok(!existsSync(random));
 const next = join(dir,"data-2026-12-03.db");
 const missing = join(dir,"missing.db");
 symlinkSync(missing,next);
 for (const force of [false,true]) assert.throws(()=>backupDatabase({dataDir,now:now+DAY,force}),/备份目标不是普通文件/);
 assert.equal(readlinkSync(next),missing);
 assert.ok(!existsSync(missing));
});

test("清理过期终态及其全部事件和唤醒认领，保留等待、近期未送达事件与主聊天", () => {
 const agent = "prune-fixture";
 const root = join(config.dataDir,"agents",agent,"subagents");
 const old = now-31*DAY;
 for (const [id,status,finished] of [["old","done",old],["held","done",old],["has-event","done",old],["live","running",null],["recent","failed",now]] as const) {
  mkdirSync(join(root,id),{recursive:true});
  db.prepare("INSERT INTO subagents(id,agent_id,conversation_id,task,model_provider,model_id,model_reason,status,last_activity_at,created_at,finished_at) VALUES(?,?,'c-fixture','test','mock','echo','',?,?,?,?)").run(id,agent,status,old,old,finished);
 }
 const orphan = join(root,"orphan"); mkdirSync(orphan); writeFileSync(join(orphan,"test.jsonl"),"fixture"); utimesSync(orphan,old/1000,old/1000);
 db.prepare("INSERT INTO task_waits(id,agent_id,target_kind,target_ref,reason,status,check_interval_ms,next_check_at,created_at,updated_at) VALUES('wait-fixture',?,'subagent','held','fixture','waiting',10000,?,?,?)").run(agent,now,old,old);
 db.prepare("INSERT INTO messages(id,agent_id,role,content,created_at,updated_at) VALUES('prune-message',?,'assistant','keep',?,?)").run(agent,old,old);
 const event = db.prepare("INSERT INTO subagent_events(id,subagent_id,kind,reason,created_at,delivered_at) VALUES(?,?,'done','',?,?)");
 event.run("old-delivered","old",old,old);
 event.run("old-pending","old",old,null);
 event.run("new-delivered","old",now,now);
 event.run("new-pending","has-event",now-30*DAY,null); // 等于 cutoff，仍要保留
 const claim = db.prepare("INSERT INTO subagent_wake_claims(wake_key,subagent_id,agent_id,generation,owner,status,instance,created_at,updated_at) VALUES(?,?,?,1,'notify','claimed','test',?,?)");
 claim.run("old-claim","old",agent,old,old);
 claim.run("keep-claim","has-event",agent,now,now);
 housekeeping({now,extraLogDirs:[]});
 assert.equal(existsSync(orphan),false);
 assert.equal(existsSync(join(root,"old")),false);
 assert.equal(db.prepare("SELECT id FROM subagents WHERE id='old'").get(),undefined);
 assert.equal(db.prepare("SELECT id FROM subagent_events WHERE subagent_id='old'").get(),undefined);
 assert.equal(db.prepare("SELECT wake_key FROM subagent_wake_claims WHERE subagent_id='old'").get(),undefined);
 assert.ok(db.prepare("SELECT id FROM subagent_events WHERE id='new-pending'").get());
 assert.ok(db.prepare("SELECT wake_key FROM subagent_wake_claims WHERE wake_key='keep-claim'").get());
 for (const id of ["held","has-event","live","recent"]) {
  assert.ok(existsSync(join(root,id)));
  assert.ok(db.prepare("SELECT id FROM subagents WHERE id=?").get(id));
 }
 assert.equal(db.prepare("SELECT content FROM messages WHERE id='prune-message'").get()?.content,"keep");
});
