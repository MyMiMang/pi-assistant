import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { mountClaudeEgress } from "../src/routes/claude-egress.ts";
import type { Env } from "../src/routes/common.ts";
import { resetEgress } from "../src/claude-egress/guard.ts";
import { egressFixture } from "./claude-egress-fixture.ts";

test("管理员同源接口、草稿与保存体检、锁定与脱敏历史", { timeout: 15000 }, async t => {
	const fixture = await egressFixture();
	t.after(() => { resetEgress(); fixture.close(); });
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: c.req.header("x-test-admin") === "1" } as Env["Variables"]["caller"]); return next(); });
	mountClaudeEgress(app, fixture.endpoints);
	const origin = "http://localhost";
	const send = async (method: string, path = "", body?: unknown, admin = true, source = origin, mime = "application/json") => {
		const res = await app.request(`${origin}/api/claude-egress${path}`, { method, headers: { origin: source, "content-type": mime, "x-test-admin": admin ? "1" : "0" }, body: body === undefined ? undefined : JSON.stringify(body) });
		assert.equal(res.headers.get("cache-control"), "no-store");
		const text = await res.text();
		assert.doesNotMatch(text, /fixture-secret|pia:[a-f\d]{64}/);
		return { status: res.status, body: JSON.parse(text) };
	};
	for (const [method, path] of [["GET", ""], ["PUT", ""], ["POST", "/probe"], ["POST", "/lock"], ["DELETE", "/history"]]) {
		assert.equal((await send(method, path, undefined, false)).status, 403);
		if (method !== "GET") assert.equal((await send(method, path, {}, true, "http://evil.invalid")).status, 403);
	}
	assert.equal((await send("PUT", "", {}, true, origin, "text/plain")).status, 403);
	assert.equal((await send("POST", "/probe", { rawProxy: fixture.rawProxy })).body.result.ip, fixture.geo.ip);
	assert.equal((await send("GET")).body.config.hasPassword, false);
	assert.equal((await send("PUT", "", { rawProxy: fixture.rawProxy, enabled: true })).body.config.hasPassword, true);
	assert.equal((await send("POST", "/lock", { ip: fixture.geo.ip })).body.config.lockExitIp, true);
	for (let turn = 0; turn < 31; turn++) assert.equal((await send("POST", "/probe")).body.result.matchesLock, true);
	assert.equal((await send("GET")).body.history.length, 30);
	assert.equal((await send("POST", "/lock", { ip: null })).body.config.lockedIp, null);
	assert.equal((await send("DELETE", "/history")).body.ok, true);
	assert.deepEqual((await send("GET")).body.history, []);
});
