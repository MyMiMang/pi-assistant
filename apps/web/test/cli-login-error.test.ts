/**
 * CliAgentCard 错误可见性与安装文案去重回归测试（真实无头 Chromium + 纯函数断言）：
 * 1. Codex 在 installed=true && loggedIn=false 时点登录失败返回「官方登录命令未完成（退出码 1）」，codex-error 不得被吞掉；
 * 2. installed=false 返回已带版本号/动作主语的安装错误（v0.177.1 安装不完整 / 运行 codex 失败）时，不再重复拼「安装失败：」，且显示「安装」而非「登录」按钮；
 * 3. 纯「请先登录 / not logged in」等未登录检测提示仍保持隐藏，真实动作/安装/网络故障绝不隐藏。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness.ts";

test("真实无头 Chromium：Codex 已装未登录失败展示错误、未装详情不重复拼接前缀且隐藏纯未登录提示", async (t) => {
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
			import { CliAgentCard, formatCliErrorText, shouldShowCliError } from "./components/CliAgentCard.tsx";
			import { useStore } from "./store.ts";

			(window as any).__cliErrHelpers = { shouldShowCliError, formatCliErrorText };
			useStore.setState({
				system: { local: true, serverId: "srv-codex-err" } as any,
				settingsVersion: 1,
			});
			createRoot(document.getElementById("app")!).render(
				React.createElement(CliAgentCard, { kind: "codex" }),
			);
		`,
		["components/CliAgentCard.tsx", "components/CodexAccountsSection.tsx", "components/ProviderQuotaSection.tsx", "components/ui.tsx"],
	);

	let mode: "initial" | "login_failed" | "incomplete_install" | "short_install_err" = "initial";
	const reqLog: string[] = [];
	const codexPayload = () => {
		if (mode === "initial") {
			return { installed: true, platformSupported: true, loggedIn: false, registered: false, version: "0.177.1" };
		}
		if (mode === "login_failed") {
			return {
				installed: true, platformSupported: true, loggedIn: false, registered: false, version: "0.177.1",
				error: "官方登录命令未完成（退出码 1）",
			};
		}
		if (mode === "incomplete_install") {
			return {
				installed: false, platformSupported: true, loggedIn: false, registered: false,
				error: "v0.177.1 安装不完整（缺少当前平台组件：@openai/codex-darwin-arm64），请点击「安装」重新安装",
			};
		}
		return { installed: false, platformSupported: true, loggedIn: false, registered: false, error: "下载超时" };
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
		const sendJson = (data: unknown) => {
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(data));
		};
		if (url.pathname === "/api/models/codex" || url.pathname === "/api/models/codex/recheck") return sendJson(codexPayload());
		if (url.pathname === "/api/models/codex/login" && method === "POST") {
			mode = "login_failed";
			return sendJson({ started: true });
		}
		if (url.pathname === "/api/codex-accounts") {
			return sendJson({ available: true, activeId: null, autoFailoverOnRateLimit: false, cliInstalled: true, cliLoggedIn: false, accounts: [], oauthStatus: null });
		}
		sendJson({});
	});

	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		page.on("console", (m) => { if (m.type() === "error") pageErrors.push(m.text()); });
		await page.goto(`http://127.0.0.1:${port}/`);

		const card = page.getByTestId("codex-card");
		await card.waitFor();
		await page.getByTestId("codex-login").waitFor();
		assert.equal(await page.getByTestId("codex-error").count(), 0);

		// 纯函数边界验证
		const fnCheck = await page.evaluate(() => {
			const { shouldShowCliError, formatCliErrorText } = (window as any).__cliErrHelpers;
			const base = { installed: true, loggedIn: false, loginUnverified: false };
			const hidden = [
				"请先登录", "尚未登录", "需要登录", "旧版登录已停用", "not logged in", "NOT SIGNED IN", "authentication required", "login required",
				"尚未登录，请先到设置里登录",
				"旧版登录已停用，请到 设置 › 模型与渠道 › Antigravity 里点「登录」完成官方 Google 授权",
				"Error: authentication required. Please run agy login",
				"Not logged in. Run agy auth login",
			];
			const shown = [
				"官方登录命令未完成（退出码 1）", "安装不完整：缺包", "运行 codex 失败：ENOENT", "检测登录状态失败：超时", "proxy timeout",
				"请先登录：官方登录命令未完成（退出码 1）", "Error: authentication required (proxy timeout)", "exit code 1",
			];
			return {
				hiddenOk: hidden.every((error) => shouldShowCliError({ ...base, error }, false) === false),
				shownOk: shown.every((error) => shouldShowCliError({ ...base, error }, false) === true),
				uninstalledV: formatCliErrorText({ installed: false, error: "v0.177.1 安装不完整" }, false),
				uninstalledRun: formatCliErrorText({ installed: false, error: "运行 codex 失败：ENOENT" }, false),
				uninstalledShort: formatCliErrorText({ installed: false, error: "下载超时" }, false),
			};
		});
		assert.equal(fnCheck.hiddenOk, true, "纯未登录提示应继续隐藏");
		assert.equal(fnCheck.shownOk, true, "真实动作/运行/代理/未知报错不得被吞掉");
		assert.equal(fnCheck.uninstalledV, "v0.177.1 安装不完整");
		assert.equal(fnCheck.uninstalledRun, "运行 codex 失败：ENOENT");
		assert.equal(fnCheck.uninstalledShort, "安装失败：下载超时");

		// 1. 点击登录失败返回「官方登录命令未完成（退出码 1）」，codex-error 必须可见
		await page.getByTestId("codex-login").click();
		const errBox = page.getByTestId("codex-error");
		await errBox.waitFor();
		assert.equal(await errBox.innerText(), "官方登录命令未完成（退出码 1）");
		assert.ok(reqLog.includes("POST /api/models/codex/login"));

		// 2. installed=false 且报「v0.177.1 安装不完整...」，不重复拼接「安装失败：」且渲染「安装」而非「登录」
		mode = "incomplete_install";
		await page.getByTestId("codex-recheck").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="codex-error"]')?.textContent?.includes("v0.177.1"));
		const incompleteText = await errBox.innerText();
		assert.equal(incompleteText, "v0.177.1 安装不完整（缺少当前平台组件：@openai/codex-darwin-arm64），请点击「安装」重新安装");
		assert.equal(incompleteText.startsWith("安装失败："), false, "不得出现重复的「安装失败：」前缀");
		assert.equal(await page.getByTestId("codex-actions").getByRole("button", { name: "安装" }).count(), 1);
		assert.equal(await page.getByTestId("codex-login").count(), 0);

		// 3. 普通短安装错误保留「安装失败：」前缀
		mode = "short_install_err";
		await page.getByTestId("codex-recheck").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="codex-error"]')?.textContent === "安装失败：下载超时");

		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
