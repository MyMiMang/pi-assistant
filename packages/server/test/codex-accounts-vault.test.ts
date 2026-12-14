import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseCodexImports } from "../src/codex-accounts/import-parser.ts";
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

function useTemporaryFileStore(t: TestContext) {
	assert.ok(isTempDataDir(config.dataDir));
	t.mock.method(process, "exit", () => { throw new Error("unexpected process exit"); });
	const originalSecrets = process.env.PIA_SECRETS;
	process.env.PIA_SECRETS = "file";
	t.after(() => {
		if (originalSecrets === undefined) delete process.env.PIA_SECRETS;
		else process.env.PIA_SECRETS = originalSecrets;
	});
}

test("the vault reloads inactive accounts and the active selection from encrypted storage", async (t) => {
	useTemporaryFileStore(t);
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

const renewal = (name: string, suffix = "new") => ({
	account_id: credential(name).accountId, access_token: "test-access-" + suffix,
	refresh_token: "test-refresh-" + suffix, id_token: "test-id-" + suffix, expires_in: 3600,
});
const cliAccount = (name: string, suffix: string) =>
	parseCodexImports({ content: JSON.stringify({ tokens: renewal(name, suffix) }) })[0].account!;

test("续期：连接失败、非 JSON 拒绝及无效成功响应各自报错，保留原账号", async t => {
	const responses = [
		() => { throw new Error("synthetic transport details"); },
		() => new Response("<html>synthetic denied</html>", { status: 403 }),
		() => new Response("synthetic error", { status: 500 }),
		() => new Response("not a token", { status: 200 }),
		() => Response.json(renewal("different")),
	];
	const { vault, store, dataDir } = fixture(t, { transport: async () => responses.shift()!() });
	const login = { ...credential("a"), idToken: "old-id" };
	const { id } = await vault.acceptLogin(login);
	const before = vault.snapshot();
	for (const message of [
		"无法连接 OpenAI 续期服务，请检查网络或代理设置",
		"OpenAI 续期请求被拒绝（HTTP 403）", "OpenAI 续期请求被拒绝（HTTP 500）",
		"OpenAI 返回的凭据无效", "OpenAI 返回的凭据无效",
	]) {
		await assert.rejects(vault.refreshAccountToken(id), { message, status: 502 });
		assert.deepEqual(vault.snapshot(), before);
		assert.deepEqual(await store.read(provider), login);
		assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, login.idToken);
	}
});

test("续期：只有 401、invalid_grant、refresh_token_reused 才标认证失效；重新登录同账号解除失效", async t => {
	for (const response of [
		new Response("not json", { status: 401 }),
		Response.json({ error: "invalid_grant" }, { status: 400 }),
		Response.json({ error: { code: "refresh_token_reused", message: "private" } }, { status: 400 }),
	]) {
		const { vault } = fixture(t, { transport: async () => response });
		const { id } = await vault.acceptLogin({ ...credential("a"), idToken: "old-id" });
		const message = "Codex 账号认证已失效，请重新登录";
		await assert.rejects(vault.refreshAccountToken(id), { message, status: 502 });
		assert.equal(vault.snapshot().accounts[0].status, "invalid");
		assert.equal(vault.snapshot().accounts[0].lastError, message);
		const back = await vault.ingestCliLogin(cliAccount("a", "login"));
		assert.equal(back.id, id);
		assert.equal(back.status, "ready");
		assert.equal(back.lastError, undefined);
		assert.equal(await vault.apiKey(id), renewal("a", "login").access_token);
	}
});

test("续期：完整表单、补齐 ID；仅刷新当前账号时在持久化后清缓存并重检", async t => {
	const hooks: string[] = [];
	const calls: RequestInit[] = [];
	const { vault, store, dataDir } = fixture(t, {
		transport: async (_, init) => {
			calls.push(init!);
			return Response.json(renewal(calls.length === 1 ? "b" : "a", String(calls.length)));
		},
		beforeSwitch: async () => { hooks.push("before:" + (readCodexAuth(activeCodexHome(dataDir))?.idToken ?? "none")); await Promise.resolve(); },
		afterSwitch: () => { hooks.push("after:" + vault.snapshot().accounts.find(a => a.active)?.hasIdToken); },
	});
	const [a, b] = await importPair(vault);
	hooks.length = 0;
	assert.equal((await vault.refreshAccountToken(b)).hasIdToken, true);
	assert.deepEqual(hooks, []);
	const fresh = await vault.refreshAccountToken(a);
	assert.equal(fresh.hasIdToken, true);
	assert.deepEqual(hooks, ["before:test-id-2", "after:true"]);
	assert.equal(calls.length, 2);
	const request = calls[1];
	assert.equal(request.redirect, "error");
	const headers = new Headers(request.headers);
	assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
	assert.equal(headers.get("accept"), "application/json");
	assert.ok(request.body instanceof URLSearchParams);
	assert.deepEqual(Object.fromEntries(request.body), { grant_type: "refresh_token", refresh_token: credential("a").refresh, client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, "test-id-2");
	assert.deepEqual(await store.read(provider), { ...credential("a"), expires: fresh.expiresAt, refresh: "test-refresh-2", access: "test-access-2", idToken: "test-id-2" });
	for (const secret of ["test-id-2", "test-access-2", "test-refresh-2"]) assert.ok(!JSON.stringify(vault.snapshot()).includes(secret));
});

test("CLI 回灌：激活新账号，按身份更新并解除冷却，不重复创建或落入其他账号目录", async t => {
	const { vault, dataDir } = fixture(t);
	const a = await vault.ingestCliLogin(cliAccount("a", "original"));
	assert.equal(a.source, "oauth");
	assert.equal(a.active, true);
	const b = await vault.ingestCliLogin(cliAccount("b", "other"));
	assert.equal(vault.snapshot().activeId, b.id);
	assert.equal(await vault.failoverFrom(b.id, { invalid: false, reason: "limit" }), a.id);
	const back = await vault.ingestCliLogin(cliAccount("b", "renewed"));
	assert.equal(back.id, b.id);
	assert.equal(back.active, true);
	assert.equal(back.status, "ready");
	assert.equal(back.cooldownUntil, undefined);
	assert.equal(vault.snapshot().accounts.length, 2);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, "test-id-renewed");
	assert.equal(readCodexAuth(codexAccountHome(dataDir, a.id))?.idToken, "test-id-original");
	await assert.rejects(vault.ingestCliLogin({ ...cliAccount("new", "partial"), idToken: undefined }), /凭据不完整/);
	assert.equal(vault.snapshot().activeId, b.id);
});

test("初始化自愈：不阻塞启动，和手动校验共用一次请求，成功后同步 CLI、Pi 并立即重检", { timeout: 5_000 }, async t => {
	let resolve!: (response: Response) => void;
	const delayed = new Promise<Response>(r => { resolve = r; });
	let calls = 0, before = 0, after = 0;
	const { vault, store, dataDir } = fixture(t, {
		store: memoryCredentialStore({ [provider]: credential("a") }),
		transport: async () => { calls++; return delayed; },
		beforeSwitch: async () => { before++; }, afterSwitch: () => { after++; },
	});
	await vault.initialize();
	const active = vault.snapshot().accounts[0];
	assert.equal(active.hasIdToken, false);
	await nextTurn();
	assert.equal(calls, 1);
	assert.equal(await vault.apiKey(active.id), credential("a").access);
	const check = vault.refreshAccountToken(active.id);
	await nextTurn();
	assert.equal(calls, 1);
	resolve(Response.json(renewal("a")));
	assert.equal((await check).hasIdToken, true);
	assert.deepEqual([before, after], [2, 2]);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, "test-id-new");
	const pi = await store.read(provider);
	assert.ok(pi?.type === "oauth" && pi.idToken === "test-id-new");
	await vault.switchAccount(active.id);
	await nextTurn();
	assert.equal(calls, 1);
});

test("激活自愈：离线无注入不发请求；注入时临时断网不改 ready、不循环重试；下次激活修复", async t => {
	assert.equal(process.env.PIA_OFFLINE, "1");
	const spy = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
	const offline = fixture(t, { transport: undefined, store: memoryCredentialStore({ [provider]: credential("a") }) });
	await offline.vault.initialize();
	await nextTurn();
	assert.equal(spy.mock.callCount(), 0);
	let calls = 0;
	const { vault, dataDir } = fixture(t, { transport: async () => {
		if (!calls++) throw new Error("offline");
		return Response.json(renewal("b"));
	} });
	const a = await vault.ingestCliLogin(cliAccount("a", "original"));
	await vault.importAccounts({ content: JSON.stringify(auth("b")) });
	const b = vault.snapshot().accounts[1].id;
	await vault.switchAccount(b);
	await nextTurn();
	await nextTurn();
	assert.equal(calls, 1);
	assert.equal(vault.snapshot().accounts[1].status, "ready");
	assert.equal(vault.snapshot().accounts[1].hasIdToken, false);
	await vault.switchAccount(a.id);
	await vault.switchAccount(b);
	await nextTurn();
	assert.equal(calls, 2);
	assert.equal(vault.snapshot().accounts[1].hasIdToken, true);
	assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, "test-id-new");
	assert.equal(spy.mock.callCount(), 0);
});

test("后台补齐的迟到响应不能让新登录失效，也不能覆盖已切换的账号", { timeout: 5_000 }, async t => {
	for (const response of [new Response("expired", { status: 401 }), Response.json(renewal("a", "stale"))]) {
		let finish!: (value: Response) => void;
		const { vault, dataDir } = fixture(t, { transport: async () => new Promise<Response>(r => { finish = r; }) });
		const active = await vault.acceptLogin(credential("a"));
		await nextTurn();
		assert.ok(finish);
		const request = vault.refreshAccountToken(active.id);
		await vault.ingestCliLogin(cliAccount("a", "new-login"));
		const other = await vault.ingestCliLogin(cliAccount("b", "current"));
		finish(response);
		await assert.rejects(request, /凭据已更新/);
		assert.equal(vault.snapshot().activeId, other.id);
		assert.equal(vault.snapshot().accounts[0].status, "ready");
		assert.equal(await vault.apiKey(active.id), "test-access-new-login");
		assert.equal(readCodexAuth(activeCodexHome(dataDir))?.idToken, "test-id-current");
	}
});

test("Pi 并发续期等同一份补齐结果，不重复消费旧 refresh_token，也不切到别的账号续期", { timeout: 5_000 }, async t => {
	for (const switchAway of [false, true]) {
		let complete!: (response: Response) => void;
		const { vault } = fixture(t, {
			store: memoryCredentialStore({ [provider]: { ...credential("a"), expires: 1 } }),
			transport: async () => new Promise<Response>(r => { complete = r; }),
		});
		await vault.initialize();
		await nextTurn();
		assert.ok(complete);
		const read: string[] = [];
		const pending = vault.credentials.modify(provider, async current => {
			if (current?.type === "oauth") read.push(current.refresh);
			return undefined;
		});
		await nextTurn();
		assert.deepEqual(read, []);
		if (switchAway) await vault.ingestCliLogin(cliAccount("b", "different"));
		complete(Response.json(renewal("a")));
		if (switchAway) {
			await assert.rejects(pending, /账号已切换/);
			assert.deepEqual(read, []);
		} else {
			await pending;
			assert.deepEqual(read, ["test-refresh-new"]);
		}
	}
});

test("加密旧库重开：缺 ID 则自动补齐；同一登录在 CLI 已有 ID 时直接保留，不再续期", async t => {
	useTemporaryFileStore(t);
	const key = "codexAccountsVaultV1";
	const original = getSetting<string | null>(key, null);
	t.after(() => setSetting(key, original));
	for (const cliHasId of [false, true]) {
		setSetting(key, null);
		const { vault, dataDir } = fixture(t, { store: new EncryptedCredentialStore(), transport: undefined });
		await vault.acceptLogin(credential("a"));
		const home = activeCodexHome(dataDir);
		if (cliHasId) writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { ...auth("a"), id_token: "cli-existing" } }));
		setActiveCodexAccount(dataDir, null);
		let count = 0;
		const reopened = new CodexVault({ store: new EncryptedCredentialStore(), dataDir, transport: async () => {
			count++;
			return Response.json(renewal("a"));
		} });
		await reopened.initialize();
		await nextTurn();
		assert.equal(count, cliHasId ? 0 : 1);
		assert.equal(reopened.snapshot().accounts[0].hasIdToken, true);
		assert.equal(readCodexAuth(home)?.idToken, cliHasId ? "cli-existing" : "test-id-new");
	}
});
