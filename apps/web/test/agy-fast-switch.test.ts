/**
 * Antigravity（反重力）快速切号无阻塞交互测试（基于已确认的 /api/agy-rt-import/switch-google { subject } 契约）：
 * - 验证 CliAgentCard.check 支持 { silent: true } 静默刷新、AgyAccountsSection.onChanged 走静默路径、
 *   antigravity 卡片监听 settingsVersion 变化静默同步且跳过首挂载；
 * - 真实无头 Chromium 验证：
 *   1. POST /switch-google { subject } 返回 { ok: true, refreshing: true } 后立即更新当前账号、不因后台 refresh()/onChanged() 二次锁死按钮；
 *   2. 展示克制非阻塞的「正在后台刷新模型与额度…」提示，并在 settingsVersion 递增（models.changed）、触发下一次操作、15s 兜底及卸载时消退并清理 timer；
 *   3. 旧 RT 账号（source: "rt"）仅只读历史展示，不提供切换按钮，绝不调用 POST /switch；
 *   4. switch-google 返回 400 / 409 时保留原账号、仅展示安全固定文案（不回显接口原文）、后台触发 refresh()；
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

const ACC_A = { subject: "acct_a", email: "a@fixture.test", state: "ready" as const, source: "google" as const };
const ACC_B = { subject: "acct_b", email: "b@fixture.test", state: "ready" as const, source: "google" as const };
const ACC_C = { subject: "acct_c", email: "c@fixture.test", state: "ready" as const, source: "google" as const };
const ACC_RT = { subject: "acct_rt_old", email: "rt-old@fixture.test", state: "ready" as const, source: "rt" as const };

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

test("真实无头 Chromium：快速切号零阻塞更新、后台刷新提示消退、400/409 安全文案与 390px 无溢出", async (t) => {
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
			"components/AgyAccountRow.tsx",
			"components/AgyAccountsSection.tsx",
			"components/AgyQuotaPanel.tsx",
			"components/AgyEgressSection.tsx",
			"components/EgressChannelSection.tsx",
			"components/ProviderQuotaSection.tsx",
			"components/ui.tsx",
		],
	);

	let current: string | null = ACC_A.subject;
	const accounts = [ACC_A, ACC_B, ACC_C, ACC_RT];
	let loggedIn = true;
	let registered = true;
	let switchMode: "ok_refreshing" | "ok_instant" | "err_400" | "err_409" = "ok_refreshing";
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
				authMode: "official-cli",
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
				current,
				accounts,
				googleLogin: null,
				addReason: null,
			};
			if (holdBackgroundReads) {
				heldStatusQueue.push(() => sendJson(200, snap));
				return;
			}
			return sendJson(200, snap);
		}
		if (url.pathname === "/api/agy-rt-import/quota" && method === "GET") {
			return maybeHold(() => sendJson(200, { activeKey: current ?? "__default__", quotas: {} }));
		}
		if ((url.pathname === "/api/agy-rt-import" || url.pathname === "/api/agy-rt-import/switch") && method === "POST") {
			return sendJson(410, { error: "rt_import_deprecated" });
		}
		if (url.pathname === "/api/agy-rt-import/switch-google" && method === "POST") {
			const respond = () => {
				if (switchMode === "err_400") {
					return sendJson(400, { error: "cli_unverified_sensitive_token_should_not_leak" });
				}
				if (switchMode === "err_409") {
					return sendJson(409, { error: "occupied_internal_stack_should_not_leak" });
				}
				const target = accounts.find((x) => x.subject === body?.subject && x.source !== "rt");
				if (!target) return sendJson(400, { error: "invalid_input" });
				current = target.subject;
				loggedIn = true;
				return sendJson(200, {
					ok: true,
					refreshing: switchMode === "ok_refreshing",
				});
			};
			if (holdSwitchResponse) {
				heldSwitchReleases.push(respond);
				return;
			}
			return respond();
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
		assert.equal(reqLog.filter((r) => r === "GET /api/models/antigravity").length, 1, "首次挂载只拉 1 次模型状态");

		// 历史 RT 行只读，不提供切换按钮
		assert.equal(await row(ACC_RT.email).getByRole("button", { name: "切换到此账号" }).count(), 0, "旧 RT 行不能提供切换按钮");
		assert.equal(await section.getByRole("button", { name: "用 RT 导入账号" }).count(), 0, "不再显示 RT 导入按钮");

		// 1. 切到 B：故意挂起所有后台校准请求，验证立刻更新 current、按钮零二次锁死、并显示轻量后台刷新提示
		holdBackgroundReads = true;
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();

		await section.getByText(`当前账号：${ACC_B.email}`, { exact: true }).waitFor();
		assert.equal(await section.getAttribute("aria-busy"), "false", "switch-google 返回后 aria-busy 应立即变为 false");
		assert.equal(await row(ACC_B.email).getByText("当前使用", { exact: true }).isVisible(), true);
		assert.equal(await row(ACC_B.email).getByRole("button", { name: "移除" }).isDisabled(), true);
		assert.equal(await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false, "后台刷新期间不应二次锁死其它账号切换按钮");
		assert.equal(await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).isDisabled(), false);
		assert.equal(await page.getByTestId("antigravity-recheck").isDisabled(), false, "CliAgentCard 静默刷新不应锁死卡片按钮");
		assert.equal(await section.getByTestId("agy-google-login-add").isDisabled(), false);

		const bgBanner = page.getByTestId("agy-bg-refreshing");
		await bgBanner.waitFor();
		assert.match(await bgBanner.innerText(), /正在后台刷新模型与额度…/);

		// 390px 浅色与深色模式无溢出
		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 浅色下不得水平溢出");
		await page.evaluate(() => { document.documentElement.classList.add("dark"); document.documentElement.dataset.mode = "dark"; });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 深色下不得水平溢出");
		await page.evaluate(() => { document.documentElement.classList.remove("dark"); document.documentElement.dataset.mode = "light"; });
		await page.setViewportSize({ width: 1280, height: 800 });

		for (let i = 0; i < 30 && (heldReleases.length < 2 || heldStatusQueue.length < 1); i++) await page.waitForTimeout(10);
		assert.ok(heldReleases.length >= 2 && heldStatusQueue.length >= 1, "后台 refresh / quota.reload / refreshEgress / silent check 应已并行发出");
		holdBackgroundReads = false;
		while (heldStatusQueue.length > 0) heldStatusQueue.shift()?.();
		releaseHeld();
		await page.waitForTimeout(40);

		// 2. 模拟 WS models.changed：提示消退、清理 15s timer、antigravity 卡片静默同步一次
		registered = false;
		const modelsBeforeWs = reqLog.filter((r) => r === "GET /api/models/antigravity").length;
		holdBackgroundReads = true;
		registered = true;
		const wsModelRes = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/models/antigravity" && r.request().method() === "GET");
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));
		assert.equal(await page.getByTestId("antigravity-recheck").isDisabled(), false);
		holdBackgroundReads = false;
		while (heldStatusQueue.length > 0) heldStatusQueue.shift()?.();
		releaseHeld();
		await wsModelRes;
		assert.equal(reqLog.filter((r) => r === "GET /api/models/antigravity").length, modelsBeforeWs + 1);
		assert.equal(await page.getByTestId("antigravity-card").getAttribute("data-registered"), "true");
		assert.equal((await page.evaluate(() => (window as any).__bg15sStats)).cleared, 1);

		// 2b. 连续快切竞态与乱序 WS 竞态
		holdBackgroundReads = true;
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		for (let i = 0; i < 20 && heldStatusQueue.length === 0; i++) await page.waitForTimeout(10);
		const staleGetOfA = heldStatusQueue.shift();
		assert.ok(staleGetOfA);
		holdBackgroundReads = false;
		releaseHeld();
		await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		staleGetOfA!();
		await page.waitForTimeout(40);
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		assert.equal(await section.getByRole("alert").count(), 0);

		holdSwitchResponse = true;
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await page.waitForTimeout(20);
		await page.evaluate(() => (window as any).__emitModelsChanged());
		holdSwitchResponse = false;
		while (heldSwitchReleases.length > 0) heldSwitchReleases.shift()?.();
		await section.getByText(`当前账号：${ACC_B.email}`, { exact: true }).waitFor();
		assert.equal(await bgBanner.count(), 0);

		// 3. 15s 兜底消退 + 新切号立即消退
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		await page.evaluate(() => (window as any).__flush15sTimers());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));

		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		switchMode = "ok_instant";
		await row(ACC_C.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_C.email}`, { exact: true }).waitFor();
		assert.equal(await bgBanner.count(), 0);

		// 4. 失败路径：400 与 409 均保留原账号，显示安全固定文案（不泄密），触发 refresh()
		const refreshAfterBackToA = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_A.email).getByRole("button", { name: "切换到此账号" }).click();
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfterBackToA;

		const getsBefore400 = reqLog.filter((r) => r === "GET /api/agy-rt-import").length;
		switchMode = "err_400";
		const refreshAfter400 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		const alert400 = section.getByTestId("agy-accounts-error");
		await alert400.waitFor();
		const alertText400 = await alert400.innerText();
		assert.equal(alertText400, "未能确认官方账号已切换，请核对当前账号。");
		assert.ok(!alertText400.includes("cli_unverified_sensitive_token_should_not_leak"));
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfter400;
		assert.ok(reqLog.filter((r) => r === "GET /api/agy-rt-import").length > getsBefore400);

		const getsBefore409 = reqLog.filter((r) => r === "GET /api/agy-rt-import").length;
		switchMode = "err_409";
		const refreshAfter409 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agy-rt-import" && r.request().method() === "GET");
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await alert400.waitFor();
		const alertText409 = await alert400.innerText();
		assert.equal(alertText409, "账号正在使用或刷新操作进行中，请稍后再试。");
		assert.ok(!alertText409.includes("occupied_internal_stack_should_not_leak"));
		await section.getByText(`当前账号：${ACC_A.email}`, { exact: true }).waitFor();
		await refreshAfter409;
		assert.ok(reqLog.filter((r) => r === "GET /api/agy-rt-import").length > getsBefore409);

		// 5. 卸载清理 15s timer + codex 隔离
		switchMode = "ok_refreshing";
		await row(ACC_B.email).getByRole("button", { name: "切换到此账号" }).click();
		await bgBanner.waitFor();
		const statsBeforeUnmount = await page.evaluate(() => ({ ...(window as any).__bg15sStats }));
		await page.evaluate(() => (window as any).__setCardMounted(false));
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-accounts-section"]'));
		assert.equal((await page.evaluate(() => (window as any).__bg15sStats)).cleared, statsBeforeUnmount.cleared + 1);

		const codexInitRes = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/models/codex" && r.request().method() === "GET");
		await page.evaluate(() => {
			(window as any).__setCardKind("codex");
			(window as any).__setCardMounted(true);
		});
		await codexInitRes;
		await page.waitForFunction(() => document.querySelector('[data-testid="codex-card"]')?.getAttribute("data-installed") === "true");
		const codexHitsBefore = reqLog.filter((r) => r === "GET /api/models/codex").length;
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForTimeout(50);
		assert.equal(reqLog.filter((r) => r === "GET /api/models/codex").length, codexHitsBefore);

		assert.ok(!reqLog.includes("POST /api/agy-rt-import/switch"), "不得再调用已废止的 POST /switch");
		assert.ok(!reqLog.includes("POST /api/agy-rt-import"), "不得再调用已废止的 POST /api/agy-rt-import");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
