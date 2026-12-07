/**
 * Claude 专属隔离浏览器卡片真实浏览器端交互测试：
 * - 经临时本地 HTTP 服务挂载真实 ClaudeEgressSection（真实 localStorage、真实 fetch 请求）；
 * - 覆盖代理未启用/草稿脏态禁用提示、保存恢复可用、点击打开加载态与失败告警；
 * - 覆盖启动成功进入「专属窗口运行中」、展示目标 URL、关闭窗口回到就绪；
 * - 覆盖「清空隔离数据」行内二次确认交互（绝不调用原生 window.confirm）、取消与确认清空；
 * - 覆盖 store 接收 claude-egress.changed 自动刷新快照同步及 390px 窄屏/深色模式无溢出。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compile } from "@tailwindcss/node";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(WEB_DIR, "src");

function findBrowser(pwPath: string): string | null {
	for (const p of [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", pwPath]) {
		if (p && existsSync(p)) return p;
	}
	return null;
}

test("ClaudeEgressSection + ClaudeIsolatedBrowserCard 真实浏览器完整交互与无原生弹窗确认", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findBrowser(chromium.executablePath());
	if (!executablePath) {
		t.skip("未检测到本地 Chrome 可执行文件");
		return;
	}

	const esbuild = await import("esbuild");
	const bundle = await esbuild.build({
		stdin: {
			contents: `
				import * as React from "react";
				import { createRoot } from "react-dom/client";
				import { ClaudeEgressSection } from "./components/ClaudeEgressSection.tsx";
				import { useStore } from "./store.ts";
				createRoot(document.getElementById("app")).render(React.createElement(ClaudeEgressSection, { disabled: false }));
				window.__emitEgressChanged = () => useStore.getState().handle({ type: "claude-egress.changed" });
			`,
			resolveDir: SRC_DIR,
			loader: "tsx",
		},
		bundle: true,
		write: false,
		format: "esm",
		platform: "browser",
		jsx: "automatic",
		define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
	});
	const jsCode = bundle.outputFiles[0].text;
	const stylesRaw = readFileSync(join(SRC_DIR, "styles.css"), "utf8");
	const compiled = await compile(stylesRaw, { base: SRC_DIR, onDependency() {} });
	const classes = new Set<string>();
	for (const file of ["components/ClaudeEgressSection.tsx", "components/ClaudeIsolatedBrowserCard.tsx", "components/ClaudeEgressProbeCard.tsx", "components/ui.tsx"]) {
		const txt = readFileSync(join(SRC_DIR, file), "utf8");
		for (const m of txt.matchAll(/[a-zA-Z0-9_:[\]./-]+/g)) classes.add(m[0]);
	}
	const cssCode = compiled.build([...classes, "dark"]);

	const state = {
		enabled: false,
		username: "u1",
		active: false,
		purpose: "idle" as "idle" | "login" | "manual",
		profileExists: true,
		targetUrl: undefined as string | undefined,
		openMode: "error" as "error" | "ok",
		getCount: 0,
		requests: [] as Array<{ method: string; url: string; body: string }>,
	};

	const makeSnap = () => ({
		available: true,
		config: {
			enabled: state.enabled,
			protocol: "socks5",
			host: "127.0.0.1",
			port: 1080,
			username: state.username,
			hasPassword: true,
			forceIpv4: true,
			lockExitIp: false,
			lockedIp: null,
			lockedCountry: null,
			lockedRegion: null,
			lockedTimezone: null,
			blockUnsupportedRegion: true,
			syncTimezoneLang: true,
			maxConcurrency: 2,
		},
		lastProbe: null,
		history: [],
		bridgeActive: state.enabled,
		loginBrowser: {
			active: state.active,
			mode: state.active ? "isolated_chrome" : "idle",
			purpose: state.active ? state.purpose : "idle",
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
		},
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
		if (url.startsWith("/api/claude-egress")) {
			state.requests.push({ method, url, body });
			const sendJson = (status: number, data: unknown) => {
				res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify(data));
			};
			if (url === "/api/claude-egress" && method === "GET") {
				state.getCount++;
				return sendJson(200, makeSnap());
			}
			if (url === "/api/claude-egress" && method === "PUT") {
				const patch = JSON.parse(body || "{}");
				state.enabled = Boolean(patch.enabled);
				if (typeof patch.username === "string") state.username = patch.username;
				if (!state.enabled) {
					state.active = false;
					state.purpose = "idle";
					state.targetUrl = undefined;
				}
				return sendJson(200, { ok: true, config: makeSnap().config });
			}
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
				return sendJson(200, { ok: true, loginBrowser: makeSnap().loginBrowser });
			}
			if (url === "/api/claude-egress/browser/close" && method === "POST") {
				state.active = false;
				state.purpose = "idle";
				state.targetUrl = undefined;
				return sendJson(200, { ok: true, loginBrowser: makeSnap().loginBrowser });
			}
			if (url === "/api/claude-egress/browser/profile" && method === "DELETE") {
				state.active = false;
				state.purpose = "idle";
				state.targetUrl = undefined;
				state.profileExists = false;
				return sendJson(200, { ok: true, loginBrowser: makeSnap().loginBrowser });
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

		// 1. 未启用代理时，展开后按钮禁用并展示明确提示
		await page.getByTestId("claude-egress-toggle").click();
		await page.getByTestId("claude-egress-browser-open-claude").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-open-claude").isDisabled(), true);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /请先启用并保存上方 Claude 专属代理/);

		// 2. 启用保存恢复可用；改草稿变脏禁用并提示先保存
		await page.getByTestId("claude-egress-enabled").click();
		await page.getByTestId("claude-egress-save").click();
		await page.waitForFunction(() => !(document.querySelector('[data-testid="claude-egress-browser-open-claude"]') as HTMLButtonElement | null)?.disabled);

		await page.getByTestId("claude-egress-username").fill("u2");
		assert.equal(await page.getByTestId("claude-egress-browser-open-billing").isDisabled(), true);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /代理配置有未保存改动，请先保存后再打开/);
		await page.getByTestId("claude-egress-save").click();
		await page.waitForFunction(() => !(document.querySelector('[data-testid="claude-egress-browser-open-billing"]') as HTMLButtonElement | null)?.disabled);

		// 3. 点击打开显示加载态，失败透传后端中文 error 到 role="alert"
		await page.getByTestId("claude-egress-browser-open-claude").click();
		await page.getByTestId("claude-egress-browser-opening").waitFor();
		assert.match(await page.getByTestId("claude-egress-browser-opening").innerText(), /正在体检出口并启动…/);
		await page.getByTestId("claude-egress-browser-error").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-error").getAttribute("role"), "alert");
		assert.match(await page.getByTestId("claude-egress-browser-error").innerText(), /当前出口 IP 与锁定 IP 不符，已拦截启动/);

		// 4. 成功打开账单与充值：进入专属窗口运行中并展示目标 URL 与关闭按钮
		state.openMode = "ok";
		await page.getByTestId("claude-egress-browser-open-billing").click();
		await page.getByTestId("claude-egress-browser-close").waitFor();
		const runningText = await page.getByTestId("claude-egress-login-browser").innerText();
		assert.match(runningText, /专属窗口运行中/);
		assert.match(runningText, /https:\/\/claude\.ai\/settings\/billing/);
		assert.equal(await page.getByTestId("claude-egress-browser-open-console").isDisabled(), true);

		// 5. 关闭专属窗口回到就绪
		await page.getByTestId("claude-egress-browser-close").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="claude-egress-browser-close"]'));
		assert.equal(await page.getByTestId("claude-egress-browser-open-console").isDisabled(), false);

		// 6. 清空隔离数据：行内二次确认，绝不调用原生 window.confirm；先取消再确认清空
		await page.getByTestId("claude-egress-browser-clear-profile").click();
		await page.getByTestId("claude-egress-browser-clear-confirm-bar").waitFor();
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);
		assert.match(await page.getByTestId("claude-egress-browser-clear-confirm-bar").innerText(), /将关闭专属窗口并清空独立目录中的 Cookie 和登录状态（不影响你日常浏览器），确认清空？/);

		await page.getByTestId("claude-egress-browser-clear-cancel").click();
		await page.getByTestId("claude-egress-browser-clear-profile").click();
		await page.getByTestId("claude-egress-browser-clear-confirm").click();
		await page.getByText("暂无缓存数据").waitFor();
		assert.equal(await page.getByTestId("claude-egress-browser-clear-profile").isDisabled(), true);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /暂无缓存数据/);
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);
		const delReq = state.requests.find((r) => r.method === "DELETE" && r.url === "/api/claude-egress/browser/profile");
		assert.ok(delReq);
		assert.equal(delReq.body, "");

		// 7. store 收到 claude-egress.changed 自动刷新快照同步
		const prevGets = state.getCount;
		state.active = true;
		state.purpose = "login";
		state.targetUrl = "https://claude.ai/oauth/authorize";
		await page.evaluate(() => (window as any).__emitEgressChanged());
		await page.getByTestId("claude-egress-browser-close").waitFor();
		assert.ok(state.getCount > prevGets);
		assert.match(await page.getByTestId("claude-egress-login-browser").innerText(), /隔离登录中/);

		// 8. 390px 窄屏与深色模式无水平溢出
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
