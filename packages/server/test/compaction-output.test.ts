import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { config } from "../src/config.ts";
import { summaryPlan } from "../src/pi-adapter/compaction-budget.ts";
import { runSummaryPlan } from "../src/pi-adapter/compaction-runner.ts";
import { summaryBytes } from "../src/pi-adapter/compaction-output.ts";
import { CHECKPOINT_TYPE, summaryCheckpoints } from "../src/pi-adapter/compaction-checkpoint.ts";
import { boundedCompaction, type CompactionProgress } from "../src/pi-adapter/compaction-fallback.ts";
import { compactSession, createPiSession, disposeSession, PiModels } from "../src/pi-adapter/index.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { codexFixtureCredentials, registerMockCodex, startMockCodex } from "./fixtures/mock-codex-responses.ts";

const target = { provider: "fixture", id: "summary", api: "openai-responses", baseUrl: "mock://fixture", contextWindow: 32000, maxTokens: 1024 } as Model<string>;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const oversized = "已生成摘要标记；停止部署；待验收。" + "合成事实\n".repeat(800);
const reply = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { totalTokens: 15 } }) as AssistantMessage;

for (const api of ["openai-completions", "openai-responses", "openai-codex-responses", "anthropic-messages", "google-generative-ai", "google-vertex", "antigravity-cli", "codex-app-server", "claude-code-cli", "opencode-acp"]) {
	test(`${api} 超长结果先保存，恢复只收短摘要且不重发历史`, async () => {
		const model = { ...target, api };
		const plan = summaryPlan(model, [user("原始历史唯一标记")], "", "禁止部署");
		const manager = SessionManager.inMemory();
		const checkpoints = () => summaryCheckpoints(model, plan, manager.getBranch());
		const saved = (n: number, text: string) => manager.appendCustomEntry(CHECKPOINT_TYPE, checkpoints().checkpoint(n, text));
		const inputs: string[] = [];
		await assert.rejects(runSummaryPlan(plan, new AbortController().signal, async context => {
			const text = JSON.stringify(context.messages); inputs.push(text);
			assert.ok(text.includes(`摘要限${plan.output} tokens、${plan.carry}字节`));
			if (inputs.length === 1) return reply(oversized);
			assert.equal(checkpoints().resume.summary, oversized, "调用收短前原结果已持久保存");
			assert.match(text, /summary-to-shorten/); assert.doesNotMatch(text, /原始历史唯一标记/);
			return reply(oversized + "更长结果不能覆盖原摘要");
		}, undefined, checkpoints().resume, saved), /已保留生成结果/);
		assert.equal(inputs.length, 2, "一次自动收短失败即暂停，不能循环重试");
		assert.equal(checkpoints().resume.completed, 1); assert.equal(checkpoints().resume.summary, oversized);
		let resumedCalls = 0;
		const result = await runSummaryPlan(plan, new AbortController().signal, async context => {
			resumedCalls++; const text = JSON.stringify(context.messages);
			assert.match(text, /已生成摘要标记/); assert.match(text, /禁止部署/); assert.doesNotMatch(text, /原始历史唯一标记|<conversation>/);
			return reply("停止部署；待验收。");
		}, undefined, checkpoints().resume, saved);
		assert.equal(resumedCalls, 1); assert.equal(result.summary, "停止部署；待验收。");
		assert.ok(summaryBytes(result.summary) <= plan.carry);
	});
}

test("空回复、截断、工具调用分别拒绝；收短失败仍保留原结果；收短超容量不发送", async () => {
	const plan = summaryPlan(target, [user("完整原文")], "", "");
	for (const [response, error] of [[reply(""), /空摘要/], [{ ...reply("未完成"), stopReason: "length" }, /没有完整结束/],
		[{ ...reply("不该执行"), content: [{ type: "toolCall", id: "x", name: "write", arguments: {} }] }, /没有完整结束/]] as const) {
		let saved = "";
		await assert.rejects(runSummaryPlan(plan, new AbortController().signal, async () => response as AssistantMessage, undefined,
			{ completed: 1, summary: oversized }, (_n, text) => { saved = text; }), error);
		assert.equal(saved, "");
	}
	await assert.rejects(runSummaryPlan({ ...plan, charBudget: 500 }, new AbortController().signal, async () => {
		assert.fail("超容量不能调用模型");
	}, undefined, { completed: 1, summary: oversized }), /已生成摘要已保留/);
});

test("迟到的完整结果可恢复，保存失败或用户停止后不能发下一次请求", async () => {
	const plan = summaryPlan(target, [user("长".repeat(15000))], "", "");
	const abort = new AbortController(); let saved = "", calls = 0;
	await assert.rejects(runSummaryPlan(plan, abort.signal, async () => { calls++; abort.abort(); return reply(oversized); }, undefined,
		undefined, (_n, text) => { saved = text; }));
	assert.equal(calls, 1); assert.equal(saved, oversized);
	let observed = false;
	await assert.rejects(runSummaryPlan(plan, new AbortController().signal, async () => { calls++; return reply(oversized); },
		() => { observed = true; }, undefined, () => { throw new Error("disk full"); }), /disk full/);
	assert.equal(calls, 2); assert.equal(observed, true, "落盘失败也应记录已发生用量");
});

for (const mode of ["default", "compat-disabled"] as const) test(`真实 Codex 登录编码（${mode}）：超长摘要保留，重开只收短并仅提交一次`, async t => {
	let fail = true;
	const server = await startMockCodex(body => {
		assert.equal(body.max_output_tokens, mode === "default" ? 2048 : undefined);
		const text = JSON.stringify(body.input);
		if (text.includes("<conversation>")) {
			assert.equal(server.seen.length, 1, "原始历史只准发送一次");
			return oversized.repeat(2);
		}
		assert.match(text, /<summary-to-shorten>/); assert.match(text, /已生成摘要标记/);
		assert.doesNotMatch(text, /原始历史唯一标记/);
		if (fail) throw new Error("429 synthetic quota reached");
		return "停止部署；a.ts 待验收。";
	});
	t.after(server.close);
	const models = await PiModels.create({ credentials: memoryCredentialStore(codexFixtureCredentials()), modelsPath: null, allowNetwork: false });
	await registerMockCodex(models, server.url);
	const cwd = join(config.workspaceRoot, `oversized-compaction-${mode}`); mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendMessage(user("原始历史唯一标记"));
	manager.appendMessage({ ...reply("已执行，待验收"), provider: "openai-codex", model: "gpt-6-astra", api: "openai-codex-responses", timestamp: 2 });
	manager.appendMessage({ ...user("继续验收"), timestamp: 3 });
	const original = readFileSync(manager.getSessionFile()!);
	const progress: CompactionProgress[] = [];
	const open = async () => {
		const session = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), sessionFile: manager.getSessionFile(),
			model: { provider: "openai-codex", id: "gpt-6-astra" }, tools: [], systemPromptAppend: [], minimalExtensions: true,
			extensions: [{ name: "oversized", factory: boundedCompaction({ progress: p => progress.push(p) }) }],
		});
		if (mode === "compat-disabled") await session.setModel({ ...session.model!, compat: { supportsMaxOutputTokens: false } });
		return session;
	};
	let session = await open(); t.after(() => disposeSession(session));
	session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	await assert.rejects(compactSession(session), /quota/);
	assert.equal(progress.at(-1)?.completed, 1); assert.equal(progress.at(-1)?.needsReduction, true);
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
	await disposeSession(session); fail = false; session = await open();
	session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	await compactSession(session);
	assert.equal(server.seen.length, 3); assert.equal(progress.at(-1)?.status, "done");
	assert.equal(progress.at(-1)?.needsReduction, false); assert.equal(progress.at(-1)?.resumed, 1);
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
	assert.ok(readFileSync(manager.getSessionFile()!).subarray(0, original.length).equals(original));
});
