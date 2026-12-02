import "./setup.ts";
import { runSummaryPlan } from "../src/pi-adapter/compaction-runner.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { config } from "../src/config.ts";
import { compactSession, createPiSession, disposeSession, PiModels } from "../src/pi-adapter/index.ts";
import { boundedCompaction, type CompactionProgress } from "../src/pi-adapter/compaction-fallback.ts";
import { CHECKPOINT_TYPE, compactionAnchor, compactionModelRoute, summaryCheckpoints } from "../src/pi-adapter/compaction-checkpoint.ts";
import { requestSize, summaryPlan } from "../src/pi-adapter/compaction-budget.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { codexFixtureCredentials, registerMockCodex, startMockCodex } from "./fixtures/mock-codex-responses.ts";

const model = { provider: "fixture", id: "offline", api: "openai-responses", baseUrl: "mock://fixture", contextWindow: 32_000, maxTokens: 1000 } as Model<string>;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const reply = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { totalTokens: 15 } }) as AssistantMessage;

test("断点按线路、重点和已处理前缀校验；追加未处理内容可续，正式整理/分支变更不误用", () => {
	const plan = summaryPlan(model, [user("x".repeat(200_000))], "旧摘要", "保留停止部署");
	const checkpoints = summaryCheckpoints(model, plan, []);
	const checkpoint = { type: "custom", customType: CHECKPOINT_TYPE, data: checkpoints.checkpoint(2, "前两段已完成") } as SessionEntry;
	const resume = (m = model, p = plan, entries = [checkpoint]) => summaryCheckpoints(m, p, entries).resume.completed;
	assert.equal(resume(), 2);
	const hash = (text: string) => createHash("sha256").update(text).digest("hex");
	const v1 = hash(JSON.stringify([1, compactionModelRoute(model), plan.output, plan.carry, plan.budget, plan.focus]));
	assert.equal(resume(model, plan, [{ ...checkpoint, type:"custom", customType:CHECKPOINT_TYPE, data:{ identity:v1, prefix:hash(v1 + plan.parts[0]), completed:1, summary:"旧版部分摘要" } }]), 0);
	assert.equal(resume(model, { ...plan, parts: [...plan.parts, "新用户要求"] }), 2);
	assert.equal(resume(model, { ...plan, parts: ["修改过的原文", ...plan.parts.slice(1)] }), 0);
	assert.equal(resume(model, { ...plan, focus: "另一重点" }), 0);
	for (const m of [{ ...model, id: "other" }, { ...model, provider: "other" }, { ...model, baseUrl: "mock://other" }, { ...model, maxTokens: 2000 }]) assert.equal(resume(m), 0);
	assert.equal(resume(model, plan, []), 0, "当前分支没有检查点");
	assert.equal(resume(model, plan, [checkpoint, { type: "compaction" } as SessionEntry]), 0);
	const anchor = { id: "source", type: "message" } as SessionEntry;
	assert.equal(compactionAnchor([anchor, checkpoint, { type: "usage" } as SessionEntry]), "source");
	assert.equal(compactionAnchor([anchor, { type: "custom", customType: "other", id: "foreign" } as SessionEntry]), "foreign");
});

test("长代码采用带余量的 token 预算，全文保留且每段含前摘要仍满足发送预算", async () => {
	const source = "const value = 'abc123'; // complete record\n".repeat(20_000);
	const plan = summaryPlan(model, [user(source)], "", "");
	assert.ok(plan.parts.join("").includes(source));
	assert.ok(plan.parts.length < Buffer.byteLength(source) / plan.budget, "不再按每个英文字节消耗一个 token");
	await runSummaryPlan(plan, new AbortController().signal, async context => {
		assert.ok(requestSize(context) < plan.budget);
		return reply("中".repeat(2000));
	});
});

test("完整生成结果先落断点，取消后不继续；不完整、工具调用与空结果不能保存", async () => {
	for (const mode of ["late", "length", "tool", "empty"] as const) {
		const signal = new AbortController();
		const plan = summaryPlan(model, [user("中".repeat(20_000))], "", "");
		const saved: number[] = [];
		await assert.rejects(runSummaryPlan(plan, signal.signal, async () => {
			if (!saved.length) return reply("第一段已保存");
			if (mode === "late") signal.abort();
			return { ...reply(mode === "empty" ? "" : "第二段"),
				...(mode === "length" ? { stopReason: "length" as const } : {}),
				...(mode === "tool" ? { content: [{ type: "toolCall" as const, name: "write", id: "no", arguments: {} }] } : {}) };
		}, undefined, undefined, n => saved.push(n)));
		assert.deepEqual(saved, mode === "late" ? [1, 2] : [1], mode);
	}
});

import { BLOCK_CHECKPOINT_TYPE } from "../src/pi-adapter/compaction-blocks.ts";

test("真实 Pi 文件和 Codex 登录编码：额度失败后重开会话只发送剩余段，完整结束才提交一次", async t => {
	let fail = true;
	const server = await startMockCodex(() => {
		if (fail && server.seen.length === 3) throw new Error("The usage limit has been reached");
		return "已完成检查；保留停止部署和待验收事项。";
	});
	t.after(server.close);
	const models = await PiModels.create({ credentials: memoryCredentialStore(codexFixtureCredentials()), modelsPath: null, allowNetwork: false });
	await registerMockCodex(models, server.url);
	const cwd = join(config.workspaceRoot, "resume-compaction"); mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	for (let i = 0; i < 12; i++) {
		manager.appendMessage(user(`第 ${i} 段原文 ` + "中".repeat(20_000)));
		manager.appendMessage({ ...reply("已执行，请验收"), provider: "openai-codex", model: "gpt-6-astra", api: "openai-codex-responses", timestamp: i + 2 });
	}
	const progress: CompactionProgress[] = [];
	const confirmations: { remaining: number; resumed: number }[] = [];
	const open = () => createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), sessionFile: manager.getSessionFile(),
		model: { provider: "openai-codex", id: "gpt-6-astra" }, tools: [], systemPromptAppend: [], minimalExtensions: true,
		extensions: [{ name: "resumable", factory: boundedCompaction({ progress: p => {
			progress.push(p);
			if (p.status === "running" && p.completed === p.resumed) confirmations.push({ remaining: p.total - p.completed, resumed: p.resumed });
		} }) }],
	});
	let session = await open();
	t.after(() => disposeSession(session));
	session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	await assert.rejects(compactSession(session), /usage limit/);
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "custom" && e.customType === BLOCK_CHECKPOINT_TYPE).length, 2);
	assert.equal(progress.at(-1)?.completed, 2);
	assert.equal(progress.at(-1)?.status, "error");
	const firstInputs = server.seen.slice(0, 2).map(r => JSON.stringify(r.input));
	await disposeSession(session);
	session = await open();
	session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	fail = false;
	await compactSession(session);
	assert.ok(confirmations.some(p => p.resumed >= 2));
	assert.ok(progress.at(-1)!.resumed >= 2);
	assert.equal(server.seen.filter(r => firstInputs.includes(JSON.stringify(r.input))).length, 2, "成功块不重发");
	assert.ok(server.seen.slice(3).every(r => !firstInputs.includes(JSON.stringify(r.input))));
	assert.match(JSON.stringify(server.seen.at(-1)!.input), /已完成检查/, "最终归约读取块摘要");
	assert.equal(session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
	assert.equal(progress.at(-1)?.status, "done");
	assert.equal(progress.at(-1)?.completed, progress.at(-1)?.total);
});
