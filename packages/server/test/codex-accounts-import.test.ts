import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodexImports } from "../src/codex-accounts/import-parser.ts";
const jwt = (payload: unknown) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const access = jwt({ exp: 4102444800, email: "fixture@example.invalid", "https://api.openai.com/auth": { chatgpt_account_id: "a", chatgpt_user_id: "u", chatgpt_plan_type: "plus", organizations: [{ id: "org" }] } });
test("official, CPA and JWT identity hints", () => {
	for (const value of [{ tokens: { access_token: access, refresh_token: "fixture-refresh" } }, { access_token: access, refresh_token: "fixture-refresh" }]) {
		const a = parseCodexImports({ content: JSON.stringify(value) })[0].account!;
		assert.equal(a.identityKey, "account:a:user:u");
		assert.equal(a.email, "fixture@example.invalid");
		assert.equal(a.planType, "plus");
		assert.equal(a.organizationId, "org");
		assert.equal(a.expiresAt, 4102444800000);
	}
	assert.equal(parseCodexImports({ content: access })[0].account?.hasRefreshToken, false);
});
test("array, concatenated objects, NDJSON and multi-file inputs", () => {
	const item = JSON.stringify({ access_token: access });
	for (const content of [`[${item},${item}]`, item + item, item + "\n" + item]) assert.equal(parseCodexImports({ content }).length, 2);
	assert.equal(parseCodexImports({ content: item, contents: [{ name: "fixture", content: item }] })[1].name, "fixture");
});
test("sub2api package filters non OAuth and non Codex entries", () => {
	for (const type of ["sub2api-data", "sub2api-bundle"]) {
		const entries = parseCodexImports({ content: JSON.stringify({ type, accounts: [
			{ platform: "openai", type: "oauth", name: "account", credentials: { access_token: access } },
			{ platform: "anthropic", type: "oauth", credentials: { access_token: access } },
			{ platform: "openai", type: "apikey", credentials: { access_token: access } },
		] }) });
		assert.equal(entries[0].account?.label, "account");
		assert.equal(entries.filter(e => e.skipped).length, 2);
	}
});
test("expired credentials and session_token fail safely without echoing secrets", () => {
	const entry = parseCodexImports({ content: JSON.stringify({ access_token: jwt({ exp: 1 }), session_token: "session-secret" }) })[0];
	assert.match(entry.error!, /过期/);
	assert.ok(!JSON.stringify(entry).includes("session-secret"));
	const valid = parseCodexImports({ content: JSON.stringify({ access_token: access, session_token: "session-secret" }) })[0];
	assert.equal(valid.account?.refreshToken, undefined);
	assert.equal(valid.warnings.length, 2);
	assert.ok(parseCodexImports({ content: "not-json-secret" })[0].error);
});
test("large batch preserves partial successes and stable identity keys", () => {
	const entries = parseCodexImports({ content: JSON.stringify(Array.from({ length: 1000 }, (_, i) => i % 2 ? { access_token: access } : { invalid: true })) });
	assert.equal(entries.filter(e => e.account).length, 500);
	assert.equal(entries.filter(e => e.error).length, 500);
	assert.equal(new Set(entries.flatMap(e => e.account ? [e.account.identityKey] : [])).size, 1);
});
