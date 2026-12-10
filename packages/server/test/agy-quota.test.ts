import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createAgyQuotaService } from "../src/cli-agents/agy-quota.ts";
import { mountAgyRtImport } from "../src/routes/agy-rt-import.ts";
import type { Env } from "../src/routes/common.ts";

// 内部额度接口已废止（旧 RT 不再使用、不再请求 daily-cloudcode-pa）。
// 这里只保留“明确不可用 + 不探测 + 响应脱敏 + 仅本机”的新契约。

test("额度已废止内部接口：刷新与查询都明确不可用，不探测、不读旧 RT", async () => {
	let probes = 0;
	const service = createAgyQuotaService({
		targets: async () => ({ keys: ["a"], activeKey: "a" }),
		token: async () => { probes++; return "should-not-be-read"; },
		transport: async () => { probes++; return new Response("{}"); },
	});
	const first = (await service.get()).quotas.a;
	assert.equal(first.status, "unavailable");
	assert.equal(first.errorCode, "unsupported");
	const refreshed = await service.refresh({ subject: "a" });
	assert.equal(refreshed.quotas.a.status, "unavailable");
	assert.equal(probes, 0, "不得读取令牌或请求内部接口");
});

test("路由仅本机并校验来源；额度不可用且响应严格脱敏", async t => {
	const warn = t.mock.method(console, "warn", () => {}), error = t.mock.method(console, "error", () => {});
	const origin = "http://localhost", path = "/api/agy-rt-import/quota";
	const secret = "fixture-secret-access";
	let calls = 0;
	const service = createAgyQuotaService({
		targets: async () => ({ keys: ["a"], activeKey: "a" }),
		token: async () => secret,
		transport: async () => { calls++; return new Response(`access_token ${secret}`); },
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
	assert.deepEqual(JSON.parse(body), { available: false, reason: "official_unsupported", buckets: [] });
	assert.equal(calls, 0, "不得请求内部额度接口");
	assert.equal(warn.mock.callCount() + error.mock.callCount(), 0);
});
