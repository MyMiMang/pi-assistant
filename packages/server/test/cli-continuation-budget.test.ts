import "./setup.ts";
import { contextRejectionOf } from "../src/pi-adapter/context-rejection.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Api, type Message, type Model } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "../src/pi-adapter/budget-meter.ts";
import { estimatedSummaryTokens, inputBudget } from "../src/pi-adapter/compaction-budget.ts";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "../src/pi-adapter/cli-models/channel-core.ts";
import { EventQueue } from "../src/pi-adapter/cli-models/event-queue.ts";
import { SyncStore } from "../src/pi-adapter/cli-models/sync-map.ts";
import { workingMessages } from "../src/pi-adapter/working-context.ts";
import { convertToLlm, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { renderFreshInput } from "../src/pi-adapter/cli-models/convert.ts";
import { inputChars, type CliFrameOptions } from "../src/pi-adapter/cli-models/context-input.ts";
import { resolveToolResults } from "../src/pi-adapter/cli-models/process-pool.ts";

test("字符受限 resume 丢失后 fresh 免费折叠，仍超限保持拦截与原文", async () => {
 for (const hasSummary of [false,true]) for (const oversized of [false,true]) {
  const requests: LaunchRequest[] = [];
  const backend: CliBackend<CliLive> = {
   label:"假 AGY",freshInputMaxChars:60000,composite:()=>"same",abort(){},resume:async()=>{},
   isResumeFailure:()=>false,
   async launch(req) { requests.push(req);const queue=new EventQueue<{type:string}>();queue.push({type:req.resumeSessionId?"missing":"ok"});
    return {key:req.key,queue,dead:false,offs:[],pendingIds:new Set(),composite:req.composite}; },
   step:(_l,e)=>e.type==="missing"?[{type:"fail",reason:"error",message:"conversation not found",resumeFailed:true}]:[{type:"finish",reason:"stop",sessionId:"fresh-thread"}],
  };
  const channel=createCliChannel(backend,new SyncStore(null));
  const target={...model,contextWindow:200000};
  const history:Message[]=[...(hasSummary ? convertToLlm([{ role: "compactionSummary", summary: "前置整理摘要：保留项目目标", tokensBefore: 1000, timestamp: 0 }]) : []), user("旧请求")];
  if (oversized) history.push(user("历史不可折叠正文".repeat(10000)));
  for(let i=0;i<36;i++) {
   history.push({role:"assistant",api:"fake",provider:"codex",model:"fake-cli",content:[{type:"toolCall",id:"call"+i,name:"echo",arguments:{marker:"recent-"+i}}],stopReason:"toolUse",timestamp:20+i*2,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
   history.push({role:"toolResult",toolCallId:"call"+i,toolName:"echo",content:[{type:"text",text:"x".repeat(10000)}],isError:false,timestamp:21+i*2});
  }
  const anchor=history.at(-2)!;
  const {messageAnchor, channelSummaryHash}=await import("../src/pi-adapter/cli-models/sync-map.ts");
  channel.store.set("fold",{claudeSessionId:"old-thread",lastSeen:messageAnchor(anchor),model:"same",summaryHash:channelSummaryHash(history),updatedAt:Date.now()});
  history.push(user("当前用户输入"));
  const entries:ProjectedSessionEntry[]=history.map((message,i)=>({sourceEntry:{type:"message",id:"entry"+i,parentId:null,timestamp:new Date().toISOString(),message},messages:[message]}));
  const original=structuredClone(history);let folds=0;
  const options:CliFrameOptions={sessionId:"fold",piaTightenFreshMessages:messages=>{folds++;const view = convertToLlm(workingMessages(messages,entries,target.contextWindow,{mode:"tight"}));
   for (const recent of history.slice(-9)) assert.ok(view.some(m => JSON.stringify(m) === JSON.stringify(recent)), "最近四组及当前输入完整保留");
   return view;}};
  const stream=channel.streamSimple(target,normalizeContext({messages:history,tools:[tool]}),options);
  for await(const _ of stream){} const result=await stream.result();
  assert.ok(folds>0);
  assert.deepEqual(history,original);
  assert.equal(requests[0].resumeSessionId,"old-thread", "先续接旧会话，再回退 fresh");
  if(oversized) {
   assert.equal(result.stopReason,"error");
   assert.match(result.errorMessage ?? "", /context window exceeded/);
   assert.equal(requests.length, 1, "超限 fresh 不发送");
  }
  else {
   assert.equal(result.stopReason,"stop",result.errorMessage??"");
   assert.equal(requests.length,2);assert.equal(requests[0].resumeSessionId,"old-thread");
   const input=requests[1].input;assert.ok(typeof input!=="string");
   assert.ok(inputChars(input)<=60000);
   assert.match(JSON.stringify(input),/当前用户输入|entry/);
   for(let i=32;i<36;i++) assert.ok(JSON.stringify(input).includes("recent-"+i));
   assert.ok(inputChars(renderFreshInput(history))>60000);
  }
  channel.disposeAll();
  requests.length=0;
  const cold=createCliChannel(backend,new SyncStore(null));
  const predicted=cold.predictFrame(target,normalizeContext({messages:history,tools:[tool]}),options)!;
  assert.equal(predicted.mode,"fresh");
  assert.equal(predicted.chars>60000,oversized,"预检与发送都采用同一免费折叠视图");
  const coldStream=cold.streamSimple(target,normalizeContext({messages:history,tools:[tool]}),options);
  for await(const _ of coldStream){};
  await coldStream.result();
  if(!oversized)assert.deepEqual(requests[0].input,(predicted.frame as {input:unknown}).input);
  else assert.equal(requests.length,0);
  cold.disposeAll();
 }
});

const model = { id: "fake-cli", api: "fake", provider: "codex", contextWindow: 32_000, maxTokens: 4_000,
 cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<Api>;
const tool = { name: "echo", description: "echo", parameters: { type: "object" as const, properties: {} } };
const user = (content: string): Message => ({ role: "user", content, timestamp: 10 });

for (const mode of ["ordinary", "summary", "oversized"] as const) test(`CLI continuation 统一预算：${mode}`, async () => {
 const requests: LaunchRequest[] = [];
 let resumes = 0;
 let steps: Step[] = [
  { type: "content", ev: { type: "tool_call_start", id: "current", name: "echo" } },
  { type: "content", ev: { type: "tool_call_end", id: "current", name: "echo", args: {} } },
  { type: "tool_use" },
 ];
 const backend: CliBackend<CliLive> = {
  label: "预算假 CLI", composite: () => "same",
  async launch(req) {
   requests.push(req);
   const queue = new EventQueue<{ type: string }>();
   queue.push({ type: "event" });
   return { key: req.key, queue, dead: false, offs: [], pendingIds: new Set(), composite: req.composite };
  },
  async resume(live) { resumes++; live.queue.push({ type: "event" }); },
  abort() {}, step: () => steps, isResumeFailure: () => false,
 };
 const channel = createCliChannel(backend, new SyncStore(null));
 const options = { sessionId: "budget", piaContextRecovery: {} };
 const contextOf = (messages: Message[]) => normalizeContext({ messages });
 const run = async (messages: Message[], summary = false) => {
  const stream = channel.streamSimple(model, contextOf(messages), { ...options, ...(summary ? { piaContextSummary: true } : {}) });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
 };
 try {
  const huge = "旧记录".repeat(100_000);
  const oldCall: Message = { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "old-model",
   content: [{ type: "thinking", thinking: huge, thinkingSignature: huge }, { type: "toolCall", id: "old", name: "echo", arguments: {} }],
   stopReason: "toolUse", timestamp: 2, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const history: Message[] = [
   { role: "system", content: "稳定规则", sections: { state: huge }, toolsAdded: [{ ...tool, description: huge }], timestamp: 0 },
   user("旧任务"), oldCall,
   { role: "toolResult", toolCallId: "old", toolName: "echo", content: [{ type: "text", text: "旧工具已完成" }], details: { archived: huge }, isError: false, timestamp: 3 },
   { role: "system", content: "", sections: { state: "当前规则" }, toolsAdded: [tool], timestamp: 4 },
   user("继续当前任务"),
  ];
  const snapshot = structuredClone(history);
  const call = await run(history);
  assert.equal(call.stopReason, "toolUse");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].systemPrompt, "稳定规则\n\n当前规则");
  assert.equal(requests[0].tools[0].description, "echo");
  const messages: Message[] = [...history, call, { role: "toolResult", toolCallId: "current", toolName: "echo",
   content: [{ type: "text", text: mode === "oversized" ? "真实结果".repeat(30_000) : "已执行一次" }], details: { archived: huge }, isError: false, timestamp: 20 }];
  const summary = mode === "summary";
  const prediction = channel.predictFrame(model, contextOf(messages), { ...options, piaContextSummary: summary })!;
  assert.equal(prediction.mode, "continuation");
  const frame = prediction.frame as { messages: Message[]; systemPrompt?: string; tools?: unknown[] };
  assert.equal(prediction.tokens, summary ? estimatedSummaryTokens(frame) : estimateContextTokens(frame, model));
  assert.equal(prediction.tokens < inputBudget(model), mode === "ordinary");
  steps = [{ type: "finish", reason: "stop" }];
  const result = await run(messages, summary);
  assert.equal(result.stopReason, mode === "ordinary" ? "stop" : "error");
  assert.equal(resumes, mode === "ordinary" ? 1 : 0);
  assert.equal(requests.length, 1, "拒绝回填时不重新执行工具");
  if (summary) assert.match(result.errorMessage!, /单次整理请求/);
  if (mode === "oversized") {
   assert.doesNotMatch(result.errorMessage!, /context window exceeded/);
   assert.equal(contextRejectionOf(result)?.recoverable,false,"已在恢复中的回填失败不能再开启恢复");
  }
  assert.deepEqual(history, snapshot, "预算与 normalizeContext 不改写原历史");
 } finally { channel.disposeAll(); }
});

test("整理后大工具结果走 MCP 回填，不套用用户输入的字符上限，也不重跑工具", async () => {
 const large = "completed historical task ".repeat(6400);
 let delivered = "", launches = 0;
 let steps: Step[] = [
  { type: "content", ev: { type: "tool_call_start", id: "waits", name: "echo" } },
  { type: "content", ev: { type: "tool_call_end", id: "waits", name: "echo", args: {} } },
  { type: "tool_use" },
 ];
 const backend: CliBackend<CliLive> = {
  label: "受限用户入口与 MCP", freshInputMaxChars: 60_000, composite: () => "same",
  async launch(req) {
   launches++; const queue = new EventQueue<{ type: string }>(); queue.push({ type: "event" });
   return { key: req.key, queue, dead: false, offs: [], pendingIds: new Set(), composite: req.composite };
  },
  async resume(live, cont, ids, check) {
   resolveToolResults(new Map(ids.map(id => [id, id])), cont, ids, (_key, result) => {
    delivered = result.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
   }, check);
   live.queue.push({ type: "event" });
  },
  abort() {}, step: () => steps, isResumeFailure: () => false,
 };
 const channel = createCliChannel(backend, new SyncStore(null));
 const target = { ...model, contextWindow: 1_048_576 };
 const options = { sessionId: "large-tool-return", piaContextRecovery: {} };
 const run = async (messages: Message[]) => {
  const stream = channel.streamSimple(target, normalizeContext({ messages, tools: [tool] }), options);
  for await (const _ of stream) { /* drain */ } return stream.result();
 };
 try {
  const history = [user("继续已整理的任务")];
  const call = await run(history); assert.equal(call.stopReason, "toolUse");
  steps = [{ type: "finish", reason: "stop" }];
  const result = await run([...history, call, { role: "toolResult", toolCallId: "waits", toolName: "echo",
   content: [{ type: "text", text: large }], isError: false, timestamp: 20 }]);
  assert.equal(result.stopReason, "stop", result.errorMessage ?? "工具结果应能回传");
  assert.equal(delivered, large, "HTTP MCP 回填保留完整结果");
  assert.equal(launches, 1, "同一轮续接，不重开或重跑工具");
  const blocked = await run([user(large)]);
  assert.equal(blocked.stopReason, "error", "用户输入仍受原字符上限保护");
  assert.equal(launches, 1);
 } finally { channel.disposeAll(); }
});
