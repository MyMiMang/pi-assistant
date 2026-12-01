/**
 * codex 渠道的端到端：真实的 Pi 会话（createPiSession）选 `codex` 模型，挂一个简单工具，
 * 底下是假 codex app-server（绝不调用真实 codex）。证明 Pi 真的执行了工具、把结果交回同一个 Codex 线程，
 * 第二轮用户消息续用同一线程，用量照填、cost 为 0；模型目录里有 model/list 的模型。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { config } from "../src/config.ts";
import { CODEX_PROVIDER, registerCodexProvider } from "../src/pi-adapter/cli-models/codex.ts";
import { createPiSession, defineTool, disposeSession, lastAssistantText, PiModels, promptSession, sessionFileOf, Type } from "../src/pi-adapter/index.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { boundedCompaction, compactSession } from "../src/pi-adapter/compaction-fallback.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-codex.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "pia-cx-session-"));
const scenarioFile = join(dataDir, "scenario");
const wireFile = join(dataDir, "wire.jsonl");
const setScenario = (s: string) => writeFileSync(scenarioFile, s);
let channel: Awaited<ReturnType<typeof registerCodexProvider>>;
let models: PiModels;
before(async () => {
	setScenario("one-tool");
	models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	channel = await registerCodexProvider(models, { dataDir, command: () => FAKE, extraEnv: () => ({ FAKE_CODEX_SCENARIO_FILE: scenarioFile, FAKE_CODEX_LOG: wireFile }) });
});
after(() => {
	channel.disposeAll();
	rmSync(dataDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("当前 Codex 无工具整理后，携带 115 个工具及中文历史在原 Pi 对话续聊", { timeout: 60_000 }, async () => {
	setScenario("text");
	const cwd = join(config.workspaceRoot, "codex-current-summary"); mkdirSync(cwd, { recursive: true });
	const window = models.getModel(CODEX_PROVIDER, "gpt-6.1-sol")!.contextWindow;
	const customTools = Array.from({ length: 114 }, (_, i) => defineTool({
		name: `fixture_${i}`, label: `测试 ${i}`, description: "测".repeat(Math.ceil(window / (114 * 2.5))),
		parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "fixture" }], details: {} }),
	}));
	const toolNames = ["read", ...customTools.map(t => t.name)];
	const session = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"),
		model: { provider: CODEX_PROVIDER, id: "gpt-6.1-sol" }, systemPromptAppend: ["中文规则".repeat(2000)], tools: toolNames, customTools, minimalExtensions: true,
		extensions: [{ name: "current-summary", factory: boundedCompaction() }],
	});
	try {
		const id = session.sessionId;
		for (let i = 0; i < 5; i++) await promptSession(session, `保留待验收事项${i}：` + "a".repeat(18_000));
		assert.equal(session.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user").length, 5);
		setScenario("summary");
		const result = await compactSession(session);
		assert.match(result.summary, /当前 Codex 的摘要/);
		assert.equal(session.sessionId, id);
		setScenario("meta");
		await promptSession(session, "继续验收");
		const last = session.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "stop", last?.role === "assistant" ? last.errorMessage ?? "回复未正常结束" : "没有完成回复");
		const next = JSON.parse(lastAssistantText(session)) as { input: string; tools: string[]; ephemeral: boolean };
		assert.match(next.input, /当前 Codex 的摘要/);
		assert.match(next.input, /继续验收/);
		assert.deepEqual(next.tools, toolNames);
		assert.equal(next.ephemeral, false);
	} finally { await disposeSession(session); setScenario("one-tool"); }
});

test("渠道注册后：模型来自 model/list，能看图与否、思考档位按模型", () => {
	const list = models.listModels(CODEX_PROVIDER);
	assert.deepEqual(list.map((m) => m.id), ["gpt-6.1-sol", "gpt-6-luna"]);
	assert.deepEqual(list.map((m) => m.name), ["Codex · GPT-6.1-Sol", "Codex · GPT-6-Luna"]);
	assert.deepEqual(list.map((m) => m.input.includes("image")), [true, false]);
	assert.deepEqual(list[0].thinking, ["off", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(list[1].thinking, ["off", "low", "medium", "high"]);
});

test("Pi 会话端到端：Pi 执行工具并把结果交回同一个 Codex 线程；下一轮续用", { timeout: 60000 }, async () => {
	const ws = join(config.workspaceRoot, "cx-e2e");
	mkdirSync(ws, { recursive: true });
	const ran: string[] = [];
	let large = false;
	const echo = defineTool({
		name: "echo",
		label: "回显",
		description: "把文字原样返回",
		parameters: Type.Object({ text: Type.String() }),
		execute: async (_id, params) => {
			ran.push(params.text);
			return { content: [{ type: "text", text: large ? `REJECTED_LARGE_TOOL_BODY:${"x".repeat(models.getModel(CODEX_PROVIDER, "gpt-6.1-sol")!.contextWindow * 5)}` : `ECHO:${params.text}` }], details: {} };
		},
	});
	const create = (sessionFile?: string) => createPiSession({
		sessionFile,
		models,
		cwd: ws,
		agentDir: join(config.agentsDir, "cx-e2e"),
		sessionDir: join(config.agentsDir, "cx-e2e", "sessions"),
		model: { provider: CODEX_PROVIDER, id: "gpt-6.1-sol" },
		thinking: "high",
		systemPromptAppend: ["你是测试助理。"],
		extensions: [{ name: "fixture-summary", factory: pi => { pi.on("session_before_compact", event => ({ compaction: { summary: "synthetic manual summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } })); } }],
		tools: ["echo"],
		customTools: [echo] as never,
		minimalExtensions: true,
	});
	let session = await create();
	try {
		await promptSession(session, "帮我回显");
		for (let i = 0; i < 400 && session.isStreaming; i++) await sleep(25);
		assert.deepEqual(ran, ["hi"], "Pi 真的执行了工具");
		assert.equal(lastAssistantText(session), "got:ECHO:hi", "结果交回了同一个线程，它接着答完");
		const msgs = (session.messages as Array<{ role: string; stopReason?: string; usage?: { cost: { total: number }; totalTokens: number } }>).filter((m) => m.role !== "system");
		assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "toolResult", "assistant"]);
		assert.equal(msgs[1].stopReason, "toolUse");
		assert.equal(msgs[3].stopReason, "stop");
		assert.ok(msgs.filter((m) => m.role === "assistant").every((m) => m.usage!.cost.total === 0));
		assert.ok(msgs[3].usage!.totalTokens > 0);
		assert.equal(channel.liveCount(), 0);

		// 第二轮：对照表对得上 → 同一个线程，只发新增的用户内容，思考强度传下去
		setScenario("meta");
		await promptSession(session, "第二句");
		for (let i = 0; i < 400 && session.isStreaming; i++) await sleep(25);
		const info = JSON.parse(lastAssistantText(session)) as { thread: string; input: string; effort: string; model: string; tools: string[] };
		assert.ok(info.thread, "续用的线程");
		assert.equal(info.input, "第二句");
		assert.equal(info.effort, "high");
		assert.equal(info.model, "gpt-6.1-sol");
		assert.deepEqual(info.tools, ["echo"]);

		setScenario("text");
		for (let i = 0; i < 7; i++) await promptSession(session, `fixture-${i}: ${"synthetic note ".repeat(1700)}`);
		const readTurns = () => readFileSync(wireFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.method === "turn/start");
		const sessionId = session.sessionId;
		const beforeFirst = readTurns().at(-1).params.threadId;
		const first = await session.compact();
		setScenario("meta");
		await promptSession(session, "first identical-summary boundary");
		const firstThread = readTurns().at(-1).params.threadId;
		assert.notEqual(firstThread, beforeFirst);
		await promptSession(session, "normal continuation of first summary");
		assert.equal(readTurns().at(-1).params.threadId, firstThread);
		setScenario("text");
		for (let i = 0; i < 4; i++) await promptSession(session, `second-fixture-${i}: ${"synthetic note ".repeat(1700)}`);
		const second = await session.compact();
		assert.equal(first.summary, second.summary);
		const entries = session.sessionManager.getBranch().filter(e => e.type === "compaction");
		assert.equal(entries.length, 2);
		assert.notEqual(entries[0].id, entries[1].id);
		assert.equal(session.sessionId, sessionId);
		setScenario("meta");
		await promptSession(session, "second identical-summary boundary");
		const secondThread = readTurns().at(-1).params.threadId;
		assert.notEqual(secondThread, firstThread);
		await promptSession(session, "normal continuation of second summary");
		assert.equal(readTurns().at(-1).params.threadId, secondThread);
		const file = sessionFileOf(session);
		assert.ok(file);
		await disposeSession(session);
		session = await create(file);
		assert.equal(session.sessionId, sessionId);
		await promptSession(session, "continuation after reloading second summary");
		assert.equal(readTurns().at(-1).params.threadId, secondThread);
		console.log("same-summary receipt", { firstThread, secondThread, reloadedSameThread: true, keptSameSession: session.sessionId === sessionId });
		setScenario("text");
		for (let i = 0; i < 4; i++) await promptSession(session, `large-fixture-${i}: ${"synthetic note ".repeat(1700)}`);
		await session.compact();
		large = true;
		setScenario("one-tool");
		const n = readFileSync(wireFile, "utf8").length;
		await promptSession(session, "after manual compact, call one tool");
		assert.deepEqual(ran, ["hi", "hi"], "旧工具不重新执行，当前工具执行一次");
		const wire = readFileSync(wireFile, "utf8").slice(n);
		assert.match(wire, /synthetic manual summary/);
		assert.ok(!wire.includes("REJECTED_LARGE_TOOL_BODY"), "超限工具结果不得交给假 Codex");
		const last = session.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "error");
		assert.match(last.errorMessage ?? "", /超出.*容量/);
	} finally {
		await disposeSession(session);
	}
});
