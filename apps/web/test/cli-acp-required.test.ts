/**
 * CliAgentCard acp_required 联调回归测试（真实无头 Chromium + 静态契约）：
 * 1. 已安装、未登录且无法提供 ACP（reason: "acp_required"）：
 *    - 通用 error 与升级提示不再被 !loggedIn 隐藏，明确显示升级提示并走已有 check-update / update 入口；
 *    - 不显示「登录」/「重新登录」提示或按钮，点击更新过程与升级前绝不触发任何 /login 或 /google-login/start 请求；
 *    - 保留 AgyAccountsSection 现有账号状态分类（ready / invalid / 只读 rt）及固定代理账号隔离绑定（agy-account-proxy-*）与原模型配置入口；
 * 2. 升级完成后清除 reason，恢复「登录」入口；
 * 3. 缺 reason 字段时（旧接口回包），保持原有行为（!loggedIn 时隐藏登录报错、显示「登录」入口、无升级提示）。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { register } from "tsx/esm/api";

register();

const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");

test("静态契约：CliAgentCard 与 AgyAccountsSection 不超 600 行且识别 acp_required", () => {
	const cardSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	const accSrc = readFileSync(new URL("../src/components/AgyAccountsSection.tsx", import.meta.url), "utf8");
	assert.ok(cardSrc.split("\n").length <= 600, `CliAgentCard.tsx 行数超限: ${cardSrc.split("\n").length}`);
	assert.ok(accSrc.split("\n").length <= 600, `AgyAccountsSection.tsx 行数超限: ${accSrc.split("\n").length}`);
	assert.match(cardSrc, /info\?\.reason === "acp_required"/);
	assert.match(accSrc, /cliInfo\?\.reason === "acp_required"/);
});

test("真实无头 Chromium：已安装未登录但缺 ACP 时显示升级并走更新入口、不发起登录，缺字段保留原行为", async (t) => {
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
				system: { local: true, serverId: "srv-acp" } as any,
				settingsVersion: 1,
				egressVersion: 1,
			});

			createRoot(document.getElementById("app")!).render(
				React.createElement(CliAgentCard, { kind: "antigravity" }),
			);
		`,
		[
			"components/CliAgentCard.tsx",
			"components/AgyAccountRow.tsx",
			"components/AgyAccountsSection.tsx",
			"components/AgyQuotaPanel.tsx",
			"components/AgyEgressSection.tsx",
			"components/EgressChannelSection.tsx",
			"components/IsolatedBrowserCard.tsx",
			"components/ProviderQuotaSection.tsx",
			"components/ui.tsx",
		],
	);

	let cliMode: "acp_no_check" | "acp_update_ready" | "upgraded" | "legacy_missing_reason" = "acp_no_check";
	const reqLog: string[] = [];
	const boundProxyBySubject: Record<string, string> = { acct_ready: "px_1" };

	const cliPayload = () => {
		if (cliMode === "acp_no_check") {
			return {
				installed: true,
				platformSupported: true,
				loggedIn: false,
				registered: false,
				needsLogin: true, // 即使兼容字段误标 needsLogin，acp_required 也必须优先升级、不提示重登
				authMode: "official-cli",
				reason: "acp_required",
				reasonMessage: "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。",
				error: "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。",
				version: "1.4.9",
				updateAvailable: false,
				quota: { available: false, reason: "official-unsupported" },
			};
		}
		if (cliMode === "acp_update_ready") {
			return {
				installed: true,
				platformSupported: true,
				loggedIn: false,
				registered: false,
				authMode: "official-cli",
				reason: "acp_required",
				reasonMessage: "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。",
				error: "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。",
				version: "1.4.9",
				latestVersion: "1.5.4",
				updateAvailable: true,
				quota: { available: false, reason: "official-unsupported" },
			};
		}
		if (cliMode === "upgraded") {
			return {
				installed: true,
				platformSupported: true,
				loggedIn: false,
				registered: false,
				authMode: "official-cli",
				version: "1.5.4",
				updateAvailable: false,
				quota: { available: false, reason: "official-unsupported" },
			};
		}
		return {
			installed: true,
			platformSupported: true,
			loggedIn: false,
			registered: false,
			version: "1.5.4",
			error: "请先登录",
		};
	};

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const method = (req.method ?? "GET").toUpperCase();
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

		if (url.pathname === "/api/models/antigravity" || url.pathname === "/api/models/antigravity/recheck") {
			return sendJson(200, cliPayload());
		}
		if (url.pathname === "/api/models/antigravity/check-update" && method === "POST") {
			cliMode = "acp_update_ready";
			return sendJson(200, { ok: true });
		}
		if (url.pathname === "/api/models/antigravity/update" && method === "POST") {
			cliMode = "upgraded";
			return sendJson(200, { started: true });
		}
		if (url.pathname === "/api/egress" && method === "GET") {
			return sendJson(200, {
				available: true,
				proxies: [{ id: "px_1", name: "东京节点", protocol: "socks5", host: "203.0.113.8", port: 1080, hasPassword: false, enabled: true }],
				bindings: {
					claude: { enabled: false },
					antigravity: { enabled: true, proxyId: "px_1", accountProxyIds: boundProxyBySubject },
				},
				probes: {},
				activeProxyIds: ["px_1"],
			});
		}
		if (url.pathname === "/api/agy-rt-import" && method === "GET") {
			return sendJson(200, {
				available: true,
				current: "acct_ready",
				accounts: [
					{ subject: "acct_ready", email: "ready@example.com", state: "ready", source: "google" },
					{ subject: "acct_bad", email: "invalid@example.com", state: "invalid", source: "google" },
					{ subject: "acct_rt", email: "rt-old@example.com", state: "ready", source: "rt" },
				],
				googleLogin: null,
				addReason: null,
			});
		}
		sendJson(200, {});
	});

	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		await page.goto(`http://127.0.0.1:${port}/`);

		const card = page.getByTestId("antigravity-card");
		await card.waitFor();
		await page.getByTestId("antigravity-upgrade-notice").waitFor();

		// 1. acp_required：已安装但未登录时也必须显示升级提示、通用 error，不显示/不触发登录
		assert.equal(await page.getByTestId("antigravity-auth-badge").innerText(), "需升级");
		assert.match(await page.getByTestId("antigravity-upgrade-notice").innerText(), /升级/);
		assert.match(await page.getByTestId("antigravity-error").innerText(), /官方 agy 不支持 ACP：请升级官方 CLI/);
		assert.equal(await page.getByTestId("antigravity-login").count(), 0, "acp_required 时绝不能渲染登录/重登按钮");
		assert.equal(await page.getByTestId("antigravity-auth-panel").count(), 0, "无保存档案时不得显示登录/重登提示面板");
		assert.doesNotMatch(await card.innerText(), /需要重新登录|请点右上角「登录」|请点右上角「重新登录」/);

		// 2. 保留现有状态分类、账号隔离及原有控制区
		const accSec = page.getByTestId("agy-accounts-section");
		await accSec.waitFor();
		await accSec.getByText("ready@example.com", { exact: true }).waitFor();
		await accSec.getByTestId("agy-account-invalid-acct_bad").waitFor();
		await accSec.getByTestId("agy-rt-readonly-acct_rt").waitFor();
		await accSec.getByTestId("agy-account-proxy-acct_ready").waitFor();
		assert.equal(await accSec.getByTestId("agy-google-login-add").count(), 0, "acp_required 时不继续提供 Google 登录添加入口");

		// 3. 走已有更新入口（先检查更新 -> 更新到 v1.5.4 -> 升级完毕才放开登录），期间零登录请求
		await page.getByTestId("antigravity-check-update").click();
		const updateBtn = page.getByTestId("antigravity-update");
		await updateBtn.waitFor();
		assert.match(await updateBtn.innerText(), /更新到 v1\.5\.4/);
		assert.equal(await page.getByTestId("antigravity-login").count(), 0);

		await updateBtn.click();
		await page.getByTestId("antigravity-login").waitFor();
		assert.equal(await page.getByTestId("antigravity-upgrade-notice").count(), 0);
		assert.equal(await page.getByTestId("antigravity-auth-badge").innerText(), "未登录");

		assert.ok(reqLog.includes("POST /api/models/antigravity/check-update"), "应走已有 check-update 更新入口");
		assert.ok(reqLog.includes("POST /api/models/antigravity/update"), "应走已有 update 更新入口");
		assert.ok(!reqLog.includes("POST /api/models/antigravity/login"), "acp_required 处理链路不得触发官方登录请求");
		assert.ok(!reqLog.includes("POST /api/agy-rt-import/google-login/start"), "不得触发 Google 登录添加请求");

		// 4. 缺 reason 字段时保持现有行为：已安装未登录隐藏常规 error，显示登录入口且无升级提示
		cliMode = "legacy_missing_reason";
		await page.getByTestId("antigravity-recheck").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="antigravity-error"]') && !!document.querySelector('[data-testid="antigravity-auth-panel"]'));
		assert.equal(await page.getByTestId("antigravity-upgrade-notice").count(), 0);
		assert.equal(await page.getByTestId("antigravity-auth-badge").innerText(), "未登录");
		assert.equal(await page.getByTestId("antigravity-login").count(), 1);
		assert.match(await page.getByTestId("antigravity-auth-panel").innerText(), /尚未登录/);

		// 5. 390px 窄屏检查无溢出
		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
