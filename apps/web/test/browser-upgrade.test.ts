/**
 * 右侧内置浏览器升级、聊天外链默认内置打开偏好及 browser.opened 自动弹出单测：
 * - normalizeOpenBrowserUrl 域名补全 https:// 与非法协议/凭据拦截
 * - openLinksInBuiltInBrowser 偏好读写（默认 true）与订阅通知
 * - decideChatLinkRouting + handleExternalClick 外链路由判定与 Tauri/原生兜底
 * - decideBrowserOpenedAction + handleBrowserOpenedEvent + store 转发（尊重手动收起与窄屏）
 * - openUrlInBuiltInBrowser 成功切页与失败暴露「改用系统浏览器打开」兜底状态
 * - ChatSettings 与 BrowserWorkspace 空态表单渲染
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
		innerWidth: 1280,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		addEventListener: () => {},
		removeEventListener: () => {},
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null,
		addEventListener: () => {},
		removeEventListener: () => {},
	},
});

const links = await import("../src/browser-links.ts");
const ext = await import("../src/externalLinks.ts");
const bw = await import("../src/browser-workspace.ts");
const { ChatSettings } = await import("../src/components/ChatSettings.tsx");
const { BrowserWorkspace } = await import("../src/components/BrowserWorkspace.tsx");
const { useStore } = await import("../src/store.ts");

afterEach(() => {
	memStorage.clear();
	links.setOpenLinksInBuiltIn(true);
	bw.bindBrowserWorkspaceHost(null);
	bw.useBrowserLaunchStore.setState({ targets: {} });
	useStore.setState({ current: null, room: null, rooms: [], settings: null, convs: {} });
});

test("normalizeOpenBrowserUrl 域名自动补全 https://，拒绝非法协议/空值/凭据", () => {
	assert.deepEqual(links.normalizeOpenBrowserUrl("example.com"), { ok: true, url: "https://example.com/" });
	assert.deepEqual(links.normalizeOpenBrowserUrl("  docs.anthropic.com/en/docs  "), {
		ok: true,
		url: "https://docs.anthropic.com/en/docs",
	});
	assert.deepEqual(links.normalizeOpenBrowserUrl("localhost:3000/test"), {
		ok: true,
		url: "https://localhost:3000/test",
	});
	assert.deepEqual(links.normalizeOpenBrowserUrl("http://127.0.0.1:8080/a?x=1"), {
		ok: true,
		url: "http://127.0.0.1:8080/a?x=1",
	});

	for (const bad of [
		"",
		"   ",
		"javascript:alert(1)",
		"FILE:///etc/passwd",
		"data:text/html,<h1>x</h1>",
		"blob:https://example.com/1",
		"mailto:user@example.com",
		"https://user:pass@example.com",
		"https://example.com/with space",
		"hello",
		"//example.com",
	]) {
		const res = links.normalizeOpenBrowserUrl(bad);
		assert.equal(res.ok, false, `期望拦截非法输入: ${bad}`);
	}
});

test("openLinksInBuiltInBrowser 偏好读写默认为 true，支持持久化与切换", () => {
	assert.equal(links.loadOpenLinksInBuiltIn(stubStorage), true);
	links.saveOpenLinksInBuiltIn(false, stubStorage);
	assert.equal(stubStorage.getItem(links.OPEN_LINKS_IN_BUILTIN_KEY), "false");
	assert.equal(links.loadOpenLinksInBuiltIn(stubStorage), false);
	links.saveOpenLinksInBuiltIn(true, stubStorage);
	assert.equal(links.loadOpenLinksInBuiltIn(stubStorage), true);

	links.setOpenLinksInBuiltIn(false);
	assert.equal(links.getOpenLinksInBuiltIn(), false);
	links.setOpenLinksInBuiltIn(true);
	assert.equal(links.getOpenLinksInBuiltIn(), true);
});

test("外链点击路由：满足条件走 builtin，否则走系统浏览器或原生", async () => {
	const baseInput: Parameters<typeof links.decideChatLinkRouting>[0] = {
		href: "https://docs.anthropic.com/claude",
		pageOrigin: "http://127.0.0.1:8787",
		button: 0,
		detail: 1,
		defaultPrevented: false,
		metaKey: false,
		ctrlKey: false,
		shiftKey: false,
		altKey: false,
		selectionInLink: false,
		hasDownloadAttr: false,
		openLinksInBuiltIn: true,
		innerWidth: 1280,
		settingsOpen: false,
		activeAgentId: "a1",
		inChatContent: true,
	};
	assert.deepEqual(links.decideChatLinkRouting(baseInput), {
		route: "builtin",
		url: "https://docs.anthropic.com/claude",
		agentId: "a1",
	});

	for (const override of [
		{ metaKey: true },
		{ ctrlKey: true },
		{ shiftKey: true },
		{ altKey: true },
		{ button: 1 },
		{ detail: 2 },
		{ selectionInLink: true },
		{ hasDownloadAttr: true },
		{ openLinksInBuiltIn: false },
		{ innerWidth: 899 },
		{ settingsOpen: true },
		{ activeAgentId: null },
		{ inChatContent: false },
		{ href: "mailto:a@b.com" },
		{ href: "http://127.0.0.1:8787/settings" },
		{ href: "javascript:alert(1)" },
	]) {
		assert.deepEqual(
			links.decideChatLinkRouting({ ...baseInput, ...override }),
			{ route: "system_or_native" },
			JSON.stringify(override),
		);
	}

	const anchor = {
		getAttribute: (name: string) => (name === "href" ? "https://example.com/guide" : null),
		hasAttribute: () => false,
		closest: (sel: string) => (sel === "a[href]" ? anchor : sel.includes(".pa-md") ? ({} as Element) : null),
	} as unknown as Element;

	let prevented = 0;
	const openedBuiltIn: string[] = [];
	const invoked: unknown[] = [];

	const resBuiltIn = await ext.handleExternalClick(
		{ button: 0, detail: 1, target: anchor, preventDefault: () => void prevented++ },
		{
			invoke: async (cmd, args) => void invoked.push([cmd, args]),
			open: () => ({}),
			notify: () => {},
			pageOrigin: "http://127.0.0.1:8787",
			shouldOpenInBuiltIn: ({ anchor: a, url }) => links.isChatContentAnchor(a) && url.startsWith("https://"),
			openInBuiltIn: (url) => void openedBuiltIn.push(url),
		},
	);
	assert.equal(resBuiltIn, "builtin");
	assert.equal(prevented, 1);
	assert.deepEqual(openedBuiltIn, ["https://example.com/guide"]);
	assert.deepEqual(invoked, []);

	// 按住 Cmd 点击：走回系统浏览器（Tauri invoke），不进内置打开
	const resCmd = await ext.handleExternalClick(
		{ button: 0, detail: 1, metaKey: true, target: anchor, preventDefault: () => void prevented++ },
		{
			invoke: async (cmd, args) => void invoked.push([cmd, args]),
			open: () => ({}),
			notify: () => {},
			pageOrigin: "http://127.0.0.1:8787",
			shouldOpenInBuiltIn: () => true,
			openInBuiltIn: (url) => void openedBuiltIn.push(url),
		},
	);
	assert.equal(resCmd, "tauri");
	assert.equal(invoked.length, 1);
	assert.deepEqual(openedBuiltIn, ["https://example.com/guide"]);
});

test("browser.opened 自动弹出与手动收起 / 窄屏拦截及 store 事件转发", () => {
	const room = {
		id: "r1",
		name: "测试群",
		purpose: "",
		managerId: "a1",
		max_turns: 10,
		created_at: 1,
		members: [
			{ agentId: "a1", name: "甲", avatar: "🤖", color: "#000", role: "mgr", persona: "" },
			{ agentId: "a2", name: "乙", avatar: "🦊", color: "#000", role: "mem", persona: "", left: true },
		],
	};

	// 单聊命中
	assert.deepEqual(
		bw.decideBrowserOpenedAction({
			event: { type: "browser.opened", agentId: "a1", pageId: "p1", url: "https://example.com", source: "agent" },
			current: "a1",
			room: undefined,
			collapsed: false,
			innerWidth: 1280,
		}),
		{ shouldOpen: true, key: "browser:a1", agentIds: ["a1"], agentId: "a1", pageId: "p1" },
	);

	// 群聊活跃成员命中 / 已退出成员拦截
	assert.deepEqual(
		bw.decideBrowserOpenedAction({
			event: { type: "browser.opened", agentId: "a1", pageId: "p2", url: "https://example.com", source: "agent" },
			current: "other",
			room,
			collapsed: false,
			innerWidth: 1280,
		}),
		{ shouldOpen: true, key: "browser:room:r1", agentIds: ["a1"], agentId: "a1", pageId: "p2" },
	);
	assert.deepEqual(
		bw.decideBrowserOpenedAction({
			event: { type: "browser.opened", agentId: "a2", pageId: "p2", url: "https://example.com", source: "agent" },
			current: null,
			room,
			collapsed: false,
			innerWidth: 1280,
		}),
		{ shouldOpen: false },
	);

	// 手动收起不强弹、窄屏 < 768 不强弹、user 来源不弹
	for (const over of [
		{ collapsed: true },
		{ innerWidth: 767 },
		{ event: { type: "browser.opened" as const, agentId: "a1", pageId: "p1", url: "https://example.com", source: "user" as const } },
		{ current: "someone-else" },
	]) {
		assert.deepEqual(
			bw.decideBrowserOpenedAction({
				event: { type: "browser.opened", agentId: "a1", pageId: "p1", url: "https://example.com", source: "agent" },
				current: "a1",
				room: undefined,
				collapsed: false,
				innerWidth: 1280,
				...over,
			}),
			{ shouldOpen: false },
		);
	}

	// store.ts handle("browser.opened") 实际转发给宿主打开工作区
	const openedTabs: Array<{ key: string; agentIds: string[] }> = [];
	useStore.setState({ current: "a1", room: null, rooms: [], settings: null, convs: { a1: { current: "c1", items: [] } } });
	bw.bindBrowserWorkspaceHost({
		getStoreState: () => useStore.getState(),
		getCollapsed: () => false,
		getInnerWidth: () => 1280,
		openBrowserTab: (key, agentIds) => {
			openedTabs.push({ key, agentIds });
			return true;
		},
	});
	useStore.getState().handle({ type: "browser.opened", agentId: "a1", pageId: "p9", url: "https://example.com", source: "agent" });
	assert.deepEqual(openedTabs, [{ key: "browser:a1", agentIds: ["a1"] }]);
	assert.equal(bw.useBrowserLaunchStore.getState().targets["browser:a1"]?.pageId, "p9");
});

test("openUrlInBuiltInBrowser 成功切页与失败暴露系统浏览器兜底状态", async () => {
	useStore.setState({ current: "a1", room: null, rooms: [], settings: null, convs: { a1: { current: "c1", items: [] } } });
	const openedTabs: string[] = [];

	const okHost: bw.BrowserWorkspaceHost = {
		getStoreState: () => useStore.getState(),
		getCollapsed: () => false,
		getTargetEpoch: () => 1,
		openBrowserTab: (key) => {
			openedTabs.push(key);
			return true;
		},
		openUrl: async (agentId, url, newTab) => {
			assert.equal(agentId, "a1");
			assert.equal(url, "https://example.com/");
			assert.equal(newTab, true);
			return {
				ok: true,
				pageId: "p42",
				pages: [{ runtimeId: "rt", contextId: "ctx", pageId: "p42", generation: 1, title: "Example", url, isolated: false, control: "user", controlGeneration: 1 }],
				current: "p42",
				mode: "host",
				paused: false,
			};
		},
	};
	assert.equal(await bw.openUrlInBuiltInBrowser("https://example.com/", okHost), true);
	assert.deepEqual(openedTabs, ["browser:a1"]);
	assert.equal(bw.useBrowserLaunchStore.getState().targets["browser:a1"]?.pageId, "p42");
	assert.equal(bw.useBrowserLaunchStore.getState().targets["browser:a1"]?.openError, null);

	const errHost: bw.BrowserWorkspaceHost = {
		...okHost,
		openUrl: async () => {
			throw new Error("无法打开网页，请检查浏览器状态后重试");
		},
	};
	assert.equal(await bw.openUrlInBuiltInBrowser("https://broken.example/", errHost), false);
	const errState = bw.useBrowserLaunchStore.getState().targets["browser:a1"]?.openError;
	assert.equal(errState?.url, "https://broken.example/");
	assert.match(errState?.message ?? "", /无法打开网页/);
});

test("ChatSettings 与 BrowserWorkspace 空态表单渲染包含必需标识与中文提示", () => {
	const settingsHtml = renderToStaticMarkup(React.createElement(ChatSettings));
	assert.match(settingsHtml, /data-testid="chat-link-open-mode"/);
	assert.match(settingsHtml, /data-testid="link-open-builtin"/);
	assert.match(settingsHtml, /data-testid="link-open-system"/);
	assert.match(settingsHtml, /优先在右侧内置浏览器打开/);
	assert.match(settingsHtml, /始终在系统默认浏览器打开/);

	const emptyBrowserHtml = renderToStaticMarkup(
		React.createElement(BrowserWorkspace, { agentIds: ["a1"], workspaceKey: "browser:a1" }),
	);
	assert.match(emptyBrowserHtml, /data-testid="workspace-browser-empty"/);
	assert.match(emptyBrowserHtml, /data-testid="browser-empty-url"/);
	assert.match(emptyBrowserHtml, /data-testid="browser-empty-open-btn"/);
	assert.match(emptyBrowserHtml, /还没有打开网页/);
});
