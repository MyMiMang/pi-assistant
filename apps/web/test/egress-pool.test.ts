/**
 * 统一固定代理池与反重力全链路代理联动测试：
 * - egress-api.ts 路径前缀（/peer/:id）、请求头/no-store、409 中文报错透传与敏感信息脱敏、草稿校验与状态归一化；
 * - SettingsShell「连接」首位「固定代理」、Settings 路由、CliAgentCard 挂载 AgyEgressSection 于 AgyAccountsSection 上方；
 * - 真实无头 Chromium 端到端交互：新建节点/草稿体检/节点体检/锁定/409 删除拦截（无 window.confirm）、Claude 与反重力选 IP、
 *   反重力隔离浏览器开/关/行内清空、反重力多账号单号绑 IP 与 RT/Google 添加传 proxyId、390px 暗色模式无水平溢出。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness";

const memStorage = new Map<string, string>();
const stubStorage = {
	getItem: (k: string) => memStorage.get(k) ?? null,
	setItem: (k: string, v: string) => void memStorage.set(k, String(v)),
	removeItem: (k: string) => void memStorage.delete(k),
	clear: () => memStorage.clear(),
};

Object.assign(globalThis, {
	React,
	localStorage: stubStorage,
	location: new URL("http://127.0.0.1:8787/"),
	matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
	window: {
		setTimeout, clearTimeout, setInterval, clearInterval,
		addEventListener: () => {}, removeEventListener: () => {},
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {},
	},
});

const apiMod = await import("../src/api.ts");
const poolApi = await import("../src/egress-api.ts");
const { SETTINGS_GROUPS } = await import("../src/components/SettingsShell.tsx");
const { EgressPoolProbeSummary } = await import("../src/components/EgressPoolProbeSummary.tsx");
const { useStore } = await import("../src/store.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	apiMod.setActivePeer(null);
	apiMod.saveConn(null);
	memStorage.clear();
});

const jsonRes = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("egress-api 客户端契约、/peer/:id 兼容、脱敏错误与草稿校验", async () => {
	const calls: Array<{ url: string; method: string; contentType: string | null; body: BodyInit | null | undefined; cache: RequestCache | undefined }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		calls.push({ url: String(input), method: init?.method ?? "GET", contentType: headers.get("content-type"), body: init?.body, cache: init?.cache });
		return jsonRes({ ok: true, available: true, proxies: [], bindings: { claude: {}, antigravity: { accountProxyIds: {} } }, probes: {}, activeProxyIds: [] });
	}) as typeof fetch;

	assert.equal(poolApi.egressRequestUrl(), "/api/egress");
	await poolApi.fetchEgressPool();
	apiMod.setActivePeer("peer/node-a");
	await poolApi.createProxyNode({ name: "JP-1", protocol: "socks5", host: "203.0.113.10", port: 1080, password: "pw", forceIpv4: true });
	await poolApi.updateProxyNode("px_1", { name: "JP-1-edited", clearPassword: true });
	await poolApi.probeProxyNode("px_1");
	await poolApi.probeProxyDraft({ protocol: "socks5", host: "203.0.113.10", port: 1080 });
	await poolApi.lockProxyNode("px_1", { ip: "203.0.113.10", country: "Japan" });
	await poolApi.saveClaudeEgressBinding({ enabled: true, proxyId: "px_1" });
	await poolApi.saveAntigravityEgressBinding({ enabled: true, proxyId: "px_1" });
	await poolApi.bindAntigravityAccountProxy("sub/1", "px_1");
	await poolApi.openAntigravityIsolatedBrowser({ target: "google-billing", subject: "sub/1", proxyId: "px_1" });
	await poolApi.closeAntigravityIsolatedBrowser();
	await poolApi.clearAntigravityIsolatedBrowserProfile("sub/1");
	await poolApi.deleteProxyNode("px_1");

	assert.equal(calls[0].url, "/api/egress");
	assert.equal(calls[0].cache, "no-store");
	assert.equal(calls[1].url, "/peer/peer%2Fnode-a/api/egress/proxies");
	assert.equal(calls[1].contentType, "application/json");
	assert.equal(calls[8].url, "/peer/peer%2Fnode-a/api/egress/bindings/antigravity/accounts/sub%2F1");
	assert.equal(calls[9].url, "/peer/peer%2Fnode-a/api/egress/antigravity/browser/open");
	assert.equal(calls[11].url, "/peer/peer%2Fnode-a/api/egress/antigravity/browser/profile?subject=sub%2F1");
	assert.equal(calls[11].method, "DELETE");
	assert.equal(calls[11].body, undefined);
	assert.equal(calls[12].url, "/peer/peer%2Fnode-a/api/egress/proxies/px_1");
	assert.equal(calls[12].method, "DELETE");

	const conflictMsg = poolApi.friendlyEgressError(
		new apiMod.ApiError(409, "该固定代理正在被 Claude Code 使用，无法删除", { error: "该固定代理正在被 Claude Code 使用，无法删除" }),
		"deleteProxy",
	);
	assert.equal(conflictMsg, "该固定代理正在被 Claude Code 使用，无法删除");

	const maskedErr = poolApi.friendlyEgressError(
		new apiMod.ApiError(500, "Error: socks5://u:top-secret-pw@1.2.3.4:1080\n at run"),
		"probeProxy",
	);
	assert.ok(!maskedErr.includes("top-secret-pw"));

	const validNew = poolApi.validateProxyDraft({
		name: "Tokyo", protocol: "socks5", host: "203.0.113.8", portStr: "1080",
		username: "u1", password: "", clearPassword: false, hasPassword: false, forceIpv4: true, lockedIp: null,
	});
	assert.equal(validNew.ok, true);
	if (validNew.ok) assert.equal("password" in validNew.payload, false);

	const normNew = poolApi.normalizeIsolatedBrowserStatus({
		mode: "manual", browserName: "Edge", manualAvailable: true, profileExists: true, targetUrl: "https://one.google.com/",
	});
	assert.equal(normNew.isActive, true);
	assert.equal(normNew.purpose, "manual");
	assert.equal(normNew.browserName, "Edge");
});

test("SettingsShell、Settings 与 CliAgentCard 正确挂载固定代理与反重力区", () => {
	const connGroup = SETTINGS_GROUPS.find((g) => g.title === "连接");
	assert.ok(connGroup);
	assert.equal(connGroup.items[0].key, "egress");
	assert.equal(connGroup.items[0].label, "固定代理");

	const settingsSrc = readFileSync(new URL("../src/components/Settings.tsx", import.meta.url), "utf8");
	assert.match(settingsSrc, /settings === "egress" && <EgressProxySettings \/>/);

	const cliSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	const agyEgressIdx = cliSrc.indexOf("<AgyEgressSection");
	const agyAccIdx = cliSrc.indexOf("<AgyAccountsSection");
	assert.ok(agyEgressIdx > 0 && agyAccIdx > agyEgressIdx, "AgyEgressSection 应挂载在 AgyAccountsSection 上方");
	assert.match(cliSrc, /egressVersion/);

	const html = renderToStaticMarkup(React.createElement(poolApi.isValidProxyHost ? "div" : "span"));
	assert.ok(html);
	const before = useStore.getState().egressVersion;
	useStore.getState().handle({ type: "egress.changed" });
	assert.equal(useStore.getState().egressVersion, before + 1);
});


test("EgressPoolProbeSummary 兼容数字 ipVersion (4/6/null) 与字符串 (ipv4/ipv6/unknown) 渲染", () => {
	assert.equal(poolApi.formatIpVersionLabel(4), "IPv4");
	assert.equal(poolApi.formatIpVersionLabel("ipv4"), "IPv4");
	assert.equal(poolApi.formatIpVersionLabel(6), "IPv6");
	assert.equal(poolApi.formatIpVersionLabel("ipv6"), "IPv6");
	assert.equal(poolApi.formatIpVersionLabel(null), null);
	assert.equal(poolApi.formatIpVersionLabel("unknown"), null);

	const baseResult = {
		ok: true, at: Date.now(), latencyMs: 88, exitIp: "203.0.113.8",
		country: "Japan", countryCode: "JP", region: "Tokyo", city: "Tokyo",
		timezone: "Asia/Tokyo", isp: "Tokyo Fiber",
		claudeApiReachable: true, claudeWebReachable: true, googleApiReachable: true, googleAuthReachable: true,
		lockedMatch: true, blockReasons: [], claudeOk: true, antigravityOk: true,
	};

	const v4NumHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, ipVersion: 4 } }));
	assert.match(v4NumHtml, />IPv4</);
	const v6NumHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, exitIp: "2001:db8::1", ipVersion: 6 } }));
	assert.match(v6NumHtml, />IPv6</);
	const nullNumHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, ipVersion: null } }));
	assert.doesNotMatch(nullNumHtml, />IPv[46]</);

	const v4StrHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, ipVersion: "ipv4" } }));
	assert.match(v4StrHtml, />IPv4</);
	const v6StrHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, exitIp: "2001:db8::1", ipVersion: "ipv6" } }));
	assert.match(v6StrHtml, />IPv6</);
	const unkStrHtml = renderToStaticMarkup(React.createElement(EgressPoolProbeSummary, { result: { ...baseResult, ipVersion: "unknown" } }));
	assert.doesNotMatch(unkStrHtml, />IPv[46]|>UNKNOWN</);
});

test("真实浏览器端到端：统一代理池 CRUD/体检/锁定/409拦截 + Claude/反重力选 IP + 多账号绑定 + 隔离浏览器 + 390px 暗色无溢出", async (t) => {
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
			import { EgressProxySettings } from "./components/EgressProxySettings.tsx";
			import { ClaudeEgressSection } from "./components/ClaudeEgressSection.tsx";
			import { AgyEgressSection } from "./components/AgyEgressSection.tsx";
			import { AgyAccountsSection } from "./components/AgyAccountsSection.tsx";
			import { useStore } from "./store.ts";

			const noopQuota = {
				data: { activeKey: "sub_1", quotas: {} },
				loading: false, refreshing: null, notice: "", requestError: "",
				reload: async () => {}, refreshCurrent: async () => {}, refreshSubject: async () => {}, refreshAll: async () => {},
			};

			function Harness() {
				return React.createElement("div", { className: "space-y-6" },
					React.createElement(EgressProxySettings),
					React.createElement(ClaudeEgressSection, { disabled: false }),
					React.createElement(AgyEgressSection, { disabled: false }),
					React.createElement(AgyAccountsSection, { disabled: false, loggedIn: true, quota: noopQuota, onChanged: () => {} }),
				);
			}
			createRoot(document.getElementById("app")).render(React.createElement(Harness));
			window.__emitEgressChanged = () => useStore.getState().handle({ type: "egress.changed" });
		`,
		[
			"components/EgressProxySettings.tsx",
			"components/EgressProxyNodeForm.tsx",
			"components/EgressProxyNodeCard.tsx",
			"components/EgressPoolProbeSummary.tsx",
			"components/EgressBindingControls.tsx",
			"components/EgressChannelSection.tsx",
			"components/ClaudeEgressSection.tsx",
			"components/ClaudeIsolatedBrowserCard.tsx",
			"components/AgyEgressSection.tsx",
			"components/AgyAccountsSection.tsx",
			"components/IsolatedBrowserCard.tsx",
			"components/ui.tsx",
		],
	);

	let seq = 0;
	const state = {
		proxies: [] as Array<any>,
		probes: {} as Record<string, any>,
		claude: { enabled: false, proxyId: null as string | null, lockExitIp: false, blockUnsupportedRegion: true, syncTimezoneLang: true, maxConcurrency: 2 as 1 | 2 | 3 | 4 | null },
		antigravity: { enabled: false, proxyId: null as string | null, lockExitIp: false, blockUnsupportedRegion: true, syncTimezoneLang: true, maxConcurrency: 2 as 1 | 2 | 3 | 4 | null, accountProxyIds: {} as Record<string, string> },
		agyBrowser: { mode: "idle" as "idle" | "login" | "manual" | "unavailable", purpose: "idle" as "idle" | "login" | "manual", browserName: "Chrome", manualAvailable: true, profileExists: true, targetUrl: undefined as string | undefined, protections: { remoteDns: true, disableLocalDns: true, disableWebRtcNonProxiedUdp: true, disableQuic: true, blockGeolocation: true } },
		agyBrowserOpenMode: "error" as "error" | "ok",
		accounts: [
			{ subject: "sub_1", email: "user1@fixture.test", state: "ready", source: "google" },
			{ subject: "sub_2", email: "user2@fixture.test", state: "ready", source: "rt" },
		],
		requests: [] as Array<{ method: string; url: string; body: any }>,
	};

	const computeUsedBy = (id: string) => {
		const used: any[] = [];
		if (state.claude.proxyId === id) used.push({ channel: "claude", scope: "default", enabled: state.claude.enabled });
		if (state.antigravity.proxyId === id) used.push({ channel: "antigravity", scope: "default", enabled: state.antigravity.enabled });
		for (const [subj, pid] of Object.entries(state.antigravity.accountProxyIds)) {
			if (pid === id) used.push({ channel: "antigravity", scope: "account", subject: subj, enabled: state.antigravity.enabled });
		}
		return used;
	};

	const makeSnap = () => ({
		available: true,
		proxies: state.proxies.map((p) => ({ ...p, usedBy: computeUsedBy(p.id) })),
		bindings: { claude: state.claude, antigravity: state.antigravity },
		probes: state.probes,
		activeProxyIds: [state.claude.enabled ? state.claude.proxyId : null, state.antigravity.enabled ? state.antigravity.proxyId : null].filter(Boolean),
		antigravityBrowser: state.agyBrowser,
		claudeBrowser: { mode: "idle", purpose: "idle", manualAvailable: true, profileExists: false, protections: state.agyBrowser.protections },
	});

	const makeProbe = (ip: string) => ({
		ok: true, at: Date.now(), latencyMs: 128, exitIp: ip, ipVersion: "ipv4",
		country: "Japan", countryCode: "JP", region: "Tokyo", city: "Tokyo",
		timezone: "Asia/Tokyo", isp: "Tokyo Fiber", claudeApiReachable: true, claudeWebReachable: true,
		googleApiReachable: true, googleAuthReachable: true, lockedMatch: true, blockReasons: [], claudeOk: true, antigravityOk: true,
	});

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const method = (req.method ?? "GET").toUpperCase();
		const chunks: Buffer[] = [];
		for await (const ch of req) chunks.push(ch as Buffer);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		const parsedBody = rawBody.trim() ? JSON.parse(rawBody) : null;

		if (url === "/" && method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><meta charset="utf-8"><style>${cssCode}</style></head><body class="bg-bg text-fg p-4"><main id="app" class="mx-auto max-w-3xl"></main><script type="module" src="/app.js"></script></body></html>`);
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
		if (url.startsWith("/api/egress") || url.startsWith("/api/agy-rt-import")) {
			if (method !== "GET") state.requests.push({ method, url, body: parsedBody });
			if (url === "/api/egress" && method === "GET") return sendJson(200, makeSnap());
			if (url === "/api/egress/probe-draft" && method === "POST") return sendJson(200, { ok: true, result: makeProbe(parsedBody.host) });
			if (url === "/api/egress/proxies" && method === "POST") {
				const id = `px_${++seq}`;
				const p = { id, name: parsedBody.name || `节点 ${seq}`, protocol: parsedBody.protocol, host: parsedBody.host, port: parsedBody.port, username: parsedBody.username || "", hasPassword: Boolean(parsedBody.password), forceIpv4: Boolean(parsedBody.forceIpv4), lockedIp: null, lockedCountry: null, lockedRegion: null, lockedTimezone: null, createdAt: Date.now(), updatedAt: Date.now(), usedBy: [] };
				state.proxies.push(p);
				return sendJson(200, { ok: true, proxy: p });
			}
			const probeM = /^\/api\/egress\/proxies\/([^/]+)\/probe$/.exec(url);
			if (probeM && method === "POST") {
				const p = state.proxies.find((x) => x.id === probeM[1]);
				const r = makeProbe(p?.host ?? "203.0.113.8");
				state.probes[probeM[1]] = r;
				return sendJson(200, { ok: true, result: r });
			}
			const lockM = /^\/api\/egress\/proxies\/([^/]+)\/lock$/.exec(url);
			if (lockM && method === "POST") {
				const p = state.proxies.find((x) => x.id === lockM[1]);
				if (p) {
					p.lockedIp = parsedBody.ip;
					p.lockedCountry = parsedBody.country ?? null;
					p.lockedRegion = parsedBody.region ?? null;
					p.lockedTimezone = parsedBody.timezone ?? null;
				}
				return sendJson(200, { ok: true, proxy: { ...p, usedBy: computeUsedBy(p.id) } });
			}
			const delM = /^\/api\/egress\/proxies\/([^/]+)$/.exec(url);
			if (delM && method === "DELETE") {
				const usedEnabled = computeUsedBy(delM[1]).some((u) => u.enabled);
				if (usedEnabled) return sendJson(409, { error: "该固定代理正在被已启用的渠道或账号使用，无法删除，请先切换后再试" });
				state.proxies = state.proxies.filter((x) => x.id !== delM[1]);
				return sendJson(200, { ok: true });
			}
			if (url === "/api/egress/bindings/claude" && method === "PUT") {
				state.claude = { ...state.claude, ...parsedBody };
				return sendJson(200, { ok: true, binding: state.claude });
			}
			if (url === "/api/egress/bindings/antigravity" && method === "PUT") {
				state.antigravity = { ...state.antigravity, ...parsedBody };
				return sendJson(200, { ok: true, binding: state.antigravity });
			}
			const accBindM = /^\/api\/egress\/bindings\/antigravity\/accounts\/([^/]+)$/.exec(url);
			if (accBindM && method === "PUT") {
				const subj = decodeURIComponent(accBindM[1]);
				if (parsedBody.proxyId) state.antigravity.accountProxyIds[subj] = parsedBody.proxyId;
				else delete state.antigravity.accountProxyIds[subj];
				return sendJson(200, { ok: true, binding: state.antigravity });
			}
			if (url === "/api/egress/antigravity/browser/open" && method === "POST") {
				if (state.agyBrowserOpenMode === "error") return sendJson(409, { error: "反重力代理出口体检未通过，已拦截打开浏览器" });
				state.agyBrowser = { ...state.agyBrowser, mode: "manual", purpose: "manual", profileExists: true, targetUrl: "https://payments.google.com/" };
				return sendJson(200, { ok: true, browser: state.agyBrowser, probe: makeProbe("203.0.113.8") });
			}
			if (url === "/api/egress/antigravity/browser/close" && method === "POST") {
				state.agyBrowser = { ...state.agyBrowser, mode: "idle", purpose: "idle", targetUrl: undefined };
				return sendJson(200, { ok: true, browser: state.agyBrowser });
			}
			if (url.startsWith("/api/egress/antigravity/browser/profile") && method === "DELETE") {
				state.agyBrowser = { ...state.agyBrowser, mode: "idle", purpose: "idle", profileExists: false, targetUrl: undefined };
				return sendJson(200, { ok: true, browser: state.agyBrowser });
			}
			if (url === "/api/agy-rt-import" && method === "GET") {
				return sendJson(200, { available: true, canAdd: true, canSwitch: true, canGoogleLogin: true, current: state.accounts[0], accounts: state.accounts, googleLogin: null });
			}
			if (url === "/api/agy-rt-import" && method === "POST") {
				state.accounts.push({ subject: "sub_3", email: "user3@fixture.test", state: "ready", source: "rt" });
				if (parsedBody.proxyId) state.antigravity.accountProxyIds.sub_3 = parsedBody.proxyId;
				return sendJson(200, { email: "user3@fixture.test" });
			}
			if (url === "/api/agy-rt-import/google-login/start" && method === "POST") {
				return sendJson(200, { started: true });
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
		const page = await browser.newPage({ viewport: { width: 1024, height: 900 }, colorScheme: "light" });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		await page.addInitScript(() => {
			(window as any).__nativeConfirmCalls = 0;
			window.confirm = () => { (window as any).__nativeConfirmCalls++; return false; };
		});

		await page.goto(baseUrl, { waitUntil: "networkidle" });
		await page.getByTestId("egress-pool-empty").waitFor();

		// 1. 新增节点 1（快捷粘贴 + 草稿体检 + 保存，严禁回显密码）
		await page.getByTestId("egress-add-proxy").click();
		await page.getByTestId("egress-form-name").fill("日本东京主节点");
		await page.getByTestId("egress-form-quick-input").fill("socks5://u1:super-secret@203.0.113.8:1080");
		await page.getByTestId("egress-form-quick-apply").click();
		await page.getByTestId("egress-form-probe-draft").click();
		await page.getByTestId("egress-form-probe-result").waitFor();
		await page.getByTestId("egress-form-save").click();
		await page.getByTestId("egress-node-card-px_1").waitFor();
		assert.doesNotMatch(await page.getByTestId("egress-node-card-px_1").innerText(), /super-secret/);

		// 2. 节点体检与锁定出口 IP
		await page.getByTestId("egress-node-probe-px_1").click();
		await page.getByTestId("egress-node-lock-px_1").waitFor();
		await page.getByTestId("egress-node-lock-px_1").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="egress-node-card-px_1"]')?.textContent?.includes("203.0.113.8"));

		// 3. 添加节点 2
		await page.getByTestId("egress-add-proxy").click();
		await page.getByTestId("egress-form-name").fill("新加坡备用节点");
		await page.getByTestId("egress-form-host").fill("198.51.100.22");
		await page.getByTestId("egress-form-port").fill("1080");
		await page.getByTestId("egress-form-save").click();
		await page.getByTestId("egress-node-card-px_2").waitFor();

		// 4. 触发 egress.changed 刷新渠道并分别启用 Claude 与反重力绑定 px_1
		await page.evaluate(() => (window as any).__emitEgressChanged());
		await page.getByTestId("claude-egress-toggle").click();
		await page.getByTestId("claude-egress-enabled").click();
		await page.getByTestId("claude-egress-save").click();
		await page.getByTestId("claude-egress-notice").waitFor();

		await page.getByTestId("agy-egress-toggle").click();
		await page.getByTestId("agy-egress-enabled").click();
		await page.getByTestId("agy-egress-save").click();
		await page.getByTestId("agy-egress-locked-notice").waitFor();
		assert.match(await page.getByTestId("agy-egress-locked-notice").innerText(), /反重力对话、模型列表、RT 刷新、后台查额度与账号核验均已锁死至所选代理，断连不退回本机/);

		// 5. 在代理池删除正在使用的 px_1：行内二次确认 + 409 中文告警 + window.confirm = 0
		await page.evaluate(() => (window as any).__emitEgressChanged());
		await page.getByTestId("egress-node-delete-px_1").click();
		await page.getByTestId("egress-node-delete-confirm-bar-px_1").waitFor();
		await page.getByTestId("egress-node-delete-confirm-px_1").click();
		await page.getByTestId("egress-node-error-px_1").waitFor();
		assert.equal(await page.getByTestId("egress-node-error-px_1").getAttribute("role"), "alert");
		assert.match(await page.getByTestId("egress-node-error-px_1").innerText(), /无法删除/);
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);

		// 6. 反重力隔离浏览器：409 告警 -> 成功打开 -> 关闭 -> 行内清空数据
		await page.getByTestId("agy-egress-browser-open-google-login").click();
		await page.getByTestId("agy-egress-browser-error").waitFor();
		assert.match(await page.getByTestId("agy-egress-browser-error").innerText(), /已拦截打开浏览器/);

		state.agyBrowserOpenMode = "ok";
		await page.getByTestId("agy-egress-browser-open-google-billing").click();
		await page.getByTestId("agy-egress-browser-close").waitFor();
		assert.match(await page.getByTestId("agy-egress-login-browser").innerText(), /https:\/\/payments\.google\.com\//);
		await page.getByTestId("agy-egress-browser-close").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-egress-browser-close"]'));

		await page.getByTestId("agy-egress-browser-clear-profile").click();
		await page.getByTestId("agy-egress-browser-clear-confirm-bar").waitFor();
		await page.getByTestId("agy-egress-browser-clear-confirm").click();
		await page.waitForFunction(() => (document.querySelector('[data-testid="agy-egress-browser-clear-profile"]') as HTMLButtonElement | null)?.disabled === true);
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);

		// 7. AgyAccountsSection 多账号单号绑 IP + Google 提示 + RT/Google 添加传 proxyId
		await page.evaluate(() => (window as any).__emitEgressChanged());
		await page.getByTestId("agy-google-login-egress-tip").waitFor();
		assert.match(await page.getByTestId("agy-google-login-egress-tip").innerText(), /建议在上方专属隔离浏览器中打开授权链接，避免串到日常浏览器和电脑梯子/);

		await page.getByTestId("agy-account-proxy-sub_1").click();
		await page.getByRole("option", { name: /新加坡备用节点/ }).click();
		await page.getByTestId("agy-account-proxy-feedback").waitFor();
		assert.equal(state.antigravity.accountProxyIds.sub_1, "px_2");

		await page.getByTestId("agy-add-account-proxy").click();
		await page.getByRole("option", { name: /新加坡备用节点/ }).click();
		await page.getByRole("button", { name: "用 Google 登录添加" }).click();
		const googleStartReq = state.requests.find((r) => r.url === "/api/agy-rt-import/google-login/start");
		assert.equal(googleStartReq?.body?.proxyId, "px_2");

		await page.getByRole("button", { name: "用 RT 导入账号" }).click();
		await page.getByLabel("刷新令牌（RT）").fill("rt-test-token-value");
		await page.getByRole("button", { name: "添加账号" }).click();
		await page.getByText("user3@fixture.test").waitFor();
		const rtAddReq = state.requests.find((r) => r.url === "/api/agy-rt-import" && r.method === "POST");
		assert.equal(rtAddReq?.body?.proxyId, "px_2");

		// 8. 390px 暗色模式无水平溢出
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		const overflow = await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth");
		assert.equal(overflow, false, "390px 窄屏暗色模式下不应发生水平溢出");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
