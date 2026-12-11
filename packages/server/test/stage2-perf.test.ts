import "./setup.ts";
import assert from "node:assert/strict";
import {test} from "node:test";
import {db} from "../src/db.ts";
import {recordUsage,usageSummary,legacyUsageRows} from "../src/usage/index.ts";
import {insertMessage,updateMessage,deleteMessage,markRecalled,listMessages,listRoomMessages,getMessage,compactToolMessage} from "../src/messages.ts";
import {searchMessages} from "../src/message-search.ts";
import {encodeBinaryBrowserFrame} from "../src/browser-frames.ts";
import type {BrowserFrame} from "@pi-assistant/shared";

test("物化用量与明细一致；更新换桶、删除、SAVEPOINT 回滚没有残留",()=>{
 db.exec("SAVEPOINT stage2");
 try{
 recordUsage({agentId:"s2",provider:"mock",model:"echo",input:10,output:3,cacheRead:2,cacheWrite:0});
 const check=()=>{
 const raw=db.prepare("SELECT day,agent_id,COALESCE(room_id,'') room_id,provider,model,COUNT(*) calls,SUM(input) input,SUM(output) output,SUM(cache_read) cache_read,SUM(cache_write) cache_write,SUM(reasoning) reasoning,COALESCE(SUM(cost),0) cost,COALESCE(SUM(saved),0) saved,SUM(cost IS NULL) unknown_calls FROM usage_calls GROUP BY day,agent_id,COALESCE(room_id,''),provider,model ORDER BY day,agent_id,room_id,provider,model").all();
 assert.deepEqual(db.prepare("SELECT * FROM usage_calls_daily ORDER BY day,agent_id,room_id,provider,model").all(),raw);
 };
 check();assert.equal(usageSummary({range:"all",agentId:"s2"}).totals.input,10);
 const original=db.prepare("SELECT agent_id,day,provider,model,SUM(input+cache_read+cache_write) input,SUM(output) output,COALESCE(SUM(cost),0) cost FROM usage_calls GROUP BY agent_id,day,provider,model ORDER BY day DESC LIMIT 200").all();
 assert.deepEqual(legacyUsageRows(),original);
 db.exec("SAVEPOINT inner_usage");
 db.exec("UPDATE usage_calls SET room_id='room',cost=0.123,saved=0.321,input=17 WHERE agent_id='s2'");check();
 db.exec("ROLLBACK TO inner_usage; RELEASE inner_usage");check();
 db.exec("DELETE FROM usage_calls WHERE agent_id='s2'");check();
 assert.equal(db.prepare("SELECT 1 FROM usage_calls_daily WHERE agent_id='s2'").get(),undefined);
 }finally{db.exec("ROLLBACK TO stage2; RELEASE stage2");}
});

test("FTS 就绪文本与直接 SQL Markdown 零漏搜，编辑删除撤回与内部列隔离",()=>{
 const scope={kind:"conversation",id:"s2-conv",agentId:"s2-agent"} as const;
 const add=(role:"assistant"|"user"|"tool"|"system"|"card",content:string,extra={})=>insertMessage({agentId:scope.agentId,conversationId:scope.id,role,content,...extra});
 const m=add("assistant","<think>secret thought</think> **Re**lease 内存 崩溃 [说明](https://private-url)");
 assert.equal("search_text" in m,false);assert.equal("search_ready" in getMessage(m.id)!,false);
 assert.equal(db.prepare("SELECT search_ready FROM messages WHERE id=?").get(m.id)!.search_ready,1);
 for(const q of ["release","ReLeAsE","内存 崩溃","release 内存"])assert.equal(searchMessages(scope,q)!.items[0].id,m.id);
 for(const q of ["secret","private-url"])assert.equal(searchMessages(scope,q)!.items.length,0);
 for(const role of ["tool","system","card"] as const)add(role,"release");
 add("assistant","release",{taskId:"task"});add("assistant","release",{subagentId:"sub"});
 assert.equal(searchMessages(scope,"release")!.items.length,1);
 db.prepare("INSERT INTO messages(id,agent_id,conversation_id,role,content,created_at,updated_at) VALUES('s2-sql',?,?,'assistant','**Re**lease',1,1)").run(scope.agentId,scope.id);
 assert.equal(searchMessages(scope,"release")!.items.length,2);
 updateMessage(m.id,{content:"Updated searchable"});assert.equal(searchMessages(scope,"updated")!.items[0].id,m.id);
 deleteMessage(m.id);assert.equal(searchMessages(scope,"updated")!.items.length,0);
 markRecalled("s2-sql");assert.equal(searchMessages(scope,"release")!.items.length,0);
});

test("工具裁剪 opt-in 保留轻字段、完整详情与运行中消息",()=>{
 const meta={args:{command:"echo hello"},result:"x".repeat(1000),nativeContent:["big"],locations:["path"],kind:"tool",custom:17};
 const m=insertMessage({agentId:"s2",conversationId:"compact-conv",roomId:"compact-room",role:"tool",meta});
 const compact=compactToolMessage(m);
 assert.deepEqual(compact.meta,{kind:"tool",custom:17,brief:"echo hello",detailCompact:true});
 assert.deepEqual(getMessage(m.id)!.meta,meta);
 assert.deepEqual(listMessages("s2",{conversationId:"compact-conv"})[0].meta,meta);
 assert.deepEqual(listMessages("s2",{conversationId:"compact-conv",compact:true})[0].meta,compact.meta);
 assert.deepEqual(listRoomMessages("compact-room",{compact:true})[0].meta,compact.meta);
 assert.equal(compactToolMessage({...m,status:"running"}).meta,m.meta);
 assert.equal(compactToolMessage({...m,role:"assistant"}).meta,m.meta);
});

test("二进制帧头长度及 JPEG 原字节精确还原，旧 JSON 格式不变",()=>{
 const jpeg=Buffer.from([255,216,255,217]);
 const frame={type:"frame",runtimeId:"r",contextId:"c",pageId:"p",generation:1,seq:3,width:1280,height:860,data:jpeg.toString("base64")} as unknown as BrowserFrame;
 const encoded=encodeBinaryBrowserFrame(frame,jpeg),n=encoded.readUInt32BE(0);
 const {data,...header}=frame;
 assert.deepEqual(JSON.parse(encoded.subarray(4,4+n).toString()),header);
 assert.deepEqual(encoded.subarray(4+n),jpeg);
 assert.equal(JSON.parse(JSON.stringify(frame)).data,data);
});

test("HTTP compact 单聊/群/context opt-in，完整详情及容器校验不变",async()=>{
 const {Hono}=await import("hono");
 const {mountAgentRoutes}=await import("../src/routes/agents.ts");
 const {mountRoomRoutes}=await import("../src/routes/rooms.ts");
 const app=new Hono();mountAgentRoutes(app as never);mountRoomRoutes(app as never);
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES('http-s2','a','a','a',1)").run();
 db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES('http-c','http-s2','',1,1)").run();
 db.prepare("INSERT INTO rooms(id,name,created_at,updated_at) VALUES('http-r','room',1,1)").run();
 for(const roomId of [null,"http-r"]){
 const m=insertMessage({agentId:"http-s2",conversationId:"http-c",roomId,role:"tool",meta:{args:{path:"file"},result:"large",other:true}});
 const list=roomId?"/api/rooms/http-r/messages":"/api/agents/http-s2/messages?conversation=http-c";
 const compact=await(await app.request(list+(list.includes("?")?"&":"?")+"compact=1")).json();
 assert.equal(compact.find((r:{id:string})=>r.id===m.id).meta.detailCompact,true);
 const context=await(await app.request("/api/messages/"+m.id+"/context?compact=1")).json();
 assert.equal(context.find((r:{id:string})=>r.id===m.id).meta.detailCompact,true);
 const full=await(await app.request("/api/messages/"+m.id+"?compact=1")).json();
 assert.equal(full.meta.result,"large");assert.equal(full.meta.detailCompact,undefined);
 assert.equal((await app.request("/api/messages/"+m.id+"?conversationId=wrong")).status,403);
 }
});

test("旧库升级一次回填 FTS/用量，重启不重复汇总，持久触发器支持独立连接",async()=>{
 const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");
 const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 const {DatabaseSync}=await import("node:sqlite");const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");
 const dir=mkdtempSync(join(tmpdir(),"stage2-migrate-")),file=join(dir,"data.db");
 try{
 db.prepare("VACUUM INTO ?").run(file);
 const old=new DatabaseSync(file);
 try{
 old.exec("DROP TRIGGER messages_fts_insert;DROP TRIGGER messages_fts_update;DROP TRIGGER messages_fts_delete;DROP TABLE messages_fts;DROP INDEX messages_unready_assistant;ALTER TABLE messages DROP COLUMN search_text;ALTER TABLE messages DROP COLUMN search_ready;PRAGMA user_version=2;DROP TRIGGER usage_calls_daily_insert;DROP TRIGGER usage_calls_daily_update;DROP TRIGGER usage_calls_daily_delete;DROP TABLE usage_calls_daily;");
 old.exec("INSERT INTO messages(id,agent_id,conversation_id,role,content,created_at,updated_at) VALUES('old-search','old','old-c','assistant','**Re**lease',1,1);INSERT INTO usage_calls(id,ts,day,agent_id,provider,model,input,output,cost) VALUES('old-call',1,'2026-01-01','old','mock','echo',17,4,0.5)");
 }finally{old.close();}
 const script=join(dir,"upgrade.mjs");
 writeFileSync(script,`const{db}=await import(${JSON.stringify(new URL("../src/db.ts",import.meta.url).href)});await import(${JSON.stringify(new URL("../src/usage/index.ts",import.meta.url).href)});db.close();`);
 const env={...process.env,PIA_DATA_DIR:dir,PIA_WORKSPACE:join(dir,"workspace"),PIA_OFFLINE:"1",PIA_SECRETS:"file"};
 for(let i=0;i<2;i++)await promisify(execFile)(process.execPath,["--import","tsx",script],{env,timeout:30000});
 const next=new DatabaseSync(file);
 try{
 assert.equal(next.prepare("PRAGMA user_version").get()!.user_version,3);
 assert.equal(next.prepare("SELECT search_text FROM messages WHERE id='old-search'").get()!.search_text,"Release");
 assert.equal(next.prepare("SELECT input FROM usage_calls_daily WHERE agent_id='old'").get()!.input,17);
 next.exec("UPDATE usage_calls SET input=23 WHERE id='old-call'");
 assert.equal(next.prepare("SELECT input FROM usage_calls_daily WHERE agent_id='old'").get()!.input,23);
 }finally{next.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test("空正文 assistant 不污染未就绪索引，搜索保持 FTS JOIN 快路径",t=>{
 db.exec("SAVEPOINT empty_assistant");
 try {
  // Isolate the global readiness probe from other fixtures without changing persisted data.
  db.exec("UPDATE messages SET search_ready=1 WHERE role='assistant'");
  insertMessage({agentId:"empty-agent",conversationId:"empty-conv",role:"assistant",content:""});
  const hit=insertMessage({agentId:"empty-agent",conversationId:"empty-conv",role:"assistant",content:"Needle"});
  const probe="SELECT 1 FROM messages WHERE role='assistant' AND task_id IS NULL AND subagent_id IS NULL AND search_ready=0 AND content!='' LIMIT 1";
  assert.equal(db.prepare(probe).get(),undefined);
  const plan=JSON.stringify(db.prepare("EXPLAIN QUERY PLAN "+probe).all());
  assert.match(plan,/messages_unready_assistant/);
  const sql:string[]=[];const prepare=db.prepare.bind(db);
  const mock=t.mock.method(db,"prepare",(query:string)=>{sql.push(query);return prepare(query);});
  try {
   assert.deepEqual(searchMessages({kind:"conversation",id:"empty-conv",agentId:"empty-agent"},"needle")!.items.map(m=>m.id),[hit.id]);
   const search=sql.find(q=>q.includes("m.rowid AS seq"))!;
   assert.match(search,/JOIN messages_fts ON messages_fts.rowid=m.rowid/);
   assert.doesNotMatch(search,/OR \(m.role='assistant'/);
  } finally {mock.mock.restore();}
 } finally {db.exec("ROLLBACK TO empty_assistant; RELEASE empty_assistant");}
});
