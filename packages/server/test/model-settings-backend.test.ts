import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Hono } from "hono";
import { bus, type BusEvent } from "../src/bus.ts";
import { setSetting } from "../src/db.ts";
import { initModels, cliChannelsReady, models, customProviders, providerNames } from "../src/models.ts";
import { mountModelRoutes } from "../src/routes/models.ts";
import { mountMemoryRoutes } from "../src/routes/memory.ts";
import type { Env } from "../src/routes/common.ts";
import { configuredModels, resolveMemoryModel, setChatDefault } from "../src/memory/hindsight/sidecar.ts";
import { hindsightSettings } from "../src/memory/hindsight/settings.ts";
import { stopLlmProxy } from "../src/llm-proxy.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

await initModels(memoryCredentialStore());
await cliChannelsReady();
const app = new Hono<Env>();
mountModelRoutes(app); mountMemoryRoutes(app);
after(stopLlmProxy);

test("providerNames 兼容默认调用，已传快照不再扫描，registry 全链路只查一次", async (t) => {
	const relay = await customProviders.save(null, { name: "合成渠道", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", noKey: true, models: [{ id: "test-chat" }] });
	t.after(() => customProviders.remove(relay.id));
	const snapshot = models.listProviders();
	const spy = t.mock.method(models, "listProviders");
	assert.equal(providerNames(snapshot).get(relay.id), "合成渠道");
	assert.equal(spy.mock.callCount(), 0, "包括 customProviders.list 内部不能重扫");
	assert.equal(providerNames().get(relay.id), "合成渠道");
	assert.equal(spy.mock.callCount(), 1);
	const response = await app.request("/api/models/registry");
	assert.equal(response.status, 200);
	const result = await response.json() as { providers: { id: string; name: string; configured: boolean }[] };
	assert.equal(result.providers.find((p) => p.id === relay.id)?.name, "合成渠道");
	assert.equal(result.providers.find((p) => p.id === relay.id)?.configured, true);
	assert.equal(spy.mock.callCount(), 2, "registry 包括自定义渠道状态仅扫描一次");
});

test("logout 成功后依次广播两个刷新事件，失败不发送成功事件", async (t) => {
	const events: BusEvent[] = [];
	const off = bus.on((e) => events.push(e)); t.after(off);
	const logout = t.mock.method(models, "logout", async () => {});
	const post = () => app.request("/api/models/logout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "synthetic" }) });
	assert.equal((await post()).status, 200);
	assert.deepEqual(logout.mock.calls[0].arguments, ["synthetic"]);
	assert.deepEqual(events.map(({ seq: _seq, ...e }) => e), [{ type: "models.changed", provider: "synthetic" }, { type: "settings.changed" }]);
	events.length = 0;
	logout.mock.mockImplementation(async () => { throw new Error("synthetic logout failure"); });
	app.onError((_e, c) => c.json({ error: "test failure" }, 500));
	assert.equal((await post()).status, 500);
	assert.deepEqual(events, []);
});

test("高级记忆路由 100 个模型仍只扫描一次；用户主备生图选择保留，自动选择只取聊天模型", async (t) => {
	const relay = await customProviders.save(null, {
		name: "记忆候选渠道", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", noKey: true,
		models: [
			{ id: "gpt-image-2" }, { id: "gpt-image-2.6-flare" }, { id: "image-alias", capabilities: ["image"] },
			{ id: "dall-e-3" }, { id: "gpt-5-mini", capabilities: ["chat"] },
			...Array.from({ length: 100 }, (_, i) => ({ id: "text-model-" + i })),
		],
	});
	const original = hindsightSettings();
	const primary = { provider: relay.id, id: "gpt-image-2" }, fallback = { provider: relay.id, id: "image-alias" };
	setSetting("hindsight", { ...original, llm: primary, llmFallbacks: [fallback] });
	setSetting("defaultModel", primary);
	t.after(async () => { setSetting("hindsight", original); setSetting("defaultModel", { provider: "mock", id: "echo" }); await customProviders.remove(relay.id); });
	const spy = t.mock.method(models, "listProviders");
	const response = await app.request("/api/memory/hindsight");
	assert.equal(response.status, 200);
	type Pick = { provider: string; id: string; providerName: string };
	const body = await response.json() as { models: Pick[]; autoModel: Pick; effectiveModel: { provider: string; id: string } };
	assert.equal(spy.mock.callCount(), 1);
	assert.deepEqual(body.effectiveModel, primary, "不替用户改已选模型");
	const ids = body.models.filter((m) => m.provider === relay.id).map((m) => m.id);
	assert.ok(ids.includes(primary.id)); assert.ok(ids.includes(fallback.id));
	assert.ok(!ids.includes("gpt-image-2.6-flare")); assert.ok(!ids.includes("dall-e-3"));
	assert.ok(body.models.filter((m) => m.provider === relay.id).every((m) => m.providerName === "记忆候选渠道"));
	assert.equal(body.autoModel.id, "gpt-5-mini");
	assert.equal(body.autoModel.providerName, "记忆候选渠道");
	const selected = await configuredModels();
	assert.ok(selected.some((m) => m.id === fallback.id && m.capabilities?.includes("image")));
});

test("运行时自动记忆模型与接口候选共用过滤，不会选生图 alias 或纯生图默认模型", async (t) => {
	const relay = await customProviders.save(null, {
		name: "自动记忆测试", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", noKey: true,
		models: [{ id: "gpt-image-2" }, { id: "super-mini", capabilities: ["image"] }, { id: "text-chat" }],
	});
	const original = hindsightSettings();
	setSetting("hindsight", { ...original, llm: null, llmFallbacks: [] });
	setChatDefault(() => ({ provider: relay.id, id: "gpt-image-2" }));
	t.after(async () => { setSetting("hindsight", original); setChatDefault(() => null); await customProviders.remove(relay.id); });
	resolveMemoryModel(); // 原有异步 30 秒缓存，等待公开目录读取边界，而非启动 sidecar。
	await new Promise<void>((resolve) => setImmediate(resolve));
	const pick = resolveMemoryModel();
	assert.ok(pick);
	assert.ok(!["gpt-image-2", "super-mini"].includes(pick.id));
	const response = await app.request("/api/memory/hindsight");
	assert.equal(response.status, 200);
	const body = await response.json() as { models: { id: string }[]; autoModel: { id: string } };
	assert.ok(!body.models.some((m) => ["gpt-image-2", "super-mini"].includes(m.id)));
	assert.ok(!["gpt-image-2", "super-mini"].includes(body.autoModel.id));
});
