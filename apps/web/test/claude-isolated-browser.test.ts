/**
 * Claude 专属隔离浏览器卡片真实浏览器端交互测试（适配统一固定代理池 /api/egress）：
 * - 验证空池前往「固定代理」跳转、选池节点启用与保存、改草稿变脏禁用提示、保存恢复可用；
 * - 验证点击打开加载态、409 中文告警、进入「专属窗口运行中」与关闭窗口；
 * - 验证行内二次确认清空隔离数据（window.confirm 调用次数为 0）、egress.changed 自动同步及 390px 深色无水平溢出。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness";

test("ClaudeEgressSection + ClaudeIsolatedBrowserCard 真实浏览器完整交互与无原生弹窗确认", async (t) => {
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
			import { ClaudeEgressSection } from "./components/ClaudeEgressSection.tsx";
			import { useStore } from "./store.ts";
			createRoot(document.getElementById("app")).render(React.createElement(ClaudeEgressSection, { disabled: false }));
			window.__emitEgressChanged = () => useStore.getState().handle({ type: "egress.changed" });
			window.__getSettingsTarget = () => useStore.getState().settings;
		`,
		[
			"components/ClaudeEgressSection.tsx",
			"components/ClaudeIsolatedBrowserCard.tsx",
			"components/IsolatedBrowserCard.tsx",
			"components/EgressBindingControls.tsx",
			"components/EgressChannelSection.tsx",
			"components/EgressPoolProbeSummary.tsx",
			"components/ui.tsx",
		],
	);

	const state = {
		proxies: [
			{
				id: "px_1",
				name: "Claude 专用日本节点",
				protocol: "socks5",
				host: "203.0.113.10",
				port: 1080,
				username: "u1",
				hasPassword: true,
				forceIpv4: true,
				lockedIp: null,
				lockedCountry: null,
				lockedRegion: null,
				lockedTimezone: null,
				createdAt: 1,
				updatedAt: 1,
				usedBy: [],
			},
		],
		emptyPool: false,
		claudeBinding: {
			enabled: false,
			proxyId: "px_1",
			lockExitIp: false,
			blockUnsupportedRegion: true,
			syncTimezoneLang: true,
			maxConcurrency: 2,
		},
		active: false,
		purpose: "idle" as "idle" | "login" | "manual",
		profileExists: true,
		targetUrl: undefined as string | undefined,
		openMode: "error" as "error" | "ok",
		getCount: 0,
		requests: [] as Array<{ method: string; url: string; body: string }>,
	};

	const makeBrowser = () => ({
		active: state.active,
		mode: state.active ? state.purpose : "idle",
		purpose: state.active ? state.purpose : "idle",
		browserName: "Chrome",
		chromeAvailable: true,
		manualAvailable: true,
		profileExists: state.profileExists,
		...(state.targetUrl ? { targetUrl: state.targetUrl } : {}),
		protections: {
			remoteDns: true,
			disableLocalDns: true,
			disableWebRtcNonProxiedUdp: true,
			disableQuic: true,
			blockGeolocation: true,
		},
	});

	const makeSnap = () => ({
		available: true,
		proxies: state.emptyPool ? [] : state.proxies,
		bindings: {
			claude: state.claudeBinding,
			antigravity: {
				enabled: false,
				proxyId: null,
				lockExitIp: false,
				blockUnsupportedRegion: true,
				syncTimezoneLang: true,
				maxConcurrency: null,
				accountProxyIds: {},
			},
		},
		probes: {},
		activeProxyIds: state.claudeBinding.enabled && state.claudeBinding.proxyId ? [state.claudeBinding.proxyId] : [],
		claudeBrowser: makeBrowser(),
		antigravityBrowser: { mode: "idle", purpose: "idle", manualAvailable: true, profileExists: false, protections: makeBrowser().protections },
	});

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const method = (req.method ?? "GET").toUpperCase();
		const chunks: Buffer[] = [];
		for await (const ch of req) chunks.push(ch as Buffer);
		const body = Buffer.concat(chunks).toString("utf8");

		if (url === "/" && method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><meta charset="utf-8"><style>${cssCode}</style></head><body class="bg-bg text-fg p-4"><main id="app" class="mx-auto max-w-2xl"></main><script type="module" src="/app.js"></script></body></html>`);
			return;
		}
		if (url === "/app.js" && method === "GET") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			res.end(jsCode);
			return;
		}
		const sendJson = (status: number, data: unknown) => {
			res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(data));
		};
		if (url === "/api/egress" && method === "GET") {
			state.getCount++;
			return sendJson(200, makeSnap());
		}
		if (url === "/api/egress/bindings/claude" && method === "PUT") {
			state.requests.push({ method, url, body });
			const patch = JSON.parse(body || "{}");
			state.claudeBinding = { ...state.claudeBinding, ...patch };
			if (!state.claudeBinding.enabled) {
				state.active = false;
				state.purpose = "idle";
				state.targetUrl = undefined;
			}
			return sendJson(200, { ok: true, binding: state.claudeBinding });
		}
		if (url.startsWith("/api/claude-egress/browser")) {
			state.requests.push({ method, url, body });
			if (url === "/api/claude-egress/browser/open" && method === "POST") {
				await new Promise((r) => setTimeout(r, 90));
				if (state.openMode === "error") {
					return sendJson(409, { error: "当前出口 IP 与锁定 IP 不符，已拦截启动" });
				}
				const parsed = JSON.parse(body || "{}");
				const urls: Record<string, string> = {
					claude: "https://claude.ai/",
					billing: "https://claude.ai/settings/billing",
					console: "https://console.anthropic.com/settings/billing",
				};
				state.active = true;
				state.purpose = "manual";
				state.profileExists = true;
				state.targetUrl = urls[parsed.target] ?? urls.claude;
				return sendJson(200, { ok: true, loginBrowser: makeBrowser() });
			}
			if (url === "/api/claude-egress/browser/close" && method === "POST") {
				state.active = false;
				state.purpose = "idle";
				state.targetUrl = undefined;
				return sendJson(200, { ok: true, loginBrowser: makeBrowser() });
			}
			if (url === "/api/claude-egress/browser/profile" && method === "DELETE") {
				state.active = false;
				state.purpose = "idle";
				state.targetUrl = undefined;
				state.profileExists = false;
				return sendJson(200, { ok: true, loginBrowser: makeBrowser() });
			}
		}
		res.writeHead(404).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

	const browser = await chromium.launch({ executablePath, headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 960, height: 900 }, colorScheme: "light" });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		await page.addInitScript(() => {
			(window as any).__nativeConfirmCalls = 0;
			window.confirm = () => {
				(window as any).__nativeConfirmCalls++;
				return false;
			};
		});

		await page.goto(baseUrl, { waitUntil: "networkidle" });

		// 1. 展开后未启用代理时按钮禁用并提示；管理固定代理按钮可跳转到 egress 设置页
		await page.getByTestId("claude-egress-toggle").click();
		await page.getByTestId("claude-egress-browser-open-claude").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-open-claude").isDisabled(), true);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /请先启用并保存上方 Claude 专属代理/);
		await page.getByTestId("claude-egress-manage-pool").click();
		assert.equal(await page.evaluate(() => (window as any).__getSettingsTarget()), "egress");

		// 2. 启用并保存后按钮恢复可用；修改绑定配置变脏后禁用并提示保存
		await page.getByTestId("claude-egress-enabled").click();
		await page.getByTestId("claude-egress-save").click();
		await page.waitForFunction(() => !(document.querySelector('[data-testid="claude-egress-browser-open-claude"]') as HTMLButtonElement | null)?.disabled);

		await page.getByTestId("claude-egress-sync-tz").click();
		assert.equal(await page.getByTestId("claude-egress-browser-open-billing").isDisabled(), true);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /代理配置有未保存改动，请先保存后再打开/);
		await page.getByTestId("claude-egress-save").click();
		await page.waitForFunction(() => !(document.querySelector('[data-testid="claude-egress-browser-open-billing"]') as HTMLButtonElement | null)?.disabled);

		// 3. 点击打开加载态与 409 中文告警
		await page.getByTestId("claude-egress-browser-open-claude").click();
		await page.getByTestId("claude-egress-browser-opening").waitFor();
		assert.match(await page.getByTestId("claude-egress-browser-opening").innerText(), /正在体检出口并启动…/);
		await page.getByTestId("claude-egress-browser-error").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-error").getAttribute("role"), "alert");
		assert.match(await page.getByTestId("claude-egress-browser-error").innerText(), /当前出口 IP 与锁定 IP 不符，已拦截启动/);

		// 4. 成功打开、展示目标 URL、关闭窗口
		state.openMode = "ok";
		await page.getByTestId("claude-egress-browser-open-billing").click();
		await page.getByTestId("claude-egress-browser-close").waitFor();
		const runningText = await page.getByTestId("claude-egress-login-browser").innerText();
		assert.match(runningText, /专属窗口运行中/);
		assert.match(runningText, /https:\/\/claude\.ai\/settings\/billing/);
		assert.equal(await page.getByTestId("claude-egress-browser-open-console").isDisabled(), true);

		await page.getByTestId("claude-egress-browser-close").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="claude-egress-browser-close"]'));
		assert.equal(await page.getByTestId("claude-egress-browser-open-console").isDisabled(), false);

		// 5. 行内二次确认清空隔离数据，window.confirm = 0
		await page.getByTestId("claude-egress-browser-clear-profile").click();
		await page.getByTestId("claude-egress-browser-clear-confirm-bar").waitFor();
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);
		await page.getByTestId("claude-egress-browser-clear-cancel").click();
		await page.getByTestId("claude-egress-browser-clear-profile").click();
		await page.getByTestId("claude-egress-browser-clear-confirm").click();
		await page.getByText("暂无缓存数据").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-clear-profile").isDisabled(), true);
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);
		const delReq = state.requests.find((r) => r.method === "DELETE" && r.url === "/api/claude-egress/browser/profile");
		assert.ok(delReq);
		assert.equal(delReq.body, "");

		// 6. store 接收 egress.changed 自动刷新同步
		const prevGets = state.getCount;
		state.active = true;
		state.purpose = "login";
		state.targetUrl = "https://claude.ai/oauth/authorize";
		await page.evaluate(() => (window as any).__emitEgressChanged());
		await page.getByTestId("claude-egress-browser-close").waitFor();
		assert.ok(state.getCount > prevGets);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /隔离登录中/);

		// 7. 390px 窄屏 + 深色模式无水平溢出
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		const overflow = await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth");
		assert.equal(overflow, false, "390px 窄屏下卡片不应发生水平溢出");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
