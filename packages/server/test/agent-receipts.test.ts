import "./setup.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import type { Env } from "../src/routes/common.ts";
import { mountAgentRoutes } from "../src/routes/agents.ts";
import { mountAgentReceiptRoutes } from "../src/routes/agent-receipts.ts";
import { db, now, setSetting } from "../src/db.ts";
import { createConversation } from "../src/conversations.ts";
import { insertMessage } from "../src/messages.ts";
import { initModels, models } from "../src/models.ts";
import { MOCK_MODEL, MOCK_PROVIDER, registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { runtime, disposeConversationRuntime } from "../src/runtime.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { restrictDesktopText } from "../src/routes/desktop-pair.ts";
import { setRoomHooks } from "../src/agent-runtime/room-hooks.ts";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { runtimes } from "../src/agent-runtime/agent-runtime.ts";
import * as R from "../src/agent-receipts.ts";
await initModels(memoryCredentialStore());
await registerMockProvider(models);
setSetting("defaultModel", { provider: MOCK_PROVIDER, id: MOCK_MODEL });
const app = new Hono<Env>();
app.use("*", (c,next) => { if(c.req.header("x-fixture-desktop")) restrictDesktopText(c.req.raw); c.set("caller",{local:true,deviceId:null,ip:"fixture"}); return next(); });
mountAgentRoutes(app); mountAgentReceiptRoutes(app);
const server = serve({fetch:app.fetch,hostname:"127.0.0.1",port:0});
await once(server,"listening");
const base = "http://127.0.0.1:" + (server.address() as {port:number}).port;
after(async () => {
 R.setReceiptDeliverer(null);
 for (const cid of [...runtimes.keys()]) await disposeConversationRuntime(cid);
 if ("closeAllConnections" in server) server.closeAllConnections(); server.close();
});
let seq=0;
function agent() {
 const id="receipt-agent-"+(++seq);
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?,?,?,?,?)").run(id,id,"R","#000",now(),MOCK_PROVIDER,MOCK_MODEL);
 return {id,cid:createConversation(id,"fixture").id};
}
const post = async (path:string,body:unknown={}) => {
 const response=await fetch(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
 return {status:response.status,body:await response.json() as any};
};
const send = (target:ReturnType<typeof agent>,caller:ReturnType<typeof agent>,extra={}) => post("/api/agents/"+target.id+"/messages",{text:"请简短回复本轮结果",conversationId:target.cid,receipt:{agentId:caller.id,conversationId:caller.cid,correlationId:"correlation-fixture"},...extra});
async function waitFor(fn:()=>boolean) {
 for(let i=0;i<600;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,25)); }
 assert.ok(fn(),"timed out");
}
function pending(a:ReturnType<typeof agent>,b:ReturnType<typeof agent>) {
 const m=insertMessage({agentId:b.id,conversationId:b.cid,role:"user",content:"new"});
 return R.registerAgentReceipt({agentId:a.id,conversationId:a.cid},b.id,b.cid,m.id);
}
test("HTTP + real runtime: done, real current output, hidden nudge, idempotent clientId",async()=>{
 const a=agent(),b=agent();
 insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",content:"OLD-ANSWER"});
 const out=await send(b,a,{clientId:"stable"});
 assert.equal(out.status,200);
 const id=out.body.receipt.id;
 await waitFor(()=>R.getAgentReceipt(id)?.delivery_status==="delivered");
 const r=R.getAgentReceipt(id)!;
 assert.equal(r.outcome,"done"); assert.equal(r.correlation_id,"correlation-fixture");
 assert.ok(r.summary && !r.summary.includes("OLD-ANSWER"));
 assert.match(R.receiptPrompt(r),new RegExp(id)); assert.match(R.receiptPrompt(r),/correlation-fixture/);
 const dup=await send(b,a,{clientId:"stable"});
 assert.equal(dup.body.id,out.body.id); assert.equal(dup.body.receipt.id,id);
 assert.equal(R.fireAgentReceipt(id),false);
 assert.equal((db.prepare("SELECT COUNT(*) n FROM agent_receipts WHERE source_message_id=?").get(out.body.id) as {n:number}).n,1);
 await waitFor(()=>!runtime(a.id,a.cid).busy);
});
test("error extraction is bounded to source, immediate none and explicit target error",async()=>{
 const a=agent(),b=agent(),r=pending(a,b);
 insertMessage({agentId:b.id,conversationId:b.cid,role:"system",content:"真实失败原因",status:"error",meta:{error:"fixture-error"}});
 R.observeReceiptSend(r.id,Promise.resolve("none"));
 await waitFor(()=>R.getAgentReceipt(r.id)?.status==="fired");
 assert.equal(R.getAgentReceipt(r.id)?.outcome,"error"); assert.equal(R.getAgentReceipt(r.id)?.error,"fixture-error");
 const r2=pending(a,b); R.onReceiptTargetError(b.id,b.cid,"runtime-error");
 assert.equal(R.getAgentReceipt(r2.id)?.error,"runtime-error");
});
test("abort and stopped send outcomes",async()=>{
 const a=agent(),b=agent(),r=pending(a,b);
 await post("/api/agents/"+b.id+"/abort?conversation="+b.cid);
 assert.equal(R.getAgentReceipt(r.id)?.outcome,"aborted");
 const r2=pending(a,b); R.observeReceiptSend(r2.id,Promise.resolve("stopped"));
 await waitFor(()=>R.getAgentReceipt(r2.id)?.outcome==="stopped");
});
test("pending background wait blocks settle until completed, once only",()=>{
 const a=agent(),b=agent(),r=pending(a,b);
 db.prepare("INSERT INTO task_waits(id,agent_id,conversation_id,target_kind,reason,status,check_interval_ms,created_at,updated_at) VALUES('receipt-wait',?,?,'due','fixture','waiting',60000,?,?)").run(b.id,b.cid,now(),now());
 R.onReceiptTargetSettled(b.id,b.cid,false); assert.equal(R.getAgentReceipt(r.id)?.status,"pending");
 db.prepare("UPDATE task_waits SET status='cancelled' WHERE id='receipt-wait'").run();
 R.onReceiptTargetSettled(b.id,b.cid,false); assert.equal(R.getAgentReceipt(r.id)?.status,"fired"); assert.equal(R.fireAgentReceipt(r.id),false);
});
test("DAG nested work, self loop, mutual cycle, terminal rework",async()=>{
 const a=agent(),b=agent(),c=agent(),ab=pending(a,b),bc=pending(b,c);
 R.onReceiptTargetSettled(b.id,b.cid,false); assert.equal(R.getAgentReceipt(ab.id)?.status,"pending");
 assert.equal((await send(a,a)).body.code,"receipt_self_loop");
 assert.equal((await send(a,b)).body.code,"receipt_cycle_detected");
 R.onReceiptTargetSettled(c.id,c.cid,false); assert.equal(R.getAgentReceipt(bc.id)?.status,"fired");
 R.onReceiptTargetSettled(b.id,b.cid,false); assert.equal(R.getAgentReceipt(ab.id)?.status,"fired");
 assert.equal((await send(b,a)).status,200);
});
test("delivery retries, failure cap and restart interrupted",async()=>{
 const a=agent(),b=agent(); let attempts=0;
 R.setReceiptDeliverer(()=>{attempts++;throw Error("retry-fixture");});
 const r=pending(a,b); R.fireAgentReceipt(r.id);
 await waitFor(()=>R.getAgentReceipt(r.id)?.delivery_attempts===1);
 assert.equal(R.getAgentReceipt(r.id)?.delivery_status,"pending");
 R.setReceiptDeliverer(()=>{attempts++;});
 await R.tickAgentReceipts(now()+400000);
 assert.equal(R.getAgentReceipt(r.id)?.delivery_status,"delivered");
 R.setReceiptDeliverer(()=>{throw Error("always");});
 const fail=pending(a,b); R.fireAgentReceipt(fail.id);
 await waitFor(()=>R.getAgentReceipt(fail.id)?.delivery_attempts===1);
 for(let i=0;i<4;i++) await R.tickAgentReceipts(now()+400000);
 assert.equal(R.getAgentReceipt(fail.id)?.delivery_status,"failed");
 assert.equal(R.getAgentReceipt(fail.id)?.next_delivery_at,null);
 R.setReceiptDeliverer(()=>{}); R.setReceiptTargetBusyCheck(()=>false);
 const orphan=pending(a,b); await R.resumeAgentReceipts();
 assert.equal(R.getAgentReceipt(orphan.id)?.outcome,"interrupted");
 R.setReceiptTargetBusyCheck((aid,cid)=>runtime(aid,cid).busy);
 R.setReceiptDeliverer(async(r,p)=>{if(!await runtime(r.caller_agent_id,r.caller_conversation_id).nudge(p))throw Error("nudge");});
});
test("message cancellation and target/caller disposal",async()=>{
 const a=agent(),b=agent(),r=pending(a,b);
 R.cancelReceiptForMessage(r.source_message_id,"消息已撤回");
 assert.equal(R.getAgentReceipt(r.id)?.status,"cancelled");
 const target=pending(a,b); await disposeConversationRuntime(b.cid);
 assert.equal(R.getAgentReceipt(target.id)?.outcome,"cancelled");
 const c=agent(),caller=pending(a,c); await disposeConversationRuntime(a.cid);
 assert.equal(R.getAgentReceipt(caller.id)?.delivery_status,"failed");
});
test("fail closed receipt structure/ownership/hidden/length without message insertion",async()=>{
 const a=agent(),b=agent(),hidden=createConversation(a.id,"hidden");
 db.prepare("UPDATE conversations SET hidden=1 WHERE id=?").run(hidden.id);
 const count=()=> (db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND role='user'").get(b.cid) as {n:number}).n;
 const before=count();
 for(const receipt of [null,[],1,{agentId:a.id,extra:1},{agentId:"missing"},{agentId:a.id,conversationId:b.cid},{agentId:a.id,conversationId:hidden.id},{agentId:a.id,correlationId:"x".repeat(121)}]) {
  const r=await send(b,a,{receipt}); assert.equal(r.status,400,JSON.stringify(receipt));
 }
 assert.equal(count(),before);
});
test("pending caps and query/cancel HTTP",async()=>{
 const a=agent(),b=agent();
 for(let i=0;i<20;i++)pending(a,b);
 const r=await send(b,a); assert.equal(r.status,429);assert.equal(r.body.code,"receipt_limit_exceeded");
 const rows=await (await fetch(base+"/api/agents/"+a.id+"/receipts?role=caller&status=pending")).json() as any[];
 assert.equal(rows.length,20);
 assert.equal((await post("/api/receipts/"+rows[0].id+"/cancel")).body.ok,true);
 assert.equal((await post("/api/receipts/"+rows[0].id+"/cancel")).body.ok,false);
});

test("real HTTP immediate model unavailable and runtime model error",async()=>{
 const a=agent(),b=agent();
 db.prepare("UPDATE agents SET model_provider='missing-fixture',model_id='none' WHERE id=?").run(b.id);
 setSetting("defaultModel",null);
 const out=await send(b,a);
 await waitFor(()=>R.getAgentReceipt(out.body.receipt.id)?.status==="fired");
 setSetting("defaultModel",{provider:MOCK_PROVIDER,id:MOCK_MODEL});
 assert.equal(R.getAgentReceipt(out.body.receipt.id)?.outcome,"error");
 assert.ok(R.getAgentReceipt(out.body.receipt.id)?.error);
 const provider="receipt-error-fixture";
 const faux=registerFauxProvider({provider,models:[{id:"error",name:"error",input:["text"]} as never],tokensPerSecond:10000});
 const fm=faux.getModel();
 models.registerProvider(provider,{baseUrl:fm.baseUrl,api:fm.api,models:[{id:fm.id,name:fm.name,api:fm.api,input:["text"],cost:fm.cost,contextWindow:fm.contextWindow,maxTokens:fm.maxTokens,baseUrl:fm.baseUrl}]});
 await models.setRuntimeApiKey(provider,"fixture");
 faux.setResponses([(() => { throw new Error("real-model-fixture-error"); }) as never]);
 const c=agent();
 db.prepare("UPDATE agents SET model_provider=?,model_id=? WHERE id=?").run(provider,fm.id,c.id);
 const failed=await send(c,a);
 await waitFor(()=>R.getAgentReceipt(failed.body.receipt.id)?.status==="fired");
 const rr=R.getAgentReceipt(failed.body.receipt.id)!;
 assert.equal(rr.outcome,"error"); assert.match(rr.error!,/real-model-fixture-error/);
});
test("real HTTP bg work blocks completion; followup completes once",async()=>{
 const a=agent(),b=agent();
 db.prepare("INSERT INTO bg_jobs(id,agent_id,conversation_id,command,status,started_at) VALUES('receipt-bg',?,?,'fixture','running',?)").run(b.id,b.cid,now());
 const out=await send(b,a); const id=out.body.receipt.id;
 await waitFor(()=>R.getAgentReceipt(id)?.started_at!==null && !runtime(b.id,b.cid).busy);
 assert.equal(R.getAgentReceipt(id)?.status,"pending");
 db.prepare("UPDATE bg_jobs SET status='done' WHERE id='receipt-bg'").run();
 await post("/api/agents/"+b.id+"/messages",{text:"后台工作已结束，汇报最终结果",conversationId:b.cid});
 await waitFor(()=>R.getAgentReceipt(id)?.delivery_status==="delivered");
 assert.equal(R.getAgentReceipt(id)?.outcome,"done"); assert.equal(R.getAgentReceipt(id)?.delivery_attempts,1);
});
test("real HTTP nested A-B-C, C receipt nudges B then B receipt nudges A",async()=>{
 const a=agent(),b=agent(),c=agent();
 db.prepare("INSERT INTO bg_jobs(id,agent_id,conversation_id,command,status,started_at) VALUES('receipt-dag',?,?,'fixture','running',?)").run(b.id,b.cid,now());
 const ab=await send(b,a); const abid=ab.body.receipt.id;
 await waitFor(()=>R.getAgentReceipt(abid)?.started_at!==null && !runtime(b.id,b.cid).busy);
 const bc=await send(c,b); const bcid=bc.body.receipt.id;
 assert.equal(R.getAgentReceipt(abid)?.status,"pending");
 db.prepare("UPDATE bg_jobs SET status='done' WHERE id='receipt-dag'").run();
 await waitFor(()=>R.getAgentReceipt(bcid)?.delivery_status==="delivered");
 await waitFor(()=>R.getAgentReceipt(abid)?.delivery_status==="delivered");
 assert.equal(R.getAgentReceipt(abid)?.outcome,"done");
 assert.equal(R.getAgentReceipt(bcid)?.outcome,"done");
});
test("real queued message recall, busy abort and stop text",async()=>{
 const a=agent(),b=agent();
 await post("/api/agents/"+b.id+"/messages",{text:"慢慢数",conversationId:b.cid});
 await waitFor(()=>runtime(b.id,b.cid).busy);
 const queued=await send(b,a,{text:"排队回执消息"});
 const recalled=await post("/api/messages/"+queued.body.id+"/recall");
 assert.equal(recalled.status,200); assert.equal(R.getAgentReceipt(queued.body.receipt.id)?.status,"cancelled");
 const other=await send(b,a,{text:"另外的排队消息"});
 await post("/api/agents/"+b.id+"/abort?conversation="+b.cid);
 await waitFor(()=>R.getAgentReceipt(other.body.receipt.id)?.status==="fired");
 assert.equal(R.getAgentReceipt(other.body.receipt.id)?.outcome,"aborted");
 await post("/api/agents/"+b.id+"/messages",{text:"慢慢数",conversationId:b.cid});
 await waitFor(()=>runtime(b.id,b.cid).busy);
 const stop=await send(b,a,{text:"停"});
 await waitFor(()=>R.getAgentReceipt(stop.body.receipt.id)?.status==="fired");
 assert.ok(["stopped","aborted"].includes(R.getAgentReceipt(stop.body.receipt.id)!.outcome!));
});
test("desktop restriction, room target and caller cap fail closed",async()=>{
 const a=agent(),b=agent();
 const response=await fetch(base+"/api/agents/"+b.id+"/messages",{method:"POST",headers:{"content-type":"application/json","x-fixture-desktop":"1"},body:JSON.stringify({text:"x",clientId:"desktop",conversationId:b.cid,receipt:{agentId:a.id}})});
 assert.equal(response.status,400);
 assert.equal(db.prepare("SELECT 1 FROM messages WHERE client_id='desktop'").get(),undefined);
 setRoomHooks({info:(id,cid)=>id===a.id && cid===a.cid ? {key:"fixture",rules:[]} : null,projectContext:()=>"",extensions:()=>[],busyInRoom:()=>false});
 assert.equal((await send(b,a)).body.code,"invalid_receipt_target");
 setRoomHooks({info:()=>null,projectContext:()=>"",extensions:()=>[],busyInRoom:()=>false});
 for(let i=0;i<50;i++)pending(a,agent());
 const limit=await send(b,a); assert.equal(limit.status,429);assert.equal(limit.body.code,"receipt_limit_exceeded");
 assert.equal(db.prepare("SELECT 1 FROM messages WHERE conversation_id=? AND role='user'").get(b.cid),undefined);
});
test("restart redelivers fired records; pre-start grace and nested failed delivery sweep",async()=>{
 R.setReceiptDeliverer(()=>{throw Error("offline");});
 const a=agent(),b=agent(),c=agent(),ab=pending(a,b),bc=pending(b,c);
 R.markReceiptStarted(ab.id); R.fireAgentReceipt(bc.id);
 await waitFor(()=>R.getAgentReceipt(bc.id)?.delivery_attempts===1);
 R.setReceiptTargetBusyCheck(()=>false);
 R.setReceiptDeliverer(()=>{});
 await R.resumeAgentReceipts();
 await waitFor(()=>R.getAgentReceipt(bc.id)?.delivery_status==="delivered");
 const fresh=pending(a,c);
 await R.tickAgentReceipts(now()+10000); assert.equal(R.getAgentReceipt(fresh.id)?.status,"pending");
 await R.tickAgentReceipts(now()+61000); assert.equal(R.getAgentReceipt(fresh.id)?.status,"fired");
 const ab2=pending(a,b),bc2=pending(b,c); R.markReceiptStarted(ab2.id);
 R.fireAgentReceipt(bc2.id);
 await waitFor(()=>R.getAgentReceipt(bc2.id)?.delivery_status==="delivered");
 db.prepare("UPDATE agent_receipts SET delivery_status='failed' WHERE id=?").run(bc2.id);
 await R.tickAgentReceipts(now()+6000); assert.equal(R.getAgentReceipt(ab2.id)?.status,"fired");
 R.setReceiptTargetBusyCheck((aid,cid)=>runtime(aid,cid).busy);
 R.setReceiptDeliverer(async(r,p)=>{if(!await runtime(r.caller_agent_id,r.caller_conversation_id).nudge(p))throw Error("nudge");});
});
test("HTTP deletes target/caller conversations and agents without retrying deleted caller",async()=>{
 const a=agent(),b=agent(),target=pending(a,b);
 assert.equal((await fetch(base+"/api/conversations/"+b.cid,{method:"DELETE"})).status,200);
 assert.equal(R.getAgentReceipt(target.id)?.outcome,"cancelled");
 const c=agent(),d=agent(),targetAgent=pending(c,d);
 assert.equal((await fetch(base+"/api/agents/"+d.id,{method:"DELETE"})).status,200);
 assert.equal(R.getAgentReceipt(targetAgent.id)?.outcome,"cancelled");
 const e=agent(),f=agent(),caller=pending(e,f);
 assert.equal((await fetch(base+"/api/conversations/"+e.cid,{method:"DELETE"})).status,200);
 assert.equal(R.getAgentReceipt(caller.id)?.delivery_status,"failed");
 const g=agent(),h=agent(),callerAgent=pending(g,h);
 assert.equal((await fetch(base+"/api/agents/"+g.id,{method:"DELETE"})).status,200);
 assert.equal(R.getAgentReceipt(callerAgent.id)?.delivery_status,"failed");
 const attempts=R.getAgentReceipt(callerAgent.id)?.delivery_attempts;
 R.setReceiptDeliverer(()=>{});
 await R.tickAgentReceipts(now()+400000);
 assert.equal(R.getAgentReceipt(callerAgent.id)?.delivery_attempts,attempts);
});

test("no stale final text, bounded partial error, later success wins, fast settle does not mark started",()=>{
 const a=agent(),b=agent();
 insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",content:"old-final"});
 const empty=pending(a,b); R.fireAgentReceipt(empty.id);
 assert.equal(R.getAgentReceipt(empty.id)?.summary,"（对方未输出最终正文回复）");
 R.markReceiptStarted(empty.id);assert.equal(R.getAgentReceipt(empty.id)?.started_at,null);
 const partial=pending(a,b);
 insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",content:"p".repeat(3000),status:"error",meta:{error:"e".repeat(800)}});
 R.onReceiptTargetSettled(b.id,b.cid,false);
 assert.equal(R.getAgentReceipt(partial.id)?.summary?.length,2000);assert.equal(R.getAgentReceipt(partial.id)?.error?.length,500);
 const later=pending(a,b);
 insertMessage({agentId:b.id,conversationId:b.cid,role:"system",content:"earlier-error",status:"error"});
 insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",content:"recovered",status:"done"});
 R.onReceiptTargetSettled(b.id,b.cid,false);
 assert.equal(R.getAgentReceipt(later.id)?.outcome,"done"); assert.equal(R.getAgentReceipt(later.id)?.summary,"recovered");
});

test("tool error is not a terminal conversation error",()=>{
 const a=agent(),b=agent(),r=pending(a,b);
 insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",content:"normal-final",status:"done"});
 insertMessage({agentId:b.id,conversationId:b.cid,role:"tool",content:"",status:"error"});
 R.onReceiptTargetSettled(b.id,b.cid,false);
 assert.equal(R.getAgentReceipt(r.id)?.outcome,"done");
 assert.equal(R.getAgentReceipt(r.id)?.error,null);
 assert.equal(R.getAgentReceipt(r.id)?.summary,"normal-final");
});
test("room-only receipt caller without conversation is rejected without creating one",async()=>{
 const b=agent(),id="receipt-room-no-conversation";
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,scope) VALUES(?,?,?,?,?,'room')").run(id,id,"R","#000",now());
 const count=()=> (db.prepare("SELECT COUNT(*) n FROM conversations WHERE agent_id=?").get(id) as {n:number}).n;
 assert.equal(count(),0);
 const response=await post("/api/agents/"+b.id+"/messages",{text:"not inserted",conversationId:b.cid,receipt:{agentId:id}});
 assert.equal(response.status,400);
 assert.equal(response.body.code,"invalid_receipt_target");
 assert.equal(count(),0);
 assert.equal(db.prepare("SELECT 1 FROM messages WHERE conversation_id=? AND role='user'").get(b.cid),undefined);
});
