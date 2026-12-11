import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSetting, setSetting } from "../src/db.ts";
import { getMessage, insertMessage, roomOfConversation, updateMessage } from "../src/messages.ts";
import { findTaskCard, bindSubagentCard } from "../src/card-location.ts";
import { registerAgentReceipt, markReceiptStarted, touchDelegationActivity, cancelAgentReceipt, getAgentReceipt } from "../src/agent-receipts.ts";
import "../src/subagents.ts";
import { heartbeatBackoff } from "../src/proactive-policy.ts";
import { createEventSender } from "../src/ws-events.ts";
import { AcpDiagnostics } from "../src/cli-agents/acp-diagnostics.ts";
import { toolBridge } from "../src/cli-agents/tool-bridge.ts";

function countQueries(run: () => void) {
 const proto = Object.getPrototypeOf(db.prepare("SELECT 1")); let count = 0;
 const original = Object.fromEntries(["get", "all", "run", "iterate"].map(name => [name, proto[name]]));
 for (const [name, fn] of Object.entries(original)) proto[name] = function (...args: unknown[]) { count++; return fn.apply(this, args); };
 try { run(); return count; } finally { Object.assign(proto, original); }
}
const at = Date.now();
db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES('perf-a','A','A','#000',?)").run(at);
db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES('perf-c','perf-a','',?,?)").run(at,at);
db.prepare("UPDATE agents SET conversation_id='perf-c' WHERE id='perf-a'").run();

test("settings 缓存不污染对象，直接 SQL、删除和回滚均失效", () => {
 setSetting("perf-cache", { n: 1 }); const first = getSetting("perf-cache", { n: 0 }); first.n = 99;
 assert.equal(getSetting("perf-cache", { n: 0 }).n, 1);
 db.prepare("UPDATE settings SET value='{" + '"n":2' + "}' WHERE key='perf-cache'").run();
 assert.equal(getSetting("perf-cache", { n: 0 }).n, 2);
 db.exec("BEGIN; UPDATE settings SET value='3' WHERE key='perf-cache'"); assert.equal(getSetting("perf-cache", 0), 3); db.exec("ROLLBACK");
 assert.equal(getSetting("perf-cache", { n: 0 }).n, 2);
 db.prepare("DELETE FROM settings WHERE key='perf-cache'").run(); assert.equal(getSetting("perf-cache", 7), 7);
});

test("房间 null 负缓存无 SQL，成员绑定/解绑、执行映射、事务回滚均失效", () => {
 assert.equal(roomOfConversation("perf-c"), null);
 assert.equal(countQueries(() => { for (let i=0;i<100;i++) assert.equal(roomOfConversation("perf-c"),null); }),0);
 db.prepare("INSERT INTO room_members(room_id,agent_id,conversation_id,name,avatar,color,joined_at) VALUES('perf-room','perf-a','perf-c','A','A','#000',?)").run(at);
 assert.equal(roomOfConversation("perf-c"),"perf-room");
 db.exec("DELETE FROM room_members WHERE room_id='perf-room'"); assert.equal(roomOfConversation("perf-c"),null);
 db.exec("BEGIN; INSERT INTO work_exec_conversations VALUES('perf-c','w','perf-a','exec-room',1)");
 assert.equal(roomOfConversation("perf-c"),"exec-room"); db.exec("ROLLBACK"); assert.equal(roomOfConversation("perf-c"),null);
});

test("卡片按会话精确匹配、忽略工具消息，懒回填后删除可恢复，查询使用部分索引", () => {
 db.prepare("INSERT INTO subagents(id,agent_id,conversation_id,task,model_provider,model_id,model_reason,status,last_activity_at,created_at) VALUES('perf-sa','perf-a','perf-c','x','mock','echo','','running',?,?)").run(at,at);
 insertMessage({agentId:'perf-a',conversationId:'perf-c',role:'tool',meta:{kind:'subagent',subagentId:'perf-sa'}});
 const card = insertMessage({agentId:'perf-a',conversationId:'perf-c',role:'card',meta:{kind:'subagent',subagentId:'perf-sa'}});
 insertMessage({agentId:'perf-a',conversationId:'other',role:'card',meta:{kind:'subagent',subagentId:'perf-sa'}});
 assert.equal(findTaskCard('subagent','perf-sa','perf-c'),card.id);
 assert.equal(db.prepare("SELECT card_message_id FROM subagents WHERE id='perf-sa'").get()!.card_message_id,card.id);
 bindSubagentCard('perf-sa',card.id,'perf-c'); assert.equal(countQueries(()=>assert.equal(findTaskCard('subagent','perf-sa','perf-c'),card.id)),0);
 db.prepare('DELETE FROM messages WHERE id=?').run(card.id);
 assert.equal(findTaskCard('subagent','perf-sa','perf-c',card.id),undefined);
 const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM messages WHERE role='card' AND json_extract(meta,'$.kind')='subagent' AND json_extract(meta,'$.subagentId')=? AND conversation_id=?").all('perf-sa','perf-c');
 assert.match(JSON.stringify(plan), /messages_subagent_card/);
});

test("同对话多个委派独立结算；普通 token 与节流窗口无查询", () => {
 const a = registerAgentReceipt({agentId:'perf-a',conversationId:'perf-c'},'perf-a','target','one');
 const b = registerAgentReceipt({agentId:'perf-a',conversationId:'perf-c'},'perf-a','target','two');
 markReceiptStarted(a.id); markReceiptStarted(b.id); cancelAgentReceipt(a.id);
 touchDelegationActivity('target', at+10000); assert.equal(getAgentReceipt(b.id)!.last_activity_at,at+10000);
 assert.equal(countQueries(()=> { for(let i=0;i<1000;i++) {touchDelegationActivity('ordinary',at+10001);touchDelegationActivity('target',at+10001);} }),0);
 cancelAgentReceipt(b.id); assert.equal(countQueries(()=>touchDelegationActivity('target',at+20000)),0);
});

test("流式 silent 更新返回完整对象不二次读取；最终改写仍标引用 edited", () => {
 const source = insertMessage({agentId:'perf-a',conversationId:'perf-c',role:'assistant',content:'a',status:'streaming'});
 const ref = insertMessage({agentId:'perf-a',conversationId:'perf-c',role:'user',content:'quote'});
 db.prepare('UPDATE messages SET reply_to_id=?,reply_snapshot=? WHERE id=?').run(source.id,JSON.stringify({edited:false}),ref.id);
 assert.equal(countQueries(()=> {const next=updateMessage(source.id,{content:'b'},false)!; assert.equal(next.content,'b');assert.equal(next.status,'streaming');}),2);
 assert.equal(getMessage(ref.id)!.reply!.edited,false);
 updateMessage(source.id,{content:'c',status:'done'},false); assert.equal(getMessage(ref.id)!.reply!.edited,true);
});

test("heartbeat 连败退避，成功或用户新消息清零", () => {
 db.exec("DELETE FROM messages WHERE agent_id='perf-a' AND role='user'");
 for(let i=0;i<3;i++) db.prepare("INSERT INTO proactive_runs(id,agent_id,reason,status,started_at) VALUES(?,'perf-a','heartbeat','failed',?)").run(`perf-h${i}`,at+i);
 assert.equal(heartbeatBackoff('perf-a'),8);
 insertMessage({agentId:'perf-a',conversationId:'perf-c',role:'user',content:'new'});
 assert.equal(heartbeatBackoff('perf-a'),1);
 db.exec("DELETE FROM messages WHERE agent_id='perf-a' AND role='user'; UPDATE proactive_runs SET status='done' WHERE id='perf-h2'");
 assert.equal(heartbeatBackoff('perf-a'),1);
});

test("WS 合帧不延迟非 delta；thinking 分开、seq 有序、背压断流", async () => {
 const sent: Record<string,unknown>[]=[]; let stopped=0;
 const socket={readyState:1,bufferedAmount:0,send:(s:string)=>sent.push(JSON.parse(s)),terminate:()=>stopped++};
 const sender=createEventSender(socket,10);
 sender.push({type:'message.delta',id:'a',delta:'1',seq:1});sender.push({type:'message.delta',id:'a',delta:'2',seq:2});
 sender.push({type:'approval',seq:3}); assert.deepEqual(sent.map(x=>x.seq),[2,3]); assert.equal(sent[0].delta,'12');
 sender.push({type:'message.delta',id:'a',delta:'t',thinking:true,seq:4});sender.push({type:'message.delta',id:'a',delta:'n',seq:5});
 sender.push({type:'message.updated',seq:6}); assert.deepEqual(sent.map(x=>x.seq),[2,3,4,5,6]);
 sender.push({type:'message.delta',id:'a',delta:'later',seq:7});await new Promise(r=>setTimeout(r,20));assert.equal(sent.at(-1)!.seq,7);
 socket.bufferedAmount=4*1024*1024;sender.push({type:'cancel',seq:8});assert.equal(stopped,1);sender.close();
});

test("真实桥 initialize/tools-list 诊断时序，无目录时警告、不输出秘密", async () => {
 const logs:string[]=[],warns:string[]=[];
 const d=new AcpDiagnostics(2,1,s=>logs.push(s),s=>warns.push(s));
 const run=toolBridge.register({tools:[{name:'echo',description:'fixture',inputSchema:{type:'object'}}],onDiscovery:(...args)=>d.discovery(...args)});
 d.start(run.id,'http');
 await run.handleMessage({jsonrpc:'2.0',id:1,method:'initialize'});
 await run.handleMessage({jsonrpc:'2.0',id:2,method:'tools/list'});
 d.sessionReady();d.prompt();assert.equal(warns.length,0);assert.match(logs.join('\n'),/toolsListedAt/);assert.doesNotMatch(logs.join('\n'),new RegExp(run.token));run.close();
 const missing=new AcpDiagnostics(3,1,s=>logs.push(s),s=>warns.push(s));missing.start('fixture','stdio');missing.prompt();assert.equal(warns.length,1);assert.match(warns[0],/尚未收到工具目录请求/);
});

test("技能缓存感知外部目录增删和等长编辑，不依赖版本通知", async () => {
 const {mkdirSync,writeFileSync,rmSync,statSync,utimesSync}=await import("node:fs");
 const {join}=await import("node:path");
 const {listSkills,userSkillsDir,skillsVersion}=await import("../src/skills.ts");
 const dir=join(userSkillsDir(),"external-cache-test"),file=join(dir,"SKILL.md");
 const version=skillsVersion();
 const content=(body:string)=>"---\nname: external-cache-test\ndescription: external fixture\n---\n\n"+body+"\n";
 try {
  const first=listSkills();assert.deepEqual(listSkills(),first);assert.notEqual(listSkills(),first);
  mkdirSync(dir,{recursive:true});writeFileSync(file,content("alpha"));
  assert.equal(listSkills().find(s=>s.name==="external-cache-test")?.body.trim(),"alpha");
  const old=statSync(file);writeFileSync(file,content("bravo"));utimesSync(file,old.atime,old.mtime);
  assert.equal(listSkills().find(s=>s.name==="external-cache-test")?.body.trim(),"bravo");
  writeFileSync(file,content("longer body"));
  assert.equal(listSkills().find(s=>s.name==="external-cache-test")?.body.trim(),"longer body");
  rmSync(dir,{recursive:true});assert.equal(listSkills().some(s=>s.name==="external-cache-test"),false);
  assert.equal(skillsVersion(),version);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test("settings 跨连接提交在下一微任务失效，同步链只检查一次 data_version", async () => {
 const {DatabaseSync}=await import("node:sqlite");
 const {config}=await import("../src/config.ts");
 const other=new DatabaseSync(config.dbPath);
 try {
  setSetting("external-setting",{value:1});
  assert.deepEqual(getSetting("external-setting",null),{value:1});
  other.prepare("UPDATE settings SET value=? WHERE key=?").run('{"value":2}',"external-setting");
  await Promise.resolve();
  assert.deepEqual(getSetting("external-setting",null),{value:2});
  assert.equal(countQueries(()=>{for(let i=0;i<35;i++)getSetting("external-setting",null);}),0);
  await Promise.resolve();
  assert.equal(countQueries(()=>{for(let i=0;i<35;i++)getSetting("external-setting",null);}),1);
 } finally {other.close();}
});
