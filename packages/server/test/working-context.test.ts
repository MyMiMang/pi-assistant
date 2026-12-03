import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { readHistoryRecord, workingContextPlan, workingMessages } from "../src/pi-adapter/working-context.ts";

type Message = ProjectedSessionEntry["messages"][number];
function entry(id: string, message: Message): ProjectedSessionEntry {
 return { sourceEntry: { type: "message", id, parentId: null, timestamp: "2026-11-30T00:00:00Z", message }, messages: [message] };
}
function readAll(entries: ProjectedSessionEntry[], id: string) {
 let offset: number|null=0, full="";
 while(offset!==null) {
  const reply=readHistoryRecord(entries.map(e=>e.sourceEntry) as SessionEntry[],{entry_id:id,offset,limit:4000});
  const b=reply.content[0]; if(b.type!=="text") throw Error("missing record");
  const page=JSON.parse(b.text); full+=page.record; offset=page.nextOffset;
 }
 return JSON.parse(full);
}
const user = (timestamp: number) => entry(`u${timestamp}`, { role: "user", content: "合成请求", timestamp });
function group(i: number, size: number) {
 const assistant = { role: "assistant", provider: "synthetic", api: "openai-completions", model: "synthetic", timestamp: i * 3 + 1, stopReason: "toolUse",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [{ type: "text", text: `正文${i}` }, { type: "toolCall", id: `call${i}`, name: "read", arguments: { path: "fixture.ts" } }],
 } as Message;
 return [user(i*3), entry(`a${i}`, assistant), entry(`r${i}`, { role: "toolResult", toolCallId: `call${i}`, toolName: "read", content: [{ type: "text", text: "x".repeat(size) }], timestamp: i*3 + 2, isError: i === 1 })];
}

test("tight 忽略高水位但保护最近四组/锚点/当前附件及未配对组", () => {
 const attachment = "<<<文件内容 large.txt\n" + "a".repeat(5000) + "\n文件内容>>>";
 const old = entry("old-attachment", { role: "user", content: attachment, timestamp: 1 });
 const current = entry("current-attachment", { role: "user", content: attachment, timestamp: 100 });
 const entries = [old, ...Array.from({length:8}, (_, i) => group(i,9000).slice(1)).flat(), ...group(99,0).slice(1,2), current];
 assert.equal(workingContextPlan(entries,200000).triggered,false);
 const plan = workingContextPlan(entries,200000,{mode:"tight"});
 assert.equal(plan.omitted.size,4);assert.ok(plan.edits.some(e=>e.targetId==="old-attachment"));
 for(const id of ["current-attachment","a99",...Array.from({length:4},(_,i)=>"a"+(i+4)),...Array.from({length:4},(_,i)=>"r"+(i+4))])
  assert.ok(!plan.edits.some(e=>e.targetId===id),id);
 const huge = [user(0), ...Array.from({length:4},(_,i)=>group(i,i===1?100000:100).slice(1)).flat()];
 const preview = workingContextPlan(huge,1000000,{mode:"tight"});
 assert.equal(preview.omitted.size,0);assert.ok(preview.edits.some(e=>e.targetId==="r1"));
 assert.ok(!preview.edits.some(e=>e.targetId==="a1" || e.targetId==="a3" || e.targetId==="r3"));
});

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

test("单轮三十组完整工具往返归档，最近四组与原分支完整保留", () => {
 const entries = [user(0), ...Array.from({length:30}, (_, i) => group(i, 5000).slice(1)).flat()];
 const plan = workingContextPlan(entries, 24000);
 assert.equal(plan.omitted.size, 26);
 for (let i=26;i<30;i++) assert.ok(!plan.omitted.has(`call${i}`));
 for (let i=0;i<26;i++) {
  const row = readHistoryRecord(entries.map(e=>e.sourceEntry) as SessionEntry[], {entry_id:`r${i}`,limit:8000});
  const text = row.content[0]; assert.equal(text.type,"text");
  if(text.type==="text") assert.equal(JSON.parse(JSON.parse(text.text).record).content[0].text,"x".repeat(5000));
 }
 const projected = workingMessages(entries.flatMap(e=>e.messages),entries,24000);
 assert.equal(projected.filter(m=>m.role==="toolResult").length,4);
});

test("歧义、缺失及逆序结果组不归档，最新超巨结果不预览", () => {
 const groups=Array.from({length:8},(_,i)=>group(i,60000).slice(1));
 const missing=groups[0].slice(0,1);
 const duplicate=[...groups[1],groups[1][1]];
 const reverse=[...groups[2]].reverse();
 const entries=[user(0),...missing,...duplicate,...reverse,...groups.slice(3).flat()];
 const plan=workingContextPlan(entries,24000);
 for(const id of ["a0","a1","r1","a2","r2","a7","r7"]) assert.ok(!plan.edits.some(e=>e.targetId===id));
});

test("历史附件仅替换确定格式摘录，当前用户附件、正文及路径不变", () => {
 const block = "<<<文件内容 fixture.txt\n" + "原文".repeat(12000) + "\n文件内容>>>";
 const old = entry("old-user",{role:"user",timestamp:1,content:"保留正文 /fixture.txt\n"+block+"\n结尾"});
 const current = entry("new-user",{role:"user",timestamp:2,content:block});
 const entries = [old,current];
 const projected = workingMessages(entries.flatMap(e=>e.messages),entries,24000,{mode:"watermark"});
 assert.match(JSON.stringify(projected[0]),/Archived attachment excerpt.*old-user/);
 assert.match(JSON.stringify(projected[0]),/保留正文.*fixture.txt/);
 assert.deepEqual(projected[1],current.messages[0]);
 assert.equal(JSON.stringify(old.sourceEntry).includes("原文"),true);
 assert.deepEqual(readAll(entries,"old-user"),old.messages[0]);
});

test("最近四组只预览非最新超巨结果，工具配对和最新锚点不变", () => {
 const entries = [user(0),...Array.from({length:4},(_,i)=>group(i, i===1 ? 100000 : 100).slice(1)).flat()];
 const plan = workingContextPlan(entries,24000);
 assert.equal(plan.omitted.size,0);
 assert.deepEqual(plan.edits.map(e=>e.targetId),["r1"]);
 const projected = workingMessages(entries.flatMap(e=>e.messages),entries,24000);
 assert.equal(projected.filter(m=>m.role==="toolResult").length,4);
 assert.match(JSON.stringify(projected),/Archived large tool output/);
 assert.deepEqual(projected.at(-1),entries.at(-1)!.messages[0]);
 assert.deepEqual(readAll(entries,"r1"),entries.find(e=>e.sourceEntry.id==="r1")!.messages[0]);
});

test("compact 低水位两组也全部折叠，最后历史用户附件同样索引化", () => {
 const attachment = entry("last-history-user", {role:"user",timestamp:100,content:"正文\n<<<文件内容 fixture.txt\n"+"附件".repeat(2500)+"\n文件内容>>>"});
 const entries = [...group(0,12),...group(1,12),attachment];
 assert.equal(workingContextPlan(entries,96000).omitted.size,0);
 const plan = workingContextPlan(entries,96000,{mode:"compact"});
 assert.deepEqual([...plan.omitted],["call0","call1"]);
 for(const id of ["r0","r1"]) assert.ok(plan.edits.some(e=>e.targetId===id&&e.replacement===null));
 const projected=workingMessages(entries.flatMap(e=>e.messages),entries,96000,{mode:"compact"});
 assert.equal(projected.filter(m=>m.role==="toolResult").length,0);
 assert.ok(projected.every(m=>m.role!=="assistant"||m.content.every(b=>b.type!=="toolCall")));
 assert.match(JSON.stringify(projected.at(-1)),/正文.*Archived attachment excerpt.*last-history-user/);
 assert.deepEqual(readAll(entries,"last-history-user"),attachment.messages[0]);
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
