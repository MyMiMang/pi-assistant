import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createAgyQuotaService, parseOfficialAgyUsageJson } from "../src/cli-agents/agy-quota.ts";
import { mountAgyRtImport } from "../src/routes/agy-rt-import.ts";
import type { Env } from "../src/routes/common.ts";

const fixture = JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{
	name: "Gemini Models alice@example.com", models: ["Gemini 4 Neon", "Gemini https://example.com", "Gemini access_token secret"],
	buckets: [{ window: "weekly", remaining_fraction: 2, reset_time: "2026-12-17T17:53:51Z" }, { window: "5h", remainingFraction: .25, resetTime: "1970-01-01T00:00:00Z" }],
}] } } });
test("官方额度：只采集官方档案，缓存在冷却内复用，解析与脱敏", async t => {
	const internal = t.mock.method(globalThis, "fetch", async () => { throw Error("禁止内部 HTTP"); });
	let probes = 0, now = 100_000;
	const service = createAgyQuotaService({
		targets: async () => ({ keys: ["p_a"], activeKey: "p_a" }),
		collect: async key => { assert.equal(key, "p_a"); probes++; return fixture; },
		now: () => now,
	});
	const first = (await service.get()).quotas.p_a;
	assert.deepEqual(first, parseOfficialAgyUsageJson(fixture, now));
	assert.deepEqual(first.groups[0].models, ["Gemini 4 Neon"]);
	assert.deepEqual(first.groups[0].buckets.map(b => [b.window, b.remainingFraction, b.resetTime]), [["5h", .25, null], ["weekly", 1, "2026-12-17T17:53:51.000Z"]]);
	assert.equal(first.groups[0].remainingFraction, .25);
	assert.equal((await service.refresh({ subject: "p_a" })).quotas.p_a.cached, true);
	await service.refresh({ subject: "old-rt" });
	assert.equal(probes, 1);
	now += 30_001;
	assert.equal((await service.refresh({ subject: "p_a" })).quotas.p_a.cached, false);
	assert.equal(probes, 2);
	assert.equal(internal.mock.callCount(), 0);
});

test("路由仅本机并校验来源；官方额度响应严格脱敏", async t => {
	const warn = t.mock.method(console, "warn", () => {}), error = t.mock.method(console, "error", () => {});
	const origin = "http://localhost", path = "/api/agy-rt-import/quota";
	let calls = 0;
	const service = createAgyQuotaService({
		targets: async () => ({ keys: ["a"], activeKey: "a" }),
		collect: async () => { calls++; return fixture; },
	});
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: !c.req.header("x-remote"), deviceId: null, ip: "127.0.0.1" }); return next(); });
	mountAgyRtImport(app, undefined, undefined, service);
	const post = (originHeader: string, contentType: string) => app.request(origin + path + "/refresh", { method: "POST", headers: { origin: originHeader, "content-type": contentType }, body: JSON.stringify({ subject: "  a  " }) });
	assert.equal((await app.request(origin + path, { headers: { "x-remote": "yes" } })).status, 403);
	assert.equal((await post("http://wrong.test", "application/json")).status, 403);
	assert.equal((await post(origin, "text/plain")).status, 403);
	const response = await post(origin, "application/json");
	assert.equal(response.headers.get("cache-control"), "no-store");
	const body = await response.text();
	assert.doesNotMatch(body, /Bearer|access_token|refresh_token|fixture-secret-access/i);
	assert.doesNotMatch(body, /alice@example.com|https:\/\//);
	assert.equal(JSON.parse(body).quotas.a.status, "ok");
	assert.equal(calls, 1, "只有合法同源本机请求启动采集");
	assert.equal(warn.mock.callCount() + error.mock.callCount(), 0);
});

test("额度子进程：仅官方档案，缺固定代理环境零启动，成功时隔离 HOME", async t => {
	const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	const { createOfficialAgyQuotaCollector } = await import("../src/cli-agents/agy-quota.ts");
	const { officialProfileDirs, saveOfficialProfile } = await import("../src/cli-agents/agy-official-store.ts");
	const dir = mkdtempSync(join(tmpdir(), "pia-quota-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const trace = join(dir, "trace"), wrapper = join(dir, "usage.mjs"), fake = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
	writeFileSync(wrapper, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ home: process.env.HOME, proxy: process.env.HTTPS_PROXY, token: process.env.GOOGLE_ACCESS_TOKEN, args: process.argv.slice(2) }));
await import(${JSON.stringify(new URL("./fixtures/fake-agy.mjs", import.meta.url).href)});`);
	assert.ok(existsSync(fake));
	const profileId = "p_official", signal = new AbortController().signal;
	saveOfficialProfile(dir, { profileId, label: "test", state: "ready", createdAt: 1, lastUsedAt: 1 });
	let env: Record<string, string> | undefined;
	const collect = createOfficialAgyQuotaCollector({
		dataDir: dir, command: () => process.execPath, commandArgs: () => [wrapper],
		prepareEgress: async input => { assert.deepEqual(input, { purpose: "quota", subject: profileId, signal, endpoints: { googleApi: "https://antigravity.google/" } }); return { enabled: true, env, release() {} }; },
	});
	await assert.rejects(collect("old-rt", signal), { code: "unsupported" });
	await assert.rejects(collect(profileId, signal), { code: "network", proxyBlocked: true });
	assert.equal(existsSync(trace), false);
	env = { HTTPS_PROXY: "http://127.0.0.1:9", GOOGLE_ACCESS_TOKEN: "synthetic-secret" };
	const quota = parseOfficialAgyUsageJson(await collect(profileId, signal));
	assert.deepEqual(quota.groups[1].buckets.map(b => b.resetTime), [null, null]);
	assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), {
		home: officialProfileDirs(dir, profileId).home, proxy: env.HTTPS_PROXY, args: ["usage", "--json"],
	});
});
