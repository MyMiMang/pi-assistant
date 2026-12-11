/** `node --import tsx e2e/agy-rt-import-http-ui.mjs` — isolated browser → real official accountVault & mountAgyRtImport, no real CLI or OAuth. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { build } from "esbuild";
import { Hono } from "hono";
import { chromium } from "playwright-core";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { browserEnv, cleanupTempRun, makeTempRun } from "./fixtures/temp-server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const path = "/api/agy-rt-import";
const accA = { profileId: "p_a", label: "官方账号 A", email: "a@fixture.test", state: "ready", createdAt: 1000, lastUsedAt: 1000 };
const accB = { profileId: "p_b", label: "官方账号 B", email: "b@fixture.test", state: "ready", createdAt: 2000, lastUsedAt: 2000 };
const accInv = { profileId: "p_inv", label: "失效官方账号 C", email: "c@fixture.test", state: "invalid", createdAt: 3000, lastUsedAt: 3000 };
const legacyRt = { subject: "rt_legacy_1", email: "rt-old@fixture.test" };

const { outputFiles: [{ text: script }] } = await build({
	stdin: {
		contents: `import React from 'react'; import { createRoot } from 'react-dom/client';
		import { CliAgentCard } from './apps/web/src/components/CliAgentCard';
		createRoot(document.getElementById('root')).render(<CliAgentCard kind="antigravity" />);`,
		loader: "tsx", resolveDir: root,
	},
	bundle: true, write: false, jsx: "automatic",
	alias: { "@pi-assistant/shared": join(root, "packages/shared/src/index.ts") },
});

const run = makeTempRun("pia-agy-rt-http-ui-");
process.env.PIA_DATA_DIR = run.data;
process.env.PIA_WORKSPACE = run.workspace;
process.env.PIA_SECRETS = "file";
process.env.PIA_MOCK = "1";
process.env.PIA_OFFLINE = "1";
await import("./fixtures/no-terminal-guard.mjs");
const { EncryptedCredentialStore } = await import("../packages/server/src/secrets.ts");
const { getSetting, setSetting } = await import("../packages/server/src/db.ts");
const { agyAccountGate } = await import("../packages/server/src/cli-agents/agy-account-gate.ts");
const { activeAgyRtAccount, setActiveAgyRtAccount } = await import("../packages/server/src/cli-agents/agy-account-journal.ts");
const { listOfficialProfiles, saveOfficialProfile } = await import("../packages/server/src/cli-agents/agy-official-profile.ts");
const { createAgyAccountVault } = await import("../packages/server/src/cli-agents/agy-account-vault.ts");
const { mountAgyRtImport } = await import("../packages/server/src/routes/agy-rt-import.ts");

const store = new EncryptedCredentialStore();
saveOfficialProfile(run.data, accA);
saveOfficialProfile(run.data, accB);
saveOfficialProfile(run.data, accInv);
setActiveAgyRtAccount({ subject: accA.profileId, email: accA.label, source: "google", state: "ready" });
setSetting("agyPrivateAccountsV1", store.sealPrivateJson([{ account: legacyRt, material: "fixture-only-rt-material", state: "ready", source: "rt" }]));

const calls = [];
const evidence = [];
let holdLogin = true;
let loginStarted = Promise.withResolvers();
let loginRelease = Promise.withResolvers();
const vault = createAgyAccountVault({
	storage: () => store,
	dataDir: () => run.data,
	command: () => "/fixture/agy",
	loginCli: async (_home, signal) => {
		calls.push(["loginCli"]);
		if (!holdLogin) return;
		loginStarted.resolve();
		await new Promise((resolve, reject) => {
			const onAbort = () => reject(signal.reason ?? new Error("aborted"));
			if (signal.aborted) return onAbort();
			signal.addEventListener("abort", onAbort, { once: true });
			void loginRelease.promise.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
		});
	},
	probeCli: async () => { calls.push(["probeCli"]); },
});

const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/test.js"></script></html>';
function mountFixture(accountVault, quotaObj) {
	const app = new Hono();
	app.use("/api/*", (c, next) => {
		const ip = c.env.incoming.socket.remoteAddress;
		c.set("caller", { local: ip === "127.0.0.1", ip, deviceId: null });
		return next();
	});
	app.get("/", (c) => c.html(html));
	app.get("/test.js", (c) => c.body(script, 200, { "Content-Type": "text/javascript" }));
	app.get("/api/models/antigravity", (c) => c.json(accountVault
		? { installed: true, platformSupported: true, loggedIn: true, registered: true, authMode: "official-cli", needsLogin: false, legacy: { rtImport: "deprecated" } }
		: { installed: true, platformSupported: true, loggedIn: false }));
	mountAgyRtImport(app, undefined, accountVault, quotaObj);
	return app;
}

const servers = [];
const listen = async (app) => {
	const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
	servers.push(server);
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
};

let browser;
try {
	const quotaSample = {
		activeKey: accA.profileId,
		cooldownMs: 30_000,
		quotas: {
			[accA.profileId]: {
				status: "ok",
				fetchedAt: Date.now(),
				cached: false,
				groups: [
					{
						id: "gemini",
						label: "Gemini",
						models: ["Gemini 4 Neon"],
						remainingFraction: 0.9,
						resetTime: "2026-12-17T17:53:51.000Z",
						buckets: [
							{ id: "gemini-5h", label: "5 小时额度", window: "5h", remainingFraction: 0.91, resetTime: "2026-12-17T17:53:51.000Z" },
							{ id: "gemini-weekly", label: "周额度", window: "weekly", remainingFraction: 0.9, resetTime: "2026-12-17T17:53:51.000Z" },
						],
					},
					{
						id: "claude-gpt",
						label: "Claude & GPT",
						models: [],
						remainingFraction: 1,
						resetTime: null,
						buckets: [
							{ id: "claude-gpt-5h", label: "5 小时额度", window: "5h", remainingFraction: 1, resetTime: null },
							{ id: "claude-gpt-weekly", label: "周额度", window: "weekly", remainingFraction: 1, resetTime: null },
						],
					},
				],
			},
		},
	};
	const base = await listen(mountFixture(vault, { get: async () => quotaSample, refresh: async () => quotaSample }));
	const disabledBase = await listen(mountFixture());

	// 1) 直调安全门禁：无同源先 403；旧 RT 写入/切换固定 410；官方额度与改名接口契约正常
	const postRaw = async (suffix, body, extraHeaders = {}) => {
		const res = await fetch(base + path + suffix, {
			method: "POST",
			headers: { "content-type": "application/json", ...extraHeaders },
			body: JSON.stringify(body),
		});
		return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
	};
	assert.equal((await postRaw("", { refreshToken: "rt:bad" })).status, 403);
	assert.equal((await postRaw("/switch", { subject: legacyRt.subject })).status, 403);
	assert.equal((await postRaw("/switch-google", { subject: accB.profileId })).status, 403);
	assert.equal((await postRaw("/quota/refresh", {})).status, 403);
	assert.equal((await postRaw("/rename", { subject: accA.profileId, label: "非法无源" })).status, 403);
	const rAdd410 = await postRaw("", { refreshToken: "rt:retired" }, { origin: base });
	const rSw410 = await postRaw("/switch", { subject: legacyRt.subject }, { origin: base });
	assert.equal(rAdd410.status, 410);
	assert.equal(rAdd410.body?.error, "rt_import_deprecated");
	assert.equal(rSw410.status, 410);
	assert.equal(rSw410.body?.error, "rt_import_deprecated");
	const qGet = await fetch(`${base}${path}/quota`).then(async (r) => ({ status: r.status, cache: r.headers.get("cache-control"), body: await r.json() }));
	const qRefresh = await postRaw("/quota/refresh", {}, { origin: base });
	assert.equal(qGet.status, 200);
	assert.equal(qGet.cache, "no-store");
	assert.equal(qGet.body?.quotas?.[accA.profileId]?.status, "ok");
	assert.equal(qRefresh.status, 200);
	assert.equal(qRefresh.body?.quotas?.[accA.profileId]?.status, "ok");

	browser = await chromium.launch({
		executablePath: process.env.CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome"),
		headless: true,
		env: browserEnv(run),
		args: ["--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
	});
	const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 800 } });
	const escapedRequests = [];
	await context.route("**/*", (route) => {
		const { origin } = new URL(route.request().url());
		if (origin === base || origin === disabledBase) return route.continue();
		escapedRequests.push(origin);
		return route.abort();
	});
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	const errors = [];
	const writes = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.origin === base && request.method() === "POST") writes.push(url.pathname);
	});

	const button = (scope, name) => scope.getByRole("button", { name, exact: true });
	const text = (scope, value) => scope.getByText(value, { exact: true }).waitFor();
	const card = page.getByTestId("antigravity-card");
	const dialog = page.getByTestId("agy-accounts-section");
	const row = (label) => dialog.getByRole("listitem").filter({ hasText: label });
	const observed = (pending) => { void pending.catch(() => {}); return pending; };
	const response = (origin, suffix = "", method = "GET") => observed(page.waitForResponse((r) => r.url() === origin + path + suffix && r.request().method() === method));
	const checkHttp = async (pending, code, match) => {
		const res = await pending;
		assert.equal(res.status(), code);
		assert.equal(res.headers()["cache-control"], "no-store");
		const body = await res.json();
		if (typeof match === "function") match(body);
		else assert.deepEqual(body, match);
		return { code, body };
	};
	const mutation = (suffix) => {
		const post = response(base, suffix, "POST");
		const readback = observed(post.then(() => response(base)));
		return { post, readback };
	};

	// 2) 页面首载：官方账号 + 失效账号 + 加密库历史 RT 只读；零旧 RT 入口、官方双周期额度与当前账号行内改名
	const initGet = response(base);
	await page.goto(base);
	await checkHttp(initGet, 200, (b) => assert.ok(b.available && b.current?.subject === accA.profileId && b.accounts.length === 4));
	await text(dialog, `当前账号：${accA.label}`);
	await dialog.getByTestId("agy-account-quota").first().waitFor();
	assert.match(await dialog.innerText(), /Gemini/);
	assert.match(await dialog.innerText(), /5 小时额度 91%/);
	assert.doesNotMatch(await dialog.innerText(), /1月1日/);
	assert.equal(await dialog.getByTestId("agy-quota-refresh-all").count(), 1);
	assert.equal(await page.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
	assert.equal(await page.getByLabel("刷新令牌（RT）").count(), 0);
	assert.equal(await page.getByRole("button", { name: "管理账号", exact: true }).count(), 0);
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, "390px 窄屏无横向溢出");

	// 当前官方账号原地改名（不占 agyAccountGate、不切换账号）
	const renamePost = response(base, "/rename", "POST");
	await dialog.getByTestId(`agy-account-rename-${accA.profileId}`).click();
	const renameInput = dialog.getByTestId(`agy-account-rename-input-${accA.profileId}`);
	await renameInput.fill("主力办公号");
	await dialog.getByTestId("agy-account-rename-save").click();
	await checkHttp(renamePost, 200, { ok: true, subject: accA.profileId, label: "主力办公号", email: "主力办公号" });
	await text(dialog, "当前账号：主力办公号");
	assert.equal(activeAgyRtAccount()?.email, "主力办公号");
	accA.label = "主力办公号";

	// 失效官方账号：禁用切换并提供重新授权
	const invRow = dialog.getByTestId(`agy-account-invalid-${accInv.profileId}`);
	await invRow.waitFor();
	assert.equal(await button(row(accInv.label), "切换到此账号").isDisabled(), true);
	await button(row(accInv.label), "重新授权").waitFor();

	// 历史加密库 RT 行：仅只读展示（无切换按钮），支持确认移除且不影响官方档案
	const rtRow = dialog.getByTestId(`agy-rt-readonly-${legacyRt.subject}`);
	await rtRow.getByText("旧 RT（只读）", { exact: true }).waitFor();
	assert.equal(await button(rtRow, "切换到此账号").count(), 0);
	await button(rtRow, "移除").click();
	const rtRemove = mutation("/remove");
	await text(page.getByTestId("confirm-dialog"), "移除账号？");
	await page.getByTestId("confirm-ok").click();
	await checkHttp(rtRemove.post, 200, { ok: true });
	await checkHttp(rtRemove.readback, 200, (b) => assert.equal(b.accounts.some((x) => x.subject === legacyRt.subject), false));
	assert.deepEqual(store.openPrivateJson(getSetting("agyPrivateAccountsV1", null)), []);
	assert.equal(listOfficialProfiles(run.data).length, 3);

	// 3) 共享 agyAccountGate 占用时 switch-google 返回 409 occupied，current 保持 A
	const releaseProcess = agyAccountGate.start();
	assert.ok(releaseProcess);
	try {
		const occupied = mutation("/switch-google");
		await button(row(accB.label), "切换到此账号").click();
		const r409 = await checkHttp(occupied.post, 409, { error: "occupied" });
		await checkHttp(occupied.readback, 200, (b) => assert.equal(b.current?.subject, accA.profileId));
		await text(dialog, "账号正在使用或刷新操作进行中，请稍后再试。");
		assert.equal(activeAgyRtAccount()?.subject, accA.profileId);
		evidence.push({ step: "409 occupied keeps A", r409 });
	} finally { releaseProcess(); }

	// 4) 官方 switch-google 切换到 B 并刷新持久化，确认零本地 web 存储写入
	const sw = mutation("/switch-google");
	await button(row(accB.label), "切换到此账号").click();
	const rSw = await checkHttp(sw.post, 200, { ok: true, email: accB.label, subject: accB.profileId, refreshing: true });
	await checkHttp(sw.readback, 200, (b) => assert.equal(b.current?.subject, accB.profileId));
	await text(dialog, `当前账号：${accB.label}`);
	assert.equal(activeAgyRtAccount()?.subject, accB.profileId);
	const reloadGet = response(base);
	await page.reload();
	await checkHttp(reloadGet, 200, (b) => assert.equal(b.current?.subject, accB.profileId));
	await text(dialog, `当前账号：${accB.label}`);
	assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
	evidence.push({ step: "switch-google B and reload", rSw });

	// 5) 移除非当前官方账号 A，当前 B 移除按钮禁用
	assert.equal(await button(row(accB.label), "移除").isDisabled(), true);
	await button(row(accA.label), "移除").click();
	const remA = mutation("/remove");
	await text(page.getByTestId("confirm-dialog"), "移除账号？");
	await page.getByTestId("confirm-ok").click();
	await checkHttp(remA.post, 200, { ok: true });
	await checkHttp(remA.readback, 200, (b) => assert.equal(b.accounts.some((x) => x.subject === accA.profileId), false));
	assert.equal(activeAgyRtAccount()?.subject, accB.profileId);

	// 6) google-login/start 占用门禁 -> cancel -> 再次成功新增官方档案（不抢 B）
	await dialog.getByTestId("agy-google-login-add").click();
	await loginStarted.promise;
	await button(dialog, "取消登录").waitFor();
	assert.equal((await postRaw("/switch-google", { subject: accB.profileId }, { origin: base })).status, 409);
	await button(dialog, "取消登录").click();
	await text(dialog, "已取消 Google 登录。");
	holdLogin = false;
	const beforeAddCount = listOfficialProfiles(run.data).length;
	await dialog.getByTestId("agy-google-login-add").click();
	await page.waitForFunction((n) => document.querySelectorAll('[data-testid="agy-accounts-section"] li').length >= n, beforeAddCount + 1);
	assert.equal(activeAgyRtAccount()?.subject, accB.profileId);
	assert.equal(writes.some((p) => p === path || p === `${path}/switch`), false, "前端不得调用已废止旧 RT 接口");

	// 7) 无官方控制器降级页：提示不支持多账号、无 RT/Google 登录按钮、保留卡片登录
	const disabledGet = response(disabledBase);
	await page.goto(disabledBase);
	await checkHttp(disabledGet, 200, { available: false, current: null, accounts: [] });
	await text(dialog, "此版本暂不支持多账号管理，请使用官方登录方式。");
	assert.equal(await button(page, "用 RT 导入账号").count(), 0);
	assert.equal(await button(page, "用 Google 登录添加").count(), 0);
	await button(card, "登录").waitFor({ state: "attached" });
	assert.deepEqual(errors, []);
	assert.deepEqual(escapedRequests, []);

	const output = join(artifactDir("agy-rt-import-http-ui"), "result.json");
	await writeFile(output, JSON.stringify({ result: "pass", evidence, calls, writes, escapedRequests }, null, 2));
	console.log(`PASS agy-rt-import-http-ui（真实 vault/mountAgyRtImport + 410 + switch-google + 409 + 取消 + 历史 RT 只读）: ${output}`);
} finally {
	loginRelease.resolve();
	try { await browser?.close().catch(() => {}); } finally {
		try {
			await Promise.all(servers.map((server) => new Promise((resolve) => {
				server.close(resolve);
				server.closeAllConnections();
			})));
		} finally { cleanupTempRun(run); }
	}
}
