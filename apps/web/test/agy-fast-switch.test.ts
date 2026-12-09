/**
 * Antigravity（反重力）快速切号无阻塞交互测试：
 * - 验证 CliAgentCard.check 支持 { silent: true } 静默刷新、AgyAccountsSection.onChanged 走静默路径、
 *   antigravity 卡片监听 settingsVersion 变化静默同步且跳过首挂载；
 * - 真实无头 Chromium 验证：
 *   1. switch 返回 { email, subject, refreshing: true } 后立即更新当前账号、不因后台 refresh()/onChanged() 二次锁死按钮；
 *   2. 展示克制非阻塞的「正在后台刷新模型与额度…」提示，并在 settingsVersion 递增（models.changed）、触发下一次操作、15s 兜底及卸载时消退并清理 timer；
 *   3. switch-google 返回 { ok: true, refreshing: true } 立即置 current = null 并展示后台刷新提示；
 *   4. switch 返回 400 / 409 时保留原账号、仅展示安全固定文案（不回显接口原文）、后台触发 refresh()；
 *   5. 390px 窄屏浅/深色模式下带提示时无水平溢出，保持原有 data-testid 与精确文案定位。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { register } from "tsx/esm/api";

register();

const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");

const ACC_A = { subject: "sub_a", email: "a@fixture.test", state: "ready" as const, source: "rt" as const };
const ACC_B = { subject: "sub_b", email: "b@fixture.test", state: "ready" as const, source: "google" as const };
const ACC_C = { subject: "sub_c", email: "c@fixture.test", state: "ready" as const, source: "rt" as const };
const ACC_LEGACY = { subject: "rt:legacy", email: "RT 账号 (legacy)", state: "ready" as const, source: "rt" as const };
const ACC_UPGRADED = { subject: "sub_upgraded", email: "upgraded@fixture.test", state: "ready" as const, source: "rt" as const };

test("静态契约：文件行数 <= 600、保留关键 data-testid、静默刷新与 settingsVersion 监听", () => {
	const agySrc = readFileSync(new URL("../src/components/AgyAccountsSection.tsx", import.meta.url), "utf8");
	const cardSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");

	const agyLines = agySrc.split("\n").length;
	const cardLines = cardSrc.split("\n").length;
	assert.ok(agyLines <= 600, `AgyAccountsSection.tsx 行数 ${agyLines} 超过 600 行限制`);
	assert.ok(cardLines <= 600, `CliAgentCard.tsx 行数 ${cardLines} 超过 600 行限制`);

	for (const id of ["agy-accounts-section", "agy-quota-refresh-all", "agy-quota-summary"]) {
		assert.ok(agySrc.includes(`"${id}"`), `应保留原有 data-testid="${id}"`);
	}
	assert.match(cardSrc, /opts\?:\s*\{\s*silent\?:\s*boolean\s*\}/);
	assert.match(cardSrc, /onChanged=\{\(\) => void check\(false,\s*\{\s*silent:\s*true\s*\}\)\}/);
	assert.match(cardSrc, /kind !== "antigravity"\s*\|\|\s*settingsVersion === initialSettingsVerRef\.current/);
});

test("真实无头 Chromium：快速切号零阻塞更新、后台刷新提示消退、切回 Google、400/409 安全文案与 390px 无溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) {
		t.skip("未检测到本地 Chrome 可执行文件");
		return;
	}

	const { jsCode, cssCode } = await buildFrontendTestBundle(
		`
			import * as React from "react";
			import { createRoot } from "react-dom/client";
			import { CliAgentCard } from "./components/CliAgentCard.tsx";
			import { useStore } from "./store.ts";

			useStore.setState({
				system: { local: true } as any,
				settingsVersion: 10,
				egressVersion: 1,
			});

			window.__emitModelsChanged = () => useStore.getState().handle({ type: "models.changed" });
			window.__getSettingsVersion = () => useStore.getState().settingsVersion;

			function Host() {
				const [mounted, setMounted] = React.useState(true);
				const [kind, setKind] = React.useState<"antigravity" | "codex">("antigravity");
				window.__setCardMounted = setMounted;
				window.__setCardKind = setKind;
				return mounted ? React.createElement(CliAgentCard, { key: kind, kind }) : null;
			}
			createRoot(document.getElementById("app")!).render(React.createElement(Host));
		`,
		[
			"components/CliAgentCard.tsx",
			"components/AgyAccountsSection.tsx",
			"components/AgyQuotaPanel.tsx",
			"components/AgyEgressSection.tsx",
			"components/EgressChannelSection.tsx",
			"components/ui.tsx",
		],
	);

	let current: { subject: string; email: string } | null = { subject: ACC_A.subject, email: ACC_A.email };
	let accounts = [ACC_A, ACC_B, ACC_C, ACC_LEGACY];
	let loggedIn = true;
	let registered = true;
	let switchMode: "ok_refreshing" | "ok_instant" | "err_400" | "err_409" = "ok_refreshing";
	let switchGoogleRefreshing = true;
	let holdBackgroundReads = false;
	let holdSwitchResponse = false;
	const heldReleases: Array<() => void> = [];
	const heldSwitchReleases: Array<() => void> = [];
	const heldStatusQueue: Array<() => void> = [];
	const reqLog: string[] = [];

	const releaseHeld = () => {
		while (heldReleases.length > 0) heldReleases.shift()?.();
	};

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const method = (req.method ?? "GET").toUpperCase();
		const chunks: Buffer[] = [];
		for await (const ch of req) chunks.push(ch as Buffer);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		const body = rawBody.trim() ? JSON.parse(rawBody) : null;
		reqLog.push(`${method} ${url.pathname}`);

		if (url.pathname === "/" && method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><meta charset="utf-8"><style>${cssCode}</style></head><body class="bg-bg text-fg p-4"><main id="app" class="mx-auto max-w-3xl"></main><script type="module" src="/app.js"></script></body></html>`);
			return;
		}
		if (url.pathname === "/app.js" && method === "GET") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			res.end(jsCode);
			return;
		}
		const sendJson = (status: number, data: unknown) => {
			res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(data));
		};
		const maybeHold = (fn: () => void) => {
			if (holdBackgroundReads) heldReleases.push(fn);
			else fn();
		};

		if (url.pathname === "/api/models/antigravity" && method === "GET") {
			return maybeHold(() => sendJson(200, {
				installed: true,
				platformSupported: true,
				loggedIn,
				registered,
				version: "1.2.3",
			}));
		}
		if (url.pathname === "/api/models/codex" && method === "GET") {
			return sendJson(200, { installed: true, platformSupported: true, loggedIn: false, registered: false });
		}
		if (url.pathname === "/api/codex-accounts" && method === "GET") {
			return sendJson(200, { available: false, accounts: [] });
		}
		if (url.pathname === "/api/egress" && method === "GET") {
			return maybeHold(() => sendJson(200, { available: false, proxies: [], bindings: { claude: { enabled: false }, antigravity: { enabled: false, accountProxyIds: {} } }, probes: {}, activeProxyIds: [] }));
		}
		if (url.pathname === "/api/agy-rt-import" && method === "GET") {
			const snap = {
				available: true,
				canAdd: true,
				canSwitch: true,
				canGoogleLogin: true,
				current,
				accounts,
			};
			if (holdBackgroundReads) {
				heldStatusQueue.push(() => sendJson(200, snap));
				return;
			}
			return sendJson(200, snap);
		}
		if (url.pathname === "/api/agy-rt-import/quota" && method === "GET") {
			return maybeHold(() => sendJson(200, { activeKey: current?.subject ?? "__default__", quotas: {} }));
		}
		if (url.pathname === "/api/agy-rt-import/switch" && method === "POST") {
			const respond = () => {
				if (switchMode === "err_400") {
					return sendJson(400, { error: "cli_unverified_sensitive_token_should_not_leak" });
				}
				if (switchMode === "err_409") {
					return sendJson(409, { error: "occupied_internal_stack_should_not_leak" });
				}
				if (body?.subject === ACC_LEGACY.subject) {
					accounts = accounts.map((x) => (x.subject === ACC_LEGACY.subject ? ACC_UPGRADED : x));
					current = { subject: ACC_UPGRADED.subject, email: ACC_UPGRADED.email };
					loggedIn = true;
					return sendJson(200, {
						email: ACC_UPGRADED.email,
						subject: ACC_UPGRADED.subject,
						refreshing: false,
					});
				}
				const target = accounts.find((x) => x.subject === body?.subject);
				if (!target) return sendJson(400, { error: "invalid_account" });
				current = { subject: target.subject, email: target.email };
				loggedIn = true;
				return sendJson(200, {
					email: target.email,
					subject: target.subject,
					refreshing: switchMode === "ok_refreshing",
				});
			};
			if (holdSwitchResponse) {
				heldSwitchReleases.push(respond);
				return;
			}
			return respond();
		}
		if (url.pathname === "/api/agy-rt-import/switch-google" && method === "POST") {
			current = null;
			loggedIn = true;
			return sendJson(200, { ok: true, refreshing: switchGoogleRefreshing });
		}
		sendJson(404, { error: "not_found" });
	});

	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));

		// 监控 15 秒兜底 timer，避免真实等待 15 秒，同时验证注册/清理/自动消退行为（以字符串注入避免 tsx 注入运行时 helper）
		await page.addInitScript(`(() => {
			const origSetTimeout = window.setTimeout.bind(window);
			const origClearTimeout = window.clearTimeout.bind(window);
			const tracked = new Map();
			window.__bg15sStats = { created: 0, cleared: 0, fired: 0 };
			window.setTimeout = (fn, delay, ...args) => {
				if (delay === 15000 && typeof fn === "function") {
					window.__bg15sStats.created++;
					let id = 0;
					id = origSetTimeout(() => {
						const rec = tracked.get(id);
						if (rec && !rec.cleared) {
							rec.cleared = true;
							window.__bg15sStats.fired++;
							fn(...args);
						}
					}, 60000);
					tracked.set(id, { fn: () => fn(...args), cleared: false });
					return id;
				}
				return origSetTimeout(fn, delay, ...args);
			};
			window.clearTimeout = (id) => {
				if (typeof id === "number" && tracked.has(id)) {
					const rec = tracked.get(id);
					if (rec && !rec.cleared) {
						rec.cleared = true;
						window.__bg15sStats.cleared++;
					}
				}
				return origClearTimeout(id);
			};
			window.__flush15sTimers = () => {
				for (const [id, rec] of tracked.entries()) {
					if (!rec.cleared) {
						rec.cleared = true;
						origClearTimeout(id);
						window.__bg15sStats.fired++;
						rec.fn();
					}
				}
			};
		})();`);

		await page.goto(`http://127.0.0.1:${port}/`);
		const section = page.getByTestId("agy-accounts-section");
		const row = (email: string) => section.getByRole("listitem").filter({ hasText: email });
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await page.waitForFunction(() => document.querySelector('[data-testid="antigravity-card"]')?.getAttribute("data-installed") === "true");
		const initialModelHits = reqLog.filter((r) => r === "GET /api/models/antigravity").length;
		assert.equal(initialModelHits, 1, "首次挂载只拉 1 次模型状态，不应因 initial settingsVersion 多余请求");

		// 1. 切到 B：故意挂起所有后台校准请求，验证立刻更新 current、按钮零二次锁死、并显示轻量后台刷新提示
		holdBackgroundReads = true;
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();

		await section.getByText(`当前账号：${ACC_B.email}`, { exact: true }).waitFor();
		assert.equal(await section.getAttribute("aria-busy"), "false", "switch 返回后 aria-busy 应立即变为 false");
		assert.equal(await row(ACC_B.email).getByText("当前使用", { exact: true }).isVisible(), true);
		assert.equal(await row(ACC_B.email).getByRole("button", { name: "移除" }).isDisabled(), true);
		assert.equal(await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false, "后台刷新期间不应二次锁死其它账号切换按钮");
		assert.equal(await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false);
		assert.equal(await page.getByTestId("antigravity-recheck").isDisabled(), false, "CliAgentCard 静默刷新不应锁死卡片按钮");
		assert.equal(await section.getByRole("button", { name: "切回原 Google 登录" }).isDisabled(), false);
		assert.equal(await section.getByRole("button", { name: "用 RT 导入账号" }).isDisabled(), false);

		const bgBanner = page.getByTestId("agy-bg-refreshing");
		await bgBanner.waitFor();
		assert.match(await bgBanner.innerText(), /正在后台刷新模型与额度…/);

		// 验证 390px 浅色与深色模式展示后台刷新提示时均不溢出
		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 浅色下不得水平溢出");
		await page.evaluate(() => { document.documentElement.classList.add("dark"); document.documentElement.dataset.mode = "dark"; });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 深色下不得水平溢出");
		await page.evaluate(() => { document.documentElement.classList.remove("dark"); document.documentElement.dataset.mode = "light"; });
		await page.setViewportSize({ width: 1280, height: 800 });

		// 验证后台异步请求确实都非阻塞发出了
		for (let i = 0; i < 30 && (heldReleases.length < 2 || heldStatusQueue.length < 1); i++) await page.waitForTimeout(10);
		assert.ok(heldReleases.length >= 2 && heldStatusQueue.length >= 1, "后台 refresh / quota.reload / refreshEgress / silent check 应已并行发出");
		holdBackgroundReads = false;
		while (heldStatusQueue.length > 0) heldStatusQueue.shift()?.();
		releaseHeld();
		await page.waitForTimeout(40);

		// 2. 模拟 WS models.changed（递增 settingsVersion）：提示自动消退、15s timer 被清理、CliAgentCard 静默再同步一次（含 registered 更新）且不置 busy
		registered = false;
		const modelsBeforeWs = reqLog.filter((r) => r === "GET /api/models/antigravity").length;
		holdBackgroundReads = true;
		registered = true;
		const wsModelRes = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/models/antigravity" && r.request().method() === "GET");
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));
		assert.equal(await page.getByTestId("antigravity-recheck").isDisabled(), false, "settingsVersion 触发的静默同步不应置灰卡片");
		holdBackgroundReads = false;
		while (heldStatusQueue.length > 0) heldStatusQueue.shift()?.();
		releaseHeld();
		await wsModelRes;
		const modelsAfterWs = reqLog.filter((r) => r === "GET /api/models/antigravity").length;
		assert.equal(modelsAfterWs, modelsBeforeWs + 1, "settingsVersion 递增后 antigravity 卡片应静默同步一次");
		assert.equal(await page.getByTestId("antigravity-card").getAttribute("data-registered"), "true");
		assert.equal((await page.evaluate(() => (window as any).__bg15sStats)).cleared, 1, "settingsVersion 消退时应清理 15s timer");

		// 2b. 连续快切竞态与乱序 WS 竞态：
		// (i) 切到 A 并挂起其后台 GET /api/agy-rt-import（带旧状态 A），不等它返回立刻切到 C，再后放行旧 GET -> C 必须保留、无错
		holdBackgroundReads = true;
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		for (let i = 0; i < 20 && heldStatusQueue.length === 0; i++) await page.waitForTimeout(10);
		const staleGetOfA = heldStatusQueue.shift();
		assert.ok(staleGetOfA, "应捕获 A 的挂起后台 status 刷新");
		holdBackgroundReads = false;
		releaseHeld();
		await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		staleGetOfA!();
		await page.waitForTimeout(40);
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		assert.equal(await section.getByRole("alert").count(), 0, "旧后台刷新迟到返回时不得覆盖新账号或误报错误");

		// (ii) POST /switch 途中提前收到 models.changed -> 收到 refreshing: true 响应后不再过时弹出后台刷新提示
		holdSwitchResponse = true;
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await page.waitForTimeout(20);
		await page.evaluate(() => (window as any).__emitModelsChanged());
		holdSwitchResponse = false;
		while (heldSwitchReleases.length > 0) heldSwitchReleases.shift()?.();
		await section.getByText(`当前账号：${ACC_B.email}`, { exact: true }).waitFor();
		assert.equal(await bgBanner.count(), 0, "models.changed 早于切号响应到达时不应再弹出过时的后台刷新提示");

		// 3. 15 秒兜底自动消退 + 触发下一次操作时消退
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		await page.evaluate(() => (window as any).__flush15sTimers());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));

		// 再切回 B（refreshing: true），然后立刻在后台刷新提示显示中点切换到 C（refreshing: false）-> 提示立即消退且清理旧 timer
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		switchMode = "ok_instant";
		await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		assert.equal(await bgBanner.count(), 0, "触发下一次操作且未开启 refreshing 时提示应立即消退");

		// 4. switch-google 立即置 current = null 并展示后台刷新提示，随 models.changed 消退
		holdBackgroundReads = true;
		switchGoogleRefreshing = true;
		await section.getByRole("button", { name: "切回原 Google 登录" }).click();
		await section.getByText("当前账号：Google 账号登录", { exact: true }).waitFor();
		assert.equal(await section.getByRole("button", { name: "切回原 Google 登录" }).count(), 0);
		assert.equal(await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false);
		assert.equal(await page.getByTestId("antigravity-recheck").isDisabled(), false);
		await bgBanner.waitFor();
		holdBackgroundReads = false;
		releaseHeld();
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));

		// 4b. rt:legacy 占位标识切号时服务端校验后升级为真实 subject 与邮箱：后台 refresh 返回新 subject 时不误报错误
		switchMode = "ok_instant";
		const refreshAfterLegacy = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_LEGACY.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_UPGRADED.email}`, { exact: true }).waitFor();
		await refreshAfterLegacy;
		await row(ACC_UPGRADED.email).getByText("当前使用", { exact: true }).waitFor();
		assert.equal(await section.getByRole("alert").count(), 0, "rt:legacy 升级为真实 subject 后 refresh() 不得误报切换失败");
		assert.equal(await row(ACC_UPGRADED.email).getByRole("button", { name: "移除" }).isDisabled(), true);

		// 5. 失败路径：400 与 409 均保留原账号（当前为 Google 登录），显示固定安全错误文案（不泄密），且触发 refresh()
		const refreshAfterBackToA = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfterBackToA;

		const getsBefore400 = reqLog.filter((r) => r === "GET /api/agy-rt-import").length;
		switchMode = "err_400";
		const refreshAfter400 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		const alert400 = section.getByRole("alert");
		await alert400.waitFor();
		const alertText400 = await alert400.innerText();
		assert.equal(alertText400, "未能确认账号已切换，请核对当前账号。");
		assert.ok(!alertText400.includes("cli_unverified_sensitive_token_should_not_leak"), "不得回显服务端原始错误");
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfter400;
		assert.ok(reqLog.filter((r) => r === "GET /api/agy-rt-import").length > getsBefore400, "400 失败后应触发 refresh()");
		assert.equal(await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false);

		const getsBefore409 = reqLog.filter((r) => r === "GET /api/agy-rt-import").length;
		switchMode = "err_409";
		const refreshAfter409 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await alert400.waitFor();
		const alertText409 = await alert400.innerText();
		assert.equal(alertText409, "账号正在使用或处理，请稍后再试。");
		assert.ok(!alertText409.includes("occupied_internal_stack_should_not_leak"), "不得回显 409 原始错误");
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfter409;
		assert.ok(reqLog.filter((r) => r === "GET /api/agy-rt-import").length > getsBefore409, "409 失败后应触发 refresh()");

		// 6. 卸载清理 15s timer 验证
		switchMode = "ok_refreshing";
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		const statsBeforeUnmount = await page.evaluate(() => ({ ...(window as any).__bg15sStats }));
		await page.evaluate(() => (window as any).__setCardMounted(false));
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-accounts-section"]'));
		const statsAfterUnmount = await page.evaluate(() => ({ ...(window as any).__bg15sStats }));
		assert.equal(statsAfterUnmount.cleared, statsBeforeUnmount.cleared + 1, "卸载时必须清理未到期的 15s 兜底 timer");

		// 7. 验证非 antigravity 卡片（codex）不因 settingsVersion 变化多余刷新
		const codexInitRes = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/models/codex" && r.request().method() === "GET");
		await page.evaluate(() => {
			(window as any).__setCardKind("codex");
			(window as any).__setCardMounted(true);
		});
		await codexInitRes;
		await page.waitForFunction(() => document.querySelector('[data-testid="codex-card"]')?.getAttribute("data-installed") === "true");
		const codexHitsBefore = reqLog.filter((r) => r === "GET /api/models/codex").length;
		assert.equal(codexHitsBefore, 1, "codex 初次挂载检测应已落地");
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForTimeout(50);
		const codexHitsAfter = reqLog.filter((r) => r === "GET /api/models/codex").length;
		assert.equal(codexHitsAfter, codexHitsBefore, "codex 卡片不应响应 settingsVersion 触发冗余检测");

		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
