import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context, Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { attachContextSendBudget } from "../src/pi-adapter/context-send-budget.ts";
import { inputBudget, requestSize } from "../src/pi-adapter/compaction-budget.ts";

const model: Model<"openai-completions"> = { id: "ordinary-synthetic", provider: "openai", api: "openai-completions", name: "fixture", baseUrl: "https://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const tool = { name: "read_fixture", description: "Read fixture report.", parameters: Type.Object({ id: Type.String() }) };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

for (const [label, section] of [["ASCII", "past report with ordinary words ".repeat(2200)], ["Chinese", "这是一条合成项目记录，供后续讨论。".repeat(800)]] as const) {
	test(`普通 ${label} 长历史与配对工具结果继续发送`, async () => {
		const context: Context = { systemPrompt: "Synthetic room-like instructions.", tools: [tool], messages: [
			{ role: "user", content: section, timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "call_fixture", name: tool.name, arguments: { id: "report" } }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "toolUse", timestamp: 2 },
			{ role: "toolResult", toolCallId: "call_fixture", toolName: tool.name, content: [{ type: "text", text: "old report complete" }], isError: false, timestamp: 3 },
			{ role: "user", content: "Continue discussing the report, do not repeat the old tool.", timestamp: 4 },
		] };
		const invoke = async (wrapped: boolean) => {
			let providerCalls = 0, callbackCalls = 0;
			const session = { agent: { streamFunction: streamSimple }, subscribe() {}, autoCompactionEnabled: true };
			if (wrapped) attachContextSendBudget(session as never);
			const result = await (await session.agent.streamFunction(model, context, { apiKey: "synthetic", maxTokens: 4000, maxRetries: 0,
				onPayload: p => { callbackCalls++; return { ...p as object, user: "synthetic-callback" }; },
				fetch: async (_url, init) => {
					providerCalls++;
					const body = JSON.parse(String(init?.body));
					assert.equal(body.user, "synthetic-callback");
					assert.ok(body.tools.some((t: { function: { name: string } }) => t.function.name === tool.name));
					assert.ok(body.messages.some((m: { role: string; content: string }) => m.role === "tool" && m.content === "old report complete"));
					return new Response(`data: ${JSON.stringify({ id: "synthetic", choices: [{ index: 0, delta: { content: "continued" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
				},
			})).result();
			return { providerCalls, callbackCalls, stopReason: result.stopReason, response: result.content, firstError: result.errorMessage };
		};
		const direct = await invoke(false), wrapped = await invoke(true);
		console.log(JSON.stringify({ label, route: [model.provider, model.id, model.api, model.baseUrl], contextWindowTokens: model.contextWindow,
			outputTokens: 4000, summaryHeuristicTokens: requestSize(context), derivedTokenBudget: inputBudget(model, 4000),
			sdkMessageTokenEstimate: context.messages.reduce((n, m) => n + estimateTokens(m), 0), lifecycle: "stream-boundary probe; no AgentSession compaction or settled loop", direct, wrapped }));
		assert.ok(requestSize(context) < inputBudget(model, 4000), "统一估算确认该长历史仍在预算内");
		assert.ok(context.messages.reduce((n, m) => n + estimateTokens(m), 0) < inputBudget(model, 4000));
		assert.equal(direct.providerCalls, 1);
		assert.match(JSON.stringify(direct.response), /continued/);
		assert.deepEqual(wrapped, direct);
	});
}
