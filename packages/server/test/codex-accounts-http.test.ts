import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { CodexVaultError, type CodexVault } from "../src/codex-accounts/vault.ts";
import { mountCodexAccounts } from "../src/routes/codex-accounts.ts";
import type { Env } from "../src/routes/common.ts";

const origin = "http://localhost:3210";
const path = `${origin}/api/codex-accounts`;
const jsonHeaders = { origin, "content-type": "application/json" };

function appWith(vault?: Partial<CodexVault>, owner = true, readCliStatus?: () => Promise<{ installed: boolean; loggedIn: boolean }>) {
	const app = new Hono<Env>();
	app.use("*", async (c, next) => {
		c.set("caller", { local: false, owner, deviceId: "fixture", ip: "192.0.2.1" });
		await next();
	});
	mountCodexAccounts(app, () => vault as CodexVault | undefined, readCliStatus);
	return app;
}

test("Codex account reads and writes are restricted to admins and mutations require same-origin JSON", async (t) => {
	const importAccounts = t.mock.fn(async () => { throw new Error("mutation should not run"); });
	const body = JSON.stringify({ content: "fixture" });
	const request = (headers: HeadersInit) => ({ method: "POST", headers, body });
	const nonOwner = appWith({ importAccounts }, false);
	const denied = await nonOwner.request(path);
	assert.equal(denied.status, 403);
	assert.equal(denied.headers.get("Cache-Control"), "no-store");
	assert.equal((await nonOwner.request(`${path}/import`, request(jsonHeaders))).status, 403);
	const owner = appWith({ importAccounts });
	for (const headers of [
		{ ...jsonHeaders, origin: "https://different.example" },
		{ "content-type": "application/json" },
		{ ...jsonHeaders, "content-type": "text/plain" },
	]) {
		assert.equal((await owner.request(`${path}/import`, request(headers))).status, 403);
	}
	assert.equal((await owner.request(`${path}/import`, request(jsonHeaders))).status, 502);
	assert.equal(importAccounts.mock.callCount(), 1);
});

test("Codex account routes handle unavailable vaults, input validation and sanitized errors", async (t) => {
	const unavailable = appWith();
	assert.deepEqual(await (await unavailable.request(path)).json(), {
		available: false, activeId: null, autoFailoverOnRateLimit: true, accounts: [], cliInstalled: false, cliLoggedIn: false,
	});
	const post = { method: "POST", headers: jsonHeaders, body: "{}" };
	assert.equal((await unavailable.request(`${path}/switch`, { ...post, body: '{"id":"missing"}' })).status, 503);

	const patchAccount = t.mock.fn(async () => { throw new Error("private fixture error"); });
	const app = appWith({ patchAccount, switchAccount: async () => { throw new CodexVaultError("Codex 账号不存在", 404); } });
	const bad = await app.request(`${path}/missing`, { ...post, method: "PATCH", body: '{"clearCooldown":"true"}' });
	assert.equal(bad.status, 400);
	assert.equal(patchAccount.mock.callCount(), 0);
	const failure = await app.request(`${path}/missing`, { ...post, method: "PATCH", body: '{"clearCooldown":true}' });
	assert.equal(failure.status, 502);
	assert.deepEqual(await failure.json(), { error: "codex_account_operation_failed" });
	const missing = await app.request(`${path}/switch`, { ...post, body: '{"id":"missing"}' });
	assert.equal(missing.status, 404);
	assert.deepEqual(await missing.json(), { error: "Codex 账号不存在" });
});


test("Codex account status reports CLI installation and login", async () => {
	const app = appWith(undefined, true, async () => ({ installed: true, loggedIn: true }));
	const body = await (await app.request(path)).json();
	assert.equal(body.cliInstalled, true);
	assert.equal(body.cliLoggedIn, true);
});
