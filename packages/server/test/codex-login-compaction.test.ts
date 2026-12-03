import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { config } from "../src/config.ts";
import { applyModelSettings, compactSession, createPiSession, disposeSession, lastAssistantText, PiModels, promptSession } from "../src/pi-adapter/index.ts";
import { boundedCompaction } from "../src/pi-adapter/compaction-fallback.ts";
import { finalPayloadOverBudget } from "../src/pi-adapter/compaction-budget.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { codexFixtureCredentials, registerMockCodex, startMockCodex } from "./fixtures/mock-codex-responses.ts";

for (const mode of ["manual", "overflow"] as const) test(`反重力长历史切到实际 Codex 登录协议（${mode}）：分批整理并在原对话续聊`, async t => {
	let phase = "summary";
	const server = await startMockCodex(body => {
		assert.equal(body.model, "gpt-6-astra");
		const input = JSON.stringify(body.input);
		if (input.includes("<conversation>")) {
			assert.equal(body.max_output_tokens, 2048, "Pi 1.7.0 Codex 摘要编码携带指定输出上限");
		} else {
			assert.equal(typeof body.max_output_tokens, "number");
			assert.ok(body.max_output_tokens! >= 16 && body.max_output_tokens! <= 32_000, "普通续聊输出上限在模型范围内");
		}
		assert.ok(!body.tools?.length, "整理和本测试续聊均不声明工具");
		if (phase === "refuse") throw new Error("400 内容审计");
		if (input.includes("<conversation>")) return "原目标：修复上下文；停止部署；a.ts 已修改；仍需验收。";
		if (mode === "overflow" && input.includes("历史开头标记0")) throw new Error("Your input exceeds the context window of this model");
		assert.match(input, /原目标：修复上下文/);
		assert.match(input, /继续尚未完成的验收/);
		assert.doesNotMatch(input, /历史开头标记0/);
		return "我继续验收 a.ts，保持停止部署。";
	});
	t.after(server.close);
	const models = await PiModels.create({ credentials: memoryCredentialStore(codexFixtureCredentials()), modelsPath: null, allowNetwork: false });
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const base = { id: "synthetic-agy", name: "反重力合成历史", reasoning: false, input: ["text" as const], contextWindow: 1_000_000, maxTokens: 8192, cost };
	models.registerProvider("antigravity", { api: "history-fixture", baseUrl: "mock://local", models: [base], streamSimple: (model: Model<string>) => {
		const result = createAssistantMessageEventStream();
		const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "历史回复已完成。" }], timestamp: Date.now(), stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { ...cost, total: 0 } } };
		result.push({ type: "done", reason: "stop", message }); return result;
	} });
	await models.setRuntimeApiKey("antigravity", "fixture");
	await registerMockCodex(models, server.url);
	const cwd = join(config.workspaceRoot, `codex-login-compact-${mode}`); mkdirSync(cwd, { recursive: true });
	const confirmations: number[] = [];
	const progress: { completed: number; total: number }[] = [];
	const session = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"),
		model: { provider: "antigravity", id: base.id }, systemPromptAppend: [], tools: [], minimalExtensions: true,
		extensions: [{ name: "current-model-summary", factory: boundedCompaction({ progress: p => {
			progress.push({ completed: p.completed, total: p.total });
			if (p.status === "running" && p.completed === 0) confirmations.push(p.total);
		} }) }],
	});
	t.after(() => disposeSession(session));
	const sessionId = session.sessionId;
	// More than one summary request, but each request remains within the smaller target window.
	for (let i = 0; i < 8; i++) await promptSession(session, `历史开头标记${i}：停止部署，a.ts 已修改。` + Array.from({ length: 2000 }, (_, k) => `段落${i}-${k}中文细节。`).join(""));
	await applyModelSettings(session, models, { provider: "openai-codex", id: "gpt-6-astra" }, "off");
	if (mode === "manual") {
		phase = "refuse";
		const historyBefore = session.messages.length;
		await assert.rejects(compactSession(session), /内容审计/);
		assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
		assert.equal(session.messages.length, historyBefore);
		assert.equal(server.seen.length, 1, "拒绝后不向其他模型重试");
		server.seen.length = 0;
		phase = "summary";
		const result = await compactSession(session, "保留停止指令和待办");
		assert.match(result.summary, /停止部署.*仍需验收/);
	} else {
		await promptSession(session, "继续尚未完成的验收");
	}
	const summaries = server.seen.filter(r => JSON.stringify(r.input).includes("<conversation>"));
	assert.ok(confirmations[0] > 1);
	assert.equal(summaries.length, confirmations[0]);
	for (const request of summaries) {
		assert.equal(finalPayloadOverBudget(session.model!, request), false);
		if (mode === "manual") assert.match(JSON.stringify(request.input), /保留停止指令和待办/);
	}
	assert.match(JSON.stringify(summaries.at(-1)!.input), /原目标：修复上下文/, "最终归约须继承块摘要");
	assert.equal(progress.at(-1)!.completed, progress.at(-1)!.total);
	assert.equal(session.sessionId, sessionId);
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
	if (mode === "manual") await promptSession(session, "继续尚未完成的验收");
	assert.equal(session.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes("继续尚未完成的验收")).length, 1, "溢出恢复不重复提交用户输入");
	assert.equal(lastAssistantText(session), "我继续验收 a.ts，保持停止部署。");
	assert.equal(session.model?.provider, "openai-codex");
});
