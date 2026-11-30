import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { extractFileOps, planCompactionSlice, verifyCompactedContextFit } from "../src/pi-adapter/compaction-tail.ts";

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

test("AGY 容量包含每张图片占位及块间换行", () => {
 const images = Array.from({length:10}, () => ({type:"image" as const,mimeType:"image/png",data:"AA=="}));
 const fit = (n: number) => verifyCompactedContextFit({...agy,contextWindow:1_000_000},"交接",[{role:"user",timestamp:1,content:[{type:"text",text:"x".repeat(n)},...images]}],"",[]);
 assert.equal(fit(57_000),true);
 assert.equal(fit(57_750),false);
});
