import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateMessageTokens, estimatePayloadTokens, estimateUnifiedTokens, reservedOutputTokens } from "../src/pi-adapter/budget-meter.ts";
import { admitTurn } from "../src/pi-adapter/preflight-admission.ts";

test("预算计量区分中文、代码、普通文本和图片；线缆输出上限按协议预留", () => {
	assert.equal(estimateUnifiedTokens("中".repeat(100)), 150);
	assert.equal(estimateUnifiedTokens("abcd".repeat(25)), 28);
	assert.equal(estimateUnifiedTokens("{}[]".repeat(25)), 35);
	assert.equal(estimatePayloadTokens({ type: "image", data: "x".repeat(100_000) }), 1200 + estimateUnifiedTokens("null"));
	const api = { api: "openai-completions", maxTokens: 65_536 };
	assert.equal(reservedOutputTokens(api), 8192);
	assert.equal(reservedOutputTokens(api, 1024), 1536);
	assert.equal(reservedOutputTokens({ ...api, api: "openai-codex-responses" }, 1024), 32768);
});

test("整理摘要、分支摘要和命令执行都计入消息预算", () => {
	const summary = "下一步是核对交付";
	for (const role of ["compactionSummary", "branchSummary"]) {
		const tokens = estimateMessageTokens({ role, summary });
		assert.ok(tokens > 0);
		assert.equal(tokens, estimateUnifiedTokens(summary));
	}
	const command = "printf 'hello'", output = "执行完成";
	const tokens = estimateMessageTokens({ role: "bashExecution", command, output });
	assert.ok(tokens > 0);
	assert.equal(tokens, estimateUnifiedTokens(command) + estimateUnifiedTokens(output));
});

test("前置准入超限时先整理，再判断包含原输入的新工作视图；失败不放行", async () => {
	let content = "中".repeat(20_000), calls = 0, fail = false;
	const session = {
		model: { api: "openai-completions", provider: "fixture", id: "fixture", contextWindow: 8192, maxTokens: 1024 },
		sessionId: "preflight-test", state: { tools: [] }, systemPrompt: "fixture", getActiveToolNames: () => [],
		sessionManager: { buildSessionProjection: () => ({ messages: [{ role: "user", content, timestamp: 1 }] }) },
		compact: async () => { calls++; if (fail) throw new Error("摘要失败"); content = "已整理"; return { summary: content, tokensBefore: 30_000 }; },
	} as unknown as Parameters<typeof admitTurn>[0];
	assert.equal(await admitTurn(session, { text: "继续" }, () => false), true);
	assert.equal(calls, 1);
	assert.equal(await admitTurn(session, { text: "再继续" }, () => false), true);
	assert.equal(calls, 1);
	const oversized = { text: "中".repeat(20_000) };
	await assert.rejects(async () => admitTurn(session, oversized, () => false), {
		message: "历史已整理，但本次输入仍超出当前模型容量，尚未发送。",
	});
	assert.equal(calls, 2);
	fail = true;
	await assert.rejects(async () => admitTurn(session, oversized, () => false), /摘要失败/);
	assert.equal(calls, 3);
});

test("SDK 未创建进度卡的整理错误不能静默吞消息", async () => {
	for (const reason of ["Nothing to compact (session too small)", "Already compacted", "网络中断"]) {
		const session = {
			model: { api: "openai-completions", provider: "fixture", id: "fixture", contextWindow: 8192, maxTokens: 1024 },
			sessionId: "preflight-errors", state: { tools: [] }, systemPrompt: "fixture", getActiveToolNames: () => [],
			sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
			compact: async () => { throw new Error(reason); },
		} as unknown as Parameters<typeof admitTurn>[0];
		await assert.rejects(async () => admitTurn(session, { text: "中".repeat(20000) }, () => false),
			reason === "网络中断" ? /网络中断/ : /尚未发送/);
	}
});
