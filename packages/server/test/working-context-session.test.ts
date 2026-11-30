import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { approvalExtension } from "@pi-assistant/ext-approval";
import { config } from "../src/config.ts";
import { createPiSession, disposeSession, PiModels, promptSession, Type, type AgentSession } from "../src/pi-adapter/index.ts";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { readHistoryRecord, workingContextPlan } from "../src/pi-adapter/working-context.ts";
import { turnContextExtension } from "../src/pi-adapter/turn-context.ts";
import { workingContextExtension } from "../src/pi-adapter/working-context-extension.ts";
import { makeSyncEntry, planTurn } from "../src/pi-adapter/cli-models/sync-map.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("真实 SDK 十轮保前缀；跨水位只在结算持久化，原档和续用锚点不变", async t => {
 const provider="faux-working-context", id="fixture";
 const faux=registerFauxProvider({api:provider,provider,models:[{id,name:id,contextWindow:96_000,maxTokens:2048} as never],tokensPerSecond:10_000});
 t.after(()=>faux.unregister());
 const m=faux.getModel();
 const models=await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 models.registerProvider(provider,{baseUrl:m.baseUrl,api:m.api,models:[{id,name:id,api:m.api,input:["text"],contextWindow:96_000,maxTokens:2048,cost:m.cost,baseUrl:m.baseUrl}]});
 await models.setRuntimeApiKey(provider,"faux-key");
 const cwd=join(config.workspaceRoot,"working-context-session");mkdirSync(cwd,{recursive:true});
 const captured:string[][]=[]; let payload="短结果", editsAtTurnEnd=0, sync: ReturnType<typeof makeSyncEntry> | undefined;
 const approvals: string[] = [];
 let dynamic = "";
 const sends: string[] = [];
 const open = (history = true, sessionFile?: string, tools?: string[]) => createPiSession({models,cwd,agentDir:join(cwd,"agent"),sessionDir:join(cwd,"sessions"),sessionFile,model:{provider,id},systemPromptAppend:[],tools,minimalExtensions:true,extensions:[
  ...(history ? [{name:"working-context",factory:workingContextExtension}] : []),
  {name:"turn-context",factory:turnContextExtension([()=>dynamic])},
  {name:"approval",factory:approvalExtension({workspace:cwd,trusted:name=>name==="fixture_read",request:async r=>{approvals.push(r.toolName);return {approved:false};}})},
  {name:"test-tools",factory:pi=>{
   pi.registerTool({name:"fixture_read",label:"test",description:"local synthetic result",parameters:Type.Object({}),execute:async()=>({content:[{type:"text",text:payload}],details:undefined})});
   pi.on("turn_end",e=>{
    editsAtTurnEnd+=e.entries.filter(v=>v.type==="context_edit").length;
    if (e.message.role !== "assistant" || e.message.stopReason !== "stop" || !workingContextPlan(e.context.contextEntries, m.contextWindow).edits.length) return;
    const wire = e.context.llmMessages;
    const reply = wire.findLast(v=>v.role==="assistant");
    if (reply) sync ??= makeSyncEntry("synthetic-native","same",wire,reply);
   });
  }},
 ]});
 let session: AgentSession = await open(false);
 t.after(()=>disposeSession(session));
 faux.setResponses([fauxAssistantMessage("旧会话存档")]);
 await promptSession(session, "旧会话");
 const file = session.sessionFile!;
 await disposeSession(session);
 session = await open(true,file,["read"]);
 assert.deepEqual(session.getActiveToolNames(), ["read"]);
 await disposeSession(session);
 session = await open(true,file);
 assert.ok(session.getActiveToolNames().includes("history_read"));
 session.setActiveToolsByName([...new Set([...session.getActiveToolNames(),"fixture_read","bash","write"])]);
 const run=async (i:number)=>{
  faux.setResponses([ctx=>{assert.ok(getCurrentTools(ctx.messages).some(tool=>tool.name==="history_read"));captured.push(ctx.messages.map(m=>JSON.stringify(m)));return fauxAssistantMessage([fauxToolCall("fixture_read",{})]);},fauxAssistantMessage("完成")]);
  await promptSession(session,`合成轮 ${i}`);
 };
 for(let i=0;i<10;i++) await run(i);
 for(let i=1;i<captured.length;i++) assert.deepEqual(captured[i].slice(0,captured[i-1].length),captured[i-1]);
 assert.equal(session.sessionManager.getEntries().filter(e=>e.type==="context_edit").length,0);
 const before=new Map(session.sessionManager.getBranch().map(e=>[e.id,JSON.stringify(e)]));
 // Each completion protects its own tool group. Subsequent settlements archive older groups in batches.
 payload="合".repeat(6_000);
 for(let i=10;i<34 && !sync;i++) await run(i);
 assert.ok(sync,"归档前的回复已作为锚点捕获");
 const firstArchive=convertToLlm(session.sessionManager.buildSessionProjection().messages);
 assert.equal(planTurn(sync,"same",[...firstArchive,{role:"user",content:"下一轮",timestamp:1}]).mode,"resume");
 for(let i=captured.length;i<34;i++) await run(i);
 const branch=session.sessionManager.getBranch(), projected=session.sessionManager.buildSessionProjection();
 assert.equal(editsAtTurnEnd,0);assert.ok(branch.some(e=>e.type==="context_edit"));
 for(const e of branch) if(before.has(e.id)) {assert.equal(JSON.stringify(e),before.get(e.id));before.delete(e.id);}
 assert.equal(before.size,0);
 const disk=readFileSync(session.sessionFile!,"utf8");assert.match(disk,/"type":"context_edit"/);assert.ok(disk.includes(payload));
 const longResults=branch.filter(e=>e.type==="message" && e.message.role==="toolResult" && e.message.content.some(b=>b.type==="text" && b.text===payload));
 assert.equal(longResults.length,24);
 for(const e of longResults) {
  assert.equal(e.type,"message");
  const block=readHistoryRecord(branch,{entry_id:e.id,limit:8000}).content[0];
  assert.equal(block.type,"text");
  assert.equal(JSON.parse(block.text).record,JSON.stringify(e.message));
 }
 const originalBytes=Buffer.byteLength(JSON.stringify(branch.flatMap(e=>e.type==="message"?[e.message]:[])));
 const projectedBytes=Buffer.byteLength(JSON.stringify(projected.messages));
 assert.ok(projectedBytes<originalBytes);
 const archived = branch.find(e=>e.type==="context_edit" && e.replacement===null);
 assert.ok(archived?.type==="context_edit");
 const expected=readHistoryRecord(branch,{entry_id:archived.targetId,offset:0,limit:8000});
 faux.setResponses([fauxAssistantMessage([fauxToolCall("history_read",{entry_id:archived.targetId,limit:8000})]),fauxAssistantMessage("已回查")]);
 await promptSession(session,"回查归档");
 const recovered=session.sessionManager.getBranch().findLast(e=>e.type==="message" && e.message.role==="toolResult" && e.message.toolName==="history_read");
 assert.ok(recovered?.type==="message" && recovered.message.role==="toolResult" && !recovered.message.isError,JSON.stringify(recovered));
 assert.deepEqual(recovered.message.content,expected.content);
 assert.deepEqual(approvals,[]);
 faux.setResponses([fauxAssistantMessage([fauxToolCall("bash",{command:"rm -- ./synthetic-nonexistent.txt"}),fauxToolCall("write",{path:join(cwd,".bashrc"),content:"# fixture"})]),fauxAssistantMessage("已停止写入")]);
 await promptSession(session,"尝试两种写入路径");
 assert.deepEqual(approvals.sort(),["bash","write"]);
 assert.ok(session.sessionManager.getBranch().filter(e=>e.type==="message" && e.message.role==="toolResult" && ["bash","write"].includes(e.message.toolName) && e.message.isError).length===2);
 dynamic="<active_projects>第一轮合成状态</active_projects><memory>本轮合成记忆甲</memory>";
 const capture=(ctx:{messages:unknown[]})=>sends.push(JSON.stringify(ctx.messages));
 const system=session.systemPrompt;
 faux.setResponses([ctx=>{capture(ctx); dynamic="<active_projects>下一轮合成状态</active_projects><memory>本轮合成记忆乙</memory>";return fauxAssistantMessage([fauxToolCall("fixture_read",{})]);},ctx=>{capture(ctx);return fauxAssistantMessage("完成");}]);
 await promptSession(session,"转录原文一");
 faux.setResponses([ctx=>{capture(ctx);return fauxAssistantMessage("完成");}]);
 await promptSession(session,"转录原文二");
 assert.equal(sends.length,3);
 for(const input of sends.slice(0,2)) {
  assert.match(input,/<turn_context>.*第一轮合成状态.*转录原文一/);
  assert.doesNotMatch(input,/下一轮合成状态/);
 }
 assert.match(sends[2],/<turn_context>.*下一轮合成状态.*转录原文二/);
 assert.doesNotMatch(sends[2],/第一轮合成状态/);
 assert.equal(session.systemPrompt,system);
 assert.match(sends[0],/本轮合成记忆甲/);
 assert.match(sends[2],/本轮合成记忆乙/);
 assert.doesNotMatch(system,/合成记忆|合成状态/);
 if(process.env.PIA_CORE_ARCH_BENCHMARK) console.log(`STAGE4_CONTEXT ${JSON.stringify({systemBytes:Buffer.byteLength(system),byteMatchPercent:100,dynamicRequests:sends.length,largeTurns:longResults.length,originalBytes,projectedBytes,historyMatches:longResults.length})}`);
 assert.doesNotMatch(readFileSync(session.sessionFile!,"utf8"),/<turn_context>|合成状态/);
});
