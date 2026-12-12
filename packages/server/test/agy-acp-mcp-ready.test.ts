import "./setup.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeContext, type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { AcpDiagnostics } from "../src/cli-agents/acp-diagnostics.ts";
import { createAgyAcpCandidate } from "../src/cli-agents/agy-acp-candidate.ts";
import { toolBridge } from "../src/cli-agents/tool-bridge.ts";
import { agySupportsAcpAsync, clearAgyAcpSupportCache, createAntigravityChannel } from "../src/pi-adapter/cli-models/antigravity.ts";
import { registerNativeSessionContext, releaseNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import type { Env } from "../src/routes/common.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";

const fake = join(import.meta.dirname, "fixtures", "fake-agy-acp-mcp-ready.mjs");
const model = { id: "test", provider: "antigravity", api: "antigravity", input: ["text"], contextWindow: 200_000, maxTokens: 1000 } as never;
const tools = [{ name: "agent_delegate", description: "fixture", parameters: { type: "object", properties: {} } }];
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const key = "ready-test";
let server: ReturnType<typeof serve>;
let baseUrl: string;

before(async () => {
	const app = new Hono<Env>();
	mountToolBridgeRoutes(app);
	server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
after(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()));
});

async function until(predicate: () => boolean, label: string) {
	const end = Date.now() + 8000;
	while (!predicate()) {
		assert.ok(Date.now() < end, label);
		await delay(10);
	}
}

type Mode = "ready" | "late" | "missing" | "init-only" | "auth" | "crash" | "exit-after-ok" | "prompt-error";
type Trace = { method: string; pid: number; sid: string; prefixes?: number };
type Diagnostic = { event: string; runId: string; attempt?: number; maxAttempts?: number; attempts?: number };

async function rig(t: TestContext, modes: Mode[], opts: { production?: boolean; grace?: number; retries?: number } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pia-bridge-ready-"));
	const trace = join(dir, "events");
	const runs = join(dir, "cli-models", "agy-acp-runs");
	const runDirs = () => existsSync(runs) ? readdirSync(runs).length : 0;
	const events: Diagnostic[] = [];
	t.mock.method(console, "info", (line: string) => {
		if (line.startsWith("[acp] ")) events.push(JSON.parse(line.slice(6)));
	});
	const rows = (): Trace[] => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
	const by = (method: string) => rows().filter(row => row.method === method);
	const state = { scope: "A", gen: 3, paused: false, rejectAt: 0 };
	const pauses = new Set<() => void>();
	const started: number[] = [], exited: number[] = [];
	const gates: { scope: string | null; generation?: number; bridges: number; dirs: number; exits: number }[] = [];
	const cmd = opts.production ? join(dir, "fake-agy.mjs") : process.execPath;
	if (opts.production) {
		writeFileSync(cmd, readFileSync(fake), { mode: 0o755 });
		assert.ok(await agySupportsAcpAsync(cmd));
	}
	const common = {
		dataDir: dir, bridgeBaseUrl: () => baseUrl, command: () => cmd,
		commandArgs: () => [...(opts.production ? [] : [fake]), trace, modes[gates.length - 1] ?? "missing"],
	};
	const acp = {
		accountScope: () => state.scope, scopeGeneration: () => state.gen,
		launchEnv: async ({ scope, generation }: { scope?: string | null; generation?: number }) => {
			assert.ok(scope !== undefined, "每次启动都必须带冻结账号");
			gates.push({ scope, generation, bridges: toolBridge.size, dirs: runDirs(), exits: exited.length });
			if (gates.length === state.rejectAt) throw new Error("代理门禁拒绝");
			return {};
		},
		mcpReadyGraceMs: opts.grace,
		mcpReadyRetries: opts.retries,
	};
	const channel = opts.production ? createAntigravityChannel({ ...common, acp }) : createAgyAcpCandidate({
		...common, ...acp, id: "antigravity", name: "agy-acp", label: "AGY", envName: "TEST",
		args: () => ["acp"], models: [], notFound: "missing", retirePerTurn: true, requireMcpReadyBeforePrompt: true,
		processHooks: {
			started: info => started.push(info.pid!),
			exited: info => exited.push(info.pid!),
		},
	}).channel;
	registerNativeSessionContext(key, {
		workspace: dir, requestPermission: async () => undefined, isPaused: () => state.paused,
		onPause: callback => { pauses.add(callback); return () => { pauses.delete(callback); }; },
	});
	const pause = () => { state.paused = true; for (const callback of pauses) callback(); };
	const drained = () => until(() => !toolBridge.size && !runDirs() && !pauses.size && started.length === exited.length, "旧进程、桥、暂停回调或运行目录未释放");
	t.after(async () => {
		channel.disposeAll();
		releaseNativeSessionContext(key);
		await drained();
		assert.equal(toolBridge.pendingCount, 0);
		if (opts.production) clearAgyAcpSupportCache(cmd);
		rmSync(dir, { recursive: true, force: true });
	});
	async function send(messages: Message[], signal?: AbortSignal, summary = false) {
		const context = normalizeContext({ messages, tools: summary ? [] : tools, systemPrompt: "fixture-system" });
		const stream = channel.streamSimple(model, context, { sessionId: key, signal });
		for await (const _ of stream) { /* 消费真实渠道事件流 */ }
		return stream.result();
	}
	const handle = () => channel.store.get(key, "A");
	async function seed() {
		const first = user("first");
		const answer = await send([first]);
		assert.equal(answer.stopReason, "stop", answer.errorMessage ?? "本轮应完成");
		const sid = handle()?.claudeSessionId;
		assert.ok(sid);
		return { sid, history: [first, answer] };
	}
	async function useTool(history: Message[] = []) {
		const messages = [...history, user("tool-probe")];
		const request = await send(messages);
		assert.equal(request.stopReason, "toolUse", request.errorMessage ?? "本轮应调用工具");
		const calls = request.content.filter(block => block.type === "toolCall");
		assert.equal(calls.length, 1);
		assert.equal(calls[0].name, "agent_delegate");
		assert.deepEqual(calls[0].arguments, { probe: "fixture" });
		const result: ToolResultMessage = {
			role: "toolResult", toolName: calls[0].name, toolCallId: calls[0].id,
			isError: false, content: [{ type: "text", text: "fixture-result" }], timestamp: 2,
		};
		const answer = await send([...messages, request, result]);
		assert.equal(answer.stopReason, "stop", answer.errorMessage ?? "本轮应完成");
		assert.equal(answer.content.filter(b => b.type === "text").map(b => b.text).join(""), "fixture-result");
		return [...messages, request, result, answer];
	}
	return { channel, state, rows, by, events, gates, started, exited, pause, drained, send, handle, seed, useTool };
}

test("目录先于 new/load 响应：零宽限也能立即发送，真实 HTTP 工具往返各一次", async t => {
	const r = await rig(t, ["ready", "ready"], { grace: 0 });
	const messages = await r.useTool();
	await r.useTool(messages);
	await r.drained();
	assert.equal(r.by("session/new").length, 1);
	assert.equal(r.by("session/load")[0].sid, r.by("session/new")[0].sid);
	assert.equal(r.by("session/prompt").length, 2);
	assert.equal(new Set(r.started).size, 2);
	for (const pid of r.started) {
		assert.deepEqual(r.rows().filter(x => x.pid === pid).map(x => x.method).slice(1),
			["mcp:initialize", "mcp:tools/list", "catalog", "session-ok", "session/prompt", "mcp:tools/call"]);
	}
});

test("load 先返回，40ms 后才请求工具目录：本进程等到真实 list 再发，不重试", async t => {
	const r = await rig(t, ["ready", "late"]);
	const { history } = await r.seed();
	await r.useTool(history);
	const pid = r.by("session/load")[0].pid;
	const order = r.rows().filter(x => x.pid === pid).map(x => x.method);
	assert.ok(order.indexOf("mcp:tools/list") > order.indexOf("session-ok"));
	assert.ok(order.indexOf("session/prompt") > order.indexOf("mcp:tools/list"));
	assert.equal(r.gates.length, 2);
	assert.deepEqual(r.events.slice(-4).map(e => e.event), ["session/load-ready", "initialize", "tools/list", "first-prompt"]);
});

test("load 无目录只重试握手：原 PID/桥先清干净，复用同一会话，重过代理，工具可调用", async t => {
	const r = await rig(t, ["ready", "init-only", "ready"], { grace: 75 });
	const { history, sid } = await r.seed();
	await r.useTool(history);
	await r.drained();
	assert.deepEqual(r.by("session/load").map(x => x.sid), [sid, sid]);
	assert.equal(r.by("session/new").length, 1);
	assert.deepEqual(r.by("session/prompt").map(x => x.pid), [r.started[0], r.started[2]]);
	assert.deepEqual(r.by("mcp:tools/call").map(x => x.pid), [r.started[2]]);
	assert.equal(r.by("session/prompt")[1].prefixes, 0);
	assert.equal(new Set(r.started).size, 3);
	assert.deepEqual(r.exited, r.started);
	assert.deepEqual(r.gates, [0, 1, 2].map(exits => ({ scope: "A", generation: 3, bridges: 0, dirs: 0, exits })));
	assert.equal(new Set(r.events.filter(e => e.event === "bridge-start").map(e => e.runId)).size, 3);
	assert.equal(r.handle()?.claudeSessionId, sid);
});

test("new 缺目录后仅新进程能收到 prompt，重新 new 且首轮系统提示只拼一次", async t => {
	const r = await rig(t, ["missing", "ready"], { grace: 60 });
	await r.useTool();
	assert.equal(r.by("session/load").length, 0);
	const sessions = r.by("session/new");
	assert.equal(sessions.length, 2);
	assert.notEqual(sessions[0].sid, sessions[1].sid);
	assert.deepEqual(r.by("session/prompt"), [{ ...sessions[1], method: "session/prompt", prefixes: 1 }]);
	assert.equal(r.handle()?.claudeSessionId, sessions[1].sid);
});

test("连续三次 load 没有目录：零 prompt，明确失败且旧对照表保留，下次用户发送仍 load", async t => {
	const r = await rig(t, ["ready", "missing", "init-only", "missing", "ready"], { grace: 55 });
	const { history, sid } = await r.seed();
	const previous = r.handle();
	const failed = await r.send([...history, user("not-sent")]);
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage ?? "", /未能在发送前挂载 Pi 内置工具桥.*已重试 2 次仍未收到工具目录.*请重新发送/);
	assert.deepEqual(r.by("session/load").map(x => x.sid), [sid, sid, sid]);
	assert.equal(r.by("session/prompt").length, 1, "只有种子轮发送过");
	assert.deepEqual(r.handle(), previous);
	assert.equal(r.channel.liveCount(), 0);
	assert.equal(toolBridge.size, 0);
	assert.deepEqual(r.events.filter(e => e.event === "mcp-ready-retry").map(e => [e.attempt, e.maxAttempts]), [[2, 3], [3, 3]]);
	assert.deepEqual(r.events.filter(e => e.event === "mcp-ready-failed").map(e => e.attempts), [3]);
	assert.equal((await r.send([...history, user("try-again")])).stopReason, "stop");
	assert.equal(r.by("session/load")[3].sid, sid);
	assert.equal(r.by("session/prompt").length, 2);
});

for (const mode of ["auth", "crash", "exit-after-ok", "prompt-error"] as const) {
	test("不重试认证拒绝、进程崩溃或已发出的 prompt：" + mode, async t => {
		const r = await rig(t, [mode, "ready"], { grace: 2000 });
		const result = await r.send([user("hello")]);
		assert.equal(result.stopReason, "error");
		if (mode === "auth") assert.match(result.errorMessage ?? "", /未登录.*设置.*登录/);
		assert.equal(r.gates.length, 1);
		assert.equal(r.by("session/prompt").length, mode === "prompt-error" ? 1 : 0);
		assert.equal(r.events.some(e => e.event.startsWith("mcp-ready-")), false);
	});
}

for (const kind of ["abort", "switch", "pause", "dispose"] as const) {
	test("等待工具目录期间中止，不发消息也不重试：" + kind, async t => {
		const r = await rig(t, ["missing", "ready"], { grace: 30_000 });
		const controller = new AbortController();
		const pending = r.send([user("hello")], controller.signal);
		await until(() => r.events.some(e => e.event === "session/new-ready"), "未进入工具目录等待");
		if (kind === "abort") controller.abort();
		if (kind === "pause") r.pause();
		if (kind === "dispose") r.channel.disposeAll();
		if (kind === "switch") {
			r.state.gen++;
			assert.ok("stopAccount" in r.channel);
			assert.equal(await r.channel.stopAccount("A", r.state.gen), 1);
		}
		const result = await pending;
		assert.equal(result.stopReason, kind === "abort" ? "aborted" : "error");
		assert.match(result.errorMessage ?? "", kind === "switch" ? /账号.*切换/ : kind === "pause" ? /电脑操作已暂停/ : /已停止/);
		assert.equal(r.gates.length, 1);
		assert.equal(r.by("session/prompt").length, 0);
		assert.deepEqual(r.exited, r.started);
		assert.equal(toolBridge.size, 0);
	});
}

test("重试必须重新取得启动票：第二次代理拒绝立即失败，绝不沿用第一次环境", async t => {
	const r = await rig(t, ["missing", "ready"], { grace: 50 });
	r.state.rejectAt = 2;
	assert.match((await r.send([user("hello")])).errorMessage ?? "", /代理门禁拒绝/);
	assert.equal(r.gates.length, 2);
	assert.equal(r.started.length, 1);
	assert.equal(r.by("session/prompt").length, 0);
});

test("零工具单次总结不要求目录，仍过代理且发送一次", async t => {
	const r = await rig(t, ["missing"], { grace: 0 });
	assert.equal((await r.send([user("summary")], undefined, true)).stopReason, "stop");
	assert.equal(r.gates.length, 1);
	assert.equal(r.by("mcp:tools/list").length, 0);
	assert.equal(r.by("session/prompt").length, 1);
	assert.equal(r.handle(), undefined);
});

test("正式 Antigravity 入口默认启用，重试上限配置有效，初始化不等于目录就绪", async t => {
	const r = await rig(t, ["init-only", "missing", "ready"], { production: true, grace: 60, retries: 1 });
	const result = await r.send([user("hello")]);
	assert.match(result.errorMessage ?? "", /已重试 1 次/);
	assert.equal(r.by("session/new").length, 2);
	assert.equal(r.by("session/prompt").length, 0);
});

test("目录等待支持多等待者、已到达立即返回、取消清理；重试日志仅含白名单", async () => {
	const logs: string[] = [];
	const d = new AcpDiagnostics(1, 1, line => logs.push(line));
	d.start("fixture", "http");
	assert.equal(await d.waitForToolsList(0), false);
	const both = [d.waitForToolsList(10_000), d.waitForToolsList(10_000)];
	d.discovery("initialize", 1, 1);
	assert.equal(d.hasToolsListed, false);
	d.discovery("tools/list", 2, 1);
	assert.deepEqual(await Promise.all(both), [true, true]);
	assert.equal(await d.waitForToolsList(0), true);
	const other = new AcpDiagnostics(1, 1, line => logs.push(line));
	const wait = other.waitForToolsList(10_000);
	other.cancelWait();
	assert.equal(await wait, false);
	assert.equal(await other.waitForToolsList(10_000), false);
	other.mcpRetry(2, 3);
	other.mcpFailed(3);
	const allowed = new Set(["event", "at", "runId", "generation", "transport", "expectedToolCount", "initializedAt", "toolsListedAt", "returnedToolCount", "attempt", "maxAttempts", "attempts"]);
	for (const line of logs) {
		assert.match(line, /^\[acp\] /);
		assert.ok(Object.keys(JSON.parse(line.slice(6))).every(k => allowed.has(k)));
	}
});
