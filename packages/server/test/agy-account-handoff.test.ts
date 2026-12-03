import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createPiSession, disposeSession, PiModels, promptSession } from "../src/pi-adapter/index.ts";
import { registerAntigravityProvider } from "../src/pi-adapter/cli-models/antigravity.ts";
import { parseAgyModels } from "../src/cli-agents/agy-models.ts";
import { accountScope, setActiveAgyRtAccount } from "../src/cli-agents/agy-account-journal.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import { workingContextExtension, archiveIdleWorkingContext } from "../src/pi-adapter/working-context-extension.ts";
import { boundedCompaction } from "../src/pi-adapter/compaction-fallback.ts";
import { readHistoryRecord } from "../src/pi-adapter/working-context.ts";
import { ensureChannelHandlesSchema, openChannelHandleStore } from "../src/pi-adapter/cli-models/handle-store.ts";
import { SyncStore } from "../src/pi-adapter/cli-models/sync-map.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import type { Env } from "../src/routes/common.ts";

for (const mode of ["tight", "compact", "accounts"] as const) test("假AGY交接："+mode, async t => {
 const dir=mkdtempSync(join(tmpdir(),"pia-agy-handoff-")), scenario=join(dir,"scenario"), trace=join(dir,"trace.jsonl");
 writeFileSync(scenario, mode==="accounts"?"usage-result-only":"meta");
 const app=new Hono<Env>(); mountToolBridgeRoutes(app);
 const server=serve({fetch:app.fetch,port:0,hostname:"127.0.0.1"}); await new Promise<void>(r=>server.once("listening",r));
 const models=await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 const channel=await registerAntigravityProvider(models,{dataDir:dir,bridgeBaseUrl:()=>`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  command:()=>join(import.meta.dirname,"fixtures","fake-agy.mjs"),extraEnv:()=>({FAKE_AGY_SCENARIO_FILE:scenario,FAKE_AGY_TRACE:trace}),
  families:parseAgyModels("claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)"),collectMs:20});
 let compactions=0;
 const s=await createPiSession({models,cwd:dir,agentDir:join(dir,"agent"),sessionDir:join(dir,"sessions"),model:{provider:"antigravity",id:"claude-sonnet-5-5"},
  tools:["history_read"],minimalExtensions:true,systemPromptAppend:[],extensions:[
   {name:"working",factory:workingContextExtension},
   {name:"count",factory:pi=>{pi.on("session_before_compact",()=>{compactions++;writeFileSync(scenario,"summary");});pi.on("session_compact",()=>{writeFileSync(scenario,"meta");});}},
   {name:"summary",factory:boundedCompaction()},
  ]});
 t.after(async()=>{setActiveAgyRtAccount(null);await disposeSession(s);channel.disposeAll();(server as import("node:http").Server).closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
 const sm=s.sessionManager, readTrace=()=>readFileSync(trace,"utf8").trim().split("\n").map(l=>JSON.parse(l));
 if(mode==="accounts") {
  const scopes: string[]=[], ids:string[]=[];
  for(const [i,subject] of ["A","B","A"].entries()) {
   setActiveAgyRtAccount({subject,email:subject+"@invalid.test"});scopes.push(accountScope()!);
   await promptSession(s,["原账号独有输入","B期间增量","返回A"][i]);
   ids.push(channel.store.get(s.sessionId,accountScope()!)!.claudeSessionId);
  }
  assert.notEqual(ids[0],ids[1]);assert.equal(ids[2],ids[0]);
  const sql=new DatabaseSync(join(dir,"cli-models","channel-handles.sqlite"),{readOnly:true});
  try { const rows=sql.prepare("SELECT account_scope,remote_id FROM channel_handles WHERE session_key=?").all(s.sessionId);
   assert.equal(rows.length,2);assert.deepEqual(new Set(rows.map(r=>r.account_scope)),new Set(scopes)); } finally {sql.close();}
  const turns=readTrace().filter(e=>e.event==="turn"), launches=readTrace().filter(e=>e.event==="launch");
  assert.equal(launches[1].conversation,null);assert.equal(launches[2].conversation,ids[0]);
  assert.match(turns[2].text,/B期间增量/);assert.match(turns[2].text,/返回A/);assert.doesNotMatch(turns[2].text,/原账号独有输入/);
  assert.equal(compactions,0);return;
 }
 if(mode==="compact") await promptSession(s,"建立历史会话");
 const attachment="<<<文件内容 fixture.txt\n"+"a".repeat(48000)+"\n文件内容>>>";
 const oldUser=sm.appendMessage({role:"user",content:mode==="compact"?"x".repeat(30000):attachment,timestamp:1});
 if(mode==="compact") {
  sm.appendMessage(fauxAssistantMessage("已读第一段"));
  for(let i=0;i<2;i++){sm.appendMessage({role:"user",content:"x".repeat(30000),timestamp:i+2});sm.appendMessage(fauxAssistantMessage("已读"));
  }
  s.settingsManager.applyOverrides({compaction:{keepRecentTokens:1}});
 }
 if(mode==="tight") for(let i=0;i<8;i++) {
  sm.appendMessage(fauxAssistantMessage([fauxToolCall("read",{path:"fixture"},{id:"tool"+i})]));
  sm.appendMessage({role:"toolResult",toolName:"read",toolCallId:"tool"+i,content:[{type:"text",text:"x".repeat(5000)}],isError:false,timestamp:i+2});
 }
 sm.appendMessage({role:"user",content:"最近用户输入不动",timestamp:50});
 s.refreshContext(); const original=structuredClone(sm.getBranch());
 archiveIdleWorkingContext(s,200000);assert.deepEqual(sm.getBranch(),original,"常规32K水位尚未触发");
 setActiveAgyRtAccount({subject:"fresh",email:"fresh@invalid.test"});
 await promptSession(s,"新账号继续");
 const turns=readTrace().filter(e=>e.event==="turn");
 assert.ok(turns.every(e=>e.text.length<=60000));
 if(mode==="tight") {
  assert.equal(compactions,0);assert.equal(turns.length,1);
  assert.match(turns[0].text,/Archived attachment excerpt/);assert.match(turns[0].text,/最近用户输入不动/);
  const projected=sm.buildSessionProjection().messages;
  for(let i=4;i<8;i++) assert.ok(projected.some(m=>m.role==="toolResult"&&m.toolCallId==="tool"+i&&m.content[0].type==="text"&&m.content[0].text==="x".repeat(5000)));
  assert.deepEqual(sm.getBranch().slice(0,original.length),original);
 } else {assert.equal(compactions,1);assert.equal(sm.getBranch().filter(e=>e.type==="compaction").length,1);assert.ok(turns.length>1);}
 const page=readHistoryRecord(sm.getBranch(),{entry_id:oldUser,limit:8000}).content[0];
 assert.equal(page.type,"text");if(page.type==="text")assert.ok(JSON.parse(page.text).total>5000);
});

test("旧7列表无损幂等迁移、账号独立配额与内存/JSON隔离契约", () => {
 const sql=new DatabaseSync(":memory:"), dir=mkdtempSync(join(tmpdir(),"pia-scope-"));
 try {
  sql.exec("CREATE TABLE channel_handles(channel TEXT NOT NULL,session_key TEXT NOT NULL,remote_id TEXT NOT NULL,last_seen TEXT NOT NULL,model TEXT NOT NULL,summary_hash TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(channel,session_key)); CREATE INDEX channel_handles_updated ON channel_handles(channel,updated_at DESC);");
  sql.prepare("INSERT INTO channel_handles VALUES(?,?,?,?,?,?,?)").run("antigravity","old","remote","seen","m","hash",Date.now());
  const old=sql.prepare("SELECT * FROM channel_handles").get()!;
  ensureChannelHandlesSchema(sql);ensureChannelHandlesSchema(sql);
  assert.deepEqual({...sql.prepare("SELECT * FROM channel_handles").get()},{...old,account_scope:""});
  const store=openChannelHandleStore({dataDir:dir,channel:"antigravity",db:sql});
  const entry=(remote:string)=>({claudeSessionId:remote,lastSeen:"seen",model:"m",updatedAt:Date.now()});
  store.set("same",entry("B"),"rt:B");
  for(let i=0;i<501;i++)store.set("k"+i,entry("A"+i),"rt:A");
  assert.equal(sql.prepare("SELECT count(*) n FROM channel_handles WHERE account_scope='rt:A'").get()!.n,500);
  assert.equal(store.get("same","rt:B")!.claudeSessionId,"B");assert.equal(store.get("same"),undefined);
  store.delete("same","rt:A");assert.ok(store.get("same","rt:B"));store.close!();
  for(const file of [null,join(dir,"legacy.json")]) {
   let memory=new SyncStore(file);memory.set("same",entry("default"));memory.set("same",entry("A"),"rt:A");memory.set("same",entry("B"),"rt:B");
   if(file)memory=new SyncStore(file);
   assert.equal(memory.get("same")!.claudeSessionId,"default");assert.equal(memory.get("same","rt:A")!.claudeSessionId,"A");
   memory.delete("same","rt:B");assert.ok(memory.get("same","rt:A"));assert.equal(memory.get("same","rt:B"),undefined);
  }
 } finally {sql.close();rmSync(dir,{recursive:true,force:true});}
});
