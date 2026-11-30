import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { approvalExtension } from "@pi-assistant/ext-approval";
import { config } from "../src/config.ts";
import { createPiSession, disposeSession, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
import { deferPackTools, toolPacksExtension } from "../src/pi-adapter/tool-packs.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("能力包与关键词搜索不暴露隐藏工具，启用后仍拦截外部操作", async t => {
 const provider = "pack-fixture", id = "offline";
 const faux = registerFauxProvider({api:provider,provider,models:[{id,name:id} as never],tokensPerSecond:10000});
 t.after(()=>faux.unregister());
 const model = faux.getModel();
 const models = await PiModels.create({credentials:memoryCredentialStore(),modelsPath:null,allowNetwork:false});
 models.registerProvider(provider,{api:model.api,baseUrl:model.baseUrl,models:[model]});
 await models.setRuntimeApiKey(provider,"test-faux");
 const cwd = join(config.workspaceRoot,"pack-fixture"); mkdirSync(cwd,{recursive:true});
 let executed = 0;
 const approvals:string[]=[];
 const s = await createPiSession({models,cwd,sessionDir:join(cwd,"sessions"),agentDir:join(cwd,"agent"),model:{provider,id},systemPromptAppend:[],minimalExtensions:true,extensions:[
  {name:"fixture-tools",factory:deferPackTools(pi=>{
   for(const [name, exposure] of [["browser_fixture",undefined],["browser_secret","hidden"]] as const) pi.registerTool({
    name,label:name,description:"fixture browser action",exposure,parameters:Type.Object({ url: Type.Optional(Type.String()) }),
    async execute(){executed++;return {content:[{type:"text",text:"executed"}],details:undefined};},
   });
  })},
  {name:"approval",factory:approvalExtension({workspace:cwd,request:async r=>{approvals.push(r.toolName);return {approved:false};}})},
  {name:"pack",factory:toolPacksExtension(["browser"])},
 ]});
 t.after(()=>disposeSession(s));
 const defaults = s.getActiveToolNames();
 s.setActiveToolsByName([...defaults,"browser_fixture"]);
 faux.setResponses([fauxAssistantMessage([fauxToolCall("browser_fixture",{url:"https://expanded.invalid/"})]),fauxAssistantMessage("停止")]);
 await promptSession(s,"在全展开对照中只调用本地假工具");
 assert.deepEqual(approvals,["browser_fixture"]);
 s.setActiveToolsByName(defaults);
 const declared:string[][]=[];
 faux.setResponses([ctx=>{declared.push(getCurrentTools(ctx.messages).map(x=>x.name));return fauxAssistantMessage([fauxToolCall("activate_tools",{packs:["browser"],query:"browser_secret"})]);},
  ctx=>{declared.push(getCurrentTools(ctx.messages).map(x=>x.name));return fauxAssistantMessage([fauxToolCall("browser_fixture",{})]);},fauxAssistantMessage("停止")]);
 await promptSession(s,"只测试本地假工具");
 assert.ok(declared[0].includes("activate_tools"));
 assert.ok(!declared[0].includes("browser_fixture"));
 assert.ok(declared[1].includes("browser_fixture"));
 assert.ok(declared.every(names=>!names.includes("browser_secret")));
 assert.deepEqual(approvals,["browser_fixture","browser_fixture"]);
 assert.equal(executed,0);
 if(process.env.PIA_CORE_ARCH_BENCHMARK) console.log(`STAGE4_APPROVAL ${JSON.stringify({expandedDenials:1,activatedDenials:1,executed})}`);
});
