import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Model, type UserMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { finalPayloadOverBudget, requireSummaryOutputCap } from "../src/pi-adapter/compaction-budget.ts";
// Encoded SUMMARY admission, not a tokenizer assertion for normal chat.
const summaryPayload = (model: Model<string>, payload: unknown, output: number) => {
	if (finalPayloadOverBudget(model, payload, output)) throw new Error("摘要输入超过保守编码预算，尚未发送");
	return payload;
};

const model: Model<"openai-completions"> = { id: "offline", provider: "openai", api: "openai-completions", name: "offline", baseUrl: "https://fixture.invalid/v1", reasoning: false, input: ["text", "image"], contextWindow: 32_000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

test("SDK 编码后也审查替换内容；正常图片不按 base64 长度估算", async () => {
	const run = async (oversize: boolean) => {
		let fetches = 0;
		const messages: UserMessage[] = [{ role: "user", content: "短输入", timestamp: 1 }];
		const stream = await streamSimple(model, { messages }, {
			apiKey: "offline-fixture", maxRetries: 0,
			onPayload: p => summaryPayload(model, { ...p as object, messages: [{ role: "user", content: oversize ? "x".repeat(50_000) : [{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(250_000)}` } }] }] }, 1000),
			fetch: async (_url, init) => {
				fetches++;
				assert.match(String(init?.body), /data:image\/png;base64,/);
				return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
			},
		});
		const message = await stream.result();
		return { fetches, message };
	};
	const blocked = await run(true);
	assert.equal(blocked.fetches, 0);
	assert.match(blocked.message.errorMessage ?? "", /摘要输入超过保守编码预算/);
	const normal = await run(false);
	assert.equal(normal.fetches, 1, normal.message.errorMessage ?? "正常图片应进入测试发送边界");
});

test("Google 最终编码 config 纳入预算，Vertex 同形；超限零发送", async () => {
	const gemini = { ...model, compat: undefined, api: "google-generative-ai", provider: "google", baseUrl: "https://generativelanguage.googleapis.com" } as const;
	const original = globalThis.fetch;
	let sends = 0;
	globalThis.fetch = async () => { sends++; return new Response("fixture", { status: 400 }); };
	try {
		for (const config of [{ systemInstruction: "x".repeat(50_000) }, { tools: [{ functionDeclarations: [{ description: "x".repeat(50_000) }] }] }, { maxOutputTokens: 31_000 }, {}]) {
			const stream = await streamSimple(gemini, { messages: [{ role: "user", content: "short", timestamp: 1 }] }, {
				apiKey: "synthetic", maxRetries: 0, maxTokens: 1000,
				onPayload: p => { const wire = p as { config: object }; return summaryPayload(gemini, { ...wire, config: { ...wire.config, ...config } }, 1000); },
			});
			const m = await stream.result();
			if (Object.keys(config).length) { assert.equal(sends, 0); assert.match(m.errorMessage ?? "", /尚未发送/); }
		}
		assert.equal(sends, 1);
		assert.equal(finalPayloadOverBudget({ ...gemini, api: "google-vertex" }, { config: { maxOutputTokens: 31_000 } }), true);
	} finally { globalThis.fetch = original; }
});

test("Responses 只接受编码后真的带输出上限的摘要线路", async () => {
	const base = { ...model, api: "openai-responses", baseUrl: "https://api.openai.com/v1" } as const;
	for (const mode of ["standard", "compat-disabled", "login-shape"] as const) {
		const target: Model<"openai-responses"> = { ...base, compat: { supportsMaxOutputTokens: mode !== "compat-disabled" } };
		let sends = 0;
		const m = await streamSimple(target, { messages: [{ role: "user", content: "synthetic", timestamp: 1 }] }, {
			apiKey: mode === "login-shape" ? "synthetic-login-shape" : "sk-offline-fixture", maxTokens: 1000, maxRetries: 0,
			onPayload: p => { requireSummaryOutputCap(target, p, 1000); return p; },
			fetch: async (_url, init) => { sends++; assert.equal(JSON.parse(String(init?.body)).max_output_tokens, 1000); return new Response("fixture", { status: 400 }); },
		}).result();
		assert.equal(sends, mode === "standard" ? 1 : 0, mode);
		if (mode !== "standard") assert.match(m.errorMessage ?? "", /未提供可验证的摘要输出上限/);
	}
});
