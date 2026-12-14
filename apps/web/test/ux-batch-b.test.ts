import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { clearAllAttachmentDrafts, clearAttachmentDraftsForTarget, getAttachmentDraft, setAttachmentDraft } from "../src/attachmentDrafts.ts";
import { CHAT_MIN, PREVIEW, resolveLayout, SIDE_DOCK_MIN, type LayoutPrefs } from "../src/layout.ts";
import { filterSettingsGroups, firstMatchedSettingsKey, SETTINGS_SEARCH_META } from "../src/settings-search.ts";
import type { Attachment, Message } from "../src/types.ts";
import { buildFrontendTestBundle, findChromeExecutable, SRC_DIR } from "./browser-test-harness.ts";

const mkMsg = (id: string, seq: number, extra: Partial<Message> = {}): Message => ({
	id, agent_id: "a1", conversation_id: "c1", role: seq % 2 === 1 ? "user" : "assistant",
	content: `第 ${seq} 条消息内容 —— 用于验证正常流与滚动锚点守恒`,
	meta: {}, status: "done", created_at: seq * 1000, updated_at: seq * 1000, seq, ...extra,
});

test("B1 纯单测：resolveLayout 全断点边界矩阵（含 200/264/420 左栏），不改写偏好且关工作区恢复", () => {
	const defPrefs: LayoutPrefs = Object.freeze({ sideW: 264, sideCollapsed: false, previewW: 480 });
	// [width, previewOpen, sideDocked, sideDrawer, sideAutoCollapsed, previewDocked]
	const matrix: Array<[number, boolean, boolean, boolean, boolean, boolean]> = [
		[380, false, false, true, false, false], [380, true, false, true, false, false],
		[390, true, false, true, false, false],  [879, false, false, true, false, false],
		[880, false, false, true, false, true],  [881, true, false, true, false, true],
		[1023, true, false, true, false, true],  [1024, false, true, false, false, false],
		[1024, true, false, true, true, true],   [1025, true, false, true, true, true],
		[1143, true, false, true, true, true],   [1144, false, true, false, false, true],
		[1144, true, true, false, false, true],  [1145, true, true, false, false, true],
		[1280, true, true, false, false, true],  [1440, true, true, false, false, true],
	];
	for (const [w, open, sideDocked, sideDrawer, sideAutoCollapsed, previewDocked] of matrix) {
		const r = resolveLayout(w, defPrefs, open);
		assert.deepEqual(
			{ sideDocked: r.sideDocked, sideDrawer: r.sideDrawer, sideAutoCollapsed: r.sideAutoCollapsed, previewDocked: r.previewDocked },
			{ sideDocked, sideDrawer, sideAutoCollapsed, previewDocked },
			`w=${w} open=${open}`,
		);
		if (r.previewDocked) {
			assert.ok(w - (r.sideDocked ? defPrefs.sideW : 0) - r.previewW >= CHAT_MIN, `w=${w} chat>=${CHAT_MIN}`);
			assert.ok(r.previewW >= PREVIEW.min && r.previewW <= defPrefs.previewW, `w=${w} previewW 合理`);
		}
	}
	assert.equal(defPrefs.sideCollapsed, false, "resolveLayout 不得改写用户偏好");

	const side200: LayoutPrefs = Object.freeze({ sideW: 200, sideCollapsed: false, previewW: 480 });
	assert.equal(resolveLayout(1079, side200, true).sideAutoCollapsed, true);
	assert.equal(resolveLayout(1079, side200, true).previewDocked, true);
	assert.equal(resolveLayout(1080, side200, true).sideAutoCollapsed, false);
	assert.equal(resolveLayout(1080, side200, true).sideDocked, true);

	const side420: LayoutPrefs = Object.freeze({ sideW: 420, sideCollapsed: false, previewW: 480 });
	for (const w of [1024, 1220, 1299]) {
		const openRes = resolveLayout(w, side420, true);
		assert.equal(openRes.sideAutoCollapsed, true, `sideW=420 w=${w} 自动折左栏`);
		assert.equal(openRes.sideDocked, false);
		assert.equal(openRes.previewDocked, true);
		const closedRes = resolveLayout(w, side420, false);
		assert.equal(closedRes.sideAutoCollapsed, false, `sideW=420 w=${w} 关工作区恢复`);
		assert.equal(closedRes.sideDocked, true);
	}
	assert.equal(resolveLayout(1300, side420, true).sideAutoCollapsed, false);
	assert.equal(resolveLayout(1300, side420, true).sideDocked, true);
	assert.equal(resolveLayout(1300, side420, true).previewDocked, true);
	assert.equal(resolveLayout(SIDE_DOCK_MIN + 200, defPrefs).sideAutoCollapsed, false);
});

test("B3 纯单测：settings-search 18 项完整覆盖与俗称关键词直达", () => {
	assert.equal(SETTINGS_SEARCH_META.length, 18);
	const groupMap = new Map<string, Array<{ key: string; label: string; subtitle: string }>>();
	for (const e of SETTINGS_SEARCH_META) {
		const list = groupMap.get(e.group) ?? [];
		list.push({ key: e.key, label: e.label, subtitle: e.subtitle });
		groupMap.set(e.group, list);
	}
	const groups = Array.from(groupMap, ([title, items]) => ({ title, items }));
	assert.equal(groups.length, 5);
	const allKeys = SETTINGS_SEARCH_META.map((e) => e.key);
	assert.deepEqual(filterSettingsGroups(groups, "   ").flatMap((g) => g.items.map((i) => i.key)), allKeys);

	const hits: Array<[string, string]> = [
		["代理", "egress"], ["proxy", "egress"], ["Docker", "computer"], ["回车", "chat"],
		["飞书", "channels"], ["二维码", "remote"], ["MCP", "extensions"], ["邮箱", "email"],
		["桌宠", "pet"], ["费用", "usage"], ["离线识别", "voice"], ["模型", "models"], ["沙箱", "about"],
	];
	for (const [q, expectedKey] of hits) {
		const res = filterSettingsGroups(groups, q);
		const keys = res.flatMap((g) => g.items.map((i) => i.key));
		assert.ok(keys.includes(expectedKey), `关键词 "${q}" 应命中 ${expectedKey}，实际 ${keys.join(",")}`);
		assert.equal(firstMatchedSettingsKey(res, q), keys[0]);
	}
	assert.deepEqual(filterSettingsGroups(groups, "完全不存在的关键词xyz"), []);
	assert.equal(firstMatchedSettingsKey([], "完全不存在的关键词xyz"), null);
});

test("B2 纯单测：attachmentDrafts 仅存轻量元数据、分桶隔离、切对话保留与切电脑清空", () => {
	clearAllAttachmentDrafts();
	const raw = {
		fileId: "f1", name: "report.pdf", mime: "application/pdf", size: 1024,
		workspacePath: "uploads/report.pdf", direction: "in",
		blob: new Uint8Array([1, 2, 3]), controller: { abort() {} },
	} as unknown as Attachment;
	setAttachmentDraft("a:a1:c1", [raw]);
	setAttachmentDraft("a:a1:c2", [{ fileId: "f2", name: "img.png", mime: "image/png", size: 64 }]);
	setAttachmentDraft("peer:peerB:a:a1:c1", [{ fileId: "f3", name: "peer.txt", mime: "text/plain", size: 12 }]);

	const saved = getAttachmentDraft("a:a1:c1");
	assert.equal(saved.length, 1);
	assert.equal(saved[0].fileId, "f1");
	assert.equal("blob" in (saved[0] as unknown as Record<string, unknown>), false);
	assert.equal("controller" in (saved[0] as unknown as Record<string, unknown>), false);
	assert.equal(getAttachmentDraft("a:a1:c2")[0]?.fileId, "f2");

	clearAttachmentDraftsForTarget("peerB");
	assert.deepEqual(getAttachmentDraft("peer:peerB:a:a1:c1"), []);
	assert.equal(getAttachmentDraft("a:a1:c1")[0]?.fileId, "f1");
	clearAllAttachmentDrafts();
	assert.deepEqual(getAttachmentDraft("a:a1:c1"), []);
	assert.deepEqual(getAttachmentDraft("a:a1:c2"), []);
});

const HARNESS = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import AppMain from "./App";
import Chat from "./components/Chat";
import RoomChat from "./components/RoomChat";
import { RemotePeerBanner } from "./components/RemotePeerBanner";
import { useStore } from "./store";
import { useWorkspace, registerWorkspace, workspaceAction } from "./workspace";
import { useRemotePeers } from "./remote-peers";
import { getAttachmentDraft } from "./attachmentDrafts";

class FakeWS {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	readyState = 1; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
	constructor() { queueMicrotask(() => this.onopen?.()); }
	send() {}
	close() { this.readyState = 3; }
}
(window as any).WebSocket = FakeWS;

(window as any).__api = {
	useStore, useWorkspace, useRemotePeers, getAttachmentDraft,
	openWs: () => {
		registerWorkspace({
			key: "b-probe", kind: "settings", title: "测试工作区",
			content: React.createElement("div", { "data-testid": "ws-probe-body", className: "p-4 text-sm" }, "工作区内容"),
		});
	},
	closeWs: () => workspaceAction({ type: "close", key: "b-probe" }),
	rect: (sel: string) => {
		const el = document.querySelector(sel) as HTMLElement | null;
		if (!el) return null;
		const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
		return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, position: cs.position, gridCols: cs.gridTemplateColumns };
	},
	scrollInfo: (sel = ".pa-scroll") => {
		const el = document.querySelector(sel) as HTMLElement | null;
		return el ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, dist: el.scrollHeight - el.scrollTop - el.clientHeight } : null;
	},
	wheelUp: (delta: number) => {
		const el = document.querySelector(".pa-scroll") as HTMLElement;
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -delta, bubbles: true, cancelable: true }));
		el.scrollTop = Math.max(0, el.scrollTop - delta);
		el.dispatchEvent(new Event("scroll"));
		return { scrollTop: el.scrollTop, dist: el.scrollHeight - el.scrollTop - el.clientHeight };
	},
	scrollToPos: (top: number) => {
		const el = document.querySelector(".pa-scroll") as HTMLElement;
		el.scrollTop = top;
		el.dispatchEvent(new Event("scroll"));
		return el.scrollTop;
	},
	streamDelta: (id: string, delta: string) => {
		useStore.getState().handle({ type: "message.delta", agentId: "a1", messageId: id, delta });
	},
	inertInfo: () => {
		const check = (sel: string) => {
			const el = document.querySelector(sel) as HTMLElement | null;
			return el ? { self: Boolean(el.inert), ancestor: Boolean(el.closest("[inert]")) } : { self: false, ancestor: false };
		};
		const btn = document.querySelector('[data-testid="remote-peer-back-local"]') as HTMLElement | null;
		const br = btn?.getBoundingClientRect();
		const hit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null;
		return {
			drawer: check(".pa-drawer"), chat: check("main.pa-chat"), workspace: check('[data-testid="right-workspace"]'),
			banner: check('[data-testid="remote-peer-banner"]'),
			bannerBtnClickable: Boolean(btn && hit && (hit === btn || btn.contains(hit))),
		};
	},
	activeInside: (sel: string) => {
		const host = document.querySelector(sel);
		return Boolean(host && document.activeElement && host.contains(document.activeElement));
	},
	activeTestId: () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? "",
	dispatchTargetReset: () => window.dispatchEvent(new CustomEvent("pia-target-reset", { detail: { epoch: 99, peerId: null } })),
};

function Harness() {
	const [mode, setMode] = useState("none");
	(window as any).__set = (m: string) => setMode(m);
	if (mode === "app") return <div style={{ height: "100%", width: "100%" }}><AppMain /></div>;
	if (mode === "chat") return <div style={{ height: 700, width: 900 }}><Chat agentId="a1" /></div>;
	if (mode === "room") return <div style={{ height: 700, width: 900 }}><RoomChat roomId="r1" /></div>;
	return null;
}
createRoot(document.getElementById("app")!).render(<Harness />);
`;

test("真实无头 Chromium：B1–B3 响应式空间、正常流滚动锚点、附件分桶、焦点/Esc、设置搜索与脏态拦截", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"App.tsx", "components/Chat.tsx", "components/RoomChat.tsx", "components/RoomComposer.tsx", "components/RoomModals.tsx", "components/RemotePeerBanner.tsx",
		"components/Settings.tsx", "components/SettingsShell.tsx", "components/ModelServices.tsx",
		"components/HostControl.tsx", "components/ContextRing.tsx", "components/CompactDialog.tsx",
		"components/SidePanel.tsx", "components/Sidebar.tsx", "components/Attachments.tsx",
		"components/MessageReply.tsx", "components/JumpToLatest.tsx", "components/ui.tsx",
	]);
	const extraCss = readFileSync(join(SRC_DIR, "themes/macos-titlebar.css"), "utf8") + "\n" + readFileSync(join(SRC_DIR, "themes/remote-peer.css"), "utf8");

	const sys = {
		serverId: "srv1", deviceId: "dev1", local: true, owner: true, onboarded: true, modelReady: true, modelSetupDone: true,
		pi: { compatible: true, message: "ok" }, app: { version: "0.1.0", launcher: "source" }, credentialBackend: "file", workspaceRoot: "/tmp",
		tunnel: { enabled: false, state: "off", mode: "quick", rendezvous: { state: "ok" }, named: {} },
		sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false },
	};
	const a1 = { id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "idle", unread: 0, system_prompt: "", workspace: "/tmp" };
	const r1 = {
		id: "r1", name: "协作群", purpose: "", managerId: "a1",
		caps: { maxTurns: 10, maxDepth: 3, perAgent: 4, followup: true }, paused: null, created_at: 1, updated_at: 1,
		members: [{ agentId: "a1", conversationId: null, name: "一号", avatar: "🤖", color: "#3b82f6", left: false, deleted: false, scope: "personal", status: "running" }],
		state: { running: true, current: { agentId: "a1", reason: "user" }, queue: [] }, projects: [], unread: 0,
	};
	const chatMsgsC1 = Array.from({ length: 26 }, (_, i) => mkMsg(`m-${i + 1}`, i + 1));
	const chatMsgsC2 = [mkMsg("c2-1", 1, { conversation_id: "c2", content: "第二段对话消息" })];
	const ctxData = {
		tokens: 12000, contextWindow: 128000, percent: 9,
		model: { provider: "openai", providerName: "OpenAI", id: "gpt-4o", name: "GPT-4o" },
		session: { tokens: { input: 8000, output: 4000, cacheRead: 0, cacheWrite: 0, total: 12000 }, cost: 0.02, userMessages: 3, assistantMessages: 3, toolCalls: 0 },
	};
	const registry = {
		providers: [
			{ id: "openai", name: "OpenAI", kind: "builtin", configured: true, protocols: ["openai-completions"], models: [{ provider: "openai", id: "gpt-4o", name: "GPT-4o", type: "chat", capabilities: ["chat"] }] },
			{ id: "anthropic", name: "Anthropic", kind: "builtin", configured: true, protocols: ["anthropic-messages"], models: [{ provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", type: "chat", capabilities: ["chat"] }] },
		],
		defaultModel: { provider: "openai", id: "gpt-4o" },
	};

	const server = createServer((req, res) => {
		const url = req.url ?? "/", method = req.method ?? "GET", rawPath = url.split("?")[0];
		const path = rawPath.replace(/^\/peer\/[^/]+/, "");
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return void res.end(`<!doctype html><html data-skin="default"><head><meta charset="utf-8"><style>${cssCode}\n${extraCss}\n:root{--pa-vvh:100vh}html,body,#app{height:100%;margin:0;overflow:hidden;}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`);
		}
		if (path === "/app.js") { res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" }); return void res.end(jsCode); }
		const json = (v: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };

		if (path === "/api/remote-peers") return json({ peers: [] });
		if (path === "/api/themes") return json({ themes: [] });
		if (path === "/api/system") return json(sys);
		if (path === "/api/agents") return json([a1]);
		if (path === "/api/rooms") return json([r1]);
		if (path === "/api/agents/a1/conversations" && method === "GET") return json({ current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 2 }, { id: "c2", title: "对话二", updated_at: 1 }] });
		if (path === "/api/conversations/c1/fork" && method === "POST") return json({ conversationId: "c-fork", agentId: "a1", draft: "分支草稿", forkedFrom: { conversationId: "c1", messageId: "m-25", entryId: "e1" }, created: true });
		if (path === "/api/agents/a1/messages" && method === "GET") return json(chatMsgsC1);
		if (path === "/api/agents/a1/upload" && method === "POST") { req.resume(); return req.on("end", () => json({ uploadId: "up-1" })); }
		if (path === "/api/agents/a1/upload/up-1" && method === "PUT") {
			let len = 0;
			req.on("data", (c: Buffer) => { len += c.length; });
			return req.on("end", () => json({ offset: len, file: { fileId: "f-spec", name: "spec.txt", mime: "text/plain", size: len } }));
		}
		if (path === "/api/rooms/r1/messages") return json([mkMsg("rm-1", 1, { room_id: "r1", conversation_id: null, content: "群消息内容" })]);
		if (path === "/api/agents/a1/context" || path.endsWith("/context")) return json(ctxData);
		if (path === "/api/host-control") return json({ settings: { enabled: true, agents: "all", apps: [], workspaceFiles: true, defaultTier: "bounded", tiers: {} }, tiers: {}, status: { enabled: true, tiers: {}, paused: false, daemon: { state: "running", detail: "运行中" }, platform: "darwin", installed: true, version: "1.0" }, manifest: "", manifestHash: "h1", permissions: { accessibility: "granted", screenRecording: "granted" }, activity: null });
		if (path === "/api/fast-executor") return json({ settings: { enabled: false, provider: null, id: null, images: false }, models: [], effective: null });
		if (path === "/api/models/registry") return json(registry);
		if (path === "/api/models/providers") return json(registry.providers);
		if (path === "/api/models/custom") return json({ providers: [], apis: [], classifierProtocols: [] });
		if (path === "/api/image-models") return json({ models: [], default: null, providers: [] });
		if (path === "/api/models/strengths") return json({ strengths: {}, overrides: {} });
		if (path === "/api/cli-agents") return json({ agents: {} });
		if (path === "/api/models/picks") return json({ picks: {} });
		if (path === "/api/proactive/inbox") return json({ items: [], defaultLevel: "low" });
		if (path === "/api/usage/summary") return json({ totals: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknownCalls: 0 } });
		if (path === "/api/egress" || path === "/api/egress/pool") return json({ available: true, proxies: [], probes: {}, bindings: { claude: { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: 2 }, antigravity: { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: 2 } }, activeProxyIds: [] });
		if (path.endsWith("/projects")) return json({ projects: [] });
		if (path.endsWith("/delegations")) return json({ delegations: [] });
		if (path.includes("/subagents")) return json([]);
		return json(method === "GET" ? [] : { ok: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

	const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
	try {
		const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
		page.setDefaultTimeout(8000);
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => { pageErrors.push(e.stack || e.message); console.error("[pageerror]", e.stack || e.message); });
		page.on("console", (m) => { if (m.type() === "error") console.error("[console.error]", m.text()); });
		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => !!(window as any).__api && !!(window as any).__set);

		// ---------- B1：1080×800（264 左栏）与 1220×800（420 左栏）自动折左栏并排 + ModelServices @container ----------
		await page.evaluate((s) => {
			(window as any).__api.useStore.setState({
				system: s,
				agents: [{ id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "idle", unread: 0, system_prompt: "", workspace: "/tmp" }],
				rooms: [], current: "a1", room: null,
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 2 }] } },
				messages: { a1: [{ id: "m1", agent_id: "a1", conversation_id: "c1", role: "assistant", content: "你好", meta: {}, status: "done", created_at: 1, updated_at: 1 }] },
				msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
				layout: { sideW: 264, sideCollapsed: false, previewW: 480 },
			});
			(window as any).__set("app");
		}, sys);
		await page.waitForSelector(".pa-app");
		assert.equal(await page.locator(".pa-app.side-drawer").count(), 0, "1080px 未开工作区左栏常驻");

		await page.evaluate(() => (window as any).__api.openWs());
		await page.waitForSelector('[data-testid="right-workspace"][data-mode="docked"]');
		const b1_1080 = await page.evaluate(() => ({
			sideDrawer: !!document.querySelector(".pa-app.side-drawer"),
			sideCollapsedPref: (window as any).__api.useStore.getState().layout.sideCollapsed,
			chat: (window as any).__api.rect("main.pa-chat"),
			ws: (window as any).__api.rect('[data-testid="right-workspace"]'),
		}));
		assert.equal(b1_1080.sideDrawer, true, "1080px 开工作区自动临时折起左栏");
		assert.equal(b1_1080.sideCollapsedPref, false, "自动折起不得改写 sideCollapsed 偏好");
		assert.ok(b1_1080.chat.width >= 520 && b1_1080.chat.right <= b1_1080.ws.left + 1, "聊天与工作区并排无重叠");

		await page.click('[data-testid="side-toggle"]');
		await page.waitForSelector(".pa-drawer.translate-x-0");
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().layout.sideCollapsed), false);
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector(".pa-drawer.translate-x-0"));
		assert.equal(await page.evaluate(() => (window as any).__api.activeTestId()), "side-toggle", "关抽屉还焦切换钮");
		await page.evaluate(() => (window as any).__api.closeWs());
		await page.waitForFunction(() => !document.querySelector(".pa-app.side-drawer"));

		await page.setViewportSize({ width: 1220, height: 800 });
		await page.evaluate(() => {
			(window as any).__api.useStore.setState({ layout: { sideW: 420, sideCollapsed: false, previewW: 480 } });
			(window as any).__api.openWs();
		});
		await page.waitForSelector('[data-testid="right-workspace"][data-mode="docked"]');
		const b1_1220 = await page.evaluate(() => ({
			sideDrawer: !!document.querySelector(".pa-app.side-drawer"),
			sideCollapsedPref: (window as any).__api.useStore.getState().layout.sideCollapsed,
			chat: (window as any).__api.rect("main.pa-chat"),
			ws: (window as any).__api.rect('[data-testid="right-workspace"]'),
		}));
		assert.equal(b1_1220.sideDrawer, true, "420px 左栏 1220px 开工作区自动折左栏");
		assert.equal(b1_1220.sideCollapsedPref, false);
		assert.ok(b1_1220.chat.right <= b1_1220.ws.left + 1);
		await page.evaluate(() => (window as any).__api.closeWs());
		await page.waitForFunction(() => !document.querySelector(".pa-app.side-drawer"));

		// ---------- B1b：离屏消息滚动 + 草稿输入 + 工作区放大/恢复并排不丢失聊天滚动位置 ----------
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.evaluate((msgs) => {
			(window as any).__api.useStore.setState({
				layout: { sideW: 264, sideCollapsed: false, previewW: 560 },
				messages: { a1: msgs },
				msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
			});
			(window as any).__api.openWs();
		}, chatMsgsC1);
		await page.waitForSelector('[data-testid="right-workspace"][data-mode="docked"]');
		await page.waitForSelector('[data-mid="m-26"]');
		await page.locator(".pa-scroll").evaluate((el) => { el.scrollTop = 280; });
		await page.waitForFunction(() => document.querySelector(".pa-scroll")?.scrollTop === 280);
		await page.locator(".pa-composer textarea").fill("聊天草稿保持不变");
		const chatWBefore = await page.evaluate(() => (window as any).__api.rect("main.pa-chat")?.width ?? 0);
		await page.click('[data-testid="workspace-expand"]');
		await page.waitForSelector('[data-testid="right-workspace"][data-mode="expanded"]');
		const expandGeo = await page.evaluate(() => ({
			chatW: (window as any).__api.rect("main.pa-chat")?.width ?? 0,
			wsW: (window as any).__api.rect('[data-testid="right-workspace"]')?.width ?? 0,
		}));
		assert.ok(Math.abs(expandGeo.chatW - chatWBefore) <= 1, `放大工作区期间聊天区宽度应不变以防重排，before=${chatWBefore} after=${expandGeo.chatW}`);
		assert.ok(expandGeo.wsW >= 1438, `放大工作区应占满视口宽度，实测 ${expandGeo.wsW}`);
		await page.click('[data-testid="workspace-restore"]');
		await page.waitForSelector('[data-testid="right-workspace"][data-mode="docked"]');
		const topAfterRestore = await page.evaluate(() => document.querySelector(".pa-scroll")?.scrollTop ?? -1);
		assert.ok(Math.abs(topAfterRestore - 280) <= 1, `放大并恢复并排后应保持 scrollTop=280，实测 ${topAfterRestore}`);
		await page.locator(".pa-composer textarea").fill("");
		await page.evaluate(() => (window as any).__api.closeWs());

		await page.setViewportSize({ width: 820, height: 800 });
		await page.evaluate(() => (window as any).__api.useStore.setState({ settings: "models" }));
		await page.waitForSelector('[data-testid="model-services-panel"]');
		assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="model-services-panel"]')!).gridTemplateColumns.trim().split(/\s+/).length), 1, "820px 内容区 <680px 单栏不挤压");
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="model-services-panel"]')!).gridTemplateColumns.trim().split(/\s+/).length === 2);
		await page.evaluate(() => (window as any).__api.useStore.setState({ settings: null }));

		// ---------- B3：焦点/Esc 分层 + inert 放行远程条 + ContextRing Esc + 设置搜索与脏态拦截 ----------
		await page.evaluate(() => {
			const { useStore, useRemotePeers, openWs } = (window as any).__api;
			useStore.setState({ layout: { sideW: 264, sideCollapsed: false, previewW: 420 } });
			useRemotePeers.setState({ peers: [{ id: "peer-b", name: "办公室 Mac", status: "online", baseUrl: "https://peer-b.local" }], activePeerId: "peer-b" });
			openWs();
		});
		await page.waitForSelector('[data-testid="remote-peer-banner"]');
		await page.waitForSelector('[data-testid="right-workspace"][data-collapsed="0"]');
		await page.evaluate(() => (window as any).__api.useStore.setState({ settings: "models" }));
		await page.waitForSelector('[data-testid="settings-dialog"]');

		const inertState = await page.evaluate(() => (window as any).__api.inertInfo());
		assert.equal(inertState.drawer.self, true, "设置页打开时侧栏 inert");
		assert.equal(inertState.chat.self, true, "设置页打开时主聊天 inert");
		assert.equal(inertState.workspace.self, true, "设置页打开时工作区 inert");
		assert.equal(inertState.banner.self || inertState.banner.ancestor, false, "远程身份安全条绝不 inert");
		assert.equal(inertState.bannerBtnClickable, true, "远程条「切回本机」置顶可点");

		for (let i = 0; i < 8; i++) {
			await page.keyboard.press("Tab");
			assert.equal(await page.evaluate(() => (window as any).__api.activeInside('[data-testid="settings-dialog"]')), true, `Tab #${i + 1} 留在设置页内`);
		}
		assert.equal(await page.locator('[data-testid="settings-nav"] [data-settings-group]').count(), 5);
		assert.equal(await page.locator('[data-testid="settings-nav"] [data-tab]').count(), 18);

		const searchBox = page.locator('[data-testid="settings-search"]');
		await searchBox.fill("飞书");
		assert.deepEqual(await page.locator('[data-testid="settings-nav"] [data-tab]').evaluateAll((els) => els.map((e) => e.getAttribute("data-tab"))), ["channels"]);
		await page.keyboard.press("Escape");
		assert.equal(await searchBox.inputValue(), "", "第一次 Esc 先清搜索框");
		assert.equal(await page.locator('[data-testid="settings-dialog"]').count(), 1);
		assert.equal(await page.locator('[data-testid="settings-nav"] [data-tab]').count(), 18);
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector('[data-testid="settings-dialog"]'));
		assert.equal(await page.locator('[data-testid="right-workspace"]').getAttribute("data-collapsed"), "0", "关设置零 Esc 穿透工作区");

		await page.click('[data-testid="context-ring"]');
		await page.waitForSelector('[data-testid="context-pop"]');
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector('[data-testid="context-pop"]'));
		assert.equal(await page.evaluate(() => (window as any).__api.activeTestId()), "context-ring", "ContextRing Esc 后还焦按钮");

		await page.evaluate(() => {
			(window as any).__api.useRemotePeers.setState({ activePeerId: null });
			(window as any).__api.closeWs();
			(window as any).__api.useStore.setState({ settings: "host" });
		});
		await page.waitForSelector('[data-testid="default-tier-trusted"]');
		await page.click('[data-testid="default-tier-trusted"]');
		await page.locator('[data-testid="settings-search"]').fill("代理");
		await page.locator('[data-testid="settings-search"]').press("Enter");
		await page.waitForSelector('[data-testid="confirm-dialog"]');
		await page.click('[data-testid="confirm-cancel"]');
		await page.waitForFunction(() => !document.querySelector('[data-testid="confirm-dialog"]'));
		assert.equal(await page.locator('[data-testid="host-settings"]').count(), 1, "取消离开后留在原脏态页");
		await page.click('[data-testid="settings-nav"] [data-tab="egress"]');
		await page.waitForSelector('[data-testid="confirm-dialog"]');
		await page.click('[data-testid="confirm-ok"]');
		await page.waitForFunction(() => document.querySelector('[data-testid="settings-nav"] [data-tab="egress"]')?.getAttribute("aria-current") === "page");
		await page.evaluate(() => (window as any).__api.useStore.setState({ settings: null }));

		// ---------- B2：正常流输入栏、零遮挡、贴底增高守恒、上滚防吸底、历史锚点与附件分桶 ----------
		await page.setViewportSize({ width: 960, height: 740 });
		await page.evaluate((msgs) => {
			(window as any).__api.useStore.setState({
				current: "a1", room: null,
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 2 }, { id: "c2", title: "对话二", updated_at: 1 }] } },
				messages: { a1: msgs }, msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
			});
			(window as any).__set("chat");
		}, chatMsgsC1);
		await page.waitForSelector(".pa-composer-wrap");
		await page.waitForTimeout(80);
		assert.equal(await page.evaluate(() => (window as any).__api.rect(".pa-composer-wrap")?.position), "relative", "输入栏回归正常流");

		await page.locator('[data-mid="m-26"]').click({ button: "right" });
		await page.waitForSelector('[data-testid="reply-menu"]');
		await page.locator('[data-testid="reply-menu"] button', { hasText: "引用" }).click();
		await page.waitForSelector('[data-testid="quote-bar"]');
		await page.waitForTimeout(80);
		assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA", "桌面引用后自动还焦输入框");
		const qRects = await page.evaluate(() => ({ scroll: (window as any).__api.rect(".pa-scroll"), last: (window as any).__api.rect('[data-mid="m-26"]'), composer: (window as any).__api.rect(".pa-composer-wrap") }));
		assert.ok(qRects.scroll.bottom <= qRects.composer.top + 1 && qRects.last.bottom <= qRects.scroll.bottom + 2, "贴底引用增高后最后消息可见且零遮挡");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector('[data-testid="quote-bar"]'));

		const ta = page.locator(".pa-composer textarea");
		await ta.fill("一\n二\n三\n四\n五\n六");
		await page.waitForTimeout(80);
		const growRects = await page.evaluate(() => ({ scroll: (window as any).__api.rect(".pa-scroll"), last: (window as any).__api.rect('[data-mid="m-26"]') }));
		assert.ok(growRects.last.bottom <= growRects.scroll.bottom + 2, "贴底多行增高后最后消息可见");
		await ta.fill("");
		await page.waitForTimeout(60);

		const wheeled = await page.evaluate(() => (window as any).__api.wheelUp(60));
		assert.ok(wheeled.dist >= 50 && wheeled.dist < 120);
		await page.evaluate(() => (window as any).__api.streamDelta("m-26", "\n流式一\n流式二\n流式三\n流式四"));
		await page.waitForTimeout(100);
		const afterStream = await page.evaluate(() => (window as any).__api.scrollInfo());
		assert.ok(afterStream.dist >= 50, `主动上滚后流式不得吸底，dist=${afterStream.dist}`);

		const histTop = await page.evaluate(() => (window as any).__api.scrollToPos(120));
		await ta.fill("历史增高一\n二\n三\n四\n五\n六");
		await page.waitForTimeout(80);
		assert.ok(Math.abs((await page.evaluate(() => (window as any).__api.scrollInfo())).scrollTop - histTop) <= 2, "阅读历史增高输入区不跳底");
		await ta.fill("");

		await page.locator('.pa-composer input[type="file"]').setInputFiles({ name: "spec.txt", mimeType: "text/plain", buffer: Buffer.from("hello batch b") });
		await page.waitForFunction(() => (window as any).__api.getAttachmentDraft("a:a1:c1").length === 1);
		await page.waitForSelector('[data-testid="attach-tray"]');
		assert.ok((await page.locator('[data-testid="attach-tray"]').innerText()).includes("spec.txt"));
		await page.evaluate((msgsC2) => {
			(window as any).__api.useStore.setState({ convs: { a1: { current: "c2", items: [{ id: "c1", title: "对话一", updated_at: 2 }, { id: "c2", title: "对话二", updated_at: 1 }] } }, messages: { a1: msgsC2 }, msgState: { a1: { conv: "c2", loaded: true, loading: false, hasMore: false, error: null, window: null } } });
		}, chatMsgsC2);
		await page.waitForFunction(() => !document.querySelector('[data-testid="attach-tray"]'));
		await page.evaluate((msgsC1) => {
			(window as any).__api.useStore.setState({ convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 2 }, { id: "c2", title: "对话二", updated_at: 1 }] } }, messages: { a1: msgsC1 }, msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } } });
		}, chatMsgsC1);
		await page.waitForSelector('[data-testid="attach-tray"]');
		assert.ok((await page.locator('[data-testid="attach-tray"]').innerText()).includes("spec.txt"), "切回恢复附件草稿");
		await page.evaluate(() => (window as any).__api.dispatchTargetReset());
		await page.waitForFunction(() => !document.querySelector('[data-testid="attach-tray"]'));

		await page.locator('[data-mid="m-25"]').scrollIntoViewIfNeeded();
		await page.locator('[data-mid="m-25"]').click({ button: "right" });
		await page.waitForSelector('[data-testid="reply-menu"]');
		await page.locator('[data-testid="reply-menu"] button', { hasText: "另开新对话" }).click();
		await page.waitForSelector('[data-testid="fork-notice"]');
		await page.waitForTimeout(60);
		const forkRects = await page.evaluate(() => ({ scroll: (window as any).__api.rect(".pa-scroll"), fork: (window as any).__api.rect('[data-testid="fork-notice"]'), composer: (window as any).__api.rect(".pa-composer-wrap") }));
		assert.ok(forkRects.scroll.bottom <= forkRects.fork.top + 1 && forkRects.fork.bottom <= forkRects.composer.top + 1, ".pa-fork-notice 与输入栏零重叠");
		assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA", "fork 后自动还焦输入框");

		await page.evaluate((room) => {
			(window as any).__api.useStore.setState({ rooms: [room], room: "r1", roomMsgs: { r1: [{ id: "rm-1", agent_id: "a1", room_id: "r1", role: "assistant", content: "群消息内容", meta: {}, status: "done", created_at: 1, updated_at: 1 }] } });
			(window as any).__set("room");
		}, r1);
		await page.waitForSelector('[data-testid="room-status"]');
		const roomRects = await page.evaluate(() => ({ scroll: (window as any).__api.rect(".pa-scroll"), status: (window as any).__api.rect('[data-testid="room-status"]'), composer: (window as any).__api.rect(".pa-composer-wrap") }));
		assert.ok(roomRects.scroll.bottom <= roomRects.status.top + 1 && roomRects.status.bottom <= roomRects.composer.top + 1, ".pa-room-status 与输入栏零重叠");

		assert.deepEqual(pageErrors, [], `无头浏览器零 pageerror，实际: ${pageErrors.join("; ")}`);
	} finally {
		await browser.close();
		server.close();
	}
});
