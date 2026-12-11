/**
 * Antigravity 官方 Google 登录与已确认 /api/agy-rt-import 契约前端回归测试：
 * - 静态/纯函数断言：行数 <= 600、停用 RT 输入/按钮/文案、sanitizeAntigravityText 隐私清理、
 *   classifyAgyGoogleFailure 区分认证拒绝与网络/代理故障、isOfficialUnsupportedReason 兼容下划线/连字符；
 * - 无头 Chromium 全链路（临时 HTTP Mock + 隔离内存态）：
 *   1. ProviderQuotaSection & ContextDetails：/api/quota 返回 { available: false, reason: "official_unsupported", buckets: [] }
 *      立即清除 antigravity 旧缓存、统一展示「官方暂未提供额度」、且完全不影响 Codex 额度缓存与查询；
 *   2. 真实 SettingsShell 全屏双栏 -> 模型与渠道 -> Antigravity：清晰区分官方登录/需重新登录、网络或代理阻塞、
 *      官方暂未提供额度、502 cli_unverified、503 import_unavailable 与 available:false；
 *   3. /api/agy-rt-import 动作（start/cancel/switch-google {subject}/remove）、旧 RT 行只读无切换、
 *      invalid/auth_rejected vs proxy_blocked 区分、410 rt_import_deprecated 防护、零 URL/回调/令牌泄露；
 *   4. 保留 ModelPicker (provider: antigravity, api: antigravity-cli)、对话历史与输入/引用草稿，兼容 390px 浅深色。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { register } from "tsx/esm/api";

register();

const memStorage = new Map<string, string>();
const stubStorage = {
	getItem: (k: string) => memStorage.get(k) ?? null,
	setItem: (k: string, v: string) => void memStorage.set(k, String(v)),
	removeItem: (k: string) => void memStorage.delete(k),
	clear: () => memStorage.clear(),
};
if (typeof globalThis.window === "undefined") {
	Object.assign(globalThis, {
		React,
		localStorage: stubStorage,
		location: new URL("http://127.0.0.1/"),
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		window: { setTimeout, clearTimeout, addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }), localStorage: stubStorage },
		document: { visibilityState: "visible", documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } }, querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
	});
}

const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");
const { AgyAccountsSection, classifyAgyGoogleFailure } = await import("../src/components/AgyAccountsSection.tsx");
const { OFFICIAL_QUOTA_UNSUPPORTED_TEXT, isOfficialUnsupportedReason, sanitizeAntigravityText } = await import("../src/components/AgyQuotaPanel.tsx");
const { ProviderQuotaSection, clearProviderQuotaCache, readCachedProviderQuota, writeCachedProviderQuota } = await import("../src/components/ProviderQuotaSection.tsx");
assert.ok(AgyAccountsSection);

test("静态与纯函数契约：停用 RT 入口、隐私清理、失败分类区分与 official_unsupported 语义统一", () => {
	for (const rel of ["AgyAccountRow.tsx", "AgyAccountsSection.tsx", "CliAgentCard.tsx", "AgyQuotaPanel.tsx", "AgyEgressSection.tsx", "ProviderQuotaSection.tsx"]) {
		const src = readFileSync(new URL(`../src/components/${rel}`, import.meta.url), "utf8");
		assert.ok(src.split("\n").length <= 600, `${rel} 超出 600 行红线`);
		assert.doesNotMatch(src, /用 RT 导入账号|刷新令牌（RT）|请填写 RT|RT 刷新/);
	}
	assert.ok(readFileSync(new URL("./agy-official-login.test.ts", import.meta.url), "utf8").split("\n").length <= 600, "agy-official-login.test.ts 超出 600 行红线");
	const accountsSrc = readFileSync(new URL("../src/components/AgyAccountsSection.tsx", import.meta.url), "utf8");
	const rowSrc = readFileSync(new URL("../src/components/AgyAccountRow.tsx", import.meta.url), "utf8");
	const cardSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	assert.doesNotMatch(accountsSrc, /agyAccountsApi[^(]*\(["']\/switch["']/);
	assert.doesNotMatch(rowSrc, /agyAccountsApi[^(]*\(["']\/switch["']/);
	assert.equal(OFFICIAL_QUOTA_UNSUPPORTED_TEXT, "官方暂未提供额度查询");
	assert.doesNotMatch(cardSrc, /看不到思考过程|自带工具都会被关掉|每个对话首次约半分钟|官方登录已就绪（official-cli）/);
	assert.match(cardSrc, /通过官方 Antigravity（ACP）使用模型与工具/);
	assert.match(cardSrc, /官方登录已就绪/);
	assert.match(rowSrc, /useImeEnter/);
	assert.match(rowSrc, /isImeComposing/);

	// 隐私文本清理：清除登录 URL、OAuth 回调参数、RT 与访问令牌，保留中文说明与档案名
	const dirty = "登录失败 https://accounts.google.com/o/oauth2?code=secret_code&state=s1 rt:legacy_999 1//04longrefreshtokenvalue ya29.longaccesstokenvalue {\"refresh_token\":\"sec\"} 固定代理异常";
	const clean = sanitizeAntigravityText(dirty);
	assert.doesNotMatch(clean, /accounts\.google\.com|secret_code|legacy_999|04longrefreshtokenvalue|longaccesstokenvalue|\bsec\b/);
	assert.match(clean, /固定代理异常/);
	assert.equal(sanitizeAntigravityText("Work Official"), "Work Official");

	// Google 登录 failed 分类：认证拒绝才要求重新授权，网络/代理或未知原因不一律提示重登
	assert.deepEqual(classifyAgyGoogleFailure("invalid_account").needsReauth, true);
	assert.deepEqual(classifyAgyGoogleFailure("auth_rejected").kind, "auth");
	assert.deepEqual(classifyAgyGoogleFailure("invalid").needsReauth, true);
	const proxyFail = classifyAgyGoogleFailure("proxy_blocked");
	assert.equal(proxyFail.kind, "proxy");
	assert.equal(proxyFail.needsReauth, false);
	assert.equal(classifyAgyGoogleFailure("ECONNREFUSED").kind, "proxy");
	assert.equal(classifyAgyGoogleFailure("timeout").needsReauth, false);
	assert.equal(classifyAgyGoogleFailure("cli_unverified").kind, "service");
	assert.equal(classifyAgyGoogleFailure(undefined).needsReauth, false);
	assert.equal(classifyAgyGoogleFailure("unexpected_exit").needsReauth, false);

	assert.equal(isOfficialUnsupportedReason("official_unsupported"), true);
	assert.equal(isOfficialUnsupportedReason("official-unsupported"), true);
	assert.equal(isOfficialUnsupportedReason("import_unavailable"), false);

	// 验证 antigravity 与 codex 缓存命名空间互不影响
	clearProviderQuotaCache();
	writeCachedProviderQuota("antigravity", "claude-sonnet-4-5", {
		provider: "antigravity", mode: "active", status: "ok", fetchedAt: 1_796_000_000_000, cached: false,
		windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.72, current: true }],
	});
	writeCachedProviderQuota("codex", "gpt-5", {
		provider: "codex", mode: "active", status: "ok", fetchedAt: 1_796_000_000_000, cached: false,
		windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.91, current: true }],
	});
	const agyWarm = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider: "antigravity", modelId: "claude-sonnet-4-5" }));
	assert.match(agyWarm, /72%/);
	assert.ok(readCachedProviderQuota("codex", "gpt-5"));
	clearProviderQuotaCache();
});

test("真实无头 Chromium：双栏设置入口、契约端点、额度与 Codex 隔离、草稿历史保留及 390px 自适应", async (t) => {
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
			import { ContextDetails } from "./components/ContextRing.tsx";
			import { ModelPicker } from "./components/ModelPicker.tsx";
			import { ModelServicesPanel } from "./components/ModelServices.tsx";
			import { writeCachedProviderQuota } from "./components/ProviderQuotaSection.tsx";
			import { SettingsShell } from "./components/SettingsShell.tsx";
			import { useComposerDrafts } from "./composerDrafts.ts";
			import { useReplyDrafts } from "./replyDrafts.ts";
			import { useStore } from "./store.ts";

			useStore.setState({
				system: { local: true, serverId: "srv-test" } as any,
				settingsVersion: 1,
				egressVersion: 1,
				agents: [{
					id: "a1", name: "测试助理", model_provider: "antigravity", model_id: "claude-sonnet-4-5",
					model: { provider: "antigravity", id: "claude-sonnet-4-5", api: "antigravity-cli", name: "Claude Sonnet 4.5" },
					thinkingSetting: "high",
				}] as any,
				agentId: "a1",
				convId: "c1",
				messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "历史消息保留验证" }], timestamp: 1796000000000 }] as any,
			});
			useComposerDrafts.getState().set("c1", "未发送的输入框草稿");
			useReplyDrafts.getState().set("c1", { id: "m1", role: "user", text: "引用草稿" });

			writeCachedProviderQuota("antigravity", "claude-sonnet-4-5", {
				provider: "antigravity", mode: "active", status: "ok", fetchedAt: 1796000000000, cached: false,
				windows: [{ id: "stale", label: "旧账号残留", remainingFraction: 0.72, current: true }],
			});
			writeCachedProviderQuota("codex", "gpt-5", {
				provider: "codex", mode: "active", status: "ok", fetchedAt: 1796000000000, cached: false,
				windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.91, current: true }],
			});

			window.__emitModelsChanged = () => useStore.getState().handle({ type: "models.changed" });
			window.__inspectChatState = () => ({
				agent: useStore.getState().agents[0],
				messagesCount: useStore.getState().messages.length,
				composerDraft: useComposerDrafts.getState().drafts["c1"] ?? "",
				replyDraft: useReplyDrafts.getState().drafts["c1"] ?? null,
			});

			function App() {
				const [settingsTab, setSettingsTab] = React.useState<string | null>(null);
				const [quotaProvider, setQuotaProvider] = React.useState<"antigravity" | "codex">("antigravity");
				const [contextOpen, setContextOpen] = React.useState(true);
				const msgs = useStore((s) => s.messages);
				const draft = useComposerDrafts((s) => s.drafts["c1"] ?? "");
				const ag = useStore((s) => s.agents[0]);
				const ctxInitial = quotaProvider === "antigravity"
					? { tokens: 12000, contextWindow: 200000, percent: 6, model: { provider: "antigravity", providerName: "Antigravity", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }, session: null }
					: { tokens: 8000, contextWindow: 200000, percent: 4, model: { provider: "codex", providerName: "Codex", id: "gpt-5", name: "GPT-5" }, session: null };
				return React.createElement("div", { className: "space-y-4 p-3" },
					React.createElement("div", { "data-testid": "chat-harness", className: "space-y-2 rounded-xl border border-line p-3" },
						React.createElement("button", { type: "button", "data-testid": "open-settings-btn", onClick: () => setSettingsTab("models") }, "打开设置"),
						React.createElement("button", { type: "button", "data-testid": "toggle-quota-codex", onClick: () => setQuotaProvider("codex") }, "看Codex额度"),
						React.createElement("button", { type: "button", "data-testid": "toggle-quota-agy", onClick: () => setQuotaProvider("antigravity") }, "看反重力额度"),
						React.createElement("button", { type: "button", "data-testid": "toggle-ctx-open", onClick: () => setContextOpen((v) => !v) }, "开关上下文"),
						React.createElement(ModelPicker, { agentId: "a1", allowThinkingFollow: true }),
						contextOpen ? React.createElement(ContextDetails, { conversationId: quotaProvider === "antigravity" ? "c1" : "c2", running: false, initialContext: ctxInitial }) : null,
						React.createElement("div", { "data-testid": "chat-draft-preview" }, draft),
						React.createElement("div", { "data-testid": "chat-history-count" }, String(msgs.length)),
						React.createElement("div", { "data-testid": "chat-model-api" }, ag?.model?.api ?? ""),
					),
					React.createElement(SettingsShell, { activeKey: settingsTab, onSelect: setSettingsTab, onClose: () => setSettingsTab(null) },
						settingsTab === "models" ? React.createElement(ModelServicesPanel) : null,
					),
				);
			}
			createRoot(document.getElementById("app")!).render(React.createElement(App));
		`,
		["SettingsShell", "ModelServices", "CliAgentCard", "AgyAccountRow", "AgyAccountsSection", "AgyQuotaPanel", "AgyEgressSection", "EgressChannelSection", "IsolatedBrowserCard", "ProviderQuotaSection", "ContextRing", "ModelPicker", "ui"].map((n) => `components/${n}.tsx`),
	);

	let cliState: Record<string, any> = {
		installed: true, platformSupported: true, loggedIn: false, registered: true, authMode: "official-cli", needsLogin: true,
		account: { profileId: "prof_work", label: "Work Official" },
		proxy: { enabled: true, ready: false, reason: "固定代理已启用但无法保证反重力的隔离出口 https://secret-proxy.local/cb?token=ya29.leakproxy" },
		quota: { available: false, reason: "official-unsupported" }, legacy: { rtImport: "deprecated" }, version: "2.0.0",
	};
	let agyGetMode: "ok" | "disabled" | "502" = "ok";
	let agyRenameMode: "ok" | "400" | "409" | "503" = "ok";
	let agyQuotaMode: "official_unsupported" | "import_unavailable" | "ok_then_unsupported" = "official_unsupported";
	let agyAccountsData = {
		available: true,
		current: "acct_1" as string | null,
		accounts: [
			{ subject: "acct_1", email: "one@example.com", state: "ready" as const, source: "google" as const },
			{ subject: "acct_2", email: "two@example.com", state: "ready" as const, source: "google" as const },
			{ subject: "acct_bad", email: "bad@example.com", state: "invalid" as const, source: "google" as const },
			{ subject: "acct_rt_old", email: "old-rt@example.com", state: "ready" as const, source: "rt" as const },
		],
		googleLogin: null as null | { state: string; email?: string; code?: string },
		addReason: null as null | string,
	};
	const reqs: Array<{ method: string; path: string; body: any }> = [];

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const method = (req.method ?? "GET").toUpperCase();
		const chunks: Buffer[] = [];
		for await (const ch of req) chunks.push(ch as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		const body = raw.trim() ? JSON.parse(raw) : null;
		reqs.push({ method, path: url.pathname, body });

		if (url.pathname === "/" && method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light" style="--pa-vvh:100dvh;"><head><meta charset="utf-8"><style>html{--pa-vvh:100dvh;}.pa-settings-page{height:var(--pa-vvh,100dvh);}${cssCode}</style></head><body class="bg-bg text-fg"><main id="app"></main><script type="module" src="/app.js"></script></body></html>`);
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

		if (url.pathname === "/api/models/providers") {
			return sendJson(200, [{ id: "antigravity", name: "Antigravity", api: "antigravity-cli", configured: true, modelCount: 1 }, { id: "codex", name: "Codex", configured: true, modelCount: 1 }]);
		}
		if (url.pathname === "/api/models") {
			return sendJson(200, [{ provider: "antigravity", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", api: "antigravity-cli", thinking: ["low", "high"] }, { provider: "codex", id: "gpt-5", name: "GPT-5", thinking: ["medium"] }]);
		}
		if (url.pathname === "/api/models/picks") return sendJson(200, { picks: {} });
		if (url.pathname === "/api/models/antigravity/login" && method === "POST") {
			cliState = { ...cliState, operation: "login" };
			return sendJson(200, { started: true, mode: "official-cli", loginUrl: "https://accounts.google.com/o/oauth2/auth?code=secret_oauth&state=123", refresh_token: "1//04leak_token_never_render" });
		}
		if (url.pathname === "/api/models/antigravity" || url.pathname === "/api/models/antigravity/recheck") return sendJson(200, cliState);
		if (url.pathname === "/api/models/registry") return sendJson(200, { providers: [] });
		if (url.pathname === "/api/models/custom") return sendJson(200, { providers: [], apis: [], classifierProtocols: [] });
		if (url.pathname === "/api/models/custom/presets") return sendJson(200, { presets: [] });
		if (url.pathname.startsWith("/api/models/")) return sendJson(200, { installed: url.pathname.includes("codex"), platformSupported: true, loggedIn: false, registered: false });
		if (url.pathname === "/api/image-models") return sendJson(200, { kinds: [], providers: [], models: [], default: null, reusable: [] });
		if (url.pathname === "/api/model-strengths") return sendJson(200, { labels: [], models: [] });
		if (url.pathname === "/api/egress") return sendJson(200, { available: false, proxies: [], bindings: { claude: { enabled: false }, antigravity: { enabled: false, accountProxyIds: {} } }, probes: {}, activeProxyIds: [] });
		if (url.pathname.startsWith("/api/conversations/")) return sendJson(404, {});
		if (url.pathname === "/api/quota") {
			const p = url.searchParams.get("provider");
			if (p === "antigravity") {
				if (agyQuotaMode === "import_unavailable") return sendJson(503, { error: "import_unavailable" });
				if (agyQuotaMode === "ok_then_unsupported") return sendJson(200, { provider: "antigravity", mode: "active", status: "ok", fetchedAt: 1796000000000, cached: false, windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.65, current: true }] });
				return sendJson(200, { available: false, reason: "official_unsupported", buckets: [] });
			}
			if (p === "codex") return sendJson(200, { provider: "codex", mode: "active", status: "ok", fetchedAt: 1796000000000, cached: false, windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.91, current: true }] });
		}
		if (url.pathname === "/api/quota/refresh") {
			if (body?.provider === "antigravity") return sendJson(200, { available: false, reason: "official_unsupported", buckets: [] });
			return sendJson(200, { provider: "codex", mode: "active", status: "ok", fetchedAt: 1796000000000, cached: false, windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: 0.91, current: true }] });
		}
		if (url.pathname === "/api/agy-rt-import" && method === "GET") {
			if (agyGetMode === "502") return sendJson(502, { error: "cli_unverified" });
			if (agyGetMode === "disabled") return sendJson(200, { available: false, current: null, accounts: [] });
			return sendJson(200, agyAccountsData);
		}
		if (url.pathname === "/api/agy-rt-import/quota") {
			if (agyQuotaMode === "import_unavailable") return sendJson(503, { error: "import_unavailable" });
			if (agyQuotaMode === "ok_then_unsupported") return sendJson(200, { activeKey: "acct_2", quotas: { acct_2: { status: "ok", groups: [{ id: "g1", label: "Claude", remainingFraction: 0.65, buckets: [] }] } } });
			return sendJson(200, { available: false, reason: "official_unsupported", buckets: [] });
		}
		if (url.pathname === "/api/agy-rt-import/quota/refresh") {
			if (agyQuotaMode === "import_unavailable") return sendJson(503, { error: "import_unavailable" });
			return sendJson(200, { available: false, reason: "official_unsupported", buckets: [] });
		}
		if (url.pathname === "/api/agy-rt-import/switch-google" && method === "POST") {
			const target = agyAccountsData.accounts.find((a) => a.subject === body?.subject && a.source !== "rt");
			if (!target) return sendJson(400, { error: "invalid_input" });
			agyAccountsData = { ...agyAccountsData, current: target.subject };
			return sendJson(200, { ok: true, refreshing: true });
		}
		if (url.pathname === "/api/agy-rt-import/google-login/start" && method === "POST") {
			agyAccountsData = { ...agyAccountsData, googleLogin: { state: "running" } };
			return sendJson(200, { state: "running" });
		}
		if (url.pathname === "/api/agy-rt-import/google-login/cancel" && method === "POST") {
			agyAccountsData = { ...agyAccountsData, googleLogin: { state: "cancelled" } };
			return sendJson(200, { state: "cancelled" });
		}
		if (url.pathname === "/api/agy-rt-import/rename" && method === "POST") {
			if (agyRenameMode === "400") return sendJson(400, { error: "invalid_input", message: "RAW_RENAME_LEAK_400" });
			if (agyRenameMode === "409") return sendJson(409, { error: "occupied", message: "RAW_RENAME_LEAK_409" });
			if (agyRenameMode === "503") return sendJson(503, { error: "import_unavailable", message: "RAW_RENAME_LEAK_503" });
			const subject = typeof body?.subject === "string" ? body.subject : "";
			const label = typeof body?.label === "string" ? body.label.trim() : "";
			const target = agyAccountsData.accounts.find((a) => a.subject === subject && a.source !== "rt");
			if (!target || !label || label.length > 64 || /[\x00-\x1f\x7f]/.test(label)) return sendJson(400, { error: "invalid_input" });
			agyAccountsData = { ...agyAccountsData, accounts: agyAccountsData.accounts.map((a) => (a.subject === subject ? { ...a, label, email: label } : a)) };
			if (agyAccountsData.current === subject) cliState = { ...cliState, account: { profileId: subject, label } };
			return sendJson(200, { ok: true, subject, label, email: label });
		}
		if (url.pathname === "/api/agy-rt-import/remove" && method === "POST") {
			agyAccountsData = { ...agyAccountsData, accounts: agyAccountsData.accounts.filter((a) => a.subject !== body?.subject) };
			return sendJson(200, { ok: true });
		}
		if (url.pathname === "/api/agy-rt-import" || url.pathname === "/api/agy-rt-import/switch") return sendJson(410, { error: "rt_import_deprecated" });
		return sendJson(200, {});
	});

	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
		const pageErrors: string[] = [];
		const consoleLogs: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		page.on("console", (msg) => consoleLogs.push(msg.text()));
		await page.addInitScript(() => {
			(window as any).__nativeConfirmCalls = 0;
			window.confirm = () => { (window as any).__nativeConfirmCalls++; return false; };
		});

		await page.goto(`http://127.0.0.1:${port}/`);

		// 1. 先检查 Settings 外面聊天区 ProviderQuotaSection：清掉残留 antigravity 72% 缓存，显示官方未提供额度，且不影响 Codex 91%
		const quotaSec = page.getByTestId("context-quota-section");
		await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-section"]')?.getAttribute("data-reason") === "official_unsupported");
		assert.match(await quotaSec.innerText(), /官方暂未提供额度/);
		assert.doesNotMatch(await quotaSec.innerText(), /72%|旧账号残留/);
		assert.equal(await page.getByTestId("context-quota-refresh").count(), 0);

		// 验证 Codex 额度区完全正常（91% + 刷新按钮仍在）
		await page.getByTestId("toggle-quota-codex").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-section"]')?.getAttribute("data-provider") === "codex" && document.querySelector('[data-testid="context-quota-section"]')?.textContent?.includes("91%"));
		assert.equal(await page.getByTestId("context-quota-refresh").count(), 1);

		// 2. 点击入口打开全屏双栏设置 › 模型与渠道 -> 点左侧 Antigravity
		await page.getByTestId("open-settings-btn").click();
		const dialog = page.getByTestId("settings-dialog");
		await dialog.waitFor();
		await page.getByTestId("cli-nav-antigravity").click();
		const card = page.getByTestId("antigravity-card");
		await card.waitFor();

		// 清晰区分：需重新登录 + 网络或代理阻塞 + 官方暂未提供额度 + RT 停用（含泄漏链接/令牌脱敏）
		assert.equal(await page.getByTestId("antigravity-auth-badge").innerText(), "需重新登录");
		assert.equal(await page.getByTestId("antigravity-proxy-badge").innerText(), "代理阻塞");
		assert.match(await page.getByTestId("antigravity-auth-panel").innerText(), /需要重新登录.*Work Official/);
		assert.match(await page.getByTestId("antigravity-proxy-panel").innerText(), /网络或代理阻塞.*固定代理已启用但无法保证反重力的隔离出口.*\[已隐藏链接\]/);
		assert.match(await page.getByTestId("antigravity-quota-panel").innerText(), /官方暂未提供额度查询/);
		assert.doesNotMatch(await page.getByTestId("antigravity-quota-panel").innerText(), /官方未提供额度查询/);
		const cardHelpBtn = card.getByTestId("help").first();
		await cardHelpBtn.focus();
		const helpPop = page.getByTestId("help-pop");
		await helpPop.waitFor();
		const helpText = await helpPop.innerText();
		assert.match(helpText, /支持显示思考过程/);
		assert.doesNotMatch(helpText, /看不到思考过程|自带工具都会被关掉|每个对话首次约半分钟/);
		await page.keyboard.press("Escape");
		await helpPop.waitFor({ state: "hidden" });
		await cardHelpBtn.evaluate((el) => (el as HTMLElement).blur());
		assert.match(await page.getByTestId("antigravity-legacy-notice").innerText(), /旧版 RT 令牌导入与旧切号入口已停用/);
		assert.equal(await card.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
		assert.equal(await card.getByLabel("刷新令牌（RT）").count(), 0);

		// 点重新登录：POST /api/models/antigravity/login {started:true,mode:'official-cli'}，零 URL/回调/令牌入 DOM 或日志
		await page.getByTestId("antigravity-login").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="antigravity-status"]')?.textContent?.includes("官方 Antigravity 程序登录"));
		const bodyHtml = await page.evaluate(() => document.body.innerHTML);
		for (const secret of ["accounts.google.com", "secret_oauth", "04leak_token_never_render", "ya29.leakproxy"]) {
			assert.equal(bodyHtml.includes(secret), false, `页面不得出现敏感信息: ${secret}`);
			assert.equal(consoleLogs.join("\n").includes(secret), false, `控制台日志不得出现敏感信息: ${secret}`);
		}

		// 登录完成 + 代理恢复后重新检测
		cliState = {
			...cliState,
			loggedIn: true,
			needsLogin: false,
			operation: undefined,
			proxy: { enabled: true, ready: true },
		};
		await page.getByTestId("antigravity-recheck").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="antigravity-auth-badge"]')?.textContent === "官方已登录");
		assert.match(await page.getByTestId("antigravity-proxy-panel").innerText(), /专属固定代理已就绪/);

		// 3. /api/agy-rt-import 官方账号管理：旧 RT 只读无切换、invalid 提示重授权、官方切号 /switch-google {subject}
		const accSec = page.getByTestId("agy-accounts-section");
		await accSec.waitFor();
		await accSec.getByText("当前账号：one@example.com", { exact: true }).waitFor();
		const rtRow = accSec.getByTestId("agy-rt-readonly-acct_rt_old");
		await rtRow.waitFor();
		assert.equal(await rtRow.getByRole("button", { name: "切换到此账号" }).count(), 0, "旧 RT 行严禁出现切换按钮");
		assert.match(await rtRow.innerText(), /旧 RT（只读）/);

		const invalidNotice = accSec.getByTestId("agy-account-invalid-acct_bad");
		await invalidNotice.waitFor();
		assert.match(await invalidNotice.innerText(), /重新授权/);

		// 切到 acct_2：必须走 POST /switch-google { subject: "acct_2" } 并立即刷新 UI
		const row2 = accSec.getByRole("listitem").filter({ hasText: "two@example.com" });
		await row2.getByRole("button", { name: "切换到此账号" }).click();
		await accSec.getByText("当前账号：two@example.com", { exact: true }).waitFor();
		await page.getByTestId("agy-bg-refreshing").waitFor();
		await page.evaluate(() => (window as any).__emitModelsChanged());
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-bg-refreshing"]'));

		const switchCall = reqs.find((r) => r.path === "/api/agy-rt-import/switch-google" && r.method === "POST");
		assert.deepEqual(switchCall?.body, { subject: "acct_2" });

		// 3b. 官方账号行内改名：旧 RT 行无改名按钮；空值拦截、Esc 取消不关设置、400/409/503 友好错误、当前使用中账号原地改名同步上方卡片
		assert.equal(await rtRow.getByTestId("agy-account-rename-acct_rt_old").count(), 0, "旧 RT 行不得提供改名按钮");
		assert.equal(await rtRow.getByRole("button", { name: "改名" }).count(), 0);
		await accSec.getByTestId("agy-account-rename-acct_1").waitFor();
		await accSec.getByTestId("agy-account-rename-acct_2").click();
		const renameInput = accSec.getByTestId("agy-account-rename-input-acct_2");
		await renameInput.waitFor();
		assert.equal(await renameInput.inputValue(), "two@example.com");
		assert.equal(await accSec.getByTestId("agy-account-rename-save").isDisabled(), true, "未改动原名时禁用保存");

		await renameInput.fill("   ");
		assert.equal(await accSec.getByTestId("agy-account-rename-save").isDisabled(), true, "空白备注名禁用保存");
		await renameInput.press("Enter");
		await accSec.getByTestId("agy-account-rename-error").waitFor();
		assert.match(await accSec.getByTestId("agy-account-rename-error").innerText(), /不能为空/);
		assert.equal(reqs.some((r) => r.path === "/api/agy-rt-import/rename"), false, "空值拦截不得发请求");

		await renameInput.fill("临时改名");
		await renameInput.press("Escape");
		await renameInput.waitFor({ state: "hidden" });
		assert.equal(await dialog.isVisible(), true, "行内 Esc 取消不应关闭全屏设置工作台");
		assert.equal(reqs.some((r) => r.path === "/api/agy-rt-import/rename"), false);

		await accSec.getByTestId("agy-account-rename-acct_2").click();
		await renameInput.waitFor();
		for (const [mode, expectedRe, forbidden] of [
			["400", /备注名格式无效/, "RAW_RENAME_LEAK_400"],
			["409", /正在使用或刷新操作进行中/, "RAW_RENAME_LEAK_409"],
			["503", /暂不可用/, "RAW_RENAME_LEAK_503"],
		] as const) {
			agyRenameMode = mode;
			await renameInput.fill("测试失败备注");
			await accSec.getByTestId("agy-account-rename-save").click();
			const errEl = accSec.getByTestId("agy-account-rename-error");
			await errEl.waitFor();
			const errTxt = await errEl.innerText();
			assert.match(errTxt, expectedRe);
			assert.equal(errTxt.includes(forbidden), false, "不得回显原始接口错误");
		}

		agyRenameMode = "ok";
		await renameInput.fill("输入法组合");
		await renameInput.evaluate((el) => {
			// Chrome/Firefox：compositionstart -> keydown(Enter, isComposing) -> compositionend
			el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "输入法" }));
			el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true }));
			el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "输入法" }));
			// Safari/WebKit：compositionstart -> compositionend -> keydown(Enter, isComposing=false)
			el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "组合" }));
			el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "组合" }));
			el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
		});
		assert.equal(await renameInput.isVisible(), true, "IME 组合态及确认选字回车不得误提交");
		assert.equal(reqs.some((r) => r.path === "/api/agy-rt-import/rename" && r.body?.label === "输入法组合"), false);

		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 行内编辑态无溢出");
		await page.setViewportSize({ width: 1280, height: 860 });

		await renameInput.fill("  主力工作号  ");
		await renameInput.press("Enter");
		await renameInput.waitFor({ state: "hidden" });
		await accSec.getByText("当前账号：主力工作号", { exact: true }).waitFor();
		await accSec.getByRole("listitem").filter({ hasText: "主力工作号" }).waitFor();
		await page.waitForFunction(() => {
			const txt = document.querySelector('[data-testid="antigravity-auth-panel"]')?.textContent ?? "";
			return txt.includes("官方登录已就绪") && txt.includes("主力工作号") && !txt.includes("official-cli");
		});
		const renameCall = reqs.findLast((r) => r.path === "/api/agy-rt-import/rename" && r.method === "POST");
		assert.deepEqual(renameCall?.body, { subject: "acct_2", label: "主力工作号" });

		// 确认模型选择(antigravity/antigravity-cli)、对话历史与输入/引用草稿全部完好
		const chatState = await page.evaluate(() => (window as any).__inspectChatState());
		assert.equal(chatState.agent.model.provider, "antigravity");
		assert.equal(chatState.agent.model.api, "antigravity-cli");
		assert.equal(chatState.messagesCount, 1);
		assert.equal(chatState.composerDraft, "未发送的输入框草稿");
		assert.equal(chatState.replyDraft?.text, "引用草稿");

		// 4. googleLogin.state === "failed"：proxy_blocked 不引导重登，auth_rejected 才显示重新授权
		await accSec.getByTestId("agy-google-login-add").click();
		await page.getByRole("button", { name: "取消登录" }).waitFor();
		agyAccountsData = { ...agyAccountsData, googleLogin: { state: "failed", code: "proxy_blocked" } };
		await page.waitForFunction(() => document.querySelector('[data-testid="agy-google-login-failed"]')?.getAttribute("data-failure-kind") === "proxy");
		const proxyFailBox = accSec.getByTestId("agy-google-login-failed");
		assert.equal(await proxyFailBox.getByRole("button", { name: "重新授权" }).count(), 0, "网络/代理故障不得弹出重新授权按钮");

		agyAccountsData = { ...agyAccountsData, googleLogin: { state: "failed", code: "auth_rejected" } };
		await page.getByTestId("antigravity-recheck").click();
		// 刷新触发重新读取：使用移除或取消前先验证 auth 分类
		await accSec.evaluate(() => {});
		await rtRow.getByRole("button", { name: "移除" }).click();
		await page.getByRole("button", { name: "移除", exact: true }).last().click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-rt-readonly-acct_rt_old"]'));
		assert.equal(await page.evaluate(() => (window as any).__nativeConfirmCalls), 0);

		const authFailBox = accSec.getByTestId("agy-google-login-failed");
		await authFailBox.waitFor();
		assert.equal(await authFailBox.getAttribute("data-failure-kind"), "auth");
		assert.equal(await authFailBox.getByRole("button", { name: "重新授权" }).count(), 1);

		// 发起并取消 Google 登录
		await authFailBox.getByRole("button", { name: "重新授权" }).click();
		await page.getByRole("button", { name: "取消登录" }).click();
		await accSec.getByText("已取消 Google 登录。", { exact: true }).waitFor();

		// 5. 直接测试 /api/agy-rt-import/quota GET 与 POST /refresh：official_unsupported 与 503 import_unavailable 语义区分，以及 502 cli_unverified / available:false
		cliState = { ...cliState, quota: undefined };
		agyQuotaMode = "ok_then_unsupported";
		await page.getByTestId("antigravity-recheck").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="agy-accounts-section"]')?.textContent?.includes("65%"));
		await accSec.getByTestId("agy-quota-refresh-all").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="agy-accounts-quota-unsupported"]')?.textContent?.includes("官方暂未提供额度查询"));
		assert.equal(await accSec.getByTestId("agy-quota-refresh-all").count(), 0);
		assert.doesNotMatch(await accSec.innerText(), /0%|额度充足|65%/);

		agyQuotaMode = "import_unavailable";
		await page.getByTestId("antigravity-recheck").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="agy-accounts-quota-unsupported"]')?.textContent?.includes("额度服务未启用"));

		agyGetMode = "502";
		await page.getByTestId("antigravity-recheck").click();
		await accSec.getByTestId("agy-probe-error").waitFor();

		agyGetMode = "disabled";
		await accSec.getByTestId("agy-probe-error").getByRole("button", { name: "重试读取" }).click();
		await accSec.getByTestId("agy-accounts-disabled").waitFor();

		// 6. 390px 窄屏浅/深色布局无溢出，关闭设置后保留聊天模型选择（provider:antigravity, api:antigravity-cli）与草稿/历史，再测 POST /api/quota/refresh
		await page.setViewportSize({ width: 390, height: 844 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 浅色设置页无溢出");
		await page.evaluate(() => { document.documentElement.classList.add("dark"); document.documentElement.dataset.mode = "dark"; });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 深色设置页无溢出");
		await page.getByTestId("settings-back").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="settings-dialog"]'));

		agyQuotaMode = "ok_then_unsupported";
		await page.getByTestId("toggle-quota-agy").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-section"]')?.getAttribute("data-provider") === "antigravity" && document.querySelector('[data-testid="context-quota-section"]')?.textContent?.includes("65%"));
		await page.getByTestId("context-quota-refresh").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-section"]')?.getAttribute("data-reason") === "official_unsupported");
		assert.doesNotMatch(await quotaSec.innerText(), /65%|0%|额度充足/);
		assert.equal(await page.getByTestId("context-quota-refresh").count(), 0);
		await page.getByTestId("model-picker").click();
		await page.getByTestId("thinking-model").waitFor();
		assert.match(await page.getByTestId("thinking-model").innerText(), /Claude Sonnet 4\.5/);
		await page.getByTestId("thinking-model").click();
		await page.getByTestId("model-menu").getByText("Antigravity", { exact: true }).waitFor();
		await page.keyboard.press("Escape");
		await page.keyboard.press("Escape");
		assert.equal(await page.getByTestId("chat-draft-preview").innerText(), "未发送的输入框草稿");
		assert.equal(await page.getByTestId("chat-history-count").innerText(), "1");
		assert.equal(await page.getByTestId("chat-model-api").innerText(), "antigravity-cli");
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "390px 返回对话后无溢出");

		assert.ok(!reqs.some((r) => r.method === "POST" && (r.path === "/api/agy-rt-import" || r.path === "/api/agy-rt-import/switch")), "前端不得主动发起旧 RT 写/切请求");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
