import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, normalizeContext, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { readPassiveQuota, observeQuotaHeaders, observeClaudeQuotaEvent } from "../src/provider-quota/passive.ts";
import { createEventConverter } from "../src/cli-agents/events.ts";
import { installStreamLimitLearning } from "../src/pi-adapter/stream-limit-learning.ts";
import { createClaudeCodeChannel } from "../src/pi-adapter/cli-models/claude-code.ts";

const model = { id: "test", name: "test", api: "openai-responses", provider: "openai-codex", baseUrl: "http://invalid", input: ["text"], reasoning: false, contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<"openai-responses">;

test("空快照显示被动提示，不作请求", () => {
	assert.equal(readPassiveQuota("openai-codex").message, "发送消息后会自动显示该渠道返回的最近一次限额");
	assert.match(readPassiveQuota("claude-code").message!, /暂不支持免消耗/);
});

test("Codex 双窗口、套餐、reset-after 与白名单脱敏", () => {
	observeQuotaHeaders("openai-codex", { "X-Codex-Primary-Used-Percent": "25", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "60", "x-codex-secondary-used-percent": "80", "x-codex-secondary-reset-at": "1800000000", "x-codex-plan-type": "plus", authorization: "secret-key", email: "secret@example.com" }, 1700000000000);
	const snapshot = readPassiveQuota("openai-codex");
	assert.equal(snapshot.windows[0].remainingFraction, .75);
	assert.equal(snapshot.windows[0].resetTime, new Date(1700000060000).toISOString());
	assert.equal(snapshot.windows.length, 2);
	assert.equal(snapshot.tier, "plus");
	assert.doesNotMatch(JSON.stringify(snapshot), /secret|authorization|x-codex/);
	snapshot.windows.length = 0;
	assert.equal(readPassiveQuota("openai-codex").windows.length, 2);
	observeQuotaHeaders("openai-codex", { "x-codex-plan-type": "secret@example.com", "x-codex-primary-used-percent": "NaN" });
	assert.equal(readPassiveQuota("openai-codex").tier, "plus");
});

test("Anthropic 窗口、标准计数与稀疏数据不猜剩余额度", () => {
	observeQuotaHeaders("anthropic", new Headers({ "anthropic-ratelimit-unified-5h-utilization": "0.4", "anthropic-ratelimit-unified-7d-reset": "1800000000", "anthropic-ratelimit-requests-remaining": "12", "anthropic-ratelimit-requests-limit": "20", "anthropic-ratelimit-tokens-limit": "100" }));
	assert.deepEqual(readPassiveQuota("anthropic").windows.map(w => w.remainingFraction), [.6, null, .6, null]);
	observeQuotaHeaders("openai-codex", { "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "2", "x-ratelimit-reset-requests": "1m30s" }, 1700000000000);
	assert.equal(readPassiveQuota("openai-codex").windows[0].remainingFraction, .2);
	assert.equal(readPassiveQuota("openai-codex").windows[0].resetTime, new Date(1700000090000).toISOString());
});

test("Claude 官方事件解析、写入及未知字段脱敏", () => {
	const converter = createEventConverter();
	const events = converter.convert(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { utilization: .7, resetsAt: 1800000000, rateLimitType: "five_hour", status: "allowed_warning", token: "secret" } }));
	assert.equal(events.length, 1);
	observeClaudeQuotaEvent(events[0]);
	assert.ok(Math.abs(readPassiveQuota("claude-code").windows[0].remainingFraction! - .3) < 1e-10);
	assert.doesNotMatch(JSON.stringify(events), /secret|token/);
	const sparse = converter.convert('{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"secret@example.com","status":"secret"}}');
	observeClaudeQuotaEvent(sparse[0]);
	assert.doesNotMatch(JSON.stringify(readPassiveQuota("claude-code")), /secret/);
	assert.deepEqual(converter.convert('{"type":"rate_limit_event","rate_limit_info":null}'), []);
});

test("公开 onResponse 保留参数、异步回调与 options，不触碰网络", async () => {
	const response = { status: 200, headers: { "x-codex-primary-used-percent": "50" } };
	let called = false;
	const session = { agent: { streamFunction: async (m: typeof model, _context: unknown, options: { onResponse: (r: typeof response, m: typeof model) => Promise<void>; apiKey: string }) => {
		assert.equal(options.apiKey, "test-key");
		await options.onResponse(response, m);
		assert.equal(called, true);
		return createAssistantMessageEventStream();
	} } } as unknown as AgentSession;
	installStreamLimitLearning(session, () => null);
	await session.agent.streamFunction(model, normalizeContext({ messages: [] }), { apiKey: "test-key", onResponse: async (r, m) => { await Promise.resolve(); assert.equal(r, response); assert.equal(m, model); called = true; } });
	assert.equal(readPassiveQuota("openai-codex").windows[0].remainingFraction, .5);
});

test("Claude channel 的真实事件回调写入快照（仅临时假 CLI）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quota-cli-"));
	const fake = join(dir, "fake.mjs");
	writeFileSync(fake, `console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{utilization:0.9,rateLimitType:'seven_day',status:'allowed'}})); console.log(JSON.stringify({type:'result',session_id:'test',result:'ok',usage:{}}));`);
	const channel = createClaudeCodeChannel({ dataDir: dir, command: () => process.execPath, commandArgs: () => [fake], bridgeBaseUrl: () => "http://127.0.0.1:1" });
	try {
		const stream = channel.streamSimple({ ...model, api: "claude-code-cli", provider: "claude-code" } as never, normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 1 }] }), {});
		for await (const _ of stream) { /* drain fake CLI */ }
		assert.equal((await stream.result()).stopReason, "stop");
		assert.ok(Math.abs(readPassiveQuota("claude-code").windows.find(w => w.id === "seven_day")!.remainingFraction! - .1) < 1e-10);
	} finally { channel.disposeAll(); rmSync(dir, { recursive: true, force: true }); }
});
