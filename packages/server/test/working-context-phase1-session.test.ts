import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { config } from "../src/config.ts";
import { createPiSession, disposeSession, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
import { workingContextExtension, archiveIdleWorkingContext } from "../src/pi-adapter/working-context-extension.ts";
import { readHistoryRecord } from "../src/pi-adapter/working-context.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("真实 Pi 单轮三十次输出：context 投影减负，结算追加编辑，JSONL 原文可分页还原",async t=>{
 const provider="phase1-working", id="fixture";
 const faux=registerFauxProvider({api:provider,provider,models:[{id,name:id,contextWindow:96000,maxTokens:2048} as never],tokensPerSecond:100000});
 t.after(()=>faux.unregister());
 const model=faux.getModel();
 const models=await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 models.registerProvider(provider,{api:model.api,baseUrl:model.baseUrl,models:[model]});
 await models.setRuntimeApiKey(provider,"offline");
 const dir=join(config.workspaceRoot,"phase1-working");mkdirSync(dir,{recursive:true});
 const payload="合成大输出".repeat(1800);
 let executions=0;const counts:number[]=[];
 const session=await createPiSession({models,cwd:dir,agentDir:join(dir,"agent"),sessionDir:join(dir,"sessions"),model:{provider,id},systemPromptAppend:[],minimalExtensions:true,extensions:[
  {name:"working",factory:workingContextExtension},
  {name:"fixture",factory:pi=>{pi.registerTool({name:"fixture_output",label:"fixture",description:"synthetic",parameters:Type.Object({}),execute:async()=>{executions++;return {content:[{type:"text",text:payload}],details:undefined};}});}},
 ]});
 t.after(()=>disposeSession(session));
 faux.setResponses([...Array.from({length:30},()=>(ctx: { messages: readonly { role: string }[] })=>{
  counts.push(ctx.messages.filter(m=>m.role==="toolResult").length);
  return fauxAssistantMessage([fauxToolCall("fixture_output",{})]);
 }),fauxAssistantMessage("完成")]);
 await promptSession(session,"同一轮连续执行三十个合成工具");
 assert.equal(executions,30);
 assert.ok(counts.at(-1)!<30,"轮内 context 已减负，而非只等下一条用户消息");
 const branch=session.sessionManager.getBranch();
 const results=branch.filter(e=>e.type==="message"&&e.message.role==="toolResult"&&e.message.toolName==="fixture_output");
 assert.equal(results.length,30);
 assert.ok(branch.some(e=>e.type==="context_edit"));
 const view=session.sessionManager.buildSessionProjection();
 for(const result of results.slice(-4)) assert.ok(view.entries.some(e=>e.sourceEntry.id===result.id&&e.messages.length));
 for(const result of results){
  let offset:number|null=0,record="";
  while(offset!==null){const first: ReturnType<typeof readHistoryRecord>["content"][number]=readHistoryRecord(branch,{entry_id:result.id,offset,limit:4000}).content[0];assert.equal(first.type,"text");if(first.type!=="text")throw Error("text");const page=JSON.parse(first.text);record+=page.record;offset=page.nextOffset;}
  assert.equal(JSON.parse(record).content[0].text,payload);
 }
 const original=readFileSync(session.sessionFile!,"utf8");
 archiveIdleWorkingContext(session,96000);
 const after=readFileSync(session.sessionFile!,"utf8");
 assert.ok(after.startsWith(original),"准入入口只能追加，不能改原始账本");
});
