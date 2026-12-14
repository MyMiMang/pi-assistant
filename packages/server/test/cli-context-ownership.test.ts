import "./setup.ts";
import { ContextRejection, contextRejectionOf, recordContextRejection } from "../src/pi-adapter/context-rejection.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Model } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { config } from "../src/config.ts";
import { db, now } from "../src/db.ts";
import { bindSession } from "../src/agent-runtime/bind-session.ts";
import { compactionEffects } from "../src/agent-runtime/compaction-effects.ts";
import { compactionModelSignal } from "../src/agent-runtime/extensions.ts";
import { runtime } from "../src/agent-runtime/agent-runtime.ts";
import { getAgent } from "../src/agent-runtime/rows.ts";
import { initModels, models as runtimeModels, defaultModel, cliChannelsReady } from "../src/models.ts";
import { compactionSelectionSignal, saveAgentModel, saveDefaultModel } from "../src/agent-runtime/compaction-selection.ts";
import { abortSession, applyModelSettings, compactSession, contextUsage, createPiSession, disposeSession, injectContext, lastAssistantText, PiModels, promptSession, sessionStats, subscribeSession, triggerHidden, type AgentEvent, type ExtensionFactory } from "../src/pi-adapter/index.ts";
import { cliOwnsContext } from "../src/pi-adapter/context-ownership.ts";
import { boundedCompaction } from "../src/pi-adapter/compaction-fallback.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { emitNativeTool } from "../src/pi-adapter/cli-models/session-context.ts";

let serial = 0;
const textOf = (m: { content: unknown }) => typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((b: { text?: string }) => b.text ?? "").join("") : "";
async function fixture(t: TestContext, opts: { provider?: string; dynamic?: boolean; compact?: ExtensionFactory; defaultSummary?: boolean; splitFixture?: boolean; contextWindow?: number; recentChars?: number; summaryOptions?: Parameters<typeof boundedCompaction>[0] } = {}) {
	const provider = opts.provider ?? "antigravity";
	const api = opts.dynamic ? `${provider}-acp-native` : opts.defaultSummary ? "openai-completions" : `ownership-fixture-${++serial}`;
	const fm = { provider, api, id: "mock", name: "Mock CLI", baseUrl: "mock://local", reasoning: false, contextWindow: opts.contextWindow ?? (provider === "ordinary-fixture" && !opts.splitFixture ? 400_000 : opts.defaultSummary ? 64_000 : 32_000), maxTokens: 1_000, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	type Response = AssistantMessage | ((ctx: Context) => AssistantMessage | Promise<AssistantMessage>);
	let responses: Response[] = [];
	const faux = { getModel: () => fm, setResponses: (r: Response[]) => { responses = [...r]; } };
	const requestedProviders: string[] = [];
	const streamSimple = (model: Model<string>, ctx: Context) => {
		requestedProviders.push(model.provider);
		const stream = createAssistantMessageEventStream();
		const response = responses.shift();
		assert.ok(response, "Mock 请求次数超过预期");
		const send = (reply: AssistantMessage) => {
			const m = { ...reply, provider: model.provider, model: model.id, api: model.api, timestamp: Date.now() };
			recordContextRejection(m, contextRejectionOf(reply));
			stream.push({ type: "start", partial: m });
			if (m.stopReason === "error") stream.push({ type: "error", reason: "error", error: m });
			else stream.push({ type: "done", reason: "stop", message: m });
		};
		const result = typeof response === "function" ? response(ctx) : response;
		if (result instanceof Promise) void result.then(send);
		else send(result);
		return stream;
	};
	// compact() 的公开低层函数不经 session ModelRuntime，需同样注册临时协议。
	registerApiProvider({ api, stream: streamSimple, streamSimple } as never, api);
	t.after(() => unregisterApiProviders(api));
	const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	models.registerProvider(provider, { api, baseUrl: fm.baseUrl, streamSimple, models: [{ ...fm, id: "mock" }] });
	await models.setRuntimeApiKey(provider, "local-fixture");
	const cwd = join(config.workspaceRoot, `ownership-${++serial}`);
	mkdirSync(cwd, { recursive: true });
	let compactCalls = 0;
	const compact: ExtensionFactory = opts.compact ?? ((pi) => {
		pi.on("session_before_compact", (event) => {
			compactCalls++;
			return { compaction: { summary: "已完成历史步骤；继续当前请求。", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
		});
	});
	const s = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), model: { provider, id: "mock" }, systemPromptAppend: [], extensions: opts.defaultSummary ? [{ name: "fallback", factory: boundedCompaction({ ...opts.summaryOptions }) }] : [{ name: "fixture-compact", factory: compact }], minimalExtensions: true, inMemorySession: true, tools: [] });
	const events: AgentEvent[] = [];
	const off = subscribeSession(s, (e) => events.push(e));
	t.after(async () => { off(); await disposeSession(s); });
	const reply = (text = "完成", tokens = 500): AssistantMessage => ({ role: "assistant", content: text ? [{ type: "text", text }] : [], provider, model: "mock", api, timestamp: Date.now(), stopReason: "stop", usage: { input: tokens ? tokens - 50 : 0, output: tokens ? 30 : 0, cacheRead: tokens ? 10 : 0, cacheWrite: tokens ? 10 : 0, totalTokens: tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
	const overflow = (): AssistantMessage => ({ ...reply("", 0), stopReason: "error", errorMessage: "重开会话历史超过上限，先整理上下文再继续（context window exceeded）" });
	const seed = async () => {
		const length = opts.splitFixture ? 225_000 : opts.defaultSummary ? 90_000 : 24_000;
		const recent = opts.recentChars ?? (opts.defaultSummary ? 90_000 : 73_000);
		for (const [text, response] of [["旧历史", reply("历史回复" + "a".repeat(length))], ["最近历史", reply("最近回复" + "b".repeat(recent))]] as const) {
			s.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			s.sessionManager.appendMessage(response);
		}
		s.refreshContext();
	};
	return { s, faux, models, events, reply, overflow, seed, streamSimple, requestedProviders, compactCalls: () => compactCalls };
}

test("CLI 判定包含四家、配置表 native 和动态 native 协议；不误判普通 API", () => {
	for (const provider of ["antigravity", "codex", "claude-code", "opencode-cli", "gemini-cli"]) assert.equal(cliOwnsContext({ provider, id: "x" }), true);
	assert.equal(cliOwnsContext({ provider: "test-native", id: "x", api: "test-native-acp-native" }), true);
	assert.equal(cliOwnsContext({ provider: "other", id: "x", api: "test-native-acp-native" }), false);
	assert.equal(cliOwnsContext({ provider: "openai", id: "x", api: "openai-responses" }), false);
});

test("Pi 1.5.0 实测：禁 compaction 后 overflow 也不自动整理 / 重试", async (t) => {
	const f = await fixture(t);
	await f.seed();
	assert.equal(f.s.settingsManager.getCompactionSettings(f.s.model).enabled, false);
	f.faux.setResponses([f.overflow() as never]);
	await f.s.prompt("原生 Pi 溢出测试");
	assert.equal(f.compactCalls(), 0);
	assert.equal(f.s.messages.at(-1)?.role, "assistant");
	assert.equal((f.s.messages.at(-1) as { stopReason: string }).stopReason, "error");
	assert.equal(f.events.filter((e) => e.type === "compaction_start").length, 0);
});

test("CLI 超阈值不整理，手动仍可整理，普通模型恢复自动整理；切换设置不落全局", async (t) => {
	const f = await fixture(t);
	await f.seed();
	f.faux.setResponses([f.reply("工具自己管理", 31_500) as never, f.reply("下一轮", 31_500) as never]);
	await promptSession(f.s, "高用量");
	await promptSession(f.s, "下一轮仍不整理");
	assert.equal(f.compactCalls(), 0);
	await compactSession(f.s);
	assert.equal(f.compactCalls(), 1);
	const ordinary = "ownership-api";
	const fm = f.faux.getModel();
	f.models.registerProvider(ordinary, { api: fm.api, baseUrl: fm.baseUrl, streamSimple: f.streamSimple, models: [{ ...fm, provider: ordinary, id: "mock", contextWindow: 200_000 }] });
	await f.models.setRuntimeApiKey(ordinary, "local-fixture");
	await applyModelSettings(f.s, f.models, { provider: ordinary, id: "mock" }, "off");
	assert.equal(f.s.settingsManager.getCompactionSettings(f.s.model).enabled, true);
	// 公开 setModel 也经过 model_select，不局限于应用的 applyModelSettings。
	await f.s.setModel(f.models.getModel("antigravity", "mock")!);
	assert.equal(f.s.settingsManager.getCompactionSettings(f.s.model).enabled, false);
	await f.s.setModel(f.models.getModel(ordinary, "mock")!);
	f.faux.setResponses([f.reply("API 高用量" + "c".repeat(90_000), 195_000) as never]);
	await promptSession(f.s, "普通 API");
	assert.ok(f.compactCalls() >= 2, "普通模型应恢复阈值整理");
});

test("明确溢出：公开手动整理一次后安全继续，用户 / 附件只入历史一次，settled 只发最终结果", async (t) => {
	// 保持本地预估可发送，让 Mock 上游的溢出触发兜底。
	const f = await fixture(t, { recentChars: 58_000 });
	const agent = "recovered-overflow-binding";
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agent, agent, "A", "#111", now());
	t.after(bindSession(f.s, agent, null, null, () => {}));
	await f.seed();
	f.events.length = 0;
	const payloads: string[][] = [];
	f.faux.setResponses([
		((ctx: { messages: { role: string; content: unknown }[] }) => { payloads.push(ctx.messages.filter((m) => m.role === "user").map(textOf)); return f.overflow(); }) as never,
		((ctx: { messages: { role: string; content: unknown }[] }) => { payloads.push(ctx.messages.filter((m) => m.role === "user").map(textOf)); return f.reply("恢复完成"); }) as never,
	]);
	await promptSession(f.s, "用户唯一输入", [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }]);
	assert.equal(f.s.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user" && Array.isArray(e.message.content) && e.message.content.some((b) => b.type === "image")).length, 1);
	assert.equal(f.compactCalls(), 1);
	assert.equal(lastAssistantText(f.s), "恢复完成");
	assert.equal(f.s.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user" && textOf(e.message).includes("用户唯一输入")).length, 1);
	assert.ok(payloads.every((p) => p.filter((x) => x.includes("用户唯一输入")).length === 1));
	assert.equal(f.events.filter((e) => e.type === "settled").length, 1);
	assert.equal(f.events.at(-1)?.type, "settled");
	const row = db.prepare("SELECT meta FROM messages WHERE agent_id=? AND status='error' AND role='assistant'").get(agent) as { meta: string };
	const meta = JSON.parse(row.meta);
	assert.equal(meta.supersededByCompaction, true);
	assert.equal(meta.compactionRecovering, false);
	assert.equal(meta.compactionOutcome, "recovered");
});

test("溢出恢复经真实 Pi 手动摘要请求；摘要和继续都使用临时 Mock", async (t) => {
	const f = await fixture(t, { defaultSummary: true });
	await f.seed();
	f.events.length = 0;
	f.faux.setResponses([f.overflow(), ...Array.from({ length: 9 }, () => (ctx: Context) => {
		const text = ctx.messages.map(textOf).join("\n");
		return text.includes("<conversation>") ? f.reply("历史步骤已经完成，保留当前用户请求。") : f.reply("当前模型摘要后完成");
	})]);
	await promptSession(f.s, "当前待答请求");
	assert.equal(lastAssistantText(f.s), "当前模型摘要后完成", JSON.stringify({ last: f.s.messages.at(-1), events: f.events.filter((e) => e.type === "compaction_end") }));
	assert.equal(f.events.filter((e) => e.type === "compaction_end" && e.ok).length, 1);
	assert.equal(f.events.filter((e) => e.type === "settled").length, 1);
	assert.equal(f.s.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user" && textOf(e.message).includes("当前待答请求")).length, 1);
});

test("CLI 恢复摘要失败时保留原历史，不借默认模型继续", async (t) => {
	const f = await fixture(t, { defaultSummary: true });
	await f.seed();
	const before = f.requestedProviders.length;
	f.faux.setResponses([f.overflow(), { ...f.reply("", 0), stopReason: "error", errorMessage: "400 内容审计" }]);
	await assert.rejects(promptSession(f.s, "保留当前用户请求"), /内容审计/);
	assert.deepEqual(f.requestedProviders.slice(before), ["antigravity", "antigravity"]);
	assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
	assert.equal(f.s.model?.provider, "antigravity");
});

test("普通 API 的手动、阈值和溢出使用同一公开整理 hook；摘要失败不继续", async (t) => {
	for (const mode of ["manual", "threshold", "overflow", "overflow-failed"] as const) {
		const f = await fixture(t, { provider: "ordinary-fixture", defaultSummary: true });
		await f.seed();
		f.events.length = 0;
		const before = f.requestedProviders.length;
		let summaries = 0;
		const sum = (ctx: Context) => {
			assert.match(ctx.messages.map(textOf).join("\n"), /<conversation>/);
			summaries++;
			return mode === "overflow-failed" ? { ...f.overflow(), errorMessage: "401 unauthorized" } : f.reply("一份完整摘要");
		};
		if (mode === "manual") {
			f.faux.setResponses([sum]);
			assert.match((await compactSession(f.s)).summary, /完整摘要/);
		} else {
			f.faux.setResponses([mode === "threshold" ? f.reply("c".repeat(90_000), 399_000) : f.overflow(), sum, f.reply("恢复后的回复")]);
			await promptSession(f.s, "本轮唯一输入");
			assert.equal(f.s.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user" && textOf(e.message).includes("本轮唯一输入")).length, 1);
			assert.equal(f.events.filter(e => e.type === "settled").length, 1);
		}
		const success = mode !== "overflow-failed";
		assert.equal(summaries, 1, mode);
		assert.equal(f.events.filter(e => e.type === "compaction_end" && e.ok).length, success ? 1 : 0, mode);
		assert.equal(f.requestedProviders.length - before, mode === "manual" ? 1 : mode === "overflow" ? 3 : 2, mode);
	}
});

test("整理开始即停止：旧计划零摘要请求、零提交；成功摘要用量进入会话累计一次", async (t) => {
	const success = await fixture(t, { provider: "ordinary-fixture", defaultSummary: true });
	await success.seed();
	const before = success.s.getSessionStats().tokens.total;
	success.faux.setResponses([success.reply("完整摘要", 100)]);
	await compactSession(success.s);
	assert.equal(success.s.getSessionStats().tokens.total - before, 100);
	assert.equal(success.s.sessionManager.getEntries().filter(e => e.type === "usage").length, 1);
	const selection = new AbortController();
	const f = await fixture(t, { provider: "ordinary-fixture", defaultSummary: true, splitFixture: true, summaryOptions: {
		selection: () => selection.signal,
		progress: p => { if (p.status === "running") selection.abort(new Error("模型已切换")); },
	} });
	await f.seed();
	const requests = f.requestedProviders.length;
	await assert.rejects(compactSession(f.s), /模型已切换/);
	assert.equal(f.requestedProviders.length, requests);
	assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
});

test("批次在途切模型：保留已返回的用量，不发送下一批或提交摘要", async (t) => {
	const tracked: number[] = [];
	const f = await fixture(t, { provider: "ordinary-fixture", defaultSummary: true, summaryOptions: { usage: (_m, usage) => tracked.push(usage.totalTokens) } });
	const fm = f.faux.getModel();
	f.models.registerProvider("batch-switch", { api: fm.api, baseUrl: fm.baseUrl, streamSimple: f.streamSimple, models: [{ ...fm, provider: "batch-switch" }] });
	await f.models.setRuntimeApiKey("batch-switch", "local-fixture");
	await f.seed();
	let entered!: () => void;
	let release!: (msg: AssistantMessage) => void;
	const ready = new Promise<void>(r => { entered = r; });
	const reply = new Promise<AssistantMessage>(r => { release = r; });
	const before = f.s.getSessionStats().tokens.total;
	const requests = f.requestedProviders.length;
	f.faux.setResponses([() => { entered(); return reply; }]);
	const attempt = assert.rejects(compactSession(f.s), /模型已切换|线路已变化/);
	await ready;
	await applyModelSettings(f.s, f.models, { provider: "batch-switch", id: "mock" }, "off");
	release(f.reply("迟到的完整响应", 100));
	await attempt;
	assert.equal(f.requestedProviders.length - requests, 1);
	assert.deepEqual(tracked, [100]);
	assert.equal(f.s.getSessionStats().tokens.total - before, 100);
	assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
});

test("持久保存 A→B→A：首/末批及自动忙时均停旧计划", async (t) => {
	const A = { provider: "ordinary-fixture", id: "mock" }, B = { provider: "aba-backup", id: "mock" };
	for (const mode of ["first", "last", "auto"] as const) {
		const agent = `selection-${mode}`;
		db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agent, agent, "A", "#111", now());
		saveAgentModel(agent, A);
		saveDefaultModel(B);
		let reached!: () => void, proceed!: () => void;
		const ready = new Promise<void>(r => { reached = r; });
		const gate = new Promise<void>(r => { proceed = r; });
		const f = await fixture(t, { provider: A.provider, defaultSummary: true, splitFixture: true, contextWindow: mode === "auto" ? 400_000 : undefined, summaryOptions: {
			selection: () => compactionSelectionSignal(agent, false),
		} });
		const fm = f.faux.getModel();
		f.models.registerProvider(B.provider, { api: fm.api, baseUrl: fm.baseUrl, streamSimple: f.streamSimple, models: [{ ...fm, provider: B.provider }] });
		await f.models.setRuntimeApiKey(B.provider, "local-fixture");
		await f.seed();
		const before = f.s.getSessionStats().tokens.total;
		const requests = f.requestedProviders.length;
		const pending = async () => { reached(); await gate; return f.reply("迟到摘要", 100); };
		const first = f.reply("首批摘要", 100);
		f.faux.setResponses(mode === "auto" ? [f.overflow(), pending] : mode === "last" ? [first, pending] : [pending]);
		const op = mode === "auto" ? promptSession(f.s, "自动恢复") : assert.rejects(compactSession(f.s), /模型已切换/);
		await ready;
		assert.equal(f.s.model?.provider, A.provider);
		saveAgentModel(agent, B); saveAgentModel(agent, A);
		proceed(); await op;
		const billed = mode === "last" ? 2 : 1;
		assert.equal(f.requestedProviders.length - requests, billed + (mode === "auto" ? 1 : 0), mode);
		assert.equal(f.s.getSessionStats().tokens.total - before, billed * 100, mode);
		assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0, mode);
	}
});

test("实际回落默认时保存 ABA 停旧整理；有效显式同模型不受无关默认影响", async (t) => {
	await initModels(memoryCredentialStore());
	await cliChannelsReady();
	const A = { provider: "ordinary-fixture", id: "mock" }, B = { provider: "r4-alternate", id: "mock" };
	for (const mode of ["first", "last", "auto", "inherit", "explicit", "same", "unrelated"] as const) {
		const agent = `r4-${mode}`, cid = `${agent}-conv`;
		const explicit = ["explicit", "same", "unrelated"].includes(mode);
		const split = ["first", "last"].includes(mode);
		const stop = !["explicit", "same", "unrelated"].includes(mode);
		const rt = runtime(agent, cid);
		db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agent, agent, "A", "#111", now());
		db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,?,?,?)").run(cid, agent, "fixture", now(), now());
		saveAgentModel(agent, explicit ? A : mode === "inherit" ? null : { provider: "removed-provider", id: "removed-model" });
		saveDefaultModel(A);
		let reached!: () => void, resume!: () => void;
		const ready = new Promise<void>(r => { reached = r; });
		const gate = new Promise<void>(r => { resume = r; });
		const f = await fixture(t, { provider: A.provider, defaultSummary: true, splitFixture: split, summaryOptions: {
			...compactionEffects(agent, cid, null), selection: () => compactionModelSignal(agent, cid, false),
		} });
		const fm = f.faux.getModel();
		for (const pick of [A, B]) {
			const registration = { api: fm.api, baseUrl: fm.baseUrl, streamSimple: f.streamSimple, models: [{ ...fm, ...pick }] };
			runtimeModels.registerProvider(pick.provider, registration);
			if (pick === B) { f.models.registerProvider(pick.provider, registration); await f.models.setRuntimeApiKey(pick.provider, "local-fixture"); }
		}
		assert.deepEqual(rt.modelSelectionFor(getAgent(agent)!), { model: A, usesDefault: !explicit }, mode);
		await f.seed();
		const before = f.s.getSessionStats().tokens.total, requestsBefore = f.requestedProviders.length;
		const delayed = async () => { reached(); await gate; return f.reply("旧计划返回", 100); };
		f.faux.setResponses(mode === "auto" ? [f.overflow(), delayed] : mode === "last" ? [f.reply("首批摘要", 100), delayed] : [delayed]);
		const op = (mode === "auto" ? promptSession(f.s, "自动溢出") : compactSession(f.s)).catch((e: unknown) => e);
		await Promise.race([ready, op.then(result => assert.fail(`${mode}: 未到测试检查点：${String(result)}`))]);
		if (mode === "auto") assert.equal(f.s.isStreaming, true);
		if (mode === "unrelated") {
			const other = `${agent}-other`;
			db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(other, other, "B", "#111", now());
			saveAgentModel(other, B);
		} else if (mode !== "same") {
			saveDefaultModel(B);
			assert.deepEqual(rt.modelFor(getAgent(agent)!), explicit ? A : B);
		}
		saveDefaultModel(A);
		assert.deepEqual(rt.modelFor(getAgent(agent)!), A);
		assert.equal(f.s.model?.provider, A.provider);
		resume();
		const result = await op;
		if (mode !== "auto") {
			if (stop) assert.match(String(result), /模型已切换/, mode);
			else assert.ok(!(result instanceof Error), mode);
		}
		const billed = mode === "last" ? 2 : 1;
		assert.equal(f.requestedProviders.length - requestsBefore, billed + (mode === "auto" ? 1 : 0), mode);
		assert.equal(f.s.getSessionStats().tokens.total - before, billed * 100, mode);
		assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "usage").length, billed, mode);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_calls WHERE agent_id=? AND conversation_id=?").get(agent, cid)?.n, billed, mode);
		assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, stop ? 0 : 1, mode);
	}
});

test("真实 hook 的终止与 bindSession 只留一条整理失败消息及正确用量归属", async (t) => {
	const agent = "r2-summary-binding", task = "r2-summary-task";
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agent, "合成摘要", "A", "#111", now());
	const f = await fixture(t, { provider: "ordinary-fixture", defaultSummary: true, summaryOptions: compactionEffects(agent, null, task, task) });
	await f.seed();
	const off = bindSession(f.s, agent, null, task, () => {}, task);
	t.after(off);
	const before = f.s.getSessionStats().tokens.total;
	f.faux.setResponses([f.overflow(), { ...f.reply("", 100), stopReason: "error", errorMessage: "401 unauthorized" }]);
	await promptSession(f.s, "本轮合成消息");
	const failures = db.prepare("SELECT agent_id,task_id,subagent_id FROM messages WHERE agent_id=? AND role='card' AND status='error' AND json_extract(meta,'$.kind')='compaction-progress'").all(agent);
	assert.deepEqual(failures.map(row => ({ ...row })), [{ agent_id: agent, task_id: task, subagent_id: task }]);
	const failed = db.prepare("SELECT meta FROM messages WHERE agent_id=? AND role='assistant' AND status='error'").get(agent) as { meta: string };
	const meta = JSON.parse(failed.meta);
	assert.equal(meta.supersededByCompaction, true);
	assert.equal(meta.compactionRecovering, false);
	assert.equal(meta.compactionOutcome, "handed_off");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id=? AND role='system' AND status='error'").get(agent)?.n, 0);
	const usage = db.prepare("SELECT provider,subagent_id,input,output FROM usage_calls WHERE agent_id=? AND input>0").all(agent);
	assert.deepEqual(usage.map(row => ({ ...row })), [{ provider: "ordinary-fixture", subagent_id: task, input: 50, output: 30 }]);
	assert.equal(f.s.getSessionStats().tokens.total - before, 100);
	assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
});

test("连续溢出只恢复一次；隐藏唤醒也走同一路径", async (t) => {
	const f = await fixture(t);
	await f.seed();
	f.events.length = 0;
	f.faux.setResponses([f.overflow() as never, f.overflow() as never]);
	await triggerHidden(f.s, "test-wake", "继续测试任务");
	assert.equal(f.compactCalls(), 1);
	assert.equal(f.events.filter((e) => e.type === "settled").length, 1);
	assert.equal((f.s.messages.at(-1) as { stopReason: string }).stopReason, "error");
});

test("整理失败、用户停止、带正文或工具调用的错误均不继续重放", async (t) => {
	for (const mode of ["fail", "abort", "visible", "tool", "network"] as const) {
		let s: Awaited<ReturnType<typeof createPiSession>>;
		const f = await fixture(t, { compact: (pi) => { pi.on("session_before_compact", () => { if (mode === "abort") void abortSession(s); return { cancel: true }; }); } });
		s = f.s;
		await f.seed();
		f.events.length = 0;
		const error = f.overflow();
		if (mode === "visible") error.content = [{ type: "text", text: "已执行部分步骤" }];
		if (mode === "tool") error.content = [{ type: "toolCall", id: "uncertain", name: "write", arguments: {} }];
		if (mode === "network") { error.errorMessage = "invalid request"; }
		f.faux.setResponses([error as never]);
		if (mode === "visible" || mode === "tool" || mode === "network") await promptSession(s, "测试");
		else await assert.rejects(promptSession(s, "测试"), /cancelled/);
		assert.equal(s.messages.filter((m) => m.role === "custom" && m.customType === "cli-context-recovery").length, 0);
		assert.equal(f.events.filter((e) => e.type === "settled").length, 1);
	}
});

test("恢复事件先于 entry_id：跨微任务等待并按 entry 隔离补写，最终状态不会被开始状态覆盖", async t => {
	const f = await fixture(t);
	const agent = "delayed-recovery-binding";
	// 用适配层公开事件总线注入乱序的归一化事件，不修改 SDK 或生产监听器。
	const emit = (session: typeof f.s, event: AgentEvent) => emitNativeTool(session.sessionId, event as never);
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agent, agent, "A", "#111", now());
	t.after(bindSession(f.s, agent, null, null, () => {}));
	for (const outcome of ["recovered", "handed_off"] as const) {
		emit(f.s, { type: "assistant_start" });
		emit(f.s, { type: "assistant_end", text: "", error: "context window exceeded" });
		emit(f.s, { type: "context_recovery", entryId: outcome, recovering: true });
		emit(f.s, { type: "context_recovery", entryId: outcome, recovering: false, outcome });
		await new Promise<void>(resolve => setImmediate(resolve));
		emit(f.s, { type: "entry_id", entryId: outcome, role: "assistant" });
		const row = db.prepare("SELECT meta FROM messages WHERE agent_id=? AND json_extract(meta,'$.piEntryId')=?").get(agent, outcome) as { meta: string };
		assert.deepEqual(JSON.parse(row.meta), { model: "undefined/undefined", error: "context window exceeded", piEntryId: outcome, supersededByCompaction: true, compactionRecovering: false, compactionOutcome: outcome });
	}
	// 已落盘消息的新恢复周期必须清空上一次 outcome；旧消费者无 outcome 也兼容。
	emit(f.s, { type: "context_recovery", entryId: "recovered", recovering: true });
	const meta = JSON.parse((db.prepare("SELECT meta FROM messages WHERE agent_id=? AND json_extract(meta,'$.piEntryId')='recovered'").get(agent) as { meta: string }).meta);
	assert.equal(meta.compactionOutcome, null);
	assert.equal(meta.compactionRecovering, true);
});

test("CLI 圆环只取当前模型工具 reported，含缓存，不加 Pi 估算；未知不借用其他模型", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(contextUsage(f.s), { tokens: null, contextWindow: 32_000 });
	await f.seed();
	assert.equal(contextUsage(f.s).tokens, 500);
	await injectContext(f.s, "extra", "新增 Pi 历史".repeat(1000));
	assert.equal(contextUsage(f.s).tokens, 500);
	assert.equal(sessionStats(f.s).tokens, 500);
	assert.equal(sessionStats(f.s).percent, 1.6);
	f.faux.setResponses([f.reply("没有上报用量", 0) as never]);
	await promptSession(f.s, "下一句");
	assert.equal(contextUsage(f.s).tokens, 500, "保留最近一次有效工具报告");
	f.s.model!.id = "other";
	assert.equal(contextUsage(f.s).tokens, null);
});

test("手动整理同步占位，用户/后台消息等待成功后送达，取消不偷偷续跑", {timeout:15000}, async t => {
 const { isSessionBusy } = await import("../src/pi-adapter/index.ts");
 const { sendBgResult } = await import("../src/pi-adapter/bg-shell.ts");
 for(const cancelled of [false,true]) {
  const f=await fixture(t,{provider:"ordinary-fixture",defaultSummary:true});await f.seed();
  let enter!:()=>void, release!:()=>void;
  const entered=new Promise<void>(r=>{enter=r;});const gate=new Promise<void>(r=>{release=r;});
  f.faux.setResponses([async()=>{enter();await gate;return f.reply("完整摘要");},...Array.from({length:6},()=>f.reply("收到后续输入"))]);
  const compact=compactSession(f.s);
  assert.equal(isSessionBusy(f.s),true,"SDK abort 等待之前即忙");
  await entered;
  const sent=promptSession(f.s,"整理期间用户的新要求");
  const bg=sendBgResult(f.s,"后台结果不可丢");
  const hidden=triggerHidden(f.s,"lifecycle-hidden","后台通知");
  const completed=Promise.allSettled([compact,sent,bg,hidden]);
  assert.equal(f.s.messages.some(m=>JSON.stringify(m).includes("整理期间用户的新要求")),false);
  const stopping=cancelled ? abortSession(f.s) : undefined;
  release();
  await stopping;
  const results=await completed;
  assert.equal(isSessionBusy(f.s),false);
  if(cancelled) assert.equal(results.every(r=>r.status==="rejected"),true);
  else {
   assert.equal(results.every(r=>r.status==="fulfilled"),true,JSON.stringify(results));
   for(const marker of ["整理期间用户的新要求","后台结果不可丢","后台通知"])
    assert.ok(f.s.messages.some(m=>JSON.stringify(m).includes(marker)),marker);
  }
 }
});

test("普通 API 的 Pi 溢出恢复耗尽后不再由宿主发第二次摘要",async t=>{
 const f=await fixture(t,{provider:"ordinary-fixture",defaultSummary:true});await f.seed();
 const before=f.requestedProviders.length;
 f.faux.setResponses([f.overflow(),f.reply("完整摘要"),f.overflow(),f.reply("不应生成第二份摘要")]);
 await promptSession(f.s,"只执行一次恢复");
 assert.equal(f.requestedProviders.length-before,3);
 assert.equal(f.s.sessionManager.getBranch().filter(e=>e.type==="compaction").length,1);
});


test("CLI 本地超限按结构化资格恢复，不依赖英文提示，恢复后仍只尝试一次",async t=>{
 for(const recoverable of [true,false]) {
  const f=await fixture(t,{defaultSummary:true,contextWindow:400_000});await f.seed();
  const failure={...f.reply("",0),stopReason:"error" as const,errorMessage:"本地容量拒绝，无英文恢复标记"};
  recordContextRejection(failure,new ContextRejection(failure.errorMessage,recoverable));
  const before=f.requestedProviders.length;
  f.faux.setResponses([failure,f.reply("完整摘要"),f.reply("恢复成功")]);
  await promptSession(f.s,"不要重复已完成操作");
  assert.equal(f.requestedProviders.length-before,recoverable?3:1);
  assert.equal(f.s.sessionManager.getBranch().filter(e=>e.type==="compaction").length,recoverable?1:0);
 }
});

for (const change of ["扩大窗口", "另一模型校准", "缩小窗口", "缩小输出", "更换发送函数", "移除渠道"] as const) {
	test("分段整理中的 CLI 重新注册：" + change, async t => {
		const { registerCliProvider } = await import("../src/pi-adapter/cli-models/provider.ts");
		const { observeCliModelLimit } = await import("../src/cli-model-limits.ts");
		const { getSetting, setSetting } = await import("../src/db.ts");
		const key = "cliModelLimitsLearned";
		const saved = getSetting(key, {});
		t.after(() => { setSetting(key, saved); });
		const f = await fixture(t, { provider: "codex", defaultSummary: true, splitFixture: true, recentChars: 3000 });
		const m = f.faux.getModel();
		const spec = { id: m.provider, name: "Mock CLI", api: m.api, baseUrl: m.baseUrl, streamSimple: f.streamSimple,
			models: [m.id, "other"].map(id => ({ ...m, id, image: true })) };
		await registerCliProvider(f.models, spec);
		await f.seed();
		f.faux.setResponses([async () => {
			if (change === "移除渠道") f.models.unregisterProvider(m.provider);
			else if (change === "更换发送函数") await registerCliProvider(f.models, { ...spec, streamSimple: f.streamSimple.bind(null) });
			else {
				const id = change === "另一模型校准" ? "other" : m.id;
				const contextWindow = change === "缩小窗口" ? 32000 : 128000;
				observeCliModelLimit(f.models, m.provider, id, { contextWindow, maxTokens: change === "缩小输出" ? 512 : 1000 });
				assert.equal(f.models.getModel(m.provider, id)?.contextWindow, contextWindow);
			}
			return f.reply("首段摘要");
		}, ...Array.from({ length: 20 }, () => f.reply("保留待办和停止要求"))]);
		const allowed = change === "扩大窗口" || change === "另一模型校准";
		if (allowed) {
			await compactSession(f.s);
			assert.ok(f.requestedProviders.length > 1);
		} else {
			await assert.rejects(compactSession(f.s), /线路已变化/);
			assert.equal(f.requestedProviders.length, 1);
		}
		assert.equal(f.s.sessionManager.getEntries().filter(e => e.type === "compaction").length, Number(allowed));
	});
}
