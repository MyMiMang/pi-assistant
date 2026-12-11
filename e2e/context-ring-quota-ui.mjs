import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium } from "playwright-core";
import { stableShot, waitStable } from "./fixtures/stable-shot.mjs";
import { checkInlineAccounts } from "./fixtures/agy-inline-accounts.mjs";
import { runInstantLoadingChecks } from "./fixtures/context-ring-quota-instant.mjs";

// 上下文圆圈多渠道额度 UI 专项测试（纯前端 fixture）：
// 静态托管 apps/web/dist，page.route 拦截所有 /api，不启动真实服务端、不连真实账号或收费模型。
const root = decodeURIComponent(new URL("..", import.meta.url).pathname);
const dist = join(root, "apps/web/dist");
const shots = join(root, "artifacts/context-ring-quota");
if (!existsSync(join(dist, "index.html"))) {
	console.error("找不到 apps/web/dist/index.html；先跑 `npm run build -w @pi-assistant/web`");
	process.exit(2);
}
mkdirSync(shots, { recursive: true });

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".webmanifest": "application/manifest+json",
	".woff2": "font/woff2",
	".map": "application/json",
};

const web = createServer(async (req, res) => {
	const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
	let file = join(dist, path);
	if (path === "/" || path === "") file = join(dist, "index.html");
	try {
		const data = await readFile(file);
		res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
		res.end(data);
	} catch {
		const html = await readFile(join(dist, "index.html"));
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(html);
	}
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${web.address().port}`;

const system = {
	serverId: "srv-quota",
	publicKey: "pk",
	pi: { version: "0.0.0", testedWith: "0.0.0", compatible: true, message: "ok" },
	mock: true,
	local: true,
	owner: true,
	server: false,
	deviceId: "dev-quota",
	onboarded: true,
	modelSetupDone: true,
	defaultModel: { provider: "antigravity", id: "claude-sonnet-4-5" },
	credentialBackend: "file",
	sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false },
	entryDomain: null,
	tunnel: { enabled: false, state: "off", mode: "quick", url: null, failures: 0, rendezvous: { state: "off" }, binary: null, named: {} },
	workspaceRoot: "/tmp/ws-quota",
	push: { publicKey: "pk" },
	seq: 1,
};

const agents = [
	{ id: "a_agy", name: "反重力助理", avatar: "🚀", color: "#6366f1", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity", id: "claude-sonnet-4-5" }, model_provider: "antigravity", model_id: "claude-sonnet-4-5", workspace: "/tmp/a1", conversation_id: "c_agy" },
	{ id: "a_codex", name: "Codex 助理", avatar: "⚡", color: "#0ea5e9", persona: "", description: "", status: "idle", unread: 0, model: { provider: "codex", id: "gpt-5.3-codex" }, model_provider: "codex", model_id: "gpt-5.3-codex", workspace: "/tmp/a2", conversation_id: "c_codex" },
	{ id: "a_passive_empty", name: "直连空态", avatar: "🫧", color: "#10b981", persona: "", description: "", status: "idle", unread: 0, model: { provider: "openai-codex", id: "gpt-5-codex" }, model_provider: "openai-codex", model_id: "gpt-5-codex", workspace: "/tmp/a3", conversation_id: "c_passive_empty" },
	{ id: "a_passive_ok", name: "Claude 限额", avatar: "🧠", color: "#f59e0b", persona: "", description: "", status: "idle", unread: 0, model: { provider: "claude-code", id: "claude-sonnet-4-5" }, model_provider: "claude-code", model_id: "claude-sonnet-4-5", workspace: "/tmp/a4", conversation_id: "c_passive_ok" },
	{ id: "a_mock", name: "Mock 助理", avatar: "🧪", color: "#71717a", persona: "", description: "", status: "idle", unread: 0, model: { provider: "mock", id: "mock" }, model_provider: "mock", model_id: "mock", workspace: "/tmp/a5", conversation_id: "c_mock" },
	{ id: "a_custom", name: "中转站助理", avatar: "🔀", color: "#8b5cf6", persona: "", description: "", status: "idle", unread: 0, model: { provider: "custom-relay", id: "deepseek-v3" }, model_provider: "custom-relay", model_id: "deepseek-v3", workspace: "/tmp/a6", conversation_id: "c_custom" },
	{ id: "a_expired", name: "过期账号", avatar: "⏳", color: "#ef4444", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity-expired", id: "gemini-3-pro" }, model_provider: "antigravity-expired", model_id: "gemini-3-pro", workspace: "/tmp/a7", conversation_id: "c_expired" },
	{ id: "a_error", name: "错误渠道", avatar: "⚠️", color: "#dc2626", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity-error", id: "gemini-3-pro" }, model_provider: "antigravity-error", model_id: "gemini-3-pro", workspace: "/tmp/a8", conversation_id: "c_error" },
	{ id: "a_agy_gemini", name: "反重力 Gemini", avatar: "💎", color: "#2563eb", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity-gemini", id: "gemini-3-pro" }, model_provider: "antigravity-gemini", model_id: "gemini-3-pro", workspace: "/tmp/a9", conversation_id: "c_agy_gemini" },
	{ id: "a_agy_4", name: "反重力四项", avatar: "✨", color: "#7c3aed", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity-4", id: "gemini-3-pro" }, model_provider: "antigravity-4", model_id: "gemini-3-pro", workspace: "/tmp/a10", conversation_id: "c_agy_4" },
	{ id: "a_active_5", name: "主动五项渠道", avatar: "📊", color: "#0284c7", persona: "", description: "", status: "idle", unread: 0, model: { provider: "antigravity-active", id: "claude-sonnet-4-5" }, model_provider: "antigravity-active", model_id: "claude-sonnet-4-5", workspace: "/tmp/a11", conversation_id: "c_active_5" },
];

const futureIso = (hours) => new Date(Date.now() + hours * 3600_000).toISOString();
const nowTs = new Date(2026, 11, 1, 14, 35, 0).getTime();

let agyRefreshCount = 0;
let codexRefreshCount = 0;
const quotaRequests = [];

const makeQuotas = () => ({
	antigravity: {
		provider: "antigravity",
		mode: "unsupported",
		status: "unavailable",
		reason: "official_unsupported",
		message: "官方未提供额度查询",
		fetchedAt: null,
		cached: false,
		windows: [],
	},
	"antigravity-active": {
		provider: "antigravity-active",
		mode: "active",
		status: "ok",
		tier: "Pro",
		fetchedAt: nowTs,
		cached: false,
		windows: [
			{ id: "gemini-pro", label: "Gemini Pro", remainingFraction: 0.35, resetTime: futureIso(4) },
			{ id: "gemini-flash", label: "Gemini Flash", remainingFraction: 0.15, resetTime: futureIso(2) },
			// 故意把周额度放前面，验证前端会将「5 小时额度」排在「周额度」之前且周额度无假重置时间
			{ id: "claude-gpt-weekly", label: "Claude & GPT · 周额度", remainingFraction: 0.62, resetTime: null, current: true },
			{ id: "claude-gpt-5h", label: "Claude & GPT · 5 小时额度", remainingFraction: 0.85, resetTime: futureIso(3), current: true },
			{ id: "image-gen", label: "图像生成额度", remainingFraction: 0.62, resetTime: futureIso(12) },
		],
	},
	"antigravity-gemini": {
		provider: "antigravity-gemini",
		mode: "active",
		status: "ok",
		tier: "Pro",
		fetchedAt: nowTs,
		cached: false,
		windows: [
			{ id: "gemini-pro", label: "Gemini Pro", remainingFraction: 0.35, resetTime: futureIso(4), current: true },
			{ id: "gemini-flash", label: "Gemini Flash", remainingFraction: 0.15, resetTime: futureIso(2) },
			{ id: "claude-gpt-weekly", label: "Claude & GPT · 周额度", remainingFraction: 0.62, resetTime: "1970-01-01T00:00:00Z" },
			{ id: "claude-gpt-5h", label: "Claude & GPT · 5 小时额度", remainingFraction: 0.85, resetTime: futureIso(3) },
			{ id: "image-gen", label: "图像生成额度", remainingFraction: 0.62, resetTime: futureIso(12) },
		],
	},
	"antigravity-4": {
		provider: "antigravity-4",
		mode: "active",
		status: "ok",
		tier: "Pro",
		fetchedAt: nowTs,
		cached: false,
		windows: [
			{ id: "gemini-pro", label: "Gemini Pro", remainingFraction: 0.35, resetTime: futureIso(4), current: true },
			{ id: "gemini-flash", label: "Gemini Flash", remainingFraction: 0.15, resetTime: futureIso(2) },
			{ id: "claude-gpt-weekly", label: "Claude & GPT · 周额度", remainingFraction: 0.62, resetTime: "1970-01-01T00:00:00Z" },
			{ id: "claude-gpt-5h", label: "Claude & GPT · 5 小时额度", remainingFraction: 0.85, resetTime: futureIso(3) },
		],
	},
	codex: {
		provider: "codex",
		mode: "active",
		status: "ok",
		tier: "Plus",
		fetchedAt: nowTs,
		cached: false,
		windows: [
			{ id: "5h", label: "5 小时额度", remainingFraction: 0.78, resetTime: futureIso(2.5), current: true },
			{ id: "weekly", label: "周额度", remainingFraction: 0.42, resetTime: futureIso(48) },
		],
	},
	"openai-codex": {
		provider: "openai-codex",
		mode: "passive",
		status: "empty",
		fetchedAt: null,
		cached: false,
		windows: [],
		message: "发送消息后会自动显示最近一次限额",
	},
	"claude-code": {
		provider: "claude-code",
		mode: "passive",
		status: "ok",
		fetchedAt: nowTs,
		cached: false,
		windows: [
			{ id: "5h", label: "5 小时限额", remainingFraction: 0.64, resetTime: futureIso(3.5), current: true },
			{ id: "7d", label: "7 天限额", remainingFraction: 0.91, resetTime: futureIso(96) },
		],
	},
	mock: { provider: "mock", mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] },
	"custom-relay": { provider: "custom-relay", mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] },
	"antigravity-expired": { provider: "antigravity-expired", mode: "active", status: "expired", tier: "Pro", fetchedAt: nowTs, cached: false, windows: [], message: "Antigravity 登录已过期，请前往设置重新登录。" },
	"antigravity-error": { provider: "antigravity-error", mode: "active", status: "error", fetchedAt: nowTs, cached: false, windows: [], message: "暂时连不上额度服务，请稍后点击刷新重试。" },
});

const modelsList = agents.map((a) => ({
	provider: a.model.provider,
	providerName: a.name,
	id: a.model.id,
	name: a.model.id,
	api: "openai-completions",
	contextWindow: 200_000,
	maxTokens: 16_384,
	reasoning: true,
	input: ["text", "image"],
}));

const registryProviders = [
	{ id: "antigravity", name: "Antigravity", kind: "builtin", configured: true, protocols: ["antigravity"], models: [{ provider: "antigravity", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", type: "chat", capabilities: ["chat", "vision"], protocol: "antigravity", confirmed: true, inferred: [], source: "local", configured: true }] },
	{ id: "codex", name: "Codex", kind: "builtin", configured: true, protocols: ["openai-codex-responses"], models: [{ provider: "codex", id: "gpt-5.3-codex", name: "GPT-5.3 Codex", type: "chat", capabilities: ["chat"], protocol: "openai-codex-responses", confirmed: true, inferred: [], source: "local", configured: true }] },
];

let browser;
const errors = [];
const unmockedPaths = [];
try {
	browser = await chromium.launch({
		executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		headless: true,
	});
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", serviceWorkers: "block" });
	await context.addInitScript(() => {
		if (!localStorage.getItem("pia.theme")) localStorage.setItem("pia.theme", "dark");
		localStorage.setItem("pia.skin", "default");
		for (const k of ["confirm", "alert", "prompt"]) {
			window[k] = () => {
				window.__nativeDialogs = (window.__nativeDialogs ?? 0) + 1;
				return k === "confirm" ? false : null;
			};
		}
	});
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	page.on("pageerror", (e) => errors.push(e.stack || e.message));
	const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
	let contextDelayMs = 0;
	let quotaDelayMs = 0;
	let quotaOverride = null;
	let activeWs = null;
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const quotaReady = (root = page) => root.locator('[data-testid="context-quota-section"]:not([data-status="loading"])');

	await page.routeWebSocket("**/ws", (ws) => {
		activeWs = ws;
		ws.send(JSON.stringify({ type: "hello" }));
		ws.onMessage(() => {});
	});

	await page.route("**/api/**", async (route) => {
		const req = route.request();
		const u = new URL(req.url());
		const path = u.pathname;
		const method = req.method();
		if (path === "/api/system") return json(route, system);
		if (path === "/api/agents") return json(route, agents);
		if (path === "/api/agent-folders") return json(route, []);
		if (path === "/api/rooms") return json(route, []);
		if (path === "/api/downloads") return json(route, { items: [] });
		if (path === "/api/themes") return json(route, { themes: [], themesDir: "/tmp/themes" });
		if (path === "/api/models") return json(route, modelsList);
		if (path === "/api/models/picks") return json(route, { picks: [] });
		if (path === "/api/models/defaults") return json(route, { defaultModel: system.defaultModel, visionModel: null });
		if (path === "/api/models/registry") return json(route, { providers: registryProviders });
		if (path === "/api/models/custom") return json(route, { providers: [], apis: [{ id: "openai-completions", label: "OpenAI 兼容" }], classifierProtocols: [] });
		if (path === "/api/models/providers") return json(route, []);
		if (path === "/api/image-models") return json(route, { kinds: [], providers: [], models: [], default: null, reusable: [] });
		if (path === "/api/model-strengths") return json(route, { labels: [], models: [] });
		if (path === "/api/host-control") return json(route, { settings: { enabled: false, agents: "all", apps: [], workspaceFiles: false, tiers: {}, defaultTier: "bounded" }, tiers: {}, status: { enabled: false, tiers: {}, paused: false, daemon: { state: "off", detail: "" }, platform: "darwin", installed: false, version: "" }, manifest: "", manifestHash: "", permissions: null, activity: { active: false, agent: null, summary: null } });
		if (path === "/api/remote-peers") return json(route, { peers: [] });
		if (/^\/api\/agents\/[^/]+\/delegations$/.test(path)) return json(route, { delegations: [] });
		if (path.startsWith("/api/proactive/inbox")) return json(route, { items: [], count: 0, defaultLevel: "normal" });
		if (/^\/api\/agents\/[^/]+\/conversations$/.test(path)) {
			const aid = path.split("/")[3];
			const ag = agents.find((a) => a.id === aid);
			return json(route, { current: ag?.conversation_id ?? "c_agy", items: [{ id: ag?.conversation_id ?? "c_agy", title: "当前对话", updated_at: Date.now() }] });
		}
		if (/^\/api\/agents\/[^/]+\/messages$/.test(path)) return json(route, []);
		if (/^\/api\/subagents/.test(path)) return json(route, []);
		if (/^\/api\/conversations\/[^/]+\/context$/.test(path)) {
			if (contextDelayMs > 0) await sleep(contextDelayMs);
			const cid = path.split("/")[3];
			const ag = agents.find((a) => a.conversation_id === cid) ?? agents[0];
			return json(route, {
				tokens: 24_500,
				contextWindow: 200_000,
				percent: 12,
				model: { provider: ag.model.provider, providerName: ag.name, id: ag.model.id, name: ag.model.id },
				session: { tokens: { input: 18_200, output: 6_300, cacheRead: 12_000, cacheWrite: 1_500, total: 38_000 }, cost: 0.0123, userMessages: 3, assistantMessages: 3, toolCalls: 2 },
			});
		}
		if (path === "/api/models/codex") {
			return json(route, { installed: true, loggedIn: true, registered: true, platformSupported: true, version: "0.2.1", authType: "terminal" });
		}
		if (path === "/api/models/antigravity") {
			return json(route, {
				installed: true,
				loggedIn: true,
				registered: true,
				platformSupported: true,
				version: "1.0.0",
				authMode: "official-cli",
				needsLogin: false,
				account: { profileId: "acct_g1", label: "官方主号" },
				proxy: { enabled: false, ready: true, reason: null },
				quota: { available: false, reason: "official-unsupported" },
				legacy: { rtImport: "deprecated" },
			});
		}
		if (path === "/api/agy-rt-import") {
			return json(route, {
				available: true,
				canAdd: true,
				canSwitch: true,
				canGoogleLogin: true,
				current: "acct_g1",
				accounts: [{ subject: "acct_g1", email: "official-current@fixture.test", label: "官方主号", source: "google", state: "ready" }],
			});
		}
		if (path === "/api/agy-rt-import/quota") {
			return json(route, { available: false, reason: "official_unsupported", buckets: [] });
		}
		if (/^\/api\/models\/[^/]+$/.test(path)) {
			return json(route, { installed: false, loggedIn: false, registered: false, platformSupported: true });
		}
		if (path === "/api/quota" && method === "GET") {
			const provider = u.searchParams.get("provider") ?? "";
			const model = u.searchParams.get("model") ?? "";
			quotaRequests.push({ type: "GET", provider, model });
			if (quotaDelayMs > 0) await sleep(quotaDelayMs);
			if (quotaOverride) {
				const ov = typeof quotaOverride === "function" ? quotaOverride(provider, model) : quotaOverride;
				if (ov) return json(route, ov.body, ov.httpStatus ?? 200);
			}
			return json(route, makeQuotas()[provider] ?? { provider, mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] });
		}
		if (path === "/api/quota/refresh" && method === "POST") {
			const body = req.postDataJSON() ?? {};
			quotaRequests.push({ type: "POST", provider: body.provider ?? "", model: body.model ?? "" });
			const baseSnap = structuredClone(makeQuotas()[body.provider]);
			if (body.provider === "antigravity-active") {
				agyRefreshCount++;
				baseSnap.cached = agyRefreshCount >= 2;
				const target = baseSnap.windows.find((w) => w.id === "claude-gpt-5h");
				if (target) target.remainingFraction = 0.72;
				return json(route, baseSnap);
			}
			if (body.provider === "codex") {
				codexRefreshCount++;
				baseSnap.cached = codexRefreshCount >= 2;
				baseSnap.windows[0].remainingFraction = 0.65;
				return json(route, baseSnap);
			}
			return json(route, baseSnap ?? { provider: body.provider ?? "", mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] });
		}
		unmockedPaths.push(`${method} ${path}`);
		return json(route, {});
	});

	const selectAgent = async (agent) => {
		await page.goto(`${base}/?agent=${agent.id}`);
		await page.getByTestId("context-ring").waitFor();
	};

	const openRing = async () => {
		await page.getByTestId("context-ring").click();
		const pop = page.getByTestId("context-pop");
		await waitStable(page, pop);
		return pop;
	};

	const assertPopFits = async (label, pop) => {
		const metrics = await page.evaluate(() => {
			const popEl = document.querySelector('[data-testid="context-pop"]');
			const compactEl = document.querySelector('[data-testid="context-compact"]');
			const pr = popEl?.getBoundingClientRect();
			const cr = compactEl?.getBoundingClientRect();
			return {
				vw: innerWidth,
				vh: innerHeight,
				scrollW: document.documentElement.scrollWidth,
				pop: pr ? { x: pr.x, y: pr.y, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height } : null,
				compact: cr ? { y: cr.y, bottom: cr.bottom, height: cr.height } : null,
			};
		});
		assert.ok(metrics.scrollW <= metrics.vw + 1, `${label} 横向溢出: ${JSON.stringify(metrics)}`);
		assert.ok(metrics.pop && metrics.pop.x >= -1 && metrics.pop.y >= -1 && metrics.pop.right <= metrics.vw + 1 && metrics.pop.bottom <= metrics.vh + 1, `${label} 弹窗越界: ${JSON.stringify(metrics)}`);
		assert.ok(metrics.compact && metrics.compact.bottom <= metrics.pop.bottom + 1 && metrics.compact.bottom <= metrics.vh + 1, `${label} 整理按钮被裁切: ${JSON.stringify(metrics)}`);
		await pop.getByTestId("context-compact").waitFor();
	};

	// 1) 未点开圆圈时不发 /api/quota；点开 antigravity 后发 GET ?provider=antigravity&model=...，展示「官方未提供额度查询」
	await selectAgent(agents[0]);
	assert.equal(quotaRequests.length, 0, "未点开上下文圆圈不得提前请求 /api/quota");
	let pop = await openRing();
	const secAgy = quotaReady(pop);
	await secAgy.waitFor();
	assert.equal(quotaRequests[0].type, "GET");
	assert.equal(quotaRequests[0].provider, "antigravity");
	assert.equal(quotaRequests[0].model, "claude-sonnet-4-5");
	assert.equal(await secAgy.getAttribute("data-mode"), "active");
	assert.equal(await secAgy.getAttribute("data-status"), "unavailable");
	assert.equal(await secAgy.getAttribute("data-reason"), "official_unsupported");
	assert.match(await secAgy.innerText(), /官方暂未提供额度查询/);
	assert.doesNotMatch(await secAgy.innerText(), /官方未提供额度查询/);
	assert.equal(await secAgy.getByTestId("context-quota-refresh").count(), 0);
	assert.doesNotMatch(await secAgy.innerText(), /0%/);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "dark");
	await assertPopFits("desktop-agy-dark", pop);
	await stableShot(page, pop, join(shots, "01-ctx-quota-agy-dark.png"));

	// 1a) active 模式五项窗口：排序（5 小时额度在前）、空 resetTime、默认折叠其余 2 项、刷新与冷却、三档语义色与收起
	await selectAgent(agents[10]);
	pop = await openRing();
	const secActive = quotaReady(pop);
	await secActive.waitFor();
	assert.equal(await secActive.getAttribute("data-mode"), "active");
	assert.match(await secActive.innerText(), /Pro/);
	const windowIds = await secActive.locator('[data-testid^="context-quota-window-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
	assert.deepEqual(windowIds, ["context-quota-window-claude-gpt-5h", "context-quota-window-claude-gpt-weekly", "context-quota-window-gemini-pro"]);
	const secText = await secActive.innerText();
	assert.ok(secText.indexOf("Claude & GPT · 5 小时额度") < secText.indexOf("Claude & GPT · 周额度"), "5 小时额度必须排在周额度前面");
	const row5h = await secActive.getByTestId("context-quota-window-claude-gpt-5h").innerText();
	const rowWeekly = await secActive.getByTestId("context-quota-window-claude-gpt-weekly").innerText();
	assert.match(row5h, /重置/);
	assert.doesNotMatch(rowWeekly, /重置/, "周额度 resetTime=null 时不得出现误导的「重置」字样");
	await secActive.getByTestId("context-quota-expand").waitFor();
	assert.match(await secActive.getByTestId("context-quota-expand").innerText(), /展开其余 2 项/);

	// 点击刷新：第 1 次更新为 72%，第 2 次返回 cached=true 显示「刚刚刷新过」
	await secActive.getByTestId("context-quota-refresh").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-window-claude-gpt-5h"]')?.textContent?.includes("72%"));
	await secActive.getByTestId("context-quota-refresh").click();
	await secActive.getByTestId("context-quota-notice").waitFor();
	assert.match(await secActive.getByTestId("context-quota-notice").innerText(), /刚刚刷新过/);
	await secActive.getByTestId("context-quota-expand").click();
	await secActive.getByTestId("context-quota-window-gemini-flash").waitFor();
	await secActive.getByTestId("context-quota-window-image-gen").waitFor();
	const expandedIds = await secActive.locator('[data-testid^="context-quota-window-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
	assert.deepEqual(expandedIds, ["context-quota-window-claude-gpt-5h", "context-quota-window-claude-gpt-weekly", "context-quota-window-gemini-pro", "context-quota-window-gemini-flash", "context-quota-window-image-gen"]);
	const barColors = await secActive.locator("[data-quota-bar]").evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
	assert.equal(new Set(barColors).size, 3, `72%/62%/35%/15% 应对应绿/琥珀/红三档语义色: ${JSON.stringify(barColors)}`);
	assert.match(await secActive.getByTestId("context-quota-expand").innerText(), /收起/);
	await secActive.getByTestId("context-quota-expand").click();
	assert.equal(await secActive.locator('[data-testid^="context-quota-window-"]').count(), 3, "收起后应回到 3 项");

	// 1b) 折叠边界：第 3 与第 4 项同组（「Claude & GPT · 5 小时额度」与「Claude & GPT · 周额度」）时默认展示 4 项，不把同一组拆半
	await selectAgent(agents[8]);
	pop = await openRing();
	const secBoundary5 = quotaReady(pop);
	await secBoundary5.waitFor();
	assert.deepEqual(
		await secBoundary5.locator('[data-testid^="context-quota-window-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid"))),
		["context-quota-window-gemini-pro", "context-quota-window-gemini-flash", "context-quota-window-claude-gpt-5h", "context-quota-window-claude-gpt-weekly"],
	);
	assert.doesNotMatch(await secBoundary5.getByTestId("context-quota-window-claude-gpt-weekly").innerText(), /重置|1月1日/);
	assert.match(await secBoundary5.getByTestId("context-quota-expand").innerText(), /展开其余 1 项/);

	await selectAgent(agents[9]);
	pop = await openRing();
	const secBoundary4 = quotaReady(pop);
	await secBoundary4.waitFor();
	assert.equal(await secBoundary4.locator('[data-testid^="context-quota-window-"]').count(), 4);
	assert.equal(await secBoundary4.getByTestId("context-quota-expand").count(), 0, "仅剩 0 项隐藏时不显示展开按钮");

	// 2) 切到浅色模式，验证 codex（5 小时额度 + 周额度 + Plus + 刷新）
	await page.evaluate(() => localStorage.setItem("pia.theme", "light"));
	await selectAgent(agents[1]);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
	pop = await openRing();
	const secCodex = quotaReady(pop);
	await secCodex.waitFor();
	assert.match(await secCodex.innerText(), /Plus/);
	assert.match(await secCodex.innerText(), /5 小时额度/);
	assert.match(await secCodex.innerText(), /周额度/);
	await assertPopFits("desktop-codex-light", pop);
	await secCodex.getByTestId("context-quota-refresh").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-window-5h"]')?.textContent?.includes("65%"));
	await stableShot(page, pop, join(shots, "02-ctx-quota-codex-light.png"));

	// 验证设置 › 模型与渠道里的 Codex 卡片与 Antigravity 卡片（官方未提供额度查询）
	await page.goto(`${base}/?settings=models`);
	await page.getByTestId("cli-nav-codex").click();
	await quotaReady(page.getByTestId("codex-card")).waitFor();
	assert.match(await quotaReady(page.getByTestId("codex-card")).innerText(), /5 小时额度/);
	await page.getByTestId("cli-nav-antigravity").click();
	const agyCard = page.getByTestId("antigravity-card");
	await agyCard.getByTestId("agy-accounts-quota-unsupported").waitFor();
	assert.match(await agyCard.getByTestId("agy-accounts-quota-unsupported").innerText(), /官方暂未提供额度查询/);
	assert.doesNotMatch(await agyCard.getByTestId("agy-accounts-quota-unsupported").innerText(), /官方未提供额度查询/);
	assert.doesNotMatch(await agyCard.innerText(), /5 小时额度|用 RT 导入账号/);
	assert.equal(await agyCard.getByTestId("agy-quota-refresh-all").count(), 0);

	await checkInlineAccounts(page, base, root);

	// 3) passive 模式：empty 态安静中文说明 & ok 态限额进度条 + 更新于 HH:mm（均无刷新按钮）
	await selectAgent(agents[2]);
	pop = await openRing();
	const secPassiveEmpty = quotaReady(pop);
	await secPassiveEmpty.waitFor();
	assert.equal(await secPassiveEmpty.getAttribute("data-mode"), "passive");
	assert.equal(await secPassiveEmpty.getAttribute("data-status"), "empty");
	assert.equal(await secPassiveEmpty.getByTestId("context-quota-refresh").count(), 0, "passive 模式不显示刷新按钮");
	assert.match(await secPassiveEmpty.getByTestId("context-quota-message").innerText(), /发送消息后会自动显示最近一次限额/);

	await selectAgent(agents[3]);
	pop = await openRing();
	const secPassiveOk = quotaReady(pop);
	await secPassiveOk.waitFor();
	assert.equal(await secPassiveOk.getAttribute("data-mode"), "passive");
	assert.equal(await secPassiveOk.getByTestId("context-quota-refresh").count(), 0);
	assert.match(await secPassiveOk.innerText(), /渠道限额/);
	assert.match(await secPassiveOk.innerText(), /最近对话/);
	assert.match(await secPassiveOk.getByTestId("context-quota-updated").innerText(), /更新于 \d{2}:\d{2}/);
	await assertPopFits("desktop-passive-ok", pop);
	await stableShot(page, pop, join(shots, "03-ctx-quota-passive.png"));

	// 4) unsupported 模式（mock & 自定义中转）：不渲染 context-quota-section
	for (const ag of [agents[4], agents[5]]) {
		await selectAgent(ag);
		pop = await openRing();
		await pop.getByTestId("context-compact").waitFor();
		assert.equal(await pop.getByTestId("context-quota-section").count(), 0, `${ag.id} 不得渲染 context-quota-section`);
	}

	// 5) expired & error 状态：友好中文提示，不崩溃
	await selectAgent(agents[6]);
	pop = await openRing();
	await quotaReady(pop).waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").getAttribute("data-status"), "expired");
	assert.match(await pop.getByTestId("context-quota-message").innerText(), /过期/);

	await selectAgent(agents[7]);
	pop = await openRing();
	await quotaReady(pop).waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").getAttribute("data-status"), "error");
	assert.match(await pop.getByTestId("context-quota-message").innerText(), /刷新重试/);

	// 6) 手机窄屏 390×844：完全在视口内、无横向溢出、不裁切整理按钮
	await page.setViewportSize({ width: 390, height: 844 });
	await selectAgent(agents[0]);
	pop = await openRing();
	await quotaReady(pop).waitFor();
	await assertPopFits("mobile-390-agy", pop);
	await stableShot(page, pop, join(shots, "04-ctx-quota-mobile-390.png"));
	await selectAgent(agents[1]);
	pop = await openRing();
	await quotaReady(pop).waitFor();
	await assertPopFits("mobile-390-codex", pop);

	// 7) 首帧直出、冷加载占位、内存缓存秒显与 running 切换不卸载闪烁
	await runInstantLoadingChecks({
		page,
		agents,
		makeQuotas,
		quotaRequests,
		openRing,
		selectAgent,
		quotaReady,
		setDelays: ({ contextMs, quotaMs }) => {
			contextDelayMs = contextMs;
			quotaDelayMs = quotaMs;
		},
		setOverride: (fn) => { quotaOverride = fn; },
		getWs: () => activeWs,
	});

	assert.equal(await page.evaluate(() => window.__nativeDialogs ?? 0), 0, "不得调用原生 dialog");
	assert.deepEqual(errors, [], `不应有 pageerror: ${errors.join("; ")}`);
	console.log("PASS 上下文圆圈多渠道额度 UI：按需请求 / active 刷新与冷却 / 折叠展开 / passive 限额 / unsupported 隐藏 / expired+error / Codex 卡片 / 桌面浅深色与 390 窄屏");
} catch (err) {
	const page0 = browser?.contexts?.()?.[0]?.pages?.()?.[0];
	const bodyText = await page0?.locator("body")?.innerText?.().catch(() => "");
	console.error("CONTEXT RING DIAGNOSTIC url:", page0?.url?.(), "unmockedPaths:", unmockedPaths, "errors:", errors, "body:", bodyText?.slice(0, 1500));
	throw err;
} finally {
	await browser?.close();
	web.close();
}
