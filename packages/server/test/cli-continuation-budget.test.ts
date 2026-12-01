import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Api, type Message, type Model } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "../src/pi-adapter/budget-meter.ts";
import { estimatedSummaryTokens, inputBudget } from "../src/pi-adapter/compaction-budget.ts";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "../src/pi-adapter/cli-models/channel-core.ts";
import { EventQueue } from "../src/pi-adapter/cli-models/event-queue.ts";
import { SyncStore } from "../src/pi-adapter/cli-models/sync-map.ts";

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
  if (mode === "oversized") assert.doesNotMatch(result.errorMessage!, /context window exceeded/);
  assert.deepEqual(history, snapshot, "预算与 normalizeContext 不改写原历史");
 } finally { channel.disposeAll(); }
});
