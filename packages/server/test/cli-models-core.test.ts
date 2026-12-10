import "./setup.ts";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { isContextOverflow, normalizeContext, type Message, type Model, type Api } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "../src/pi-adapter/cli-models/channel-core.ts";
import { toolsPromptComposite } from "../src/pi-adapter/cli-models/convert.ts";
import { EventQueue } from "../src/pi-adapter/cli-models/event-queue.ts";
import { makeSyncEntry, SyncStore } from "../src/pi-adapter/cli-models/sync-map.ts";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const model = { id: "fake", api: "fake", provider: "fake", contextWindow: 32_000, maxTokens: 4_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<Api>;
type FixtureOpts = { accountScope?: () => string | null; launchContext?: () => { scope: string | null; gen: number }; store?: SyncStore };
function fixture(max?: number, native = false, target = model, opts: FixtureOpts = {}) {
 const requests: LaunchRequest[] = [];
 const store = opts.store ?? new SyncStore(null);
 let steps: Step[] = [{ type: "finish", reason: "stop", sessionId: "saved" }];
 let launchError = false;
 let resumes = 0;
 const contextOf = (messages: Message[], tools: boolean, systemPrompt?: string) => normalizeContext({ messages, systemPrompt, tools: tools ? [{ name: "echo", description: "echo", parameters: { type: "object", properties: {} } }] : [] });
 const backend: CliBackend<CliLive> = {
  label: "fake", freshInputMaxChars: max, accountScope: opts.accountScope, launchContext: opts.launchContext, contextChanged: opts.launchContext ? (c) => { const now = opts.launchContext!(); return now.scope !== c.scope || now.gen !== c.gen; } : undefined, checkContinuationComposite: native, composite: (model, tools, prompt) => prompt ? toolsPromptComposite(model, tools, prompt) : "same",
  async launch(req) {
   requests.push(req);
   if (launchError && req.resumeSessionId) throw new Error("missing");
   const queue = new EventQueue<{ type: string }>();
   queue.push({ type: "event" });
   return { key: req.key, queue, dead: false, offs: [], pendingIds: new Set(), composite: req.composite };
  },
  async resume(l) { resumes++; l.queue.push({ type: "event" }); }, abort() {}, step: () => steps, isResumeFailure: (m) => m === "missing",
 };
 const channel = createCliChannel(backend, store);
 async function run(messages: Message[], tools = true, systemPrompt?: string, overrides = {}) {
  const stream = channel.streamSimple(target, contextOf(messages, tools, systemPrompt), { sessionId: "key", ...overrides });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
 }
 const predict = (messages: Message[], systemPrompt?: string, overrides = {}) => channel.predictFrame(target, contextOf(messages, true, systemPrompt), { sessionId: "key", ...overrides });
 return { requests, store, run, predict, liveCount: channel.liveCount, setSteps: (s: Step[]) => { steps = s; }, missing: () => { launchError = true; }, resumes: () => resumes };
}

const turn = (timestamp: number, sections: string, text = "当前请求"): Message => ({ role: "user", timestamp, content: [...(sections ? [{ type: "text" as const, text: `<turn_context>\n${sections}\n</turn_context>` }] : []), { type: "text", text }] });
const projects = "<active_projects>项目 A</active_projects>";
const handles = "<runtime_handles>任务 A</runtime_handles>";
const oldMemory = "<memory>旧记忆</memory>";
const newMemory = "<memory>新记忆</memory>";
const inputText = (input: unknown) => JSON.stringify(input);

test("CLI fresh 全量，resume 只发送变更和删除，保留未知块；预测不推进状态", async () => {
 const f = fixture();
 const a = turn(10, [projects, handles, oldMemory].join("\n\n"));
 const first = await f.run([a]);
 assert.ok(inputText(f.requests[0].input).includes(projects));
 assert.doesNotMatch(inputText(f.requests[0].input), /state_delta/);
 const b = turn(20, [projects, newMemory, "<other>仍保留</other>"].join("\n\n"));
 const transcript = [a, first, b];
 const before = f.store.get("key");
 const prediction = f.predict(transcript)!;
 assert.equal(prediction.mode, "resume");
 assert.deepEqual(f.predict(transcript), prediction);
 assert.equal(f.requests.length, 1);
 assert.equal(f.store.get("key"), before);
 const second = await f.run(transcript);
 const input = inputText(f.requests[1].input);
 assert.deepEqual((prediction.frame as { input: unknown }).input, f.requests[1].input);
 assert.match(input, /<state_delta>.*<removed name=\\"runtime_handles\\".*新记忆/);
 assert.match(input, /<turn_context>.*<other>仍保留/);
 assert.doesNotMatch(input, /项目 A|旧记忆/);
 const c = turn(30, [projects, newMemory].join("\n\n"));
 await f.run([...transcript, second, c]);
 assert.doesNotMatch(inputText(f.requests[2].input), /turn_context|state_delta/);
});

test("CLI 预测看工具声明和整理条目，不执行 payload hook 或修改同步表", async () => {
 const f = fixture(undefined, false, { ...model, provider: "codex" });
 const a = turn(10, projects);
 const reply = await f.run([a], true, "稳定提示", { piaCompactionEntry: "entry-a" });
 const transcript = [a, reply, turn(20, projects)];
 const saved = f.store.get("key");
 const options = { piaCompactionEntry: "entry-a", onPayload: () => { throw Error("prediction must not invoke onPayload"); } };
 const resumed = f.predict(transcript, "稳定提示", options)!;
 const reopened = f.predict(transcript, "稳定提示", { ...options, piaCompactionEntry: "entry-b" })!;
 assert.equal(resumed.mode, "resume");
 assert.equal(reopened.mode, "fresh");
 assert.ok(reopened.chars > resumed.chars);
 assert.ok(reopened.tokens > resumed.tokens);
 assert.match(inputText(resumed.frame), /echo.*description/);
 assert.equal(f.store.get("key"), saved);
 assert.equal(f.requests.length, 1);
});

test("CLI 丢失线程、变更指纹或换会话时 fresh 全量；失败的变更在下次 resume 重发", async () => {
 const f = fixture();
 const a = turn(10, [projects, oldMemory].join("\n\n"));
 const first = await f.run([a]);
 const b = turn(20, [projects, newMemory].join("\n\n"));
 const transcript = [a, first, b];
 assert.equal(f.predict(transcript, "另一份系统提示")?.mode, "fresh");
 assert.equal(f.predict(transcript, undefined, { sessionId: "另一会话" })?.mode, "fresh");
 f.setSteps([{ type: "fail", reason: "error", message: "未确认收到" }]);
 assert.equal((await f.run(transcript)).stopReason, "error");
 assert.match(inputText((f.predict(transcript)!.frame as { input: unknown }).input), /新记忆/);
 f.missing();
 f.setSteps([{ type: "finish", reason: "stop", sessionId: "saved" }]);
 const second = await f.run(transcript);
 assert.match(inputText(f.requests.at(-2)!.input), /<state_delta>/);
 assert.match(inputText(f.requests.at(-1)!.input), /<turn_context>.*项目 A.*新记忆/);
 assert.doesNotMatch(inputText(f.requests.at(-1)!.input), /state_delta/);
 const c = turn(30, "");
 const removal = f.predict([...transcript, second, c])!;
 assert.equal(removal.mode, "resume");
 assert.match(inputText(removal.frame), /<removed name=\\"active_projects\\".*<removed name=\\"memory\\"/);
});

for (const provider of ["codex", "claude-code", "antigravity", "opencode-cli", "fixture-native"]) test(`${provider}：普通恢复放行预算内中文，摘要和普通请求按统一预算拒绝超限`, async () => {
 const f = fixture(provider === "antigravity" ? 60_000 : undefined, provider === "fixture-native", { ...model, provider });
 const chinese = [user("中文".repeat(8_000))];
 assert.equal((await f.run(chinese, true, undefined, { piaContextRecovery: {} })).stopReason, "stop");
 assert.equal(f.requests.length, 1);
 const summary = await f.run([user("中文".repeat(20_000))], false, undefined, { piaContextSummary: true });
 assert.match(summary.errorMessage!, /单次整理请求/);
 assert.equal(isContextOverflow(summary), false);
 const compacted = convertToLlm([{ role: "compactionSummary", summary: "旧步骤已完成", tokensBefore: 1000, timestamp: 0 }])[0];
 const oversized = await f.run([compacted, user("x".repeat(160_000))], true, undefined, { piaContextRecovery: {} });
 assert.match(oversized.errorMessage!, /历史已整理.*尚未发送/);
 assert.equal(isContextOverflow(oversized), false, "已恢复一次的输入不能循环整理");
 assert.equal(f.requests.length, 1);
});

test("Codex 整理后普通发送真超限归入溢出恢复，不误报成摘要请求", async () => {
 const f = fixture(undefined, false, { ...model, provider: "codex" });
 const summary = convertToLlm([{ role: "compactionSummary", summary: "已完成旧步骤，当前任务待办", tokensBefore: 1000, timestamp: 0 }])[0];
 const result = await f.run([summary, user("x".repeat(160_000))]);
 assert.equal(isContextOverflow(result), true);
 assert.match(result.errorMessage!, /本次发送上下文/);
 assert.doesNotMatch(result.errorMessage!, /单次整理请求/);
 assert.equal(f.requests.length, 0);
});

test("Codex 工具回填附带超长插话时不触发重做，即使末条消息是用户", async () => {
 const f = fixture(undefined, false, { ...model, provider: "codex" });
 const summary = convertToLlm([{ role: "compactionSummary", summary: "旧步骤已完成", tokensBefore: 1000, timestamp: 0 }])[0];
 const before = [summary, user("当前任务")];
 f.setSteps([{ type: "content", ev: { type: "tool_call_start", id: "t", name: "echo" } }, { type: "content", ev: { type: "tool_call_end", id: "t", name: "echo", args: {} } }, { type: "tool_use" }]);
 const call = await f.run(before);
 assert.equal(call.stopReason, "toolUse");
 const result: Message = { role: "toolResult", toolCallId: "t", toolName: "echo", content: [{ type: "text", text: "已执行一次" }], isError: false, timestamp: 2 };
 const blocked = await f.run([...before, call, result, user("x".repeat(160_000))]);
 assert.match(blocked.errorMessage!, /本次发送上下文.*尚未发送/);
 assert.equal(isContextOverflow(blocked), false);
 assert.equal(f.resumes(), 0);
 assert.equal(f.requests.length, 1);
});

test("fresh 超限先交 Pi 整理；公开转换的摘要过长时零启动；未超与 oneShot 正常", async () => {
 const f = fixture(200);
 const first = await f.run([user("旧".repeat(500)), user("当前")]);
 assert.equal(first.stopReason, "error");
 assert.match(first.errorMessage!, /context window exceeded/);
 assert.equal(isContextOverflow(first), true);
 assert.equal(f.requests.length, 0);
 const summary = convertToLlm([{ role: "compactionSummary", summary: "旧".repeat(500), tokensBefore: 1000, timestamp: 0 }])[0];
 // 摘要在历史中，最后一条助理消息将当前输入与历史分开。
 const reply = await fixture().run([user("种子")]);
 const blocked = await f.run([summary, reply, user("当前")]);
 assert.match(blocked.errorMessage ?? "", /尚未发送/);
 assert.equal(f.requests.length, 0);
 const short = fixture(200);
 assert.equal((await short.run([user("短消息")])).stopReason, "stop");
 assert.equal(short.requests.length, 1);
 const one = fixture(200);
 await one.run([user("长".repeat(500))], false);
 assert.equal(one.requests.length, 1);
});

test("恢复路径核对最终 payload，native fresh 备选过长不启动；摘要不裁切", async () => {
 const recovery = { piaContextRecovery: {} };
 const f = fixture(300);
 const first = await f.run([user("第一轮")]);
 const messages = [user("第一轮"), first, user("新请求")];
 assert.equal((await f.run(messages, true, undefined, recovery)).stopReason, "stop");
 assert.equal(f.requests[1].resumeSessionId, "saved");
 assert.deepEqual(f.requests[1].input, [{ type: "text", text: "新请求" }]);
 const before = f.requests.length;
 assert.equal((await f.run([user("安全请求")], true, undefined, { ...recovery, onPayload: (p: object) => ({ ...p, input: "重".repeat(800) }) })).stopReason, "error");
 assert.equal(f.requests.length, before);
 assert.match((await f.run([user("长".repeat(800))], false, undefined, { piaContextSummary: true })).errorMessage ?? "", /尚未发送/);
 assert.equal(f.requests.length, before);
 const n = fixture(300, true);
 const previous = await fixture().run([user("先前请求")]);
 const history = [user("旧".repeat(600)), previous, user("短增量")];
 n.store.set("key", makeSyncEntry("saved", "same", history.slice(0, 1), previous));
 assert.match((await n.run(history, true, undefined, recovery)).errorMessage ?? "", /尚未发送/);
 assert.equal(n.requests.length, 0);
});

test("恢复代际只回填新轮工具，旧结果不重放，且新结果仍受模型预算约束", async () => {
 const steps: Step[] = [{ type: "content", ev: { type: "tool_call_start", id: "t", name: "echo" } }, { type: "content", ev: { type: "tool_call_end", id: "t", name: "echo", args: {} } }, { type: "tool_use" }];
 for (const mode of ["new", "old", "large-input", "large-model"] as const) {
  const f = fixture(300);
  const generation = { piaContextRecovery: {} };
  f.setSteps(steps);
  const first = await f.run([user("恢复任务")], true, undefined, mode === "old" ? {} : generation);
  assert.equal(first.stopReason, "toolUse");
  const result: Message = { role: "toolResult", toolCallId: "t", toolName: "echo", content: [{ type: "text", text: mode === "large-model" ? "x".repeat(160_000) : mode === "large-input" ? "x".repeat(400) : "已执行一次" }], isError: false, timestamp: 2 };
  f.setSteps([{ type: "finish", reason: "stop" }]);
  const outcome = await f.run([user("恢复任务"), first, result], true, undefined, generation);
  const allowed = mode === "new" || mode === "large-input";
  assert.equal(outcome.stopReason, allowed ? "stop" : "error");
  assert.equal(f.resumes(), allowed ? 1 : 0);
  assert.equal(f.requests.length, 1);
 }
});

test("多步工具回填替换单段信号；暂停期间停止立即清理 live 和切换监听器", async () => {
 const f = fixture();
 const selection = new AbortController();
 const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
 const messages: Message[] = [user("继续任务")];
 let previous: AbortSignal | undefined;
 for (let i = 0; i < 4; i++) {
  const id = `call-${i}`, turn = new AbortController();
  f.setSteps([{ type: "content", ev: { type: "tool_call_start", id, name: "echo" } }, { type: "content", ev: { type: "tool_call_end", id, name: "echo", args: {} } }, { type: "tool_use" }]);
  const reply = await f.run(messages, true, undefined, { signal: turn.signal, piaModelSelection: selection.signal });
  assert.equal(reply.stopReason, "toolUse");
  assert.equal(f.liveCount(), 1);
  assert.equal(listeners(selection.signal), 1);
  assert.equal(listeners(turn.signal), 1);
  if (previous) assert.equal(listeners(previous), 0);
  previous = turn.signal;
  messages.push(reply, { role: "toolResult", toolCallId: id, toolName: "echo", content: [{ type: "text", text: "结果" }], timestamp: i + 2, isError: false });
  if (i === 3) {
   turn.abort();
   assert.equal(f.liveCount(), 0);
   assert.equal(listeners(selection.signal), 0);
   assert.equal(listeners(turn.signal), 0);
  }
 }
 assert.equal(f.requests.length, 1);
 assert.equal(f.resumes(), 3);
});

test("两轮系统提示对比：记忆变化不重开，稳定规则变化才重开", async () => {
 const f = fixture();
 const first = await f.run([user("第一轮")], true, "固定人设\n\n<memory>记忆一</memory>");
 await f.run([user("第一轮"), first, user("第二轮")], true, "固定人设\n\n<memory>记忆二</memory>");
 assert.equal(f.requests[1].resumeSessionId, "saved");
 assert.equal(f.requests[0].systemPrompt, f.requests[1].systemPrompt);
 assert.equal(f.requests[1].systemPrompt, "固定人设");
 assert.match(JSON.stringify(f.requests[1].input), /本轮相关记忆.*记忆二/s);
 assert.doesNotMatch(JSON.stringify(f.requests[1].input), /第一轮|记忆一/);
 await f.run([user("第三轮")], true, "新人设\n\n<memory>记忆三</memory>");
 assert.equal(f.requests[2].resumeSessionId, undefined);
});

test("空内容 fail 保留对照记录，下次仍 resume 且只发新增消息", async () => {
 const f = fixture();
 const first = await f.run([user("第一轮")]);
 const messages = [user("第一轮"), first, user("第二轮")];
 f.setSteps([{ type: "fail", reason: "error", message: "暂时不可用" }]);
 const entry = f.store.get("key");
 await f.run(messages);
 assert.equal(f.store.get("key"), entry);
 await f.run(messages);
 assert.equal(f.requests.at(-1)!.resumeSessionId, "saved");
 assert.deepEqual(f.requests.at(-1)!.input, [{ type: "text", text: "第二轮" }]);
});

for (const mode of ["partial", "resumeFailed", "aborted"] as const) test(`${mode} fail 删除记录`, async () => {
 const f = fixture();
 const first = await f.run([user("第一轮")]);
 const messages = [user("第一轮"), first, user("第二轮")];
 const fail: Step = { type: "fail", reason: mode === "aborted" ? "aborted" : "error", message: "失败", resumeFailed: mode === "resumeFailed" };
 f.setSteps(mode === "partial" ? [{ type: "content", ev: { type: "text_delta", text: "部分" } }, fail] : [fail]);
 await f.run(messages);
 assert.equal(f.store.get("key"), undefined);
});

test("续用启动失败后的 fresh 同样先整理且不启动第二次", async () => {
 const f = fixture(200);
 const first = await fixture().run([user("旧".repeat(500))]);
 const messages = [user("旧".repeat(500)), first, user("当前")];
 f.store.set("key", makeSyncEntry("saved", "same", messages.slice(0, 1), first));
 f.missing();
 const result = await f.run(messages);
 assert.equal(isContextOverflow(result), true);
 assert.equal(f.requests.length, 1);
 const event = fixture(200);
 event.store.set("key", makeSyncEntry("saved", "same", messages.slice(0, 1), first));
 event.setSteps([{ type: "fail", reason: "error", message: "missing", resumeFailed: true }]);
 assert.equal(isContextOverflow(await event.run(messages)), true);
 assert.equal(event.requests.length, 1);
});

test("挂起工具期间显式整理：重建执行避免旧工具错配；摘要未变照常回填", async () => {
 const toolUse: Step[] = [{ type: "content", ev: { type: "tool_call_start", id: "t1", name: "echo" } }, { type: "content", ev: { type: "tool_call_end", id: "t1", name: "echo", args: {} } }, { type: "tool_use" }];
 const result: Message = { role: "toolResult", toolCallId: "t1", toolName: "echo", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 };
 const summary = convertToLlm([{ role: "compactionSummary", summary: "前面做过的事", tokensBefore: 300_000, timestamp: 0 }])[0];
 for (const compacted of [false, true]) {
  const f = fixture();
  f.setSteps(toolUse);
  const first = await f.run([user("长任务")]);
  f.setSteps([{ type: "finish", reason: "stop", sessionId: "s2" }]);
  await f.run(compacted ? [summary, first, result] : [user("长任务"), first, result]);
  assert.equal(f.resumes(), compacted ? 0 : 1);
  assert.equal(f.requests.length, compacted ? 2 : 1);
  if (compacted) assert.match(JSON.stringify(f.requests[1].input), /前面做过的事/);
 }
});

test("legacy 空作用域：对照表按规范化空串读写，跨渠道实例仍能续用", async () => {
 const shared = new SyncStore(null), scope = () => "legacy";
 const f1 = fixture(undefined, false, model, { accountScope: scope, store: shared });
 const a = turn(10, projects);
 const first = await f1.run([a]);
 assert.equal(shared.get("key", "")?.claudeSessionId, "saved", "写入用规范化空串而不是 legacy");
 const f2 = fixture(undefined, false, model, { accountScope: scope, store: shared });
 await f2.run([a, first, turn(20, projects)]);
 assert.equal(f2.requests[0].resumeSessionId, "saved", "新实例按空串查表命中，继续原会话");
});

test("账号作用域：有 launchContext 时不重复读 accountScope；无 accountScope 仍 undefined；显式 null 保持 null", async () => {
 let reads = 0;
 const f1 = fixture(undefined, false, model, { accountScope: () => { reads++; return "acct-a"; }, launchContext: () => ({ scope: "acct-a", gen: 1 }) });
 await f1.run([turn(10, projects)]);
 assert.equal(reads, 0, "宿主已捕获上下文，不再二次读 accountScope");
 assert.equal(f1.store.get("key", "acct-a")?.claudeSessionId, "saved", "按捕获的档案写对照表");

 const f2 = fixture();
 await f2.run([turn(10, projects)]);
 assert.equal(f2.store.get("key", "")?.claudeSessionId, "saved", "无 accountScope 的渠道保持空作用域");

 const f3 = fixture(undefined, false, model, { accountScope: () => null });
 await f3.run([turn(10, projects)]);
 assert.equal(f3.store.get("key", ""), undefined, "显式 null 表示不续用，不写对照表（原有语义保留）");
});
