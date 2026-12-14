import { TEST_DATA_DIR } from "./setup.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import { registerNativeSessionContext, releaseNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { registerAntigravityProvider } from "../src/pi-adapter/cli-models/antigravity.ts";
import { registerNativeProvider } from "../src/pi-adapter/cli-models/native.ts";
import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { NATIVE_ACP_AGENTS } from "@pi-assistant/shared";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { cliChannelsReady, initModels, models } from "../src/models.ts";
import { db, getSetting } from "../src/db.ts";
import { bus } from "../src/bus.ts";
import { modelDb } from "../src/model-db.ts";
import { cliLimitOverrides, observeCliModelLimit, READONLY_LIMITS, type CliLimitMeta } from "../src/cli-model-limits.ts";
import { nativeModels } from "../src/cli-agents/native-auth.ts";
import { parseOpencodeModels } from "../src/cli-agents/opencode-models.ts";
import { registerCodexProvider, registerCodexModels } from "../src/pi-adapter/cli-models/codex.ts";
import { registerOpencodeModels } from "../src/pi-adapter/cli-models/opencode.ts";
import { getCliModelLimitMeta, registerCliProvider, type CliModelSpec } from "../src/pi-adapter/cli-models/provider.ts";
import { PiModels, Type } from "../src/pi-adapter/index.ts";
import { mountModelRoutes } from "../src/routes/models.ts";
import type { Env } from "../src/routes/common.ts";

const app = new Hono<Env>();
before(async () => {
	await initModels(memoryCredentialStore());
	await cliChannelsReady();
	mountModelRoutes(app);
});

const spec = (id: string, extra: Partial<CliModelSpec> = {}): CliModelSpec =>
	({ id, name: id, image: false, reasoning: false, contextWindow: 160000, maxTokens: 8000, ...extra });
const register = (id: string, list: CliModelSpec[], registry = models) => registerCliProvider(registry, {
	id, name: id, baseUrl: id + "://local", api: id + "-offline", streamSimple: () => {}, models: list,
});
const path = (provider: string) => "/api/models/" + provider + "/limits";
const put = (provider: string, body: unknown) => app.request(path(provider), {
	method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const remove = (provider: string, id: string) => app.request(path(provider) + "?modelId=" + encodeURIComponent(id), { method: "DELETE" });
const meta = (provider: string, id: string) => getCliModelLimitMeta(models, provider, id)!;
const learned = (p: string, id: string) =>
	getSetting<Record<string, Record<string, {contextWindow: number; maxTokens?: number; updatedAt: number}>>>("cliModelLimitsLearned", {})[p]?.[id];
const changes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
async function row(response: Response, id: string) {
	assert.equal(response.status, 200);
	const view = await response.json() as {models: CliLimitMeta[]};
	const item = view.models.find(m => m.id === id);
	assert.ok(item);
	return item;
}

test("严格分层：手动 > 官方 > 学习 > 同名目录 > 默认；恢复自动、刷新及独立注册表不串值", async () => {
	const provider = "codex", id = "gpt-4o", fallback = "fixture-no-such-model";
	const base = [spec(id), spec(fallback)];
	await register(provider, base);
	assert.equal(meta(provider, id).contextWindowSource, "known");
	assert.equal(meta(provider, fallback).contextWindowSource, "default");
	observeCliModelLimit(models, provider, id, { contextWindow: 189000 });
	assert.equal(meta(provider, id).contextWindowSource, "learned");
	const official = [spec(id, { contextWindowSource: "official", contextWindow: 222000, officialAutoCompactLimit: 190000 })];
	await register(provider, official);
	const saved = await row(await put(provider, { modelId: id, contextWindow: 380000 }), id);
	assert.deepEqual([saved.contextWindowSource, saved.contextWindow, saved.autoCompactLimit], ["user", 380000, 342000]);
	assert.deepEqual([saved.autoContextWindowSource, saved.autoContextWindow, saved.officialAutoCompactLimit], ["official", 222000, 190000]);
	assert.equal(models.getModel(provider, id)?.contextWindow, 380000);
	const before = changes();
	observeCliModelLimit(models, provider, id, { contextWindow: 380000, maxTokens: 24000 });
	assert.equal(changes(), before);
	assert.equal(learned(provider, id).contextWindow, 189000);
	const second = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	// 注册表尚未建好时也不能把旧进程回显的用户设置学成官方值。
	observeCliModelLimit(second, provider, id, { contextWindow: 380000 });
	assert.equal(learned(provider, id).contextWindow, 189000);
	await register(provider, base, second);
	assert.equal(getCliModelLimitMeta(second, provider, id)?.autoContextWindow, 189000);
	assert.equal(getCliModelLimitMeta(second, provider, id)?.contextWindow, 380000);
	assert.equal(meta(provider, id).autoContextWindow, 222000);
	const restored = await row(await remove(provider, id), id);
	assert.deepEqual([restored.contextWindow, restored.autoCompactLimit, restored.hasUserOverride], [222000, 190000, false]);
	await register(provider, base);
	assert.equal(models.getModel(provider, id)?.contextWindow, 189000);
});

test("校准过滤非法值、重复报告零写入；只在有效预算变化时广播，输出上限独立更新", async t => {
	const p = "gemini-cli", id = "fixture-runtime";
	await register(p, [spec(id)]);
	const events: string[] = [];
	t.after(bus.on(e => { if (e.provider === p) events.push(e.type); }));
	const observe = (contextWindow: number, maxTokens?: number) => observeCliModelLimit(models, p, id, { contextWindow, maxTokens });
	const count = changes();
	for (const n of [0, 4095, 65536.5, NaN, Infinity, 10000001, Number.MAX_SAFE_INTEGER]) observe(n);
	assert.equal(changes(), count);
	observe(160000);
	assert.equal(meta(p, id).contextWindowSource, "learned");
	assert.deepEqual(events, []);
	observe(4096, 512);
	assert.equal(models.getModel(p, id)?.contextWindow, 4096);
	observe(10000000, 32000);
	observe(10000000, 64000);
	const writes = changes();
	observe(10000000);
	observe(10000000, 64000);
	assert.equal(changes(), writes);
	assert.deepEqual(events, ["models.changed", "models.changed", "models.changed"]);
	assert.equal(models.getModel(p, id)?.maxTokens, 64000);
	await register(p, [spec(id, { contextWindowSource: "official", contextWindow: 250000 })]);
	observe(300000, 64000);
	assert.equal(events.length, 3);
	assert.equal(learned(p, id).contextWindow, 300000);
	assert.equal(models.getModel(p, id)?.contextWindow, 250000);
});

test("OpenCode verbose 的真实 limit 优先于 models.dev；嵌套 ID 的 HTTP 覆盖和恢复准确", async () => {
	const provider = "opencode-cli";
	const match = modelDb().find(m => m.contextWindow && m.contextWindow !== 333333 && m.maxTokens)!;
	const id = "test/cloud/" + match.id;
	const parse = (context?: number) => parseOpencodeModels(id + "\n" + JSON.stringify({
		capabilities: { toolcall: true }, limit: { context, output: 11111 },
	}, null, 2));
	const channel = { streamSimple: () => {} } as never;
	await registerOpencodeModels(models, channel, parse(333333));
	assert.deepEqual([meta(provider, id).contextWindowSource, meta(provider, id).contextWindow, meta(provider, id).maxTokens], ["official", 333333, 11111]);
	for (const fields of [{ contextWindow: 7999 }, { contextWindow: 4000001 }, { autoCompactLimit: 120000 }, { maxTokens: 0 }, { maxTokens: 33000, contextWindow: 32000 }])
		assert.equal((await put(provider, { modelId: id, ...fields })).status, 400);
	const saved = await row(await put(provider, { modelId: id, contextWindow: 128000, maxTokens: 24000, autoCompactLimit: null }), id);
	assert.deepEqual([saved.mode, saved.contextWindow, saved.maxTokens], ["model_limit", 128000, 24000]);
	observeCliModelLimit(models, provider, id, {contextWindow: 128000});
	assert.equal(learned(provider, id), undefined);
	assert.equal((await row(await remove(provider, id), id)).contextWindow, 333333);
	await registerOpencodeModels(models, channel, parse());
	assert.equal(meta(provider, id).contextWindowSource, "known");
});

test("Claude Code 仅允许阈值；调整阈值不妨碍学习真实窗口，模型总表和详情同步", async t => {
	const p = "claude-code", id = "fixture-claude";
	await register(p, [spec(id)]);
	const bad = await put(p, { modelId: id, contextWindow: 200000 });
	assert.equal(bad.status, 400);
	assert.match((await bad.json() as {error:string}).error, /自动压缩.*\[1m\]/);
	for (const fields of [{autoCompactLimit: 99999}, {autoCompactLimit: 160001}, {maxTokens: 2000}])
		assert.equal((await put(p, {modelId:id, ...fields})).status, 400);
	const events: string[] = [];
	t.after(bus.on(e => { if (e.type === "models.changed" || e.type === "settings.changed") events.push(e.type); }));
	const saved = await row(await put(p, { modelId: id, autoCompactLimit: 100000, contextWindow: null }), id);
	assert.deepEqual(events, ["models.changed", "settings.changed"]);
	assert.equal(saved.contextWindowSource, "default");
	assert.equal(saved.hasUserOverride, true);
	observeCliModelLimit(models, p, id, { contextWindow: 240000, maxTokens: 28000 });
	const list = await (await app.request("/api/models?provider=" + p)).json() as Record<string, unknown>[];
	const m = list.find(v => v.id === id)!;
	assert.deepEqual([m.contextWindowSource, m.contextWindowEditable, m.contextWindowMode, m.autoCompactLimit], ["learned", true, "auto_compact_window", 100000]);
	assert.deepEqual([m.contextWindow, m.maxTokens], [240000, 28000]);
	const restored = await row(await remove(p, id), id);
	assert.equal(restored.autoCompactLimit, null);
	assert.equal(restored.contextWindow, 240000);
	assert.deepEqual(events.slice(-2), ["models.changed", "settings.changed"]);
});

test("非 CLI 不提供窗口接口；反重力和所有原生 ACP 只读，任何写入和删除都拒绝", async () => {
	assert.equal((await app.request(path("openai"))).status, 404);
	const id = "fixture-readonly";
	await register("antigravity", [spec(id)]);
	observeCliModelLimit(models, "antigravity", id, { contextWindow: 920000 });
	assert.equal((await row(await app.request(path("antigravity")), id)).contextWindowSource, "learned");
	const count = changes();
	for (const p of ["antigravity", ...NATIVE_ACP_AGENTS.map(a => a.provider)]) {
		const view = await (await app.request(path(p))).json() as {editable:boolean;mode:string};
		assert.deepEqual([view.editable, view.mode], [false, "readonly"], p);
		for (const r of [await put(p, { modelId: id, contextWindow: 320000 }), await remove(p, id)]) {
			assert.equal(r.status, 400, p);
			assert.deepEqual(await r.json(), {error: READONLY_LIMITS});
		}
	}
	assert.equal(changes(), count);
});

test("Codex HTTP：白名单、有效整数、窗口/阈值上下界、模型存在性校验，非法请求不写入", async () => {
	const p = "codex", id = "fixture-range";
	await register(p, [spec(id)]);
	const count = changes();
	for (const fields of [{}, {contextWindow:null}, {contextWindow:"32000"}, {contextWindow: 31999}, {contextWindow:2000001}, {contextWindow:90000.5},
		{maxTokens:900}, {autoCompactLimit:15999}, {contextWindow:32000,autoCompactLimit:32001}, {contextWindow:33000,custom:true}])
		assert.equal((await put(p, {modelId:id, ...fields})).status, 400);
	assert.equal((await put(p, null)).status, 400);
	assert.equal((await put(p, {modelId:"absent",contextWindow:64000})).status, 404);
	assert.equal((await remove(p, "absent")).status, 404);
	assert.equal(changes(), count);
	const view = await (await app.request(path(p))).json() as Record<string,unknown>;
	assert.deepEqual([view.provider, view.mode, view.editable, view.minWindow, view.maxWindow, view.minCompact], [p, "window_and_compact", true, 32000, 2000000, 16000]);
	const r = await row(await put(p, {modelId:id,contextWindow:32000,autoCompactLimit:16000}), id);
	assert.equal(r.autoCompactLimit, 16000);
	await remove(p, id);
});

test("原生 ACP：分组模型和旧目录均识别显式窗口，默认项不伪造官方值", () => {
	const [m, missing] = nativeModels([{ category:"model", options:[{options:[
		{value:"alpha", context_window:350000, max_output_tokens:33000}, {value:"beta"},
	]}] }], true);
	assert.deepEqual([m.contextWindow, m.maxTokens, m.contextWindowSource], [350000, 33000, "official"]);
	assert.equal(missing.contextWindowSource, undefined);
	assert.equal(nativeModels([], false, { availableModels:[{modelId:"gamma", contextWindow:90000}] })[0].contextWindow, 90000);
});

test("假 Codex：复用 config/read；线程新建、恢复与单次请求；用量实时校准，设置变化才换线程", async t => {
	const p = "codex", id = "gpt-6.1-sol";
	const log = join(TEST_DATA_DIR, "limits-wire.jsonl"), scenario = join(TEST_DATA_DIR, "mode");
	writeFileSync(scenario, "limits-official");
	const channel = await registerCodexProvider(models, {
		dataDir: TEST_DATA_DIR, command: () => join(import.meta.dirname, "fixtures/fake-codex.mjs"),
		extraEnv: () => ({ FAKE_CODEX_SCENARIO_FILE: scenario, FAKE_CODEX_LOG: log, FAKE_CODEX_STATE: join(TEST_DATA_DIR, "threads.json") }),
		contextOverride: mid => cliLimitOverrides(models, p)[mid],
		onContextWindowObserved: (mid, contextWindow) => observeCliModelLimit(models, p, mid, {contextWindow}),
	});
	t.after(() => channel.disposeAll());
	const rpc = (method: string) => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(r => r.method === method);
	assert.equal(rpc("config/read").length, 1);
	assert.equal(meta(p, id).contextWindow, 520000);
	assert.equal(meta(p, "gpt-6-luna").contextWindow, 480000);
	assert.equal(meta(p, id).officialAutoCompactLimit, 410000);
	writeFileSync(scenario, "limits-live");
	await registerCodexModels(models, channel, true);
	assert.equal(channel.hub.running, false);
	assert.equal(meta(p, id).officialAutoCompactLimit, null);
	const messages: Message[] = [];
	const step = async (oneShot = false) => {
		const tools = oneShot ? [] : [{name:"echo",description:"回显",parameters:Type.Object({})}];
		messages.push({role:"user", content:"第" + messages.length + "条消息", timestamp:1});
		const stream = channel.streamSimple(models.getModel(p, id) as never, normalizeContext({ messages, tools }), {sessionId:"test-limits"});
		const message = await stream.result();
		assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
		messages.push(message);
	};
	await step();
	assert.ok(!Object.hasOwn(rpc("thread/start")[0].params, "config"));
	assert.equal(learned(p, id).contextWindow, 393216);
	assert.equal(models.getModel(p, id)?.contextWindow, 393216);
	const initial = learned(p,id);
	await put(p, {modelId:id,contextWindow:600000});
	assert.equal(rpc("model/list").length, 2);
	assert.equal(rpc("config/read").length, 2);
	writeFileSync(scenario, "text");
	await step();
	const expected = {model_context_window:600000,model_auto_compact_token_limit:540000};
	assert.equal(rpc("thread/start").length, 2);
	assert.deepEqual(rpc("thread/start")[1].params.config, expected);
	channel.hub.stop();
	await step();
	assert.deepEqual(rpc("thread/resume").at(-1)?.params.config, expected);
	await put(p, {modelId:id,contextWindow:600000,autoCompactLimit:460000});
	await step();
	assert.equal(rpc("thread/start").at(-1)?.params.config.model_auto_compact_token_limit, 460000);
	await step(true);
	assert.ok(!Object.hasOwn(rpc("thread/start").at(-1).params, "config"));
	assert.deepEqual(learned(p,id), initial);
	assert.equal((await row(await remove(p,id), id)).contextWindow, 393216);
});

// 同一个离线 ACP 替身分别走反重力正式入口和原生工具入口。不请求账号，不调用模型。
for (const p of ["antigravity", "gemini-cli"] as const) test(p + "：只读渠道从 ACP 用量学习窗口，不把累计用量当作窗口", async t => {
	const bridge = new Hono<Env>();
	mountToolBridgeRoutes(bridge);
	const server = serve({ fetch: bridge.fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	t.after(() => { server.close(); });
	const fake = join(import.meta.dirname, "fixtures/fake-agy.mjs");
	const key = "read-only-limits-" + p, id = "default";
	const deps = {
		dataDir: TEST_DATA_DIR,
		bridgeBaseUrl: () => "http://127.0.0.1:" + (server.address() as AddressInfo).port,
		extraEnv: () => ({ FAKE_AGY_SCENARIO: "acp-cumulative-with-context" }),
		onContextWindowObserved: (mid: string, contextWindow: number) => observeCliModelLimit(models, p, mid, { contextWindow }),
	};
	const channel = p === "antigravity"
		? await registerAntigravityProvider(models, {
			...deps, command: () => fake, families: [{ id, name: id, baseId: id, variants: {} }],
			acp: { accountScope: () => "fixture", launchEnv: async () => ({}) },
		})
		: await registerNativeProvider(models, p, { ...deps, command: () => process.execPath, commandArgs: () => [fake, "acp"] });
	registerNativeSessionContext(key, {
		workspace: TEST_DATA_DIR, isPaused: () => false, requestPermission: async () => undefined, onPause: () => () => {},
	});
	t.after(() => { channel.disposeAll(); releaseNativeSessionContext(key); });
	const context = normalizeContext({
		messages: [{ role: "user", content: "检查用量", timestamp: 1 }],
		tools: [{ name: "echo", description: "回显", parameters: Type.Object({}) }],
	});
	const reply = await channel.streamSimple(models.getModel(p, id) as never, context, { sessionId: key }).result();
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "");
	assert.equal(learned(p, id).contextWindow, 100000);
	assert.equal(models.getModel(p, id)?.contextWindow, 100000);
	assert.equal(meta(p, id).editable, false);
	assert.equal(meta(p, id).contextWindowSource, "learned");
});
