import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { activeCodexHome, codexAccountHome, codexAccountScope, readCodexAuth, setActiveCodexAccount } from "../src/codex-accounts/cli-sync.ts";
import { CodexVault, CodexVaultError } from "../src/codex-accounts/vault.ts";
import { config } from "../src/config.ts";
import { db, getSetting, setSetting } from "../src/db.ts";
import { EncryptedCredentialStore } from "../src/secrets.ts";
import { isTempDataDir } from "./setup.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const provider = "openai-codex";
const expiresAt = Date.UTC(2099, 0, 1);
const credential = (name: string) => ({
	type: "oauth" as const,
	access: `synthetic-access-${name}`,
	refresh: `synthetic-refresh-${name}`,
	expires: expiresAt,
	accountId: `synthetic-account-${name}`,
});
const auth = (name: string) => ({
	access_token: credential(name).access,
	refresh_token: credential(name).refresh,
	account_id: credential(name).accountId,
	expires_at: expiresAt,
});

after(() => {
	db.close();
	assert.ok(isTempDataDir(config.dataDir));
	rmSync(config.dataDir, { recursive: true, force: true });
});
beforeEach(() => setSetting("autoFailoverOnRateLimit", true));

function fixture(t: TestContext, options: Partial<ConstructorParameters<typeof CodexVault>[0]> = {}) {
	assert.ok(isTempDataDir(config.dataDir));
	const dataDir = mkdtempSync(join(config.dataDir, "codex-vault-"));
	t.after(() => setActiveCodexAccount(dataDir, null));
	const store = options.store ?? memoryCredentialStore();
	const vault = new CodexVault({
		transport: async () => { throw new Error("Unexpected network request in vault test"); },
		...options, dataDir, store,
	});
	return { vault, dataDir, store };
}

async function importPair(vault: CodexVault) {
	const result = await vault.importAccounts({ content: JSON.stringify([auth("a"), auth("b")]) });
	assert.equal(result.created, 2);
	const [a, b] = vault.snapshot().accounts;
	assert.equal(result.activeId, a.id);
	return [a.id, b.id] as const;
}

test("initialization migrates Pi and managed CLI credentials and prefers the Pi account", async (t) => {
	const { vault, dataDir } = fixture(t, { store: memoryCredentialStore({ [provider]: credential("a") }) });
	const legacyHome = activeCodexHome(dataDir);
	mkdirSync(legacyHome, { recursive: true });
	const legacyAuth = JSON.stringify({ tokens: auth("b") });
	writeFileSync(join(legacyHome, "auth.json"), legacyAuth, { mode: 0o600 });

	await vault.initialize();
	const snapshot = vault.snapshot();
	assert.deepEqual(snapshot.accounts.map(({ accountId, source, active }) => ({ accountId, source, active })), [
		{ accountId: credential("b").accountId, source: "synced", active: false },
		{ accountId: credential("a").accountId, source: "synced", active: true },
	]);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.accessToken, credential("a").access);
	assert.equal(readFileSync(join(legacyHome, "auth.json"), "utf8"), legacyAuth);
});

test("AT-only reimport retains the existing refresh token and redacts public results", async (t) => {
	const { vault, store } = fixture(t);
	const result = await vault.importAccounts({ content: JSON.stringify(auth("a")), activateIfEmpty: false });
	assert.equal(result.created, 1);
	assert.equal(result.activeId, null);
	assert.equal(await store.read(provider), undefined);
	const { id } = vault.snapshot().accounts[0];
	await vault.switchAccount(id);

	const updatedAccess = "synthetic-updated-access-a";
	const updated = await vault.importAccounts({ content: JSON.stringify({
		access_token: updatedAccess, account_id: credential("a").accountId, expires_at: expiresAt,
	}) });
	assert.equal(updated.updated, 1);
	assert.equal(updated.created, 0);
	assert.equal(updated.activeId, id);
	assert.match(updated.warnings[0].message, /已保留旧凭据/);
	assert.deepEqual(vault.snapshot().accounts.map(a => [a.id, a.hasRefreshToken]), [[id, true]]);
	assert.deepEqual(await store.read(provider), { ...credential("a"), access: updatedAccess, idToken: undefined });
	const publicJson = JSON.stringify([result, updated, vault.snapshot()]);
	for (const token of [credential("a").access, credential("a").refresh, updatedAccess]) assert.ok(!publicJson.includes(token));
});

test("switching captures a newer CLI token in its own account and deleting the active account selects a replacement", async (t) => {
	const { vault, dataDir, store } = fixture(t);
	const [a, b] = await importPair(vault);
	const homeA = codexAccountHome(dataDir, a);
	const homeB = codexAccountHome(dataDir, b);
	const rotated = { ...auth("a"), access_token: "synthetic-cli-access-a", refresh_token: "synthetic-cli-refresh-a" };
	writeFileSync(join(homeA, "auth.json"), JSON.stringify({ tokens: rotated, last_refresh: "2098-01-01T00:00:00.000Z" }));

	await vault.switchAccount(b);
	assert.equal(activeCodexHome(dataDir), homeB);
	assert.equal(codexAccountScope(dataDir), b);
	assert.equal(readCodexAuth(homeB)?.accessToken, credential("b").access);
	assert.equal(await vault.apiKey(a), rotated.access_token);
	assert.equal(await vault.deleteAccount(b), a);
	assert.equal(activeCodexHome(dataDir), homeA);
	assert.equal(readCodexAuth(homeA)?.refreshToken, rotated.refresh_token);
	assert.equal((await store.read(provider) as ReturnType<typeof credential>).refresh, rotated.refresh_token);
	assert.equal(await vault.deleteAccount(a), null);
	assert.equal(codexAccountScope(dataDir), "default");
	assert.equal(await store.read(provider), undefined);
});

test("OAuth adds a separate account while ordinary Pi token rotation updates the active account", async (t) => {
	const { vault, dataDir } = fixture(t);
	const [a, b] = await importPair(vault);
	const loggedIn = await vault.withLogin(() => vault.credentials.modify(provider, async () => credential("c")));
	assert.ok(loggedIn);
	assert.equal(loggedIn.source, "oauth");
	assert.equal(vault.snapshot().activeId, loggedIn.id);
	const rotated = { ...credential("c"), access: "synthetic-pi-rotated-access-c" };
	await vault.credentials.modify(provider, async () => rotated);
	assert.deepEqual(vault.snapshot().accounts.map(account => account.id), [a, b, loggedIn.id]);
	assert.equal(await vault.apiKey(a), credential("a").access);
	assert.equal(await vault.apiKey(b), credential("b").access);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.accessToken, rotated.access);
});

test("refresh targets the selected account and invalid grant marks it invalid", async (t) => {
	const requests: string[] = [];
	const rotated = { access_token: "synthetic-refreshed-access-b", refresh_token: "synthetic-refreshed-refresh-b", expires_in: 3600 };
	const { vault, dataDir, store } = fixture(t, {
		transport: async (_url, init) => {
			assert.equal(init?.method, "POST");
			assert.ok(init.body instanceof URLSearchParams);
			assert.equal(init.body.get("grant_type"), "refresh_token");
			requests.push(init.body.get("refresh_token") ?? "");
			return requests.length === 1 ? Response.json(rotated) : Response.json({ error: "invalid_grant" }, { status: 400 });
		},
	});
	const [a, b] = await importPair(vault);
	const refreshed = await vault.refreshAccountToken(b);
	assert.equal(refreshed.active, false);
	assert.equal(refreshed.status, "ready");
	assert.equal(vault.snapshot().activeId, a);
	assert.deepEqual(await store.read(provider), { ...credential("a"), idToken: undefined });
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.accessToken, credential("a").access);
	await vault.switchAccount(b);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.accessToken, rotated.access_token);
	await assert.rejects(vault.refreshAccountToken(b), { name: "Error", status: 502 });
	assert.deepEqual(requests, [credential("b").refresh, rotated.refresh_token]);
	assert.equal(vault.snapshot().accounts.find(account => account.id === b)?.status, "invalid");
});

test("failover honors the opt-out, cooldown, invalid status, and exclusions", async (t) => {
	const { vault, dataDir } = fixture(t);
	const [a, b] = await importPair(vault);
	const resetAt = Date.now() + 60_000;
	const limit = { invalid: false, resetAt, reason: "synthetic-limit" };
	vault.setAutoFailover(false);
	assert.equal(await vault.failoverFrom(a, limit), null);
	assert.equal(vault.snapshot().accounts[0].status, "ready");
	assert.equal(codexAccountScope(dataDir), a);

	vault.setAutoFailover(true);
	assert.equal(await vault.failoverFrom(a, { ...limit, exclude: new Set([b]) }), null);
	assert.equal(vault.snapshot().activeId, a);
	assert.equal(await vault.failoverFrom(a, limit), b);
	const cooled = vault.snapshot().accounts.find(account => account.id === a);
	assert.equal(cooled?.status, "cooldown");
	assert.equal(cooled.cooldownUntil, resetAt);
	assert.equal(codexAccountScope(dataDir), b);
	assert.equal(await vault.failoverFrom(b, { invalid: true, reason: "synthetic-invalid" }), null);
	assert.equal(vault.snapshot().accounts.find(account => account.id === b)?.status, "invalid");
	await vault.patchAccount(a, { clearCooldown: true });
	assert.equal(await vault.failoverFrom(b, { invalid: true, reason: "synthetic-invalid" }), a);
});

test("a failed switch restores the prior Pi credential and active CLI scope", async (t) => {
	const store = memoryCredentialStore();
	const modify = store.modify.bind(store);
	store.modify = (id, update, options) => modify(id, async current => {
		const next = await update(current);
		if (next?.type === "oauth" && next.access === credential("b").access) throw new Error("synthetic store failure");
		return next;
	}, options);
	const { vault, dataDir } = fixture(t, { store });
	const [a, b] = await importPair(vault);
	await assert.rejects(vault.switchAccount(b), (error: unknown) => error instanceof CodexVaultError && error.status === 502);
	assert.equal(vault.snapshot().activeId, a);
	assert.equal(codexAccountScope(dataDir), a);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.accessToken, credential("a").access);
	assert.deepEqual(await store.read(provider), { ...credential("a"), idToken: undefined });
});

test("the vault reloads inactive accounts and the active selection from encrypted storage", async (t) => {
	assert.ok(isTempDataDir(config.dataDir));
	t.mock.method(process, "exit", () => { throw new Error("unexpected process exit"); });
	const originalSecrets = process.env.PIA_SECRETS;
	process.env.PIA_SECRETS = "file";
	t.after(() => {
		if (originalSecrets === undefined) delete process.env.PIA_SECRETS;
		else process.env.PIA_SECRETS = originalSecrets;
	});
	const store = new EncryptedCredentialStore();
	assert.equal(store.backend, "file");
	const { vault, dataDir } = fixture(t, { store });
	const [a, b] = await importPair(vault);
	await vault.switchAccount(b);
	await vault.patchAccount(a, { label: "Synthetic backup" });
	const sealed = getSetting<string | null>("codexAccountsVaultV1", null);
	assert.ok(sealed);
	for (const name of ["a", "b"]) {
		for (const token of [credential(name).access, credential(name).refresh]) {
			assert.ok(!Buffer.from(sealed, "base64").includes(Buffer.from(token)));
			assert.ok(!readFileSync(join(config.dataDir, "credentials.enc")).includes(Buffer.from(token)));
		}
	}
	const home = activeCodexHome(dataDir);
	if (process.platform !== "win32") assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
	assert.match(readFileSync(join(home, "config.toml"), "utf8"), /^cli_auth_credentials_store = "file"$/m);

	setActiveCodexAccount(dataDir, null);
	const reopened = new CodexVault({ store: new EncryptedCredentialStore(), dataDir });
	await reopened.initialize();
	assert.equal(reopened.snapshot().activeId, b);
	assert.equal(reopened.snapshot().accounts.find(account => account.id === a)?.label, "Synthetic backup");
	assert.equal(await reopened.apiKey(a), credential("a").access);
	assert.equal(activeCodexHome(dataDir), home);
});
