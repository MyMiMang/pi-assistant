import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Message, type Model } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens, estimateMessageTokens, estimatePayloadTokens, estimateUnifiedTokens } from "../src/pi-adapter/budget-meter.ts";
import { requestSize } from "../src/pi-adapter/compaction-budget.ts";
import { contextUsage } from "../src/pi-adapter/context-ownership.ts";
import { toolResultToCodex } from "../src/pi-adapter/cli-models/convert.ts";
import { admitTurn } from "../src/pi-adapter/preflight-admission.ts";

const model: Model<"openai-completions"> = { id: "future-synthetic", provider: "fixture", api: "openai-completions", name: "fixture", baseUrl: "https://fixture.invalid/v1", reasoning: true, input: ["text", "image"], contextWindow: 272_000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 900_000, output: 100, cacheRead: 500_000, cacheWrite: 0, totalTokens: 1_400_100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const tool = { name: "read_fixture", description: "读取合成铝型材报告", parameters: { type: "object" as const, properties: {} } };
const huge = "synthetic-signature-not-visible".repeat(50_000);
const assistant = (content: unknown[]) => ({ role: "assistant", content, provider: model.provider, model: model.id, api: model.api, usage, stopReason: "stop", timestamp: 2 } as Message);

test("各消息角色只计可见正文、工具名与参数，不计 usage/details/签名", () => {
 const text = "核对铝型材截面与交付清单", n = estimateUnifiedTokens(text);
 for (const role of ["user", "custom", "assistant", "toolResult"]) {
  const message = { role, content: [{ type: "text", text, textSignature: huge }], toolName: role === "toolResult" ? tool.name : undefined, usage, details: { text: huge } };
  assert.equal(estimateMessageTokens(message), n + (role === "toolResult" ? estimateUnifiedTokens(tool.name) : 0), role);
  assert.equal(estimateMessageTokens({ ...message, content: text }), estimateMessageTokens(message));
 }
 for (const role of ["compactionSummary", "branchSummary"]) assert.equal(estimateMessageTokens({ role, summary: text }), n);
 assert.equal(estimateMessageTokens({ role: "bashExecution", command: "printf fixture", output: text }), estimateUnifiedTokens("printf fixture") + n);
 assert.equal(estimateMessageTokens(assistant([{ type: "toolCall", id: huge, name: tool.name, arguments: { path: "fixture.txt" } }])), estimateUnifiedTokens(tool.name) + estimatePayloadTokens({ path: "fixture.txt" }));
 assert.equal(estimateMessageTokens({ role: "custom", content: undefined }), 0);
});

test("同模型保留 thinking 正文但永不计签名；跨 provider/model/api 丢弃 thinking", () => {
 const thinking = "检查截面惯性矩", text = "已核验";
 const message = assistant([{ type: "thinking", thinking, thinkingSignature: huge }, { type: "text", text, textSignature: huge }]);
 const visible = estimateUnifiedTokens(text), thought = estimateUnifiedTokens(thinking);
 assert.equal(estimateMessageTokens(message), visible + thought);
 assert.equal(estimateMessageTokens(message, model), visible + thought);
 for (const target of [{ ...model, provider: "other" }, { ...model, id: "other" }, { ...model, api: "anthropic-messages" }]) {
  assert.equal(estimateMessageTokens(message, target), visible);
 }
 assert.equal(estimateMessageTokens(assistant([{ type: "thinking", thinking: "", thinkingSignature: huge }]), model), 0);
});

test("payload 剥离所有密文字段且保留普通 signature/data 正文", () => {
 const clean = { text: "报告", signature: "ordinary-signature", data: "ordinary-data", blocks: [{ type: "thinking", thinking: "推理正文" }, { type: "redacted_thinking" }] };
 const dirty = { ...clean, thinkingSignature: huge, textSignature: huge, thoughtSignature: huge, encrypted_content: huge,
  blocks: [{ ...clean.blocks[0], signature: huge }, { ...clean.blocks[1], data: huge }] };
 assert.equal(estimatePayloadTokens(dirty), estimatePayloadTokens(clean));
 assert.ok(estimatePayloadTokens(clean) > estimatePayloadTokens({ ...clean, signature: "", data: "" }));
});

test("image 按每张1200计量，与 base64 长度无关；payload 四种图片形状一致", () => {
 for (const role of ["user", "toolResult"]) {
  assert.equal(estimateMessageTokens({ role, content: [{ type: "image", data: huge, mimeType: "image/png" }] }), 1200);
  assert.equal(estimateMessageTokens({ role, content: [{ type: "image", data: "a" }, { type: "image", data: huge }] }), 2400);
 }
 for (const image of [{ type: "image", data: huge }, { type: "image_url", image_url: { url: huge } }, { type: "input_image", image_url: huge }, { inlineData: { mimeType: "image/png", data: huge } }]) {
  assert.equal(estimatePayloadTokens(image), 1200 + estimateUnifiedTokens("null"));
 }
});

test("Codex 多图回包与 Gemini inline_data 不按 base64 文本计量", () => {
 const content = Array.from({ length: 3 }, () => ({ type: "image" as const, data: "A".repeat(400_000), mimeType: "image/png" }));
 const payload = toolResultToCodex({ content, isError: false });
 assert.equal(estimatePayloadTokens(payload), 3600 + estimatePayloadTokens({ success: true, contentItems: [null, null, null] }));
 for (const data of ["A", "A".repeat(1_200_000)]) {
  assert.equal(estimatePayloadTokens({ inline_data: { mime_type: "image/png", data } }), 1200 + estimateUnifiedTokens("null"));
 }
 assert.ok(estimatePayloadTokens({ inline_data: { mime_type: "text/plain", data: huge } }) > 100_000);
});

function systemHistory(): Message[] {
 return [
  { role: "system", content: "稳定规则", sections: { state: huge }, toolsAdded: [{ ...tool, description: huge }], timestamp: 0 },
  // 同一个工具在很多轮中反复更新；历史声明不能累计计费。
  ...Array.from({ length: 80 }, (_, i): Message => ({ role: "system", content: "", toolsAdded: [{ ...tool, description: `旧版本${i}` + huge.slice(0, 20_000) }], timestamp: i + 1 })),
  { role: "system", content: "", sections: { state: "当前铝型材任务" }, toolsAdded: [tool], timestamp: 82 },
 ];
}

test("system sections 与同名 toolsAdded 只计当前版本；undefined 回退、[] 清空、非空覆盖", () => {
 const messages = systemHistory(), prompt = "稳定规则\n\n当前铝型材任务";
 const base = estimateUnifiedTokens(prompt);
 assert.equal(estimateContextTokens({ messages }), base + estimatePayloadTokens([tool]));
 assert.equal(estimateContextTokens({ messages, tools: undefined }), base + estimatePayloadTokens([tool]));
 assert.equal(estimateContextTokens({ messages, tools: [] }), base + estimatePayloadTokens([]));
 const current = [{ ...tool, name: "current_only" }];
 assert.equal(estimateContextTokens({ messages, tools: current }), base + estimatePayloadTokens(current));
 assert.equal(estimateContextTokens({ messages, systemPrompt: prompt, tools: [tool] }), base + estimatePayloadTokens([tool]));
 assert.equal(estimateContextTokens({ messages, systemPrompt: "显式当前规则", tools: [] }), estimateUnifiedTokens("显式当前规则") + estimatePayloadTokens([]));
 assert.equal(estimateMessageTokens(messages.at(-1)!), estimateUnifiedTokens("当前铝型材任务") + estimatePayloadTokens([tool]));
});

test("铝型材旧整理及归档投影切到272k：估算、准入、圆环统一且不被签名/usage/details撑大", async () => {
 // 合成已归档工作视图，不读取用户会话或真实模型。
 const old = assistant([{ type: "thinking", thinking: huge, thinkingSignature: huge }, { type: "text", text: "已完成铝型材初稿", textSignature: huge }, { type: "toolCall", id: "read", name: tool.name, arguments: {} }]);
 if (old.role === "assistant") { old.provider = "old-provider"; old.model = "old-model"; }
 const messages: Parameters<typeof convertToLlm>[0] = [
  ...systemHistory(),
  { role: "compactionSummary", summary: "铝型材方案已整理，继续核验承重。", tokensBefore: 1_000_000, timestamp: 1 },
  old,
  { role: "toolResult", toolCallId: "read", toolName: tool.name, content: [{ type: "text", text: "归档索引：fixture-report" }], details: { originalOutput: huge, usage }, isError: false, timestamp: 3 },
  { role: "user", content: "继续核验铝型材", timestamp: 4 },
 ];
 const prompt = "稳定规则\n\n当前铝型材任务", llm = convertToLlm(messages);
 const frame = { messages: llm, systemPrompt: prompt, tools: [tool] };
 const expected = estimateContextTokens(frame, model);
 assert.ok(expected > 0 && expected < 2000, `有效上下文应很小，实际 ${expected}`);
 assert.ok(estimateContextTokens(frame) > 272_000, "对照：保留旧模型 thinking 正文确实会超限");
 const snapshot = structuredClone(messages);
 let compactions = 0;
 const session = {
  model, sessionId: "synthetic-aluminium", state: { tools: [tool] }, systemPrompt: prompt, getActiveToolNames: () => [],
  sessionManager: {
   buildSessionProjection: () => ({ messages, entries: [{ messages: [old], sourceEntry: { id: "old" } }] }),
   getBranch: () => [{ id: "old", type: "message" }, { id: "archive", type: "context_edit" }, { id: "switch", type: "model_change" }],
  },
  getContextUsage: () => ({ tokens: 1_400_100 }),
  compact: async () => { compactions++; throw new Error("不应触发付费整理"); },
 } as unknown as Parameters<typeof admitTurn>[0];
 assert.equal(await admitTurn(session, { text: "继续" }, () => false), true);
 assert.equal(compactions, 0);
 assert.deepEqual(contextUsage(session), { tokens: expected, contextWindow: 272_000 });
 assert.deepEqual(messages, snapshot, "估算与准入不得修改原始历史");
});

test("requestSize 复用有效 system/tools 与正文计量，不计签名或本地账本", () => {
 const messages = [...systemHistory(), assistant([{ type: "text", text: "铝型材报告", textSignature: huge }])];
 const context = { messages, tools: [tool] };
 const expected = estimateUnifiedTokens("稳定规则\n\n当前铝型材任务") + estimatePayloadTokens([tool]) + estimateUnifiedTokens("铝型材报告");
 assert.equal(requestSize(context), expected);
 assert.equal(requestSize(context), estimateContextTokens(context));
});
