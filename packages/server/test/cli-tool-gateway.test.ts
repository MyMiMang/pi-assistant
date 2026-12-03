import "./setup.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { approvalExtension } from "@pi-assistant/ext-approval";
import { createPiSession, disposeSession, PiModels, promptSession, Type, lastAssistantText } from "../src/pi-adapter/index.ts";
import { registerCodexProvider } from "../src/pi-adapter/cli-models/codex.ts";
import { registerClaudeCodeProvider } from "../src/pi-adapter/cli-models/claude-code.ts";
import { registerAntigravityProvider } from "../src/pi-adapter/cli-models/antigravity.ts";
import { listAgyModels } from "../src/cli-agents/detect.ts";
import { deferPackTools, toolPacksExtension } from "../src/pi-adapter/tool-packs.ts";
import { collectDeferredTools, isDeferredExposure, projectCliTools, resolveGatewayCall } from "../src/pi-adapter/cli-models/tool-gateway.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import type { Env } from "../src/routes/common.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("网关投影稳定、仅启用包目标可用，参数必须为普通对象", () => {
 const core = ["activate_tools","echo","computer_open"].map(name=>({name,description:name,inputSchema:{type:"object"}}));
 const pack = {name:"browser_fixture",description:"browser",inputSchema:{type:"object"}};
 assert.deepEqual(projectCliTools(core),projectCliTools([...core,pack]));
 const active = new Set(["browser_fixture","echo","computer_open"]);
 assert.deepEqual(resolveGatewayCall({tool:"browser_fixture",arguments:null},active),{name:"browser_fixture",arguments:{}});
 for(const args of [null,[],{tool:""},{tool:"echo"},{tool:"run_pack_tool"},{tool:"computer_open"},{tool:"browser_missing"},{tool:"browser_fixture",arguments:[]},{tool:"browser_fixture",arguments:new Date()}])
  assert.ok("error" in resolveGatewayCall(args,active));
});

test("非能力包 deferred/codemode 统一投影且保留核心工具边界", () => {
 const deferred = collectDeferredTools([{name:"list_mcp_resources",exposure:"deferred"},{name:"mcp__custom__query",exposure:"codemode"},{name:"computer_open",exposure:"deferred"},{name:"echo"}]);
 assert.deepEqual([...deferred], ["list_mcp_resources","mcp__custom__query"]);
 assert.equal(isDeferredExposure("hidden"), false);
 const core = [{name:"activate_tools",description:"core",inputSchema:{}}];
 const extra = [...deferred].map(name=>({name,description:name,inputSchema:{}}));
 assert.deepEqual(projectCliTools(core,deferred),projectCliTools([...core,...extra],deferred));
 assert.deepEqual(resolveGatewayCall({tool:extra[0].name},deferred,deferred),{name:extra[0].name,arguments:{}});
 assert.match(JSON.stringify(resolveGatewayCall({tool:extra[0].name},new Set(),deferred)),/tool_search/);
 assert.match(JSON.stringify(resolveGatewayCall({tool:"echo"},new Set(["echo"]),deferred)),/核心工具/);
});

for (const name of ["codex","claude","agy","agy-deferred"] as const) test(`${name} 网关：真实 Pi 审批、混合调用、闲置回收后同线程续用`, {timeout:40000}, async t => {
 const dir=mkdtempSync(join(tmpdir(),"pia-gateway-"));
 const scenario=join(dir,"scenario"); writeFileSync(scenario,"gateway");
 const deferredCase = name === "agy-deferred";
 const targetTool = deferredCase ? "mcp__custom__query" : "browser_fixture";
 const fake=(n:string)=>join(import.meta.dirname,"fixtures",`fake-${n}.mjs`);
 const agyFake = join(dir, "fake-agy.mjs");
 if (deferredCase) {
  writeFileSync(agyFake, readFileSync(fake("agy"),"utf8"), {mode:0o755});
  writeFileSync(join(dir,"gateway-flow.mjs"), readFileSync(join(import.meta.dirname,"fixtures","gateway-flow.mjs"),"utf8")
   .replaceAll("browser_fixture",targetTool).replace('packs: ["browser"]','query: "mcp__custom__query"'));
 }
 const app=new Hono<Env>(); mountToolBridgeRoutes(app);
 const server=serve({fetch:app.fetch,port:0,hostname:"127.0.0.1"});
 await new Promise<void>(r=>server.once("listening",r));
 const bridgeBaseUrl=()=>`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 const models=await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 const channel=name==="codex"
  ? await registerCodexProvider(models,{dataDir:dir,command:()=>fake(name),extraEnv:()=>({FAKE_CODEX_SCENARIO_FILE:scenario})})
  : name==="claude"
  ? await registerClaudeCodeProvider(models,{dataDir:dir,bridgeBaseUrl,command:()=>fake(name),extraEnv:()=>({FAKE_CLAUDE_SCENARIO:"gateway",FAKE_CLAUDE_MODELS:"none"})})
  : await registerAntigravityProvider(models,{dataDir:dir,bridgeBaseUrl,command:()=>deferredCase ? agyFake : fake("agy"),extraEnv:()=>({FAKE_AGY_SCENARIO_FILE:scenario}),families:await listAgyModels(fake("agy")),collectMs:20});
 t.after(()=>{channel.disposeAll();(server as import("node:http").Server).closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
 const target=name==="codex"?{provider:"codex",id:"gpt-6.1-sol"}:name==="claude"?{provider:"claude-code",id:"sonnet"}:{provider:"antigravity",id:"claude-sonnet-5-5"};
 const approvals:string[]=[], executed:string[]=[], calls:string[]=[];
 const session=await createPiSession({models,cwd:dir,agentDir:join(dir,"agent"),sessionDir:join(dir,"sessions"),model:target,systemPromptAppend:[],minimalExtensions:true,extensions:[
  {name:"tools",factory:deferPackTools(pi=>{
   for(const tool of ["echo",targetTool]) pi.registerTool({name:tool,label:tool,...(deferredCase && tool===targetTool ? {exposure:"deferred" as const} : {}),description:"offline test",parameters:Type.Object({text:Type.Optional(Type.String())}),
    async execute(){executed.push(tool);return {content:[{type:"text",text:"local-result"}],details:undefined};}});
   pi.on("tool_call",e=>{calls.push(e.toolName);});
  })},
  {name:"packs",factory:toolPacksExtension(["browser"])},
  {name:"approval",factory:approvalExtension({workspace:dir,request:async r=>{approvals.push(r.toolName);return {approved:r.toolName==="echo" || r.input.text==="allowed"};}})},
 ]});
 t.after(()=>disposeSession(session));
 await promptSession(session,"gateway-check");
 assert.match(lastAssistantText(session),/未启用|不可用/);
 assert.match(lastAssistantText(session),/arguments 必须是对象/);
 assert.deepEqual([...approvals].sort(),[targetTool,targetTool,"echo"].sort());
 assert.deepEqual(executed,["echo",targetTool]);
 assert.ok(calls.includes(targetTool));
 assert.ok(!calls.includes("run_pack_tool")&&!calls.includes("browser_missing"));
 const nativeCalls=session.messages.flatMap(m=>m.role==="assistant"?m.content.filter(b=>b.type==="toolCall"):[]);
 assert.ok(nativeCalls.some(b=>b.type==="toolCall"&&b.name===targetTool));
 assert.ok(nativeCalls.every(b=>b.type!=="toolCall"||b.name!=="run_pack_tool"));
 const saved=channel.store.get(session.sessionId)!; assert.ok(saved,"thread mapping");
 assert.ok(session.getActiveToolNames().includes(targetTool));
 if (deferredCase) {
  await promptSession(session,"gateway-idle deferred");
  assert.equal(channel.store.get(session.sessionId)?.claudeSessionId,saved.claudeSessionId);
  return;
 }
 for(let i=0;i<3;i++) {
  await promptSession(session,"gateway-idle "+i);
  assert.equal(channel.store.get(session.sessionId)?.claudeSessionId,saved.claudeSessionId);
  if(i<2) assert.ok(session.getActiveToolNames().includes("browser_fixture"));
 }
 assert.ok(!session.getActiveToolNames().includes("browser_fixture"));
 await promptSession(session,"gateway-cold");
 assert.match(lastAssistantText(session),/未启用|不可用/);
 assert.equal(channel.store.get(session.sessionId)?.claudeSessionId,saved.claudeSessionId);
 await promptSession(session,"gateway-check");
 assert.equal(channel.store.get(session.sessionId)?.claudeSessionId,saved.claudeSessionId);
 assert.equal(calls.filter(n=>n==="browser_fixture").length,4);
 assert.deepEqual(executed,["echo","browser_fixture","echo","browser_fixture"],"仅获批准的调用执行；同参数拒绝仍生效");
 await promptSession(session,"gateway-loop");
 assert.ok(session.messages.some(m=>m.role==="assistant"&&/连续六次/.test(m.errorMessage??"")));
});
