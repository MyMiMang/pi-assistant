import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolPacksExtension } from "../src/pi-adapter/tool-packs.ts";

async function fixture(initial = false) {
 const hooks = new Map<string, ((event: any, ctx: any)=>any)[]>();
 const definitions = new Map<string, ToolDefinition>();
 const tool = (name: string, exposure: "deferred" | "hidden" = "deferred") => ({name,description:"fixture",label:name,exposure,parameters:Type.Object({url:Type.String(),optional:Type.Optional(Type.String())}),execute:async()=>({content:[],details:undefined})});
 definitions.set("browser_fixture",tool("browser_fixture"));
 definitions.set("browser_secret",tool("browser_secret","hidden"));
 let active = ["activate_tools"];
 const pi = {
  registerTool(t:ToolDefinition){definitions.set(t.name,t);},
  on(name:string,fn:(event:any,ctx:any)=>any){hooks.set(name,[...hooks.get(name)??[],fn]);},
  getAllTools:()=>[...definitions.values()], getActiveTools:()=>active,
  setActiveTools:(names:string[])=>{active=names;},
 } as unknown as ExtensionAPI;
 await toolPacksExtension(["browser", "automation"],initial?["browser"]:[])(pi);
 const ctx = {model:{provider:"codex",api:"codex-app-server"}};
 const emit = async (name:string,event:any={},context=ctx) => {
  const values=[]; for(const fn of hooks.get(name)??[]) values.push(await fn(event,context)); return values;
 };
 const activate = ()=>definitions.get("activate_tools")!.execute("fixture",{packs:["browser"]},undefined,undefined,ctx as never);
 const search = (query: string) => definitions.get("activate_tools")!.execute("fixture",{query},undefined,undefined,ctx as never);
 return {emit,activate,search,active:()=>active,ctx,definitions,add:(name:string)=>definitions.set(name,tool(name))};
}
test("能力包三次已完成闲置回合收回，再启用恢复；失败中断不计数",async()=>{
 const f=await fixture();
 await f.activate(); await f.emit("agent_before_settle",{outcome:"completed"});
 for(const outcome of ["aborted","error","failed"]) await f.emit("agent_before_settle",{outcome});
 assert.ok(f.active().includes("browser_fixture"));
 for(let i=0;i<2;i++){await f.emit("agent_before_settle",{outcome:"completed"});assert.ok(f.active().includes("browser_fixture"));}
 await f.emit("agent_before_settle",{outcome:"completed"});
 assert.ok(!f.active().includes("browser_fixture"));
 await f.activate(); assert.ok(f.active().includes("browser_fixture"));
 assert.ok(!f.active().includes("browser_secret"));
});
test("工具调用与结果刷新活跃时间，当前回合及预置包永不误收回",async()=>{
 const f=await fixture();
 await f.activate(); await f.emit("agent_before_settle",{outcome:"completed"});
 for(let i=0;i<6;i++){
  await f.emit(i%2?"tool_call":"tool_result",{toolName:"browser_fixture"});
  await f.emit("agent_before_settle",{outcome:"completed"});
  assert.ok(f.active().includes("browser_fixture"));
 }
 const p=await fixture(true);
 await p.emit("before_agent_start",{systemPrompt:"stable"});
 for(let i=0;i<8;i++) await p.emit("agent_before_settle",{outcome:"completed"});
 assert.ok(p.active().includes("browser_fixture"));
});
test("预置目录未就绪不缓存空提示，连接后补齐并保持稳定",async()=>{
 const f=await fixture(true);
 f.definitions.delete("browser_fixture");
 assert.deepEqual(await f.emit("before_agent_start",{systemPrompt:"stable"}),[undefined]);
 f.add("browser_fixture");
 const [ready]=await f.emit("before_agent_start",{systemPrompt:"stable"});
 assert.match(ready.systemPrompt,/预置能力包：[\s\S]*browser_fixture/);
 const [again]=await f.emit("before_agent_start",{systemPrompt:"stable"});
 assert.deepEqual(again,ready);
});

test("query 只追加本次新启用工具目录，不重复此前其他包",async()=>{
 const f=await fixture();
 await f.activate();
 f.add("email_lookup");
 const result=await f.search("email_lookup");
 assert.ok(f.active().includes("email_lookup"));
 assert.ok(f.active().includes("browser_fixture"));
 const text=JSON.stringify(result);
 assert.match(text,/email_lookup\(url\*, optional\)/);
 assert.match(text,/run_pack_tool/);
 assert.doesNotMatch(text,/browser_fixture/);
 assert.doesNotMatch(JSON.stringify(await f.search("email_lookup")),/run_pack_tool|browser_fixture/);
});

test("非能力包延迟工具搜索目录与 tool_search 指引仅附给 CLI", async () => {
 const f = await fixture(); f.add("list_mcp_resources");
 const result = await f.search("list_mcp_resources");
 assert.match(JSON.stringify(result), /list_mcp_resources\(url/);
 assert.match(JSON.stringify(result), /run_pack_tool/);
 const event = { toolName: "tool_search", isError: false, content: [{ type: "text", text: "found" }] };
 assert.match(JSON.stringify(await f.emit("tool_result", event)), /run_pack_tool/);
 assert.deepEqual(await f.emit("tool_result", { ...event, isError: true }), [undefined]);
 assert.deepEqual(await f.emit("tool_result", { ...event, content: [{ type: "text", text: "run_pack_tool" }] }), [undefined]);
 assert.deepEqual(await f.emit("tool_result", event, {model:{provider:"openai",api:"openai-completions"}}), [undefined]);
});

test("仅 CLI 附目录与稳定预置提示，必填标记及隐藏工具隔离",async()=>{
 const f=await fixture(true);
 const [a]=await f.emit("before_agent_start",{systemPrompt:"stable"});
 const [b]=await f.emit("before_agent_start",{systemPrompt:"stable"});
 assert.deepEqual(a,b); assert.match(a.systemPrompt,/browser_fixture\(url\*, optional\)/);
 assert.doesNotMatch(a.systemPrompt,/browser_secret/);
 assert.match(JSON.stringify(await f.activate()),/run_pack_tool/);
 const normal={model:{provider:"openai-codex",api:"openai-codex-responses"}};
 assert.deepEqual(await f.emit("before_agent_start",{systemPrompt:"stable"},normal),[undefined]);
 f.ctx.model.provider="openai-codex";
 assert.doesNotMatch(JSON.stringify(await f.activate()),/run_pack_tool/);
 f.ctx.model.provider="fixture"; f.ctx.model.api="fixture-acp-native";
 assert.doesNotMatch(JSON.stringify(await f.activate()),/run_pack_tool/);
});

test("启用前的自动化提示区分主动跟进和不受免打扰限制的持久等待", async () => {
 const f = await fixture();
 assert.match(f.definitions.get("activate_tools")!.description, /followup_schedule.*主动性.*免打扰.*task_wait.*不受免打扰/);
});
