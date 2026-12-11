import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { AgyQuotaMapResponse, ProviderQuotaSnapshot } from "@pi-assistant/shared";
import { adaptAgyQuota, createAgyQuotaAdapter } from "../src/provider-quota/agy-adapter.ts";
import { createProviderQuotaService } from "../src/provider-quota/index.ts";
import { mountQuotaRoutes, type QuotaReader } from "../src/routes/quota.ts";
import type { Env } from "../src/routes/common.ts";

const agy: AgyQuotaMapResponse = { activeKey: "private-subject", cooldownMs: 30_000, quotas: {
	"private-subject": { status: "ok", fetchedAt: 1000, cached: true, tier: "Google AI Pro", groups: [
		{ id: "claude-gpt", label: "raw@example.com", models: ["Bearer secret"], remainingFraction: .3, resetTime: "2026-11-30T12:00:00Z", buckets: [
			{ id: "weekly", label: "weekly", window: "weekly", remainingFraction: .3, resetTime: null },
			{ id: "secret", label: "refresh_token=secret", window: "5h", remainingFraction: .5 },
		] },
		{ id: "gemini-flash", label: "Gemini Flash", models: ["Flash"], remainingFraction: .8, buckets: [] },
		{ id: "gemini-pro", label: "Gemini Pro", models: ["Pro"], remainingFraction: .6, buckets: [] },
	] },
	"inactive-secret": { status: "expired", fetchedAt: 999, cached: true, groups: [], errorMessage: "access_token=secret" },
} };
test("AGY 按当前模型排序，官方周期桶不重复展示分组；不暴露账号和原始标签", () => {
	const result = adaptAgyQuota(agy, "gemini-2.5-pro");
	assert.equal(result.windows.length, 4);
	assert.equal(result.windows[0].id, "gemini-pro");
	assert.equal(result.windows.filter(w => w.current).length, 1);
	assert.equal(result.tier, "Google AI Pro");
	const claude = adaptAgyQuota(agy, "claude-sonnet-4-6");
	assert.deepEqual(claude.windows.slice(0, 2).map(w => w.label), ["Claude & GPT · 5 小时额度", "Claude & GPT · 周额度"]);
	assert.equal(claude.windows[0].resetTime, "2026-11-30T12:00:00.000Z");
	assert.equal(claude.windows[1].resetTime, null);
	const epoch = structuredClone(agy);
	epoch.quotas[epoch.activeKey!].groups[0].buckets[1].resetTime = "1970-01-01T00:00:00Z";
	assert.equal(adaptAgyQuota(epoch, "claude").windows[0].resetTime, null);
	assert.doesNotMatch(JSON.stringify(claude), /secret|subject|example\.com|Bearer|access_token|refresh_token/);
	assert.equal(adaptAgyQuota({ ...agy, activeKey: null }).status, "unavailable");
	assert.doesNotMatch(JSON.stringify(result), /secret|subject|example\.com|Bearer|access_token|refresh_token/);
});
test("AGY 适配三字段周期别名、稳定顺序和独立重置时间", () => {
	for (const field of ["window", "label", "id"] as const) for (const alias of ["5h", "5_hour", "5-hour", "5 hours", "5hr", "5_hours", "5 小时额度", "weekly", "week", "7d", "7_day", "7 days", "周额度"]) {
		const data = structuredClone(agy), group = data.quotas[data.activeKey!].groups[0];
		group.buckets = [{ id: "private-subject", label: "raw@example.com token-free-text", [field]: alias, remainingFraction: .2 }];
		const window = adaptAgyQuota(data, "claude").windows[0];
		const five = alias.startsWith("5");
		assert.equal(window.label, `Claude & GPT · ${five ? "5 小时额度" : "周额度"}`);
		assert.equal(window.resetTime, five ? "2026-11-30T12:00:00.000Z" : null);
		assert.doesNotMatch(JSON.stringify(window), /subject|example\.com|token-free-text/);
	}
	const data = structuredClone(agy), group = data.quotas[data.activeKey!].groups[0];
	const ownReset = "2099-01-01T00:00:00.000Z";
	group.buckets = [
		{ id: "other-a", label: "free text", remainingFraction: .1 },
		{ id: "week-a", label: "free text", remainingFraction: .2, resetTime: ownReset },
		{ id: "5h-a", label: "free text", remainingFraction: .3, resetTime: ownReset },
		{ id: "week-b", label: "free text", remainingFraction: .4 },
		{ id: "other-b", label: "free text", remainingFraction: .5 },
	];
	const windows = adaptAgyQuota(data, "claude").windows.slice(0, 5);
	assert.deepEqual(windows.map(w => w.remainingFraction), [.3, .2, .4, .1, .5]);
	assert.deepEqual(windows.map(w => w.resetTime), [ownReset, ownReset, null, null, null]);
});

test("AGY 适配仅复用现有 get/refresh，各调用一次且仅刷新当前账号", async () => {
	let gets = 0, refreshes = 0;
	const signal = new AbortController().signal;
	const read = createAgyQuotaAdapter({ get: async s => { assert.equal(s, signal); gets++; return agy; }, refresh: async (input, s) => { assert.deepEqual(input, {}); assert.equal(s, signal); refreshes++; return agy; } });
	await read("gemini-flash", false, signal); await read("claude", true, signal);
	assert.equal(gets, 1); assert.equal(refreshes, 1);
});
test("统一分发：被动刷新和未知渠道不启动任何 CLI 或 AGY 请求", async () => {
	let network = 0;
	const service = createProviderQuotaService({ agy: { get: async () => { network++; return agy; }, refresh: async () => { network++; return agy; } }, codex: { installed: () => { throw new Error("unexpected probe"); }, hub: () => undefined, probe: async () => { throw new Error("unexpected CLI"); } } });
	for (const provider of ["openai-codex", "anthropic", "claude-code"]) {
		const r = await service.read(provider, undefined, true);
		assert.equal(r.mode, "passive"); assert.equal(r.status, "empty");
	}
	for (const provider of ["mock", "custom-relay", "opencode-cli"]) assert.deepEqual(await service.read(provider, undefined, true), unsupported(provider));
	assert.equal(network, 0); service.dispose();
});
test("官方 AGY 额度：服务与两个 HTTP 入口均零上游调用", async () => {
	let calls = 0;
	const forbidden = async () => { calls++; throw Error("禁止旧额度接口"); };
	const service = createProviderQuotaService({ codex: { installed: () => false, hub: () => undefined, probe: forbidden } });
	const expected = { provider: "antigravity", mode: "unsupported", status: "unavailable", reason: "official_unsupported", message: "官方暂未提供额度查询", fetchedAt: null, cached: false, windows: [] };
	try {
		for (const refresh of [false, true]) assert.deepEqual(await service.read("antigravity", undefined, refresh), expected);
		const app = new Hono<Env>();
		app.use("*", async (c, next) => { c.set("caller", { local: true, deviceId: null, owner: false, ip: "fixture" }); return next(); });
		mountQuotaRoutes(app, service.read);
		for (const response of [
			await app.request("/api/quota?provider=antigravity"),
			await app.request("/api/quota/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "antigravity" }) }),
		]) { assert.equal(response.status, 200); assert.deepEqual(await response.json(), expected); }
		assert.equal(calls, 0);
	} finally { service.dispose(); }
});
const unsupported = (provider: string): ProviderQuotaSnapshot => ({ provider, mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] });
test("统一额度 REST：本机和已配对设备可用，未配对拒绝；校验参数和4KB上限", async () => {
	const app = new Hono<Env>();
	let calls = 0;
	const read: QuotaReader = async (provider, model, refresh) => { calls++; assert.equal(provider, "mock"); if (refresh) assert.equal(model, "synthetic"); return unsupported(provider); };
	// 复用生产 caller 契约，模拟全局鉴权中间件已经验证的三种身份。
	app.use("*", async (c, next) => { const kind = c.req.header("x-fixture-caller"); c.set("caller", { local: kind === "local", deviceId: kind === "paired" ? "fixture-device" : null, owner: false, ip: "fixture" }); return next(); });
	mountQuotaRoutes(app, read);
	const request = (url: string, init: RequestInit = {}) => app.request(url, init);
	assert.equal((await request("/api/quota?provider=mock")).status, 401);
	assert.equal((await request("/api/quota/refresh", { method: "POST", body: JSON.stringify({ provider: "mock" }) })).status, 401);
	assert.equal(calls, 0);
	for (const caller of ["local", "paired"]) {
		const headers = { "x-fixture-caller": caller, "content-type": "application/json" };
		const r = await request("/api/quota?provider=mock", { headers });
		assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store"); assert.deepEqual(await r.json(), unsupported("mock"));
		assert.equal((await request("/api/quota/refresh", { method: "POST", headers, body: JSON.stringify({ provider: "mock", model: "synthetic" }) })).status, 200);
		assert.equal((await request("/api/quota", { headers })).status, 400);
		assert.equal((await request("/api/quota/refresh", { method: "POST", headers, body: "{" })).status, 400);
		assert.equal((await request("/api/quota/refresh", { method: "POST", headers, body: JSON.stringify({ provider: "mock", extra: "x".repeat(5000) }) })).status, 413);
	}
});

test("官方 AGY 已注入时两个 HTTP 入口走官方服务", async () => {
	const calls: string[] = [];
	const service = createProviderQuotaService({
		agy: { get: async () => { calls.push("get"); return agy; }, refresh: async () => { calls.push("refresh"); return agy; } },
		codex: { installed: () => false, hub: () => undefined, probe: async () => { throw Error("unexpected"); } },
	});
	try {
		const app = new Hono<Env>();
		app.use("*", async (c, next) => { c.set("caller", { local: true, deviceId: null, owner: false, ip: "fixture" }); return next(); });
		mountQuotaRoutes(app, service.read);
		for (const response of [await app.request("/api/quota?provider=antigravity"),
			await app.request("/api/quota/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "antigravity" }) })]) {
			assert.equal(response.status, 200);
			assert.equal((await response.json()).mode, "active");
		}
		assert.deepEqual(calls, ["get", "refresh"]);
	} finally { service.dispose(); }
});
