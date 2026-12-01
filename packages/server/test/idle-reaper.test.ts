import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { setTimeout as delay } from "node:timers/promises";
import { mountAgentRoutes } from "../src/routes/agents.ts";
import type { Env } from "../src/routes/common.ts";
import { maybeTidyMember, tidyingOf } from "../src/rooms/after-delivery.ts";
import { chatProjectsOf } from "../src/chat-projects/store.ts";
import { db } from "../src/db.ts";
import { createConversation } from "../src/conversations.ts";
import { runtime, runtimes } from "../src/agent-runtime/agent-runtime.ts";
import { reapIdleRuntimes } from "../src/agent-runtime/idle-reaper.ts";
import { channelCapacity } from "../src/pi-adapter/channel-capabilities.ts";
import { registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { initModels, models } from "../src/models.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const agent = "idle-fixture";
async function create(name: string) {
 const conv = createConversation(agent, name, { makeCurrent: false }).id;
 return runtime(agent, conv);
}

test("释放并从磁盘恢复同一会话，忙中、整理、插话、卡片和主动推进不释放", async t => {
 await initModels(memoryCredentialStore());
 if (!models.getModel("mock","echo")) await registerMockProvider(models);
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?, ?,0,'mock','echo')").run(agent,"空闲测试","A","#aaa");
 const idle = await create("idle"), pending = await create("pending"), advancing = await create("advancing"), steering = await create("steering"), busy = await create("busy"), compacting = await create("compacting");
 const first = await idle.turn("保留历史原文");
 assert.ok(first.ok, first.error ?? "首轮应成功");
 const original = idle.session!;
 const before = original.sessionManager.getBranch().filter(e=>e.type==="message").map(e=>e.id);
 assert.ok(before.length >= 2);
 t.mock.getter(busy,"busy",()=>true);
 Object.defineProperty(compacting,"session",{value:{isCompacting:true}, configurable:true});
 Object.assign(steering,{steering:["queued-message"]});
 db.prepare("INSERT INTO requests(id,agent_id,conversation_id,kind,payload,status,created_at) VALUES('idle-card',?,?,'question','{}','pending',0)").run(agent,pending.conversationId);
 db.prepare("INSERT INTO proactive_advances(id,agent_id,conversation_id,dedupe_key,text,status,created_at,updated_at) VALUES('idle-advance',?,?,?,'queued','queued',0,0)").run(agent,advancing.conversationId,"idle-key");
 for (const r of [idle,pending,advancing,steering,busy,compacting]) r.lastActiveAt=100;
 assert.deepEqual(reapIdleRuntimes({now:199,idleMs:100}),[]);
 assert.deepEqual(reapIdleRuntimes({now:200,idleMs:100}),[idle.conversationId]);
 assert.equal(idle.session,null);
 const resumed = runtime(agent,idle.conversationId);
 assert.notEqual(resumed,idle);
 const loaded = await resumed.ensure();
 assert.notEqual(loaded,original);
 assert.equal(loaded?.sessionId,original.sessionId);
 assert.deepEqual(loaded?.sessionManager.getBranch().filter(e=>e.type==="message").map(e=>e.id),before);
 assert.ok((await resumed.turn("第二轮仍能发出")).ok);
 for (const r of [pending,advancing,steering,busy,compacting]) assert.ok(runtimes.has(r.conversationId));
});

test("派单字段与派单头在真实会话拒绝立项，显式 false 恢复普通行为", async () => {
 const app=new Hono<Env>();
 app.use("*",async (c,next)=>{c.set("caller",{local:true,deviceId:null,ip:"127.0.0.1"}); await next();});
 mountAgentRoutes(app);
 const rt=await create("delegated");
 const send=async(text:string,delegated?:boolean)=>{
  const response=await app.request(`/api/agents/${agent}/messages`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text,delegated,conversationId:rt.conversationId})});
  assert.equal(response.status,200);
  for(let i=0;i<300;i++) {
   if(!rt.busy && rt.session?.sessionManager.getBranch().some(e=>e.type==="message" && e.message.role==="user" && JSON.stringify(e.message.content).includes(text.trimStart()))) return;
   await delay(20);
  }
  assert.fail("派单回合未结算");
 };
 await send("请做个大事 A",true);
 await send("  \n【总管派单】请做个大事 B");
 assert.equal(chatProjectsOf(rt.conversationId,true).length,0);
 assert.equal(rt.isDelegatedTurn(),false);
 const results=rt.session!.sessionManager.getBranch().filter(e=>e.type==="message" && e.message.role==="toolResult" && JSON.stringify(e.message.content).includes("不要发方案卡停等"));
 assert.equal(results.length,2);
 await send("【总管审查】请做个大事 C",false);
 assert.equal(chatProjectsOf(rt.conversationId).length,1);
});

async function tidyFixture(name: string) {
 const rt=await create(name);
 assert.ok((await rt.turn("群测试原始请求")).ok);
 const session=rt.session!, sm=session.sessionManager;
 maybeTidyMember(name,agent,rt.conversationId);
 assert.equal(tidyingOf(name,agent),undefined,"普通短回合同步跳过，不让群调度等待");
 const base=sm.buildSessionProjection().messages.find(m=>m.role==="assistant");
 assert.ok(base && base.role==="assistant");
 const payload="字".repeat(16000);
 for(let i=0;i<12;i++) {
  sm.appendMessage({role:"user",content:`处理 ${i}`,timestamp:1000+i*3});
  sm.appendMessage({...base,timestamp:1001+i*3,stopReason:"toolUse",content:[{type:"toolCall",id:`sample${i}`,name:"read",arguments:{path:`sample${i}`}}]});
  sm.appendMessage({role:"toolResult",toolCallId:`sample${i}`,toolName:"read",isError:false,timestamp:1002+i*3,content:[{type:"text",text:payload}]});
 }
 sm.appendMessage({role:"user",content:"最终请求",timestamp:2000});
 const tidy=async()=>{ maybeTidyMember(name,agent,rt.conversationId); await tidyingOf(name,agent); };
 return {rt,session,sm,base,payload,tidy};
}

test("群整理先归档并保留工具原文，有效体积仍大才请求摘要", async t => {
 const {rt,session,sm,payload,tidy}=await tidyFixture("room-tidy");
 // 此用例验证历史归档阈值，固定请求开销，避免真实系统提示/工具清单增长影响边界。
 // 完整请求（含系统/工具）的计量另由 budget-context-regression 覆盖。
 t.mock.getter(session,"systemPrompt",()=>"群整理测试");
 const state=session.state;
 t.mock.getter(session,"state",()=>({...state,tools:[{name:"history_read",description:"读取归档",parameters:{type:"object"}}]}));
 const previous=process.env.PIA_TIDY_MIN_TOKENS;
 t.after(()=>{ if(previous===undefined) delete process.env.PIA_TIDY_MIN_TOKENS; else process.env.PIA_TIDY_MIN_TOKENS=previous; });
 // 四组近期工具结果保留，每组 16000 个汉字约 24000 tokens。
 process.env.PIA_TIDY_MIN_TOKENS="105000";
 const calls=t.mock.method(rt,"compact",async (_instructions?: string)=>({tokensBefore:0,summary:"fixture"}));
 await tidy();
 assert.equal(calls.mock.callCount(),0);
 const index=sm.getBranch().find(e=>e.type==="context_edit" && e.replacement===null);
 assert.ok(index?.type==="context_edit");
 assert.ok(JSON.stringify(sm.getBranch().find(e=>e.id===index.targetId)).includes(payload));
 assert.equal(sm.buildSessionProjection().entries.find(e=>e.sourceEntry.id===index.targetId)?.messages.length,0);
 process.env.PIA_TIDY_MIN_TOKENS="1";
 await tidy();
 assert.equal(calls.mock.callCount(),1);
 assert.match(String(calls.mock.calls[0].arguments[0]),/实时项目进度和已交付清单/);
});

for (const native of [false,true]) {
 test(native ? "原生 ACP 群会话只归档，不调用摘要或记录失败" : "CLI 群会话按真实用量的 85% 边界摘要，之前保留热续用锚点", async t => {
  const {rt,session,sm,base,tidy}=await tidyFixture(native ? "room-acp-tidy" : "room-cli-tidy");
  const model={...session.model!,provider:"codex",api:native ? "codex-acp-native" : "codex-cli",contextWindow:400_000,compat:undefined};
  t.mock.getter(session,"model",()=>model);
  const previous=process.env.PIA_TIDY_MIN_TOKENS;
  delete process.env.PIA_TIDY_MIN_TOKENS;
  t.after(()=>{ if(previous===undefined) delete process.env.PIA_TIDY_MIN_TOKENS; else process.env.PIA_TIDY_MIN_TOKENS=previous; });
  const calls=t.mock.method(rt,"compact",async()=>({tokensBefore:0,summary:"fixture"}));
  const warn=t.mock.method(console,"warn",()=>{});
  const threshold=Math.floor(channelCapacity(model).tokenBudget*0.85);
  const report=(tokens:number)=>{
   const id=sm.appendMessage({...base,model:model.id,provider:model.provider,api:model.api,usage:{...base.usage,input:tokens,output:0,cacheRead:0,cacheWrite:0,totalTokens:tokens}});
   session.refreshContext();
   return id;
  };
  const anchor=report(native ? threshold*2 : threshold-1);
  if (native) process.env.PIA_TIDY_MIN_TOKENS="1";
  await tidy();
  assert.equal(calls.mock.callCount(),0);
  assert.ok(sm.getBranch().some(e=>e.type==="context_edit"));
  assert.ok(sm.buildSessionProjection().entries.find(e=>e.sourceEntry.id===anchor)?.messages.length);
  assert.ok(!sm.getBranch().some(e=>e.type==="compaction"));
  if (!native) {
   report(threshold);
   await tidy();
   assert.equal(calls.mock.callCount(),1);
  }
  assert.equal(warn.mock.callCount(),0);
 });
}
