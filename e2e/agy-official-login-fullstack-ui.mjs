/**
 * Antigravity 官方 Google 登录与跨账号全链路端到端测试（真实 startTempServer + 假 agy 无头登录 + 浏览器）。
 * 复用 fixtures/temp-server.mjs 与 fixtures/managed-agy-binary.mjs，不使用真实账号、Terminal、外网、生产数据或付费模型。
 * 覆盖：官方登录状态、410 废止旧 RT 接口、历史 RT 只读展示、原聊天选模型与切号保留草稿/历史/档案隔离、
 * 设置与顶部上下文圆圈均统一展示官方只读双周期额度（并过滤 1970 占位时间）、支持当前账号行内改名，以及 390px 窄屏无横向溢出。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { makeManagedAgyPreload } from "./fixtures/managed-agy-binary.mjs";
import { stableShot } from "./fixtures/stable-shot.mjs";
import { browserEnv, cleanupTempRun, makeTempRun, startTempServer } from "./fixtures/temp-server.mjs";
import { openModelMenu } from "./model-menu-flow.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const OUT = artifactDir("agy-official-login-fullstack");
const run = makeTempRun("pia-agy-official-fullstack-");
const port = await new Promise((resolve, reject) => {
	const s = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
		const p = s.address().port;
		s.close((err) => (err ? reject(err) : resolve(p)));
	});
});
const base = `http://127.0.0.1:${port}`;
const scenarioFile = join(run.runDir, "scenario");
writeFileSync(scenarioFile, "text");
const fixture = makeManagedAgyPreload(root, join(run.runDir, "managed-agy"), scenarioFile);
const server = startTempServer({
	root,
	port,
	run,
	extra: {
		PIA_HOST: "127.0.0.1",
		PIA_HOST_CONTROL_DRY_RUN: "1",
		PIA_TEST_PRELOAD: fixture.preload,
	},
});

const wait = async (fn, ms = 30_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const val = await fn();
		if (val) return val;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`condition timed out\n${server.logs()}`);
};

const reqJson = async (path, method = "GET", body, extraHeaders = {}) => {
	const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...extraHeaders };
	const res = await fetch(base + path, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(8000),
	});
	const data = await res.json().catch(() => null);
	return { status: res.status, data };
};

const j = async (path, method = "GET", body) => {
	const r = await reqJson(path, method, body, method === "POST" ? { origin: base } : {});
	assert.ok(r.status >= 200 && r.status < 300, `${method} ${path} -> ${r.status}: ${JSON.stringify(r.data)}`);
	return r.data;
};

const readCaptures = () => {
	if (!existsSync(fixture.capture)) return [];
	return readFileSync(fixture.capture, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
};

const openAntigravitySettingsTab = async (page) => {
	const sidebar = page.getByTestId("channel-sidebar");
	await sidebar.waitFor({ state: "visible" });
	const nav = sidebar.getByTestId("cli-nav-antigravity");
	const fold = sidebar.getByTestId("more-cli-fold-toggle");
	await nav.or(fold).first().waitFor({ state: "visible" });
	if (!(await nav.isVisible())) {
		await fold.waitFor({ state: "visible" });
		await fold.click();
	}
	await nav.waitFor({ state: "visible" });
	await nav.click();
};

const noOverflow = async (page, label) => {
	const m = await page.evaluate(() => ({ vw: innerWidth, sw: document.documentElement.scrollWidth }));
	assert.ok(m.sw <= m.vw + 1, `${label} 横向溢出: ${JSON.stringify(m)}`);
};

const assertNoSensitiveLeak = (text, label) => {
	assert.doesNotMatch(text, /(?:ya29\.|1\/\/[0-9A-Za-z_-]{8,}|rt:|refreshToken|client_secret|access_token=|code=[A-Za-z0-9._-]{6,})/, `${label} 不得包含敏感凭据或授权参数`);
};

let browser;
try {
	await wait(async () => {
		if (server.child.exitCode !== null || server.child.signalCode !== null) {
			throw new Error(`临时服务提前退出 (${server.child.exitCode ?? server.child.signalCode})\n${server.logs()}`);
		}
		try {
			const res = await fetch(base + "/api/system", { signal: AbortSignal.timeout(1000) });
			return res.ok;
		} catch {
			return false;
		}
	});
	await j("/api/settings", "PUT", { onboarded: true, skillSuggestEnabled: false });
	const agent = await j("/api/agents", "POST", { name: "官方登录联调助理" });

	browser = await chromium.launch({
		executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		headless: true,
		env: browserEnv(run),
	});
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "zh-CN", serviceWorkers: "block" });
	await context.addInitScript(() => {
		for (const k of ["confirm", "alert", "prompt"]) {
			window[k] = () => {
				window.__nativeDialogs = (window.__nativeDialogs ?? 0) + 1;
				return k === "confirm" ? false : null;
			};
		}
	});
	await context.route("**/*", (route) => {
		const host = new URL(route.request().url()).hostname;
		return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort("blockedbyclient");
	});
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));

	// 1) 设置 › 模型与渠道：安装假 agy、未登录态与废止旧 RT 入口校验
	await page.goto(`${base}/?settings=models`);
	await openAntigravitySettingsTab(page);
	const card = page.getByTestId("antigravity-card");
	await card.waitFor();
	await page.getByTestId("antigravity-status").getByText("没装").waitFor();
	assert.equal(await card.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
	assert.equal(await card.getByLabel("刷新令牌（RT）").count(), 0);

	await card.getByRole("button", { name: "安装", exact: true }).click();
	await wait(async () => (await card.getAttribute("data-installed")) === "true");
	assert.equal(await card.getAttribute("data-logged-in"), "false");
	assert.match(await page.getByTestId("antigravity-status").innerText(), /已安装 v1\.0\.0.*未登录/s);

	// 2) 官方无头登录账号 1：CliAgentCard 登录 -> AgyAccountsSection 显示官方档案与官方只读双周期额度
	await card.getByRole("button", { name: "登录", exact: true }).click();
	await wait(async () => (await card.getAttribute("data-logged-in")) === "true");
	await wait(async () => (await card.getAttribute("data-registered")) === "true");
	assert.match(await page.getByTestId("antigravity-status").innerText(), /已登录/);
	assert.equal(await page.getByTestId("antigravity-hint").count(), 0);
	const section = page.getByTestId("agy-accounts-section");
	await section.waitFor();
	await section.getByTestId("agy-account-quota").first().waitFor();
	await wait(async () => /5 小时额度/.test(await section.innerText()));
	assert.match(await section.innerText(), /Gemini/);
	assert.match(await section.innerText(), /Claude & GPT/);
	assert.doesNotMatch(await section.innerText(), /1月1日/);
	assert.equal(await section.getByTestId("agy-quota-refresh-all").count(), 1);
	assert.equal(await section.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
	assert.equal(await section.getByLabel("刷新令牌（RT）").count(), 0);
	assert.equal(await page.getByRole("button", { name: "管理账号", exact: true }).count(), 0);

	const currentSubject = (s) => (typeof s?.current === "string" ? s.current : s?.current?.subject ?? null);

	const rtAfterFirst = await j("/api/agy-rt-import");
	assert.equal(rtAfterFirst.available, true);
	assert.equal(rtAfterFirst.accounts.length, 1);
	const acct1 = rtAfterFirst.accounts[0];
	assert.equal(acct1.source, "google");
	assert.equal(currentSubject(rtAfterFirst), acct1.subject);
	await section.getByText(`当前账号：${acct1.label}`, { exact: true }).waitFor();

	// 2b) 原地改名当前使用中的官方账号 1
	await section.getByTestId(`agy-account-rename-${acct1.subject}`).click();
	await section.getByTestId(`agy-account-rename-input-${acct1.subject}`).fill("主力一号");
	await section.getByTestId("agy-account-rename-save").click();
	await section.getByText("当前账号：主力一号", { exact: true }).waitFor();

	const agyCaps1 = readCaptures().filter((c) => c.args[0] === "acp" && !c.args.includes("--login"));
	assert.ok(agyCaps1.length >= 1, "账号 1 官方登录探测必须执行 acp");
	const home1 = agyCaps1[0].home;
	assert.match(home1, /\/agy-acp\/[0-9a-f]+\/home$/);

	// 3) 通过 AgyAccountsSection 无头添加账号 2（不抢占当前账号 1）
	await section.getByTestId("agy-google-login-add").click();
	const rtAfterSecond = await wait(async () => {
		const s = await j("/api/agy-rt-import");
		return s.accounts.length === 2 ? s : null;
	});
	assert.equal(currentSubject(rtAfterSecond), acct1.subject, "新增第二账号不得抢占当前账号");
	const acct2 = rtAfterSecond.accounts.find((a) => a.subject !== acct1.subject);
	assert.ok(acct2 && acct2.source === "google", "第二个账号必须为官方 Google 档案");
	await section.getByRole("listitem").filter({ hasText: acct2.label }).waitFor();
	const home2 = readCaptures().filter((c) => c.args[0] === "acp" && !c.args.includes("--login")).map((c) => c.home).find((h) => h !== home1);
	assert.ok(home2 && /\/agy-acp\/[0-9a-f]+\/home$/.test(home2), "账号 2 必须落在独立 /agy-acp/<hash>/home 目录");

	// 4) 核验服务端 HTTP 契约：旧 RT 写/切 410（无 origin 先 403）、两处额度端点返回官方只读双周期额度且过滤 1970 占位时间
	const badOrigin = await reqJson("/api/agy-rt-import", "POST", { refreshToken: "rt:bad" });
	assert.equal(badOrigin.status, 403);
	const retiredAdd = await reqJson("/api/agy-rt-import", "POST", { refreshToken: "rt:retired" }, { origin: base });
	assert.equal(retiredAdd.status, 410);
	assert.equal(retiredAdd.data?.error, "rt_import_deprecated");
	const retiredSwitch = await reqJson("/api/agy-rt-import/switch", "POST", { subject: "legacy" }, { origin: base });
	assert.equal(retiredSwitch.status, 410);
	assert.equal(retiredSwitch.data?.error, "rt_import_deprecated");

	const rtQuota = await j("/api/agy-rt-import/quota");
	assert.equal(rtQuota.quotas?.[acct1.subject]?.status, "ok");
	assert.equal(rtQuota.quotas?.[acct1.subject]?.groups?.find((g) => g.id === "claude-gpt")?.resetTime, null);
	const rtQuotaRefresh = await j("/api/agy-rt-import/quota/refresh", "POST", {});
	assert.equal(rtQuotaRefresh.quotas?.[acct1.subject]?.status, "ok");
	const ctxQuotaApi = await j("/api/quota?provider=antigravity&model=claude-sonnet-5-5");
	assert.equal(ctxQuotaApi.mode, "active");
	assert.equal(ctxQuotaApi.status, "ok");
	assert.ok(ctxQuotaApi.windows.length >= 4);
	assert.equal(ctxQuotaApi.windows.every((w) => !w.resetTime || Date.parse(w.resetTime) > 86_400_000), true);

	// 5) 历史 RT 只读验证（launch-memory 无加密库，仅对 GET 透传追加一条历史 RT 数据再立即 unroute）
	const legacyRoute = async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		const res = await route.fetch();
		const body = await res.json();
		body.accounts = [
			...(body.accounts ?? []),
			{ subject: "rt_legacy_readonly", email: "legacy-rt@fixture.test", state: "ready", source: "rt", enabled: false, legacy: true },
		];
		return route.fulfill({ status: res.status(), json: body });
	};
	await page.route("**/api/agy-rt-import", legacyRoute);
	await card.getByRole("button", { name: "重新检测", exact: true }).click();
	const rtRow = section.getByTestId("agy-rt-readonly-rt_legacy_readonly");
	await rtRow.getByText("旧 RT（只读）", { exact: true }).waitFor();
	assert.match(await rtRow.innerText(), /legacy-rt@fixture\.test/);
	assert.equal(await rtRow.getByRole("button", { name: "切换到此账号" }).count(), 0, "历史 RT 行不得出现切换按钮");
	await stableShot(page, section, join(OUT, "01-settings-accounts-and-legacy-rt.png"));
	await page.unroute("**/api/agy-rt-import", legacyRoute);

	// 6) 原聊天选 Antigravity 模型 + 顶部圆圈展示官方只读双周期额度 + 发首轮 + 保留草稿从设置切到账号 2 并续聊
	await wait(async () => (await j("/api/models")).some((m) => m.provider === "antigravity" && m.id === "claude-sonnet-5-5"));
	await page.goto(`${base}/?agent=${agent.id}`);
	const menu = await openModelMenu(page);
	await page.getByTestId("model-search").fill("Antigravity");
	await menu.locator('[data-testid=model-option][data-model="antigravity/claude-sonnet-5-5"]').first().click();
	await wait(async () => (await j("/api/agents")).find((a) => a.id === agent.id)?.model?.id === "claude-sonnet-5-5");
	await page.keyboard.press("Escape");

	const ring = page.getByTestId("context-ring");
	await ring.waitFor();
	await ring.click();
	const pop = page.getByTestId("context-pop");
	await pop.waitFor();
	const quotaSec = pop.locator('[data-testid="context-quota-section"]:not([data-status="loading"])');
	await quotaSec.waitFor();
	assert.equal(await quotaSec.getAttribute("data-status"), "ok");
	assert.match(await quotaSec.innerText(), /Claude & GPT/);
	assert.match(await quotaSec.innerText(), /5 小时额度/);
	assert.doesNotMatch(await quotaSec.innerText(), /1月1日/);
	assert.equal(await quotaSec.getByTestId("context-quota-refresh").count(), 1);
	await stableShot(page, pop, join(OUT, "02-chat-top-quota-active.png"));
	await ring.click();
	await pop.waitFor({ state: "hidden" });

	const composer = page.locator("main textarea:not(.pa-card textarea)");
	await composer.fill("第一轮消息：使用官方一号");
	await composer.press("Enter");
	await page.locator("main").locator("text=/你好，收到：[\\s\\S]*第一轮消息：使用官方一号/").last().waitFor({ timeout: 30_000 });
	await wait(async () => (await j("/api/agents")).find((a) => a.id === agent.id)?.status === "idle");

	const draftText = "草稿保留验证：切号后不能丢失这段未发内容";
	await composer.fill(draftText);

	const capturesBeforeSwitch = readCaptures().length;
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByTestId("settings-dialog").waitFor();
	await page.locator('[data-tab="models"]').click();
	await openAntigravitySettingsTab(page);
	await section.getByTestId("agy-account-quota").first().waitFor();
	await section.getByRole("listitem").filter({ hasText: acct2.label }).getByRole("button", { name: "切换到此账号", exact: true }).click();
	await section.getByText(`当前账号：${acct2.label}`, { exact: true }).waitFor();
	await wait(async () => currentSubject(await j("/api/agy-rt-import")) === acct2.subject);
	await page.getByTestId("settings-back").click();
	await page.getByTestId("settings-dialog").waitFor({ state: "hidden" });

	assert.ok(page.url().includes(`agent=${agent.id}`), "切号返回后必须仍在当前对话");
	await page.locator("main").locator("text=/你好，收到：[\\s\\S]*第一轮消息：使用官方一号/").last().waitFor();
	assert.equal(await composer.inputValue(), draftText, "切号返回后未发送草稿必须完整保留");

	// 重开顶部上下文圆圈：切号后刷新仍正常展示官方只读双周期额度且无 1970 占位时间
	await ring.click();
	await pop.waitFor();
	await quotaSec.waitFor();
	assert.equal(await quotaSec.getAttribute("data-status"), "ok");
	assert.match(await quotaSec.innerText(), /5 小时额度/);
	assert.doesNotMatch(await quotaSec.innerText(), /1月1日/);
	assert.equal(await quotaSec.getByTestId("context-quota-refresh").count(), 1);
	await ring.click();
	await pop.waitFor({ state: "hidden" });

	await composer.fill("第二轮消息：切到官方二号后继续对话");
	await composer.press("Enter");
	await page.locator("main").locator("text=/你好，收到：[\\s\\S]*第二轮消息：切到官方二号后继续对话/").last().waitFor({ timeout: 30_000 });
	await wait(async () => (await j("/api/agents")).find((a) => a.id === agent.id)?.status === "idle");

	const afterSwitchCaptures = readCaptures()
		.slice(capturesBeforeSwitch)
		.filter((c) => c.args[0] === "acp" || c.args[0] === "models");
	assert.ok(afterSwitchCaptures.some((c) => c.args[0] === "acp"), "切号后第 2 轮对话必须启动新账号的 acp 进程");
	assert.ok(afterSwitchCaptures.every((c) => c.home === home2), `切号后仅允许使用账号 2 的隔离目录 ${home2}: ${JSON.stringify(afterSwitchCaptures)}`);
	const allAcp = readCaptures().filter((c) => c.args[0] === "acp");
	assert.ok(allAcp.every((c) => !c.home.includes("/cli-agents/antigravity/home") && c.autoUpdate === "true"));

	// 7) 390px 窄屏（对话顶栏弹窗 + 设置账号区）零横向溢出 & 隐私与错误门禁
	await page.setViewportSize({ width: 390, height: 844 });
	await ring.click();
	await quotaSec.waitFor();
	await noOverflow(page, "390px 对话顶部额度弹窗");
	await ring.click();
	await page.goto(`${base}/?settings=models`);
	await openAntigravitySettingsTab(page);
	await section.getByText(`当前账号：${acct2.label}`, { exact: true }).waitFor();
	await noOverflow(page, "390px 设置模型与渠道");
	await stableShot(page, section, join(OUT, "03-mobile-390-settings.png"));

	assertNoSensitiveLeak(await page.locator("body").innerText(), "页面可见文本");
	assertNoSensitiveLeak(server.logs(), "服务端日志");
	assert.equal(await page.evaluate(() => window.__nativeDialogs ?? 0), 0, "不得调用原生弹窗");
	assert.deepEqual(errors, [], `不应有 pageerror: ${errors.join("; ")}`);
	console.log("PASS 全链路真实 HTTP + 官方档案假登录：登录/改名/多号隔离/历史 RT 只读/410 废止/原聊天切号留草稿/设置与顶部官方只读双周期额度");
} catch (err) {
	const mainText = await browser?.contexts?.()?.[0]?.pages?.()?.[0]?.locator("main")?.innerText?.().catch(() => "");
	const agyState = await reqJson("/api/models/antigravity").catch(() => null);
	const rtState = await reqJson("/api/agy-rt-import").catch(() => null);
	const agentsState = await reqJson("/api/agents").catch(() => null);
	console.error("FULLSTACK DIAGNOSTIC mainText:", mainText);
	console.error("FULLSTACK DIAGNOSTIC api/models/antigravity:", JSON.stringify(agyState));
	console.error("FULLSTACK DIAGNOSTIC api/agy-rt-import:", JSON.stringify(rtState));
	console.error("FULLSTACK DIAGNOSTIC api/agents:", JSON.stringify(agentsState));
	console.error("FULLSTACK DIAGNOSTIC server logs tail:", server.logs().slice(-3000));
	console.error("FULLSTACK DIAGNOSTIC captures:", JSON.stringify(readCaptures()));
	throw err;
} finally {
	await browser?.close().catch(() => {});
	await server?.stop();
	cleanupTempRun(run);
}
