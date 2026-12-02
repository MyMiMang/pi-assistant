import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync,mkdirSync,readFileSync,existsSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createPiSession,disposeSession,PiModels,promptSession,lastAssistantText } from "../src/pi-adapter/index.ts";
import { registerNativeAcpProvider } from "../src/pi-adapter/cli-models/native.ts";
import { registerNativeSessionContext,releaseNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { codebuddyProfile } from "../src/cli-agents/native-profile.ts";
import { workingContextExtension } from "../src/pi-adapter/working-context-extension.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import type { Env } from "../src/routes/common.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

for(const mode of ["archive","summary","blocked"] as const) test(`假 Native ACP 降级：${mode}，不调用摘要模型且历史不变`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),"pia-native-degrade-")); const workspace=join(dir,"workspace");mkdirSync(workspace);
 const log=join(dir,"rpc.jsonl"), app=new Hono<Env>();mountToolBridgeRoutes(app);
 const server=serve({fetch:app.fetch,port:0,hostname:"127.0.0.1"});await new Promise<void>(r=>server.once("listening",r));
 const models=await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 let commands=0,summaryCalls=0;
 const channel=await registerNativeAcpProvider(models,{provider:"test-native",name:"fixture",profile:{...codebuddyProfile,prepare:undefined},sessionPolicy:"degrade-v1"},{
  dataDir:dir,bridgeBaseUrl:()=>`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  command:()=>{commands++;return join(import.meta.dirname,"fixtures","fake-native-acp.mjs");},
  extraEnv:()=>({FAKE_NATIVE_SCENARIO:"meta",FAKE_NATIVE_LOG:log}),
  models:[{id:"default",name:"fixture",reasoning:false,image:false,contextWindow:32000,maxTokens:2048}],
 });
 const s=await createPiSession({models,cwd:workspace,agentDir:join(dir,"agent"),sessionDir:join(dir,"sessions"),model:{provider:"test-native",id:"default"},
  tools:["history_read"],systemPromptAppend:[],minimalExtensions:true,inMemorySession:true,
  extensions:[{name:"working",factory:workingContextExtension},{name:"no-summary",factory:pi=>{pi.on("session_before_compact",()=>{summaryCalls++;throw Error("Native must not summarize");});}}]});
 const off=registerNativeSessionContext(s.sessionId,{workspace,requestPermission:async()=>"once",isPaused:()=>false,cancelPending:()=>{},onPause:()=>()=>{}});
 t.after(async()=>{await disposeSession(s);off();releaseNativeSessionContext(s.sessionId);channel.disposeAll();(server as import("node:http").Server).closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
 const sm=s.sessionManager;
 const user=(content:string)=>sm.appendMessage({role:"user",content,timestamp:1});
 if(mode==="archive") {
  user("旧任务");
  for(let i=0;i<20;i++){
   sm.appendMessage({role:"assistant",provider:"fixture",model:"fixture",api:"openai-completions",timestamp:i+2,stopReason:"toolUse",
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    content:[{type:"toolCall",id:"c"+i,name:"read",arguments:{path:"fixture"}}]} as AssistantMessage);
   sm.appendMessage({role:"toolResult",toolName:"read",toolCallId:"c"+i,timestamp:i+2,content:[{type:"text",text:"史".repeat(2500)}],isError:false});
  }
 } else {
  user("旧历史独有内容"+"史".repeat(50000));
  if(mode==="summary"){const tail=user("保留近期验收");sm.appendCompaction("正式摘要：停止部署，等待验收。",tail,75000);}
 }
 s.refreshContext();
 const original=structuredClone(sm.getBranch());commands=0;
 if(mode==="blocked"){
  await assert.rejects(promptSession(s,"继续"),/切换到其他支持整理的模型/);
  assert.equal(commands,0);assert.equal(existsSync(log),false);assert.deepEqual(sm.getBranch(),original);
 } else {
  await promptSession(s,"继续");
  assert.ok(commands>0);
  const response=JSON.parse(lastAssistantText(s));
  const text=response.prompt.map((b:{text?:string})=>b.text??"").join("\n");
  if(mode==="summary"){assert.match(text,/正式摘要/);assert.doesNotMatch(text,/旧历史独有内容/);}
  else assert.ok(sm.getBranch().some(e=>e.type==="context_edit"));
  assert.deepEqual(sm.getBranch().slice(0,original.length),original);
  const rows=readFileSync(log,"utf8").trim().split("\n").map(l=>JSON.parse(l));
  assert.equal(rows.filter(r=>r.method==="initialize").length,1);
 }
 assert.equal(summaryCalls,0);
});
