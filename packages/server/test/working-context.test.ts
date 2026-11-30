import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { readHistoryRecord, workingContextPlan, workingMessages } from "../src/pi-adapter/working-context.ts";

type Message = ProjectedSessionEntry["messages"][number];
function entry(id: string, message: Message): ProjectedSessionEntry {
 return { sourceEntry: { type: "message", id, parentId: null, timestamp: "2026-11-30T00:00:00Z", message }, messages: [message] };
}
const user = (timestamp: number) => entry(`u${timestamp}`, { role: "user", content: "合成请求", timestamp });
function group(i: number, size: number) {
 const assistant = { role: "assistant", provider: "synthetic", api: "openai-completions", model: "synthetic", timestamp: i * 3 + 1, stopReason: "toolUse",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [{ type: "text", text: `正文${i}` }, { type: "toolCall", id: `call${i}`, name: "read", arguments: { path: "fixture.ts" } }],
 } as Message;
 return [user(i*3), entry(`a${i}`, assistant), entry(`r${i}`, { role: "toolResult", toolCallId: `call${i}`, toolName: "read", content: [{ type: "text", text: "x".repeat(size) }], timestamp: i*3 + 2, isError: i === 1 })];
}

test("正常水位不改写，超水位按整组归档，当前回合及最近四组保留", () => {
 const short = Array.from({length: 8}, (_, i) => group(i, 12)).flat();
 assert.deepEqual(workingContextPlan(short, 24000).edits, []);
 const long = Array.from({length: 8}, (_, i) => group(i, 8000)).flat();
 const plan = workingContextPlan(long, 24000);
 assert.equal(plan.triggered, true);
 assert.deepEqual(plan.edits.map(e => e.targetId), ["a0", "r0", "a1", "r1", "a2", "r2", "a3", "r3"]);
 assert.match(JSON.stringify(plan.edits), /fixture\.ts.*error.*#r1/);
 assert.match(JSON.stringify(plan.edits), /正文0/);
 const input = long.flatMap(e => e.messages);
 const current = structuredClone(input);
 const first = current.find(m => m.role === "assistant");
 if (first?.role === "assistant" && first.content[0].type === "text") first.content[0].text = "前序扩展更新正文";
 assert.match(JSON.stringify(workingMessages(current, long, 24000)), /前序扩展更新正文/);
 assert.match(JSON.stringify(long[2].sourceEntry), /xxxx/);
});

test("回查只认当前分支，分页不丢文字，图片只随首页", () => {
 const source = entry("fixture", {role:"user", timestamp:1,content:[{type:"text",text:"正文".repeat(80)},{type:"image",data:"AA==",mimeType:"image/png"}]}).sourceEntry as SessionEntry;
 assert.throws(() => readHistoryRecord([source], {entry_id:"other"}), /当前会话分支/);
 let next: number|null = 0, text="";
 while (next !== null) {
  const reply = readHistoryRecord([source],{entry_id:"fixture",offset:next,limit:40});
  const first = reply.content[0]; assert.equal(first.type,"text"); if(first.type!=="text") throw Error("missing text");
  assert.equal(reply.content.length,next===0?2:1);
  const row=JSON.parse(first.text); text+=row.record; next=row.nextOffset;
 }
 assert.deepEqual(JSON.parse(text).content,[{type:"text",text:"正文".repeat(80)},{type:"image",imageIndex:0,mimeType:"image/png"}]);
});
