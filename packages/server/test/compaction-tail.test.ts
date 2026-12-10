import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { extractFileOps, planCompactionSlice, verifyCompactedContextFit } from "../src/pi-adapter/compaction-tail.ts";

import { estimateMessageTokens } from "../src/pi-adapter/budget-meter.ts";
import { channelCapacity } from "../src/pi-adapter/channel-capabilities.ts";
import { admitTurn } from "../src/pi-adapter/preflight-admission.ts";
import { PiModels } from "../src/pi-adapter/models-registry.ts";
import { registerCliProvider } from "../src/pi-adapter/cli-models/provider.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

type Message = ProjectedSessionEntry["messages"][number];
const entry = (id: string, message: Message): ProjectedSessionEntry => ({ sourceEntry: { type:"message", id, parentId:null, timestamp:"2026-11-30T00:00:00Z", message }, messages:[message] });
const user = (content: string): Message => ({role:"user", content, timestamp:1});
const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
 role: "assistant", content, timestamp: 2, api: "antigravity-cli", provider: "antigravity", model: "fixture", stopReason: "stop",
 usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const agy = { provider:"antigravity", api:"antigravity-cli", contextWindow:128_000, maxTokens:4096 } as Model<string>;

test("AGY 60K：原尾部放不下则移动完整旧消息，新输入不允许再削", () => {
 const entries = [entry("old", user("x".repeat(62_000))),entry("last",user("继续验收；不要发布"))];
 const fit = (tail: Message[]) => verifyCompactedContextFit(agy,"停止发布；待验收。",tail,"合成系统规则",[]);
 assert.equal(fit(entries.flatMap(e=>e.messages)),false);
 const plan=planCompactionSlice(entries,"old",fit);
 assert.equal(plan?.firstKeptEntryId,"last"); assert.deepEqual(plan?.moved,entries[0].messages); assert.deepEqual(plan?.tail,entries[1].messages);
 const impossible = [entry("one",user("x".repeat(80_000))), entry("reply",assistant([{type:"text",text:"收到"}]))];
 assert.equal(planCompactionSlice(impossible,"one",fit),undefined);
});

test("同 provider/API 不同注册实例：只有独立传系统提示的实例不把它计入字符限额", async () => {
 const register = async (separateSystemPrompt?: boolean, baseUrl = "antigravity://local") => {
  const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
  await registerCliProvider(models, { id: "antigravity", name: "fixture", api: "antigravity-cli", baseUrl,
   streamSimple: () => { throw new Error("仅验证预算，不启动"); }, separateSystemPrompt,
   models: [{ id: "fixture", name: "fixture", reasoning: false, image: true, contextWindow: 200_000, maxTokens: 4096 }] });
  const model = models.getModel("antigravity", "fixture");
  assert.ok(model);
  return model;
 };
 const legacy = await register(true), acp = await register(false, legacy.baseUrl);
 const repeated = await register(true, legacy.baseUrl);
 const unknown = await register(undefined, legacy.baseUrl);
 const remote = await register(true, "https://example.invalid/#separate-system-prompt");
 assert.equal(repeated.baseUrl, legacy.baseUrl);
 assert.equal(acp.baseUrl, "antigravity://local");
 assert.equal(unknown.baseUrl, acp.baseUrl);
 const fit = (model: Model<string>, chars: number) => verifyCompactedContextFit(model, "摘要", [user("x".repeat(chars))], "规".repeat(2000), []);
 assert.equal(fit(acp, 55_000), true);
 assert.equal(fit(acp, 57_000), false);
 assert.equal(fit(legacy, 57_000), true);
 assert.equal(fit(repeated, 57_000), true);
 assert.equal(fit(unknown, 57_000), false);
 assert.equal(fit(remote, 57_000), false);
 assert.equal(fit({ ...agy, baseUrl: "antigravity://unknown" }, 57_000), false, "未知接线保持保守");
});

test("切点不得落在工具调用和迟到的结果之间", () => {
 const call=assistant([{type:"toolCall",id:"call",name:"read",arguments:{}}]);
 const result: Message={role:"toolResult",toolCallId:"call",toolName:"read",timestamp:4,isError:false,content:[{type:"text",text:"完成"}]};
 const entries=[entry("call",call),entry("mid",user("插话")),entry("result",result),entry("last",user("下一轮"))];
 const fit = (tail: Message[]) => tail.length <=3;
 const plan=planCompactionSlice(entries,"call",fit);
 assert.equal(plan?.firstKeptEntryId,"last"); assert.deepEqual(plan?.moved,[call,entries[1].messages[0],result]);
});

test("末条用户之后的长工具轮可继续缩尾，移出的文件事实从原分支恢复", () => {
 const call = (id: string) => entry(id, assistant([{type:"toolCall",id,name:"edit",arguments:{path:`${id}.ts`}}]));
 const result = (id: string, isError = false) => entry(`${id}-result`, {role:"toolResult",toolCallId:id,toolName:"edit",timestamp:3,isError,content:[{type:"text",text:"结果"}]});
 const end = entry("end",assistant([{type:"text",text:"完成汇报"}]));
 const raw = [entry("user",user("任务")),call("archived"),result("archived"),call("failed"),result("failed",true),call("pending"),call("moved"),result("moved"),end];
 const projection = raw.map(e => e.sourceEntry.id === "archived" ? {...e,messages:end.messages} : e.sourceEntry.id === "archived-result" ? {...e,messages:[]} : e);
 const planned=planCompactionSlice(projection,"moved",tail=>tail.length===1);
 assert.equal(planned?.firstKeptEntryId,"end");
 assert.deepEqual([...extractFileOps(raw.map(e=>e.sourceEntry),"end").editedFiles],["archived.ts","moved.ts"]);
});

test("150K 中文整理优先压低完整尾轮，60K 新输入仍可发送而不再整理", async () => {
 const model = {...agy,provider:"openai-codex",api:"openai-codex-responses",contextWindow:150_000,maxTokens:32_768};
 const {tokenBudget}=channelCapacity(model), limit=Math.min(20_000,Math.floor(tokenBudget*0.35));
 const entries=[entry("u1",user("中".repeat(18_000))),entry("a1",assistant([{type:"text",text:"文".repeat(18_000)}])),entry("u2",user("中".repeat(18_000))),entry("a2",assistant([{type:"text",text:"文".repeat(18_000)}])),entry("u3",user("中".repeat(18_000))),entry("a3",assistant([{type:"text",text:"完成，保留停止部署"}]))];
 const fits=(tail:Message[])=>verifyCompactedContextFit(model,"已整理所有任务",tail,"系统规则",[]);
 const plan=planCompactionSlice(entries,"a1",fits,limit);
 assert.ok(plan); assert.equal(plan.firstKeptEntryId,"a3");
 assert.ok(plan.tail.reduce((n,m)=>n+estimateMessageTokens(m),0)<=limit);
 assert.ok(fits([...plan.tail,user("中".repeat(60_000))]));
 assert.equal(plan.moved.length,4);
 let compactCalls=0;
 const session={model,sessionId:"chinese-tail",state:{tools:[]},systemPrompt:"系统规则",getActiveToolNames:()=>[],
  sessionManager:{buildSessionProjection:()=>({messages:[{role:"compactionSummary",summary:"已整理所有任务",tokensBefore:100_000,timestamp:1},...plan.tail]})},
  compact:async()=>{compactCalls++;throw new Error("Nothing to compact (session too small)");}} as unknown as Parameters<typeof admitTurn>[0];
 assert.equal(await admitTurn(session,{text:"中".repeat(60_000)},()=>false),true); assert.equal(compactCalls,0);
});

test("软上限不能拒绝不可分的大消息；未完成的新用户输入不得移入摘要", () => {
 const entries=[entry("u",user("中".repeat(20_000))),entry("a",assistant([{type:"text",text:"文".repeat(20_000)}]))];
 const first=planCompactionSlice(entries,"u",()=>true,20_000);
 assert.equal(first?.firstKeptEntryId,"a");
 assert.equal(first?.tail.reduce((n,m)=>n+estimateMessageTokens(m),0),estimateMessageTokens(entries[1].messages[0]));
 const pending=[...entries,entry("pending",user("新".repeat(30_000)))];
 const plan=planCompactionSlice(pending,"u",tail=>tail.length===1,20_000);
 assert.equal(plan?.firstKeptEntryId,"pending");
 assert.equal(planCompactionSlice(pending,"u",()=>false,20_000),undefined);
});

test("软上限推进完成尾轮时也不拆跨切点工具配对", () => {
 const call=entry("call",assistant([{type:"toolCall",id:"x",name:"read",arguments:{}}]));
 const result=entry("result",{role:"toolResult",toolCallId:"x",toolName:"read",timestamp:4,isError:false,content:[{type:"text",text:"中".repeat(20_000)}]});
 const entries=[entry("u",user("任务")),call,entry("mid",assistant([{type:"text",text:"处理中"}])),result,entry("end",assistant([{type:"text",text:"完成"}]))];
 const plan=planCompactionSlice(entries,"u",()=>true,20_000);
 assert.equal(plan?.firstKeptEntryId,"end"); assert.ok(plan?.moved.includes(call.messages[0])); assert.ok(plan?.moved.includes(result.messages[0]));
});

test("整理状态和上下文编辑等空投影记录不遮住已经完成的尾轮", () => {
 const entries = [entry("u",user("x".repeat(62_000))),entry("done",assistant([{type:"text",text:"已完成，待验收"}]))];
 entries.push({sourceEntry:{type:"custom",id:"meta",parentId:"done",timestamp:"2026-12-03T00:00:00Z",customType:"status",data:{}},messages:[]});
 const plan = planCompactionSlice(entries,"u",tail=>verifyCompactedContextFit(agy,"工作摘要",tail,"",[]),20_000);
 assert.equal(plan?.firstKeptEntryId,"done");
 assert.deepEqual(plan?.moved,entries[0].messages);
});

test("AGY 容量包含每张图片占位及块间换行", () => {
 const images = Array.from({length:10}, () => ({type:"image" as const,mimeType:"image/png",data:"AA=="}));
 const fit = (n: number) => verifyCompactedContextFit({...agy,contextWindow:1_000_000},"交接",[{role:"user",timestamp:1,content:[{type:"text",text:"x".repeat(n)},...images]}],"",[]);
 assert.equal(fit(57_000),true);
 assert.equal(fit(57_750),false);
});
