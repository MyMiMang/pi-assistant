import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { trimOversizedSessionFile } from "../src/pi-adapter/session-trim.ts";
import { resolveForkPoint, forkSessionAt } from "../src/pi-adapter/session-fork.ts";
import { readHistoryRecord } from "../src/pi-adapter/working-context.ts";

test("轮转保留身份、上下文投影、历史档案和跨档分支", async () => {
 const dir = await mkdtemp(join(tmpdir(), "trim-"));
 try {
  const file = join(dir, "original.jsonl");
  const rows: any[] = [{type:"session",version:3,id:"stable",timestamp:new Date().toISOString(),cwd:dir}];
  const add = (entry: any) => { const id = "e"+rows.length; rows.push({...entry,id,parentId:rows.length===1?null:rows.at(-1).id,timestamp:new Date().toISOString()}); return id; };
  add({type:"model_change",provider:"first",modelId:"old"});
  add({type:"thinking_level_change",thinkingLevel:"high"});
  add({type:"session_info",name:"kept name"});
  const old = add({type:"message",message:{role:"user",content:"旧".repeat(30000),timestamp:1}});
  add({type:"compaction",summary:"第一次",firstKeptEntryId:old,tokensBefore:999});
  add({type:"message",message:{role:"assistant",provider:"last",model:"current",content:[{type:"text",text:"旧图".repeat(30000)}],timestamp:2}});
  const kept = add({type:"message",message:{role:"user",content:"保留输入",timestamp:3}});
  add({type:"compaction",summary:"最后摘要",firstKeptEntryId:kept,tokensBefore:999,details:{readFiles:["a.ts"]}});
  add({type:"context_edit",targetId:kept,replacement:{content:"投影内容"}});
  const newest = add({type:"message",message:{role:"user",content:"新输入",timestamp:4}});
  const raw = rows.map(r=>JSON.stringify(r)).join("\n")+"\n"; await writeFile(file,raw);
  const next = await trimOversizedSessionFile(file,{minBytes:1});
  assert.notEqual(next,file); assert.equal(await readFile(file,"utf8"),raw);
  const a=SessionManager.open(file), b=SessionManager.open(next);
  assert.equal(b.getHeader()?.parentSession,file); assert.equal(a.getSessionId(),b.getSessionId());
  const project = (sm: SessionManager) => { const p=sm.buildSessionProjection(); return {messages:p.messages,model:p.model,thinkingLevel:p.thinkingLevel,ids:p.entries.map(e=>e.sourceEntry.id)}; };
  assert.deepEqual(project(b),project(a));
  assert.deepEqual(readHistoryRecord(b.getBranch(),{entry_id:"latest-compaction"}),readHistoryRecord(a.getBranch(),{entry_id:"latest-compaction"}));
  for(const id of [old,newest]) {
   assert.ok(resolveForkPoint(next,id));
   const fork=forkSessionAt(next,id,{cwd:dir,sessionDir:dir});
   assert.ok(fork.entryIds.includes(id));
  }
  assert.equal(await trimOversizedSessionFile(file,{minBytes:1,minSavingsRatio:1}),file);
  const bad=join(dir,"bad.jsonl"); await writeFile(bad,raw+"{broken");
  assert.equal(await trimOversizedSessionFile(bad,{minBytes:1}),bad);
  const plain=join(dir,"plain.jsonl"); await writeFile(plain,rows.slice(0,5).map(r=>JSON.stringify(r)).join("\n"));
  assert.equal(await trimOversizedSessionFile(plain,{minBytes:1}),plain);
  assert.equal(await trimOversizedSessionFile(join(dir,"missing"),{minBytes:1}),join(dir,"missing"));
  assert.ok(!(await readdir(dir)).some(f=>f.endsWith(".tmp")));
 } finally { await rm(dir,{recursive:true,force:true}); }
});
