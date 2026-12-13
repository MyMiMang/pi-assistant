import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { buildFrontendTestBundle, findChromeExecutable, SRC_DIR } from "./browser-test-harness.ts";

const HARNESS = `
import React from "react";
import { createRoot } from "react-dom/client";
import Settings from "./components/Settings";
import { useStore } from "./store";

(window as any).__api = {
	useStore,
	rect: (sel: string) => {
		const el = document.querySelector(sel) as HTMLElement | null;
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
	},
	overflow: () => {
		const content = document.querySelector('[data-testid="settings-content"]') as HTMLElement | null;
		return {
			docScrollW: document.documentElement.scrollWidth,
			innerW: window.innerWidth,
			contentScrollW: content?.scrollWidth ?? 0,
			contentClientW: content?.clientWidth ?? 0,
		};
	},
	focusState: () => {
		const active = document.activeElement as HTMLElement | null;
		const dlg = document.querySelector('[data-testid="settings-dialog"]');
		return {
			testId: active?.getAttribute("data-testid") ?? "",
			tag: active?.tagName ?? "",
			insideDialog: Boolean(dlg && active && dlg.contains(active)),
		};
	},
};

function Harness() {
	return (
		<div style={{ height: "100%", width: "100%" }}>
			<button type="button" data-testid="bg-trigger">打开设置</button>
			<Settings />
		</div>
	);
}

createRoot(document.getElementById("app")!).render(<Harness />);
`;

test("真实无头 Chromium：全屏设置页 1920 宽屏空间利用、初始无黑框焦点、Host 输入宽与 390 手机零溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"components/Settings.tsx",
		"components/SettingsShell.tsx",
		"components/ModelServices.tsx",
		"components/OfficialChannelDetail.tsx",
		"components/CustomChannelDetail.tsx",
		"components/CustomChannelConnection.tsx",
		"components/CliAgentCard.tsx",
		"components/AgyAccountsSection.tsx",
		"components/AgyAccountRow.tsx",
		"components/EgressProxySettings.tsx",
		"components/EgressProxyNodeCard.tsx",
		"components/EgressChannelSection.tsx",
		"components/HostControl.tsx",
		"components/FastExecutorSetting.tsx",
		"components/VoiceSettings.tsx",
		"components/LocalAsrModels.tsx",
		"components/DefaultVoicePrep.tsx",
		"components/Usage.tsx",
		"components/AppearanceTab.tsx",
		"components/DesktopSettings.tsx",
		"components/SkillsTab.tsx",
		"components/ExtensionsTab.tsx",
		"components/Channels.tsx",
		"components/Email.tsx",
		"components/PetSettings.tsx",
		"components/ChatSettings.tsx",
		"components/Downloads.tsx",
		"components/ui.tsx",
	]);
	const extraCss = readFileSync(join(SRC_DIR, "themes/remote-peer.css"), "utf8");

	const sys = {
		serverId: "srv1",
		deviceId: "dev1",
		local: true,
		owner: true,
		onboarded: true,
		modelReady: true,
		modelSetupDone: true,
		pi: { compatible: true, message: "ok" },
		app: { version: "0.1.0", launcher: "source" },
		credentialBackend: "file",
		workspaceRoot: "/tmp",
		tunnel: { enabled: false, state: "off", mode: "quick", rendezvous: { state: "ok" }, named: {} },
		sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false },
	};
	const registry = {
		providers: [
			{
				id: "openai",
				name: "OpenAI",
				kind: "builtin",
				configured: true,
				models: [
					{ provider: "openai", id: "gpt-4o", name: "GPT-4o", type: "chat", capabilities: ["chat", "vision"] },
					{ provider: "openai", id: "gpt-4o-mini", name: "GPT-4o Mini", type: "chat", capabilities: ["chat"] },
				],
			},
		],
		defaultModel: { provider: "openai", id: "gpt-4o" },
	};
	const egressSnapshot = {
		available: true,
		proxies: [
			{ id: "px-1", name: "日本东京节点", protocol: "socks5", host: "198.51.100.10", port: 1080, username: "u1", hasPassword: true, forceIpv4: false, lockedIp: "198.51.100.10", lockedCountry: "JP", lockedRegion: null, lockedTimezone: null, createdAt: 1, updatedAt: 1, usedBy: [{ channel: "claude", scope: "default", enabled: true }] },
			{ id: "px-2", name: "新加坡备用节点", protocol: "http", host: "198.51.100.20", port: 8080, username: "", hasPassword: false, forceIpv4: false, lockedIp: null, lockedCountry: null, lockedRegion: null, lockedTimezone: null, createdAt: 1, updatedAt: 1, usedBy: [] },
		],
		probes: {},
		bindings: {
			claude: { enabled: true, proxyId: "px-1", lockExitIp: true, blockUnsupportedRegion: true, syncTimezoneLang: true, maxConcurrency: 2 },
			antigravity: { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: 2, accountProxyIds: {} },
		},
		activeProxyIds: ["px-1"],
	};
	const usageSummary = {
		hasAny: true,
		totals: { calls: 12, input: 12000, output: 4500, cacheRead: 3000, cacheWrite: 500, reasoning: 0, cost: 0.18, saved: 0.04, hitRate: 0.2, unknownCalls: 0 },
		daily: [
			{ day: "2026-12-10", cost: 0.05, calls: 4, input: 4000, output: 1500, cacheRead: 1000, cacheWrite: 0 },
			{ day: "2026-12-11", cost: 0.13, calls: 8, input: 8000, output: 3000, cacheRead: 2000, cacheWrite: 500 },
		],
		byModel: [{ provider: "openai", providerName: "OpenAI", model: "gpt-4o", calls: 12, input: 12000, output: 4500, cacheRead: 3000, cacheWrite: 500, cost: 0.18, saved: 0.04, hitRate: 0.2, unknownCalls: 0 }],
		byAgent: [{ id: "a1", name: "一号", calls: 12, input: 12000, output: 4500, cacheRead: 3000, cacheWrite: 500, cost: 0.18, saved: 0.04, hitRate: 0.2, unknownCalls: 0 }],
		byRoom: [],
	};
	const hostControl = {
		settings: { enabled: false, agents: "all", apps: [{ name: "TextEdit", id: "com.apple.TextEdit" }], workspaceFiles: true, defaultTier: "bounded", tiers: {} },
		tiers: {},
		status: { enabled: false, tiers: {}, paused: false, daemon: { state: "stopped", detail: "未启动" }, platform: "darwin", installed: true, version: "1.0" },
		manifest: "",
		manifestHash: "h1",
		permissions: { accessibility: "granted", screenRecording: "granted" },
		activity: null,
	};

	const server = createServer((req, res) => {
		const path = (req.url ?? "/").split("?")[0];
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return void res.end(`<!doctype html><html data-skin="default"><head><meta charset="utf-8"><style>${cssCode}\n${extraCss}\n:root{--pa-vvh:100vh}html,body,#app{height:100%;margin:0;overflow:hidden;}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`);
		}
		if (path === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			return void res.end(jsCode);
		}
		const json = (v: unknown, status = 200) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(v));
		};

		if (path === "/api/models/registry") return json(registry);
		if (path === "/api/models/providers") return json(registry.providers);
		if (path === "/api/models/custom") return json({ providers: [], apis: [], classifierProtocols: [] });
		if (path === "/api/models/presets") return json({ presets: [] });
		if (path === "/api/image-models") return json({ models: [], default: null, providers: [] });
		if (path === "/api/models/strengths") return json({ labels: [], models: [] });
		if (path === "/api/models/picks") return json({ picks: {} });
		if (path.startsWith("/api/models/")) return json({ installed: false, loggedIn: false, registered: false, platformSupported: true });
		if (path === "/api/audio/asr/providers") return json({ protocols: ["openai-audio-transcriptions"], providers: [] });
		if (path === "/api/audio/asr/source") return json({ source: null, options: [{ location: "local", provider: "local-sensevoice", model: "sv-small", name: "SenseVoice", protocol: "local-asr-http", availability: "not_installed", reason: "未安装", selected: false }] });
		if (path === "/api/local-models/asr/catalog") return json({ ok: true, hardware: { tier: "medium", tierNote: "推荐轻量模型" }, runtime: { engine: "sherpa", present: false, downloadBytes: 120_000_000 }, recommendedId: "sv-small", notes: [], models: [{ id: "sv-small", name: "SenseVoice Small", tier: "light", capabilities: ["中英日韩"], weightsBytes: 240_000_000, suggestedMemoryBytes: 1_000_000_000, memoryNote: "约 1 GB", installed: false, selected: false, recommended: true, available: true, install: { state: "idle" }, runtime: { state: "stopped", restarts: 0 }, source: { project: "SenseVoice", files: [] } }] });
		if (path === "/api/local-models/asr/default") return json({ ok: true, state: "not_installed", defaultModelId: "sv-small" });
		if (path === "/api/egress" || path === "/api/egress/pool") return json(egressSnapshot);
		if (path === "/api/host-control") return json(hostControl);
		if (path === "/api/fast-executor") return json({ settings: { enabled: false, provider: null, id: null, images: false }, models: [], effective: null });
		if (path === "/api/downloads") return json({ items: [] });
		if (path === "/api/usage/summary") return json(usageSummary);
		if (path === "/api/usage/settings") return json({ fx: { display: "CNY", rate: 7.2 }, prices: {}, models: [{ provider: "openai", providerName: "OpenAI", id: "gpt-4o", name: "GPT-4o", price: { input: 2.5, output: 10 }, source: "builtin", note: "内置价" }] });
		if (path === "/api/themes") return json({ themes: [] });
		return json({});
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

	const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
	try {
		const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
		page.setDefaultTimeout(8000);
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => {
			pageErrors.push(e.stack || e.message);
			console.error("[pageerror]", e.stack || e.message);
		});

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => Boolean((window as any).__api));

		// 初始化 store 并打开「模型与渠道」
		await page.evaluate((s) => {
			(window as any).__api.useStore.setState({
				system: s,
				agents: [{ id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "idle", unread: 0, system_prompt: "", workspace: "/tmp" }],
				rooms: [],
				current: "a1",
				room: null,
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 2 }] } },
				settings: "models",
			});
		}, sys);

		await page.getByTestId("model-services-panel").waitFor();
		await page.getByTestId("channel-detail-pane").waitFor();

		// 1. 1920×1080「模型与渠道」几何校验：消除左侧 260px 白沟 + 右栏宽度 >= 1100px + 零横向溢出
		const navRect = await page.evaluate(() => (window as any).__api.rect('[data-testid="settings-nav"]'));
		const modelsRect = await page.evaluate(() => (window as any).__api.rect('[data-testid="model-services"]'));
		const detailRect = await page.evaluate(() => (window as any).__api.rect('[data-testid="channel-detail-pane"]'));
		const ovModels1920 = await page.evaluate(() => (window as any).__api.overflow());

		assert.ok(navRect && modelsRect && detailRect, "应渲染设置导航、模型面板与右栏详情");
		const leftGap = modelsRect.left - navRect.right;
		assert.ok(leftGap >= 0 && leftGap <= 60, `内容区距左导航应 <= 60px（消除大白沟），实测 ${leftGap.toFixed(1)}px`);
		assert.ok(detailRect.width >= 1100, `1920 宽屏下 channel-detail-pane 应 >= 1100px，实测 ${detailRect.width.toFixed(1)}px`);
		assert.ok(ovModels1920.docScrollW <= ovModels1920.innerW + 1, `1920 模型页文档不应横向溢出：${JSON.stringify(ovModels1920)}`);
		assert.ok(ovModels1920.contentScrollW <= ovModels1920.contentClientW + 1, `1920 模型页内容区不应横向溢出：${JSON.stringify(ovModels1920)}`);

		// 2. 初始焦点校验：打开设置时「返回对话」不会自动获焦（无初始刺眼黑框），焦点在 settings-dialog 内且 Tab 正常循环
		const initFocus = await page.evaluate(() => (window as any).__api.focusState());
		assert.notEqual(initFocus.testId, "settings-back", "打开设置页不应自动把焦点放在返回对话按钮上");
		assert.equal(initFocus.insideDialog, true, `初始焦点应落在 settings-dialog 内，实测 ${JSON.stringify(initFocus)}`);
		await page.keyboard.press("Tab");
		const afterTab1 = await page.evaluate(() => (window as any).__api.focusState());
		assert.equal(afterTab1.insideDialog, true, "按 Tab 后焦点应留在 settings-dialog 内");
		assert.equal(afterTab1.testId, "settings-back", "首次按 Tab 应顺位进入返回对话按钮");
		for (let i = 0; i < 6; i++) {
			await page.keyboard.press("Tab");
			const st = await page.evaluate(() => (window as any).__api.focusState());
			assert.equal(st.insideDialog, true, `连续按 Tab 第 ${i + 2} 次焦点应始终锁在 settings-dialog 内`);
		}

		// 3. 1920×1080「操作这台电脑」手动添加应用两个输入框均 >= 100px（彻底消灭被压扁空方框）
		await page.locator('[data-testid="settings-nav"] [data-tab="host"]').click();
		await page.getByTestId("host-custom-app-row").waitFor();
		const appNameRect = await page.evaluate(() => (window as any).__api.rect('[data-testid="host-custom-app-name"]'));
		const appIdRect = await page.evaluate(() => (window as any).__api.rect('[data-testid="host-custom-app-id"]'));
		assert.ok(appNameRect && appIdRect, "应渲染手动添加应用两个输入框");
		assert.ok(appNameRect.width >= 100, `名称输入框宽应 >= 100px，实测 ${appNameRect.width.toFixed(1)}px`);
		assert.ok(appIdRect.width >= 100, `Bundle ID / 路径输入框宽应 >= 100px，实测 ${appIdRect.width.toFixed(1)}px`);

		// 4. 390×844 手机视口下 6 个核心设置页全部零横向溢出
		await page.setViewportSize({ width: 390, height: 844 });
		const mobilePages: Array<[string, string]> = [
			["models", "model-services"],
			["egress", "egress-proxy-settings"],
			["host", "host-settings"],
			["voice", "voice-source-status"],
			["usage", "usage-tab"],
			["appearance", "appearance-mode-light"],
		];
		for (const [tabKey, readyTestId] of mobilePages) {
			await page.evaluate((k) => (window as any).__api.useStore.setState({ settings: k }), tabKey);
			await page.getByTestId(readyTestId).waitFor();
			if (tabKey === "voice") {
				await page.getByTestId("voice-tab-local").click();
				await page.getByTestId("local-asr-models").waitFor();
			}
			const ov = await page.evaluate(() => (window as any).__api.overflow());
			assert.ok(ov.docScrollW <= ov.innerW + 1, `390px ${tabKey} 文档横向溢出：${JSON.stringify(ov)}`);
			assert.ok(ov.contentScrollW <= ov.contentClientW + 1, `390px ${tabKey} 内容区横向溢出：${JSON.stringify(ov)}`);
		}

		assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join("\n")}`);
	} finally {
		await browser.close();
		server.close();
	}
});
