import "./setup.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { config } from "../src/config.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { approvalExtension } from "@pi-assistant/ext-approval";
import { memoryExtension } from "@pi-assistant/ext-memory";
import { createPiSession, disposeSession, compactSession, PiModels, promptSession, Type, lastAssistantText } from "../src/pi-adapter/index.ts";
import { workingContextExtension, archiveIdleWorkingContext } from "../src/pi-adapter/working-context-extension.ts";
import { readHistoryRecord } from "../src/pi-adapter/working-context.ts";
import { boundedCompaction, type CompactionProgress } from "../src/pi-adapter/compaction-fallback.ts";
import { compactionEffects } from "../src/agent-runtime/compaction-effects.ts";
import { BLOCK_CHECKPOINT_TYPE } from "../src/pi-adapter/compaction-blocks.ts";
import { registerCodexProvider } from "../src/pi-adapter/cli-models/codex.ts";
import { openChannelHandleStore } from "../src/pi-adapter/cli-models/handle-store.ts";
import { registerNativeAcpProvider } from "../src/pi-adapter/cli-models/native.ts";
import { registerNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { codebuddyProfile } from "../src/cli-agents/native-profile.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import type { Env } from "../src/routes/common.ts";
import { deferPackTools, toolPacksExtension } from "../src/pi-adapter/tool-packs.ts";
import { memory, registerMemoryProvider } from "../src/memory/index.ts";
import { basicMemory } from "../src/memory/basic.ts";
import { db } from "../src/db.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const fake = (name: string) => join(import.meta.dirname, "fixtures", "fake-" + name + ".mjs");
const tick = () => new Promise<void>(r => setImmediate(r));
const handoff = "## 当前目标与范围\n矩阵离线验收。\n## 用户约束与明确停止项\n禁止真实联网与触碰生产账号。\n## 已完成与已核验结论\n已核验工具原文可回查、跨模型断点可复用。\n## 进行中与未完成事项\n无\n## 失败记录与未核验风险\n真实模型未验证。\n## 关键文件与历史回查索引\nfixture.ts";
function directory(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pia-v2-matrix-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
function stored(dir: string, channel: string, id: string) {
	const database = new DatabaseSync(join(dir, "cli-models", "channel-handles.sqlite"), { readOnly: true });
	try { return database.prepare("SELECT remote_id FROM channel_handles WHERE channel = ? AND session_key = ?").get(channel, id)?.remote_id; }
	finally { database.close(); }
}
function historyText(session: Awaited<ReturnType<typeof createPiSession>>, id: string) {
	let offset: number | null = 0, text = "";
	do {
		const page: { type: string; text?: string } = readHistoryRecord(session.sessionManager.getBranch(), { entry_id: id, offset, limit: 3000 }).content[0];
		assert.equal(page.type, "text"); if (page.type !== "text") throw Error("not text");
		const parsed = JSON.parse(page.text!); text += parsed.record; offset = parsed.nextOffset;
	} while (offset !== null);
	return text;
}

test("矩阵1：API长工具轮→Codex重开续接→A失败/B块接力→正式沉淀与无损原文", { timeout: 60000 }, async t => {
	const dir = directory(t), models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	const fixtures = [96000, 32000, 64000].map((contextWindow, i) => registerFauxProvider({
		api: "v2-matrix-api-" + i, provider: "v2-matrix-api-" + i,
		models: [{ id: "model", name: "fixture", contextWindow, maxTokens: 2048 } as never], tokensPerSecond: 1000000,
	}));
	t.after(() => fixtures.forEach(f => f.unregister()));
	for (const f of fixtures) {
		const m = f.getModel(); models.registerProvider(m.provider, { api: m.api, baseUrl: m.baseUrl, models: [m] });
		await models.setRuntimeApiKey(m.provider, "offline");
	}
	const env = { FAKE_CODEX_SCENARIO: "ack", FAKE_CODEX_STATE: join(dir, "threads.json"), FAKE_CODEX_LOG: join(dir, "rpc.jsonl") };
	const openCli = () => registerCodexProvider(models, { dataDir: dir, command: () => fake("codex"), extraEnv: () => env });
	let cli = await openCli(); t.after(() => cli.disposeAll());
	const progress: CompactionProgress[] = [], effects = compactionEffects("matrix-main", "matrix-conv", null);
	const payload = "源码日志中文😀".repeat(1400);
	const extensions = [
		{ name: "view", factory: workingContextExtension },
		{ name: "summary", factory: boundedCompaction({ ...effects, progress: (p: CompactionProgress) => progress.push(p) }) },
		{ name: "fixture", factory: (pi: any) => pi.registerTool({ name: "matrix_log", label: "fixture", description: "local", parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: payload }], details: undefined }) }) },
	];
	const open = (sessionFile?: string) => createPiSession({ models, cwd: dir, agentDir: join(dir, "agent"), sessionDir: join(dir, "sessions"), sessionFile,
		model: sessionFile ? { provider: "codex", id: "gpt-6.1-sol" } : { provider: fixtures[0].getModel().provider, id: "model" },
		minimalExtensions: true, systemPromptAppend: [], extensions });
	let session = await open(); t.after(() => disposeSession(session));
	fixtures[0].setResponses([...Array.from({ length: 30 }, () => fauxAssistantMessage([fauxToolCall("matrix_log", {})])), fauxAssistantMessage("工具轮完成")]);
	const attachment = "<<<文件内容 source.txt\n" + "附件原文😀".repeat(1000) + "\n文件内容>>>";
	await promptSession(session, "核验附件与日志\n" + attachment);
	const outputs = session.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "matrix_log");
	assert.equal(outputs.length, 30);
	const projection = session.sessionManager.buildSessionProjection();
	assert.ok(session.sessionManager.getBranch().some(e => e.type === "context_edit"));
	for (const e of outputs.slice(-4)) assert.ok(projection.entries.some(p => p.sourceEntry.id === e.id && p.messages.length));
	await session.setModel(models.getModel("codex", "gpt-6.1-sol")!);
	await promptSession(session, "切换渠道继续核验");
	const key = session.sessionId, remote = stored(dir, "codex", key); assert.ok(remote);
	const file = session.sessionFile!;
	await disposeSession(session); cli.disposeAll(); cli = await openCli(); session = await open(file);
	await promptSession(session, "模拟重启后继续");
	assert.equal(stored(dir, "codex", key), remote);
	const rpc = readFileSync(env.FAKE_CODEX_LOG, "utf8");
	assert.match(rpc, /thread\/resume/);
	const sm = session.sessionManager;
	for (let i = 0; i < 9; i++) {
		sm.appendMessage({ role: "user", content: "段落" + i + "中".repeat(11000), timestamp: i + 100 });
		sm.appendMessage({ ...fauxAssistantMessage("已读段落"), role: "assistant", api: fixtures[0].getModel().api, provider: fixtures[0].getModel().provider, model: "model", timestamp: i + 100 } as AssistantMessage);
	}
	sm.appendMessage({ role: "user", content: "保留近期尾部", timestamp: 200 }); session.refreshContext();
	archiveIdleWorkingContext(session, 96000);
	const oldUser = sm.getBranch().find(e => e.type === "message" && e.message.role === "user")!;
	assert.ok(historyText(session, oldUser.id).includes("附件原文"));
	const original = readFileSync(file, "utf8");
	await session.setModel(models.getModel(fixtures[1].getModel().provider, "model")!);
	session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const seenA: string[] = [], seenB: string[] = [];
	fixtures[1].setResponses(Array.from({ length: 4 }, (_, i) => ((ctx: Context) => {
		seenA.push(JSON.stringify(ctx.messages));
		return i === 3 ? { ...fauxAssistantMessage(""), stopReason: "error", errorMessage: "429 synthetic quota" } : fauxAssistantMessage(handoff);
	}) as never));
	await assert.rejects(compactSession(session, "保留核验结论"), /quota/);
	assert.equal(sm.getBranch().filter(e => e.type === "custom" && e.customType === BLOCK_CHECKPOINT_TYPE).length, 3);
	await session.setModel(models.getModel(fixtures[2].getModel().provider, "model")!);
	fixtures[2].setResponses(Array.from({ length: 40 }, () => ((ctx: Context) => { seenB.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage(handoff); }) as never));
	await compactSession(session, "保留核验结论");
	assert.equal(progress.at(-1)?.resumed, 3);
	assert.ok(seenB.length > 0); for (const prior of seenA.slice(0, 3)) assert.ok(!seenB.includes(prior));
	assert.equal(sm.getBranch().filter(e => e.type === "compaction").length, 1);
	await tick(); await tick();
	const memories = await memory.list("matrix-main");
	assert.equal(memories.length, 1); assert.equal(memories[0].scope, "agent"); assert.equal(memories[0].status, "verified");
	const count = seenA.length + seenB.length; await tick(); assert.equal(seenA.length + seenB.length, count);
	assert.ok(readFileSync(file, "utf8").startsWith(original));
	for (const e of outputs) assert.equal(JSON.parse(historyText(session, e.id)).content[0].text, payload);
});

test("矩阵2a：SQLite热线程跨能力包激活/回收不重建，拒绝与真实Pi审批墙保留", async t => {
	const dir = directory(t), models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	const log = join(dir, "gateway.jsonl");
	const channel = await registerCodexProvider(models, { dataDir: dir, command: () => fake("codex"), extraEnv: () => ({ FAKE_CODEX_SCENARIO: "gateway", FAKE_CODEX_LOG: log }) });
	t.after(() => channel.disposeAll());
	const discoveryInitializes = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(e => e.method === "initialize").length;
	const executed: string[] = [], asked: string[] = [];
	const s = await createPiSession({ models, cwd: dir, agentDir: join(dir, "agent"), sessionDir: join(dir, "sessions"),
		model: { provider: "codex", id: "gpt-6.1-sol" }, minimalExtensions: true, systemPromptAppend: [],
		extensions: [
			{ name: "fake-tools", factory: deferPackTools(pi => { for (const name of ["echo", "browser_fixture"]) pi.registerTool({
				name, label: name, description: "local test", parameters: Type.Object({ text: Type.Optional(Type.String()) }),
				execute: async () => { executed.push(name); return { content: [{ type: "text", text: "ok" }], details: undefined }; },
			}); }) },
			{ name: "packs", factory: toolPacksExtension(["browser"]) },
			{ name: "approval", factory: approvalExtension({ workspace: dir, request: async r => { asked.push(r.toolName); return { approved: r.toolName === "echo" || r.input.text === "allowed" }; } }) },
		] });
	t.after(() => disposeSession(s));
	await promptSession(s, "gateway-check");
	const remote = stored(dir, "codex", s.sessionId); assert.ok(remote);
	assert.match(lastAssistantText(s), /未启用|不可用/); assert.deepEqual(executed, ["echo", "browser_fixture"]);
	assert.equal(asked.filter(n => n === "browser_fixture").length, 2);
	for (const prompt of ["gateway-idle 1", "gateway-idle 2", "gateway-idle 3", "gateway-cold"]) {
		await promptSession(s, prompt); assert.equal(stored(dir, "codex", s.sessionId), remote);
	}
	assert.ok(!s.getActiveToolNames().includes("browser_fixture")); assert.match(lastAssistantText(s), /未启用|不可用/);
	const events = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
	assert.equal(events.filter(e => e.method === "thread/start").length, 1, "能力变化不重新 fresh");
	assert.equal(events.filter(e => e.method === "initialize").length - discoveryInitializes, 1, "对话期间保持同一个进程（排除注册目录探测）");
});

test("矩阵2b：Native ACP免费归档/摘要续聊/超窗零启动，独立句柄落库", async t => {
	const dir = directory(t), app = new Hono<Env>(); mountToolBridgeRoutes(app);
	const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }); await new Promise<void>(r => server.once("listening", r));
	t.after(() => { (server as import("node:http").Server).closeAllConnections(); server.close(); });
	const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	let launches = 0;
	const channel = await registerNativeAcpProvider(models, { provider: "matrix-native", name: "matrix-native", profile: { ...codebuddyProfile, prepare: undefined }, sessionPolicy: "matrix" }, {
		dataDir: dir, bridgeBaseUrl: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		command: () => { launches++; return fake("native-acp"); }, extraEnv: () => ({ FAKE_NATIVE_SCENARIO: "meta" }),
		models: [{ id: "default", name: "native", reasoning: false, image: false, contextWindow: 32000, maxTokens: 2048 }],
	}); t.after(() => channel.disposeAll());
	for (const mode of ["archive", "summary", "blocked"]) {
		const cwd = join(dir, mode); mkdirSync(cwd);
		const s = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), model: { provider: "matrix-native", id: "default" },
			tools: ["history_read"], minimalExtensions: true, systemPromptAppend: [], extensions: [
				{ name: "view", factory: workingContextExtension }, { name: "no-summary", factory: pi => { pi.on("session_before_compact", () => { assert.fail("原生渠道不能请求纯摘要"); }); } },
			] });
		const release = registerNativeSessionContext(s.sessionId, { workspace: cwd, requestPermission: async () => "once", isPaused: () => false, cancelPending: () => {}, onPause: () => () => {} });
		try {
			const sm = s.sessionManager;
			sm.appendMessage({ role: "user", content: mode === "archive" ? "工具任务" : "历史独有标志" + "旧".repeat(50000), timestamp: 1 });
			if (mode === "archive") for (let i = 0; i < 22; i++) {
				sm.appendMessage({ ...fauxAssistantMessage([fauxToolCall("read", {}, { id: "native-" + i })]), role: "assistant", timestamp: i + 2 } as AssistantMessage);
				sm.appendMessage({ role: "toolResult", toolCallId: "native-" + i, toolName: "read", isError: false, content: [{ type: "text", text: "长日志".repeat(1000) }], timestamp: i + 2 });
			}
			if (mode === "summary") { const keep = sm.appendMessage({ role: "user", content: "近期交接", timestamp: 50 }); sm.appendCompaction(handoff, keep, 50000); }
			s.refreshContext(); const original = structuredClone(sm.getBranch()), before = launches;
			if (mode === "blocked") { await assert.rejects(promptSession(s, "继续"), /切换到其他支持整理的模型/); assert.equal(launches, before); assert.deepEqual(sm.getBranch(), original); }
			else {
				await promptSession(s, "继续"); assert.ok(stored(dir, "matrix-native", s.sessionId));
				if (mode === "archive") assert.ok(sm.getBranch().some(e => e.type === "context_edit"));
				else { assert.match(lastAssistantText(s), /已核验/); assert.doesNotMatch(lastAssistantText(s), /历史独有标志/); }
				assert.deepEqual(sm.getBranch().slice(0, original.length), original);
			}
		} finally { release(); await disposeSession(s); }
	}
});

test("矩阵3：账本重新打开后分类/草稿隔离、语义命中与重试终态一次留存", async t => {
	const dir = directory(t), bankAgent = "matrix-memory";
	for (let i = 0; i < 3; i++) {
		const r = await memory.remember(bankAgent, null, { content: "核心画像矩阵" + i, scope: "user", category: i === 0 ? "rule" : "profile" });
		db.prepare("UPDATE memory_items SET created_at = '2020' WHERE id = ?").run(r.id);
	}
	const draft = await memory.remember(bankAgent, "c", { content: "甲任务先写的草稿", scope: "task", taskId: "A", actor: "subagent" });
	db.prepare("UPDATE memory_items SET created_at = '2020' WHERE id = ?").run(draft.id);
	for (let i = 0; i < 10; i++) {
		await memory.remember(bankAgent, "c", { content: "新项目矩阵" + i, scope: "agent", category: "project" });
		await memory.remember(bankAgent, "c", { content: "其他任务新草稿" + i, scope: "task", taskId: "B" + i, actor: "background" });
	}
	// A fresh process reopens the isolated SQLite ledger without running setup again.
	const restartedAgent = bankAgent;
	const script = `const { memory } = await import("./src/memory/index.ts"); console.log(JSON.stringify({ helper: await memory.context("matrix-memory", "c", "", undefined, { taskId: "A", parent: false }), parent: await memory.context("matrix-memory", "c", "") }));`;
	const reopened = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		cwd: join(import.meta.dirname, ".."), env: { ...process.env, PIA_DATA_DIR: config.dataDir, PIA_WORKSPACE: config.workspaceRoot, PIA_OFFLINE: "1", PIA_MOCK: "1", PIA_SECRETS: "file" }, encoding: "utf8", timeout: 15000,
	}));
	assert.match(reopened.helper, /甲任务先写的草稿/); assert.doesNotMatch(reopened.helper, /其他任务新草稿/);
	for (let i = 0; i < 3; i++) assert.match(reopened.parent, new RegExp("核心画像矩阵" + i));
	const context = await memory.context(restartedAgent, "c", "", undefined, { taskId: "A", parent: false });
	assert.match(context, /甲任务先写的草稿/); assert.doesNotMatch(context, /其他任务新草稿/);
	const parent = await memory.context(restartedAgent, "c", "");
	for (let i = 0; i < 3; i++) assert.match(parent, new RegExp("核心画像矩阵" + i));
	const p = { ...basicMemory, id: "matrix-semantic", capabilities: { ...basicMemory.capabilities, semanticRecall: true },
		recall: async () => [{ id: "semantic", text: "常驻 VS Code 与 Neovim", kind: "experience" as const, createdAt: "2020" }] };
	registerMemoryProvider(p);
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,memory_provider) VALUES(?,?,?,?,?,?)").run(restartedAgent, "x", "x", "x", 0, p.id);
	assert.match(await memory.context(restartedAgent, "c", "平时写代码喜欢什么工具"), /常驻 VS Code 与 Neovim/);
	const hooks: Record<string, (e: any) => unknown> = {}, retained: unknown[] = [];
	memoryExtension({ remember: async () => ({ id: "none" }), recall: async () => [], forget: async () => false,
		retainTurn: async turn => { retained.push(turn); } })({ on: (name: string, handler: any) => { hooks[name] = handler; }, registerTool: () => {} } as never);
	hooks.before_agent_start({ messageType: "user", prompt: "用户原话" });
	hooks.agent_end({ messages: [{ ...fauxAssistantMessage(""), role: "assistant", stopReason: "error" }] });
	hooks.before_agent_start({ messageType: "continuation", prompt: "整理恢复" });
	hooks.agent_end({ messages: [{ ...fauxAssistantMessage("最终核验完成"), role: "assistant" }] });
	hooks.agent_settled({ aborted: false }); hooks.agent_settled({ aborted: false }); await tick();
	assert.deepEqual(retained, [{ user: "用户原话", assistant: "最终核验完成" }]);
	const handles = openChannelHandleStore({ dataDir: dir, channel: "memory-matrix" }); handles.close!();
	assert.ok(existsSync(join(dir, "cli-models", "channel-handles.sqlite")));
});
