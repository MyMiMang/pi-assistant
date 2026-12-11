import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness";

const HARNESS = `
import React, { Profiler, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import Markdown from "./components/Markdown";
import Chat from "./components/Chat";
import Sidebar from "./components/Sidebar";
import { SidePanel, SidePanelDock } from "./components/SidePanel";
import { BotTurn, UserMsg } from "./components/ChatMessages";
import { JumpToLatest } from "./components/JumpToLatest";
import { useComposerInset } from "./components/MessageReply";
import { useBrowserView } from "./browser-view";
import { AboutTab } from "./components/Settings";
import { CustomChannelDetail } from "./components/CustomChannelDetail";
import { getComposerDraft } from "./composerDrafts";
import { setReplyDraft, getReplyDraft } from "./replyDrafts";
import { useStore } from "./store";

const counts = { markdownPreMounts: 0, markdownTableMounts: 0, sidebar: 0, chat: 0, dock: 0, histTurn: 0, browserView: 0 };
(window as any).__counts = counts;
(window as any).__store = useStore;
(window as any).__setReplyDraft = setReplyDraft;
(window as any).__getReplyDraft = getReplyDraft;
(window as any).__getComposerDraft = getComposerDraft;

const TINY_JPEG_B64 = (() => {
	const c = document.createElement("canvas");
	c.width = 2; c.height = 2;
	return c.toDataURL("image/jpeg").split(",")[1];
})();

class FakeWS {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	static instances: FakeWS[] = [];
	readyState = 1;
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	url: string;
	constructor(rawUrl: string | URL) {
		this.url = String(rawUrl);
		FakeWS.instances.push(this);
		queueMicrotask(() => {
			this.onopen?.();
			if (this.url.includes("/browser/ws")) {
				this.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
			}
		});
	}
	send(raw: string) {
		try {
			const msg = JSON.parse(raw);
			if (msg.type === "ack" && this.url.includes("/browser/ws")) {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "drawn", runtimeId: msg.runtimeId, contextId: msg.contextId, pageId: msg.pageId, generation: msg.generation, seq: msg.seq }) }));
			}
		} catch {}
	}
	close() { this.readyState = 3; }
}
(window as any).WebSocket = FakeWS;
(window as any).__emitBrowserDrawn = (seq: number) => {
	for (const ws of FakeWS.instances) {
		if (!ws.url.includes("/browser/ws")) continue;
		ws.onmessage?.({ data: JSON.stringify({ type: "frame", runtimeId: "rt1", contextId: "ctx1", pageId: "p1", generation: 1, seq, width: 2, height: 2, data: TINY_JPEG_B64 }) });
	}
};

function App() {
	const [mdText, setMdText] = useState("# 标题\\n\\n\`\`\`\\nconst x = 1;\\n\`\`\`\\n\\n| A | B |\\n|---|---|\\n| 1 | 2 |");
	const [mdStreaming, setMdStreaming] = useState(true);
	const [panelTitle, setPanelTitle] = useState("固定面板");
	const [panelChild] = useState(() => React.createElement("div", { "data-testid": "panel-body" }, "静态内容"));
	const [showChat, setShowChat] = useState(false);
	const [showJumpProbe, setShowJumpProbe] = useState(false);
	const [browserOn, setBrowserOn] = useState(false);
	const [aboutOn, setAboutOn] = useState(false);
	const [channelOn, setChannelOn] = useState(false);

	(window as any).__setMd = (t: string, s: boolean) => { setMdText(t); setMdStreaming(s); };
	(window as any).__mountApp = () => setShowChat(true);
	(window as any).__setPanelTitle = (t: string) => setPanelTitle(t);
	(window as any).__showJumpProbe = () => setShowJumpProbe(true);
	(window as any).__startBrowser = () => setBrowserOn(true);
	(window as any).__startAbout = () => setAboutOn(true);
	(window as any).__startChannel = () => setChannelOn(true);

	return (
		<div>
			<div data-testid="md-host"><Markdown text={mdText} streaming={mdStreaming} blockRemoteImages /></div>
			{showChat && (
				<div className="flex h-[520px] w-[900px]">
					<Profiler id="sidebar" onRender={() => { counts.sidebar++; }}><Sidebar /></Profiler>
					<Profiler id="chat" onRender={() => { counts.chat++; }}><div className="flex-1 h-full"><Chat agentId="a1" /></div></Profiler>
					<SidePanel open panelKey="p1" title={panelTitle} onClose={() => {}}>{panelChild}</SidePanel>
					<Profiler id="dock" onRender={() => { counts.dock++; }}><SidePanelDock docked width={240} /></Profiler>
					<Profiler id="hist-turn" onRender={() => { counts.histTurn++; }}>
						<BotTurn row={{ kind: "bot", id: "hb", parts: [{ kind: "msg", m: { id: "hm", agent_id: "a1", role: "assistant", content: "hist", meta: {}, status: "done", created_at: 1, updated_at: 1 } }] }} agent={{ id: "a1", avatar: "🤖", color: "#3b82f6" }} live={false} />
					</Profiler>
				</div>
			)}
			{showJumpProbe && <JumpAndInsetProbe />}
			{browserOn && <BrowserViewProbe />}
			{aboutOn && <div data-testid="about-host"><AboutTab /></div>}
			{channelOn && <ChannelProbe />}
		</div>
	);
}

function ChannelProbe() {
	const [models, setModels] = useState<Array<{ id: string }>>([]);
	const reloadsRef = useRef<Array<() => void>>([]);
	const meta = { id: "relay1", name: "中转渠道", api: "openai-completions", baseUrl: "https://relay.example/v1", headerNames: [], noKey: false, configured: true, models };
	(window as any).__setRelayModels = (next: Array<{ id: string }>) => setModels(next);
	(window as any).__resolveReload = (idx: number) => reloadsRef.current[idx]?.();
	(window as any).__reloadCount = () => reloadsRef.current.length;
	return (
		<CustomChannelDetail
			provider={{ id: "relay1", name: "中转渠道", kind: "custom", configured: true, protocols: ["openai-completions"], models: [] }}
			meta={meta as any}
			apis={[{ id: "openai-completions", label: "OpenAI" }]}
			classifierProtocols={[]}
			images={null}
			onReload={() => new Promise<void>((resolve) => { reloadsRef.current.push(resolve); })}
			onDelete={async () => {}}
		/>
	);
}

function JumpAndInsetProbe() {
	const [bodyHeight, setBodyHeight] = useState(120);
	const scrollerRef = useRef<HTMLDivElement>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	useComposerInset(scrollerRef, wrapRef, stickRef);
	(window as any).__growProbe = (h: number) => setBodyHeight(h);
	return (
		<div className="relative h-40">
			<div ref={scrollerRef} data-testid="probe-scroller" className="h-32 overflow-y-auto">
				<div style={{ height: bodyHeight }}>内容</div>
			</div>
			<div ref={wrapRef} style={{ height: 40 }} />
			<JumpToLatest scroller={scrollerRef} wrap={wrapRef} count={1} />
		</div>
	);
}

function BrowserViewProbe() {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const view = useBrowserView("a1", "p1", true, canvasRef);
	counts.browserView++;
	return <div data-testid="bv-probe" data-drawn={String(view.hasDrawn)}><canvas ref={canvasRef} /></div>;
}

createRoot(document.getElementById("app")!).render(<App />);
`;

let bundlePromise: Promise<{ jsCode: string; cssCode: string }> | null = null;
const getBundle = () => (bundlePromise ??= buildFrontendTestBundle(HARNESS, [
	"components/Markdown.tsx", "components/Chat.tsx", "components/Sidebar.tsx", "components/SidePanel.tsx", "components/ChatMessages.tsx", "components/Settings.tsx", "components/CustomChannelDetail.tsx", "components/ChannelAddModels.tsx",
]));

const waitUntil = async (fn: () => boolean, msg: string) => {
	const deadline = Date.now() + 3000;
	while (!fn()) {
		if (Date.now() > deadline) throw new Error(`Timeout waiting for: ${msg}`);
		await new Promise((r) => setTimeout(r, 15));
	}
};

type ApiHandler = (req: IncomingMessage, res: ServerResponse, path: string, url: string, sendJson: (v: unknown) => void) => Promise<void> | void;

async function withHarnessPage(
	t: { skip: (msg?: string) => void },
	onApi: ApiHandler,
	run: (ctx: { page: import("playwright-core").Page; pageErrors: string[]; setExpectHttp500: (v: boolean) => void }) => Promise<void>,
) {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");
	const { jsCode, cssCode } = await getBundle();
	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const path = url.split("?")[0];
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return void res.end(`<!doctype html><html><head><meta charset="utf-8"><style>${cssCode}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`);
		}
		if (path === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			return void res.end(jsCode);
		}
		const sendJson = (v: unknown) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(v));
		};
		await onApi(req, res, path, url, sendJson);
		if (!res.writableEnded) sendJson([]);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });
	let expectHttp500 = false;
	try {
		const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.stack || e.message));
		page.on("console", (m) => {
			if (m.type() !== "error") return;
			if (expectHttp500 && m.text().includes("status of 500")) return;
			pageErrors.push(m.text());
		});
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
		await run({ page, pageErrors, setExpectHttp500: (v) => { expectHttp500 = v; } });
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
}

test("真实无头 Chromium：Markdown 挂载零重建、selector 隔离、请求去重与静置零轮询、JumpToLatest 短路与 BrowserView 布尔化", async (t) => {
	const reqCounts: Record<string, number> = {};
	let subagentMode: "done" | "running" = "done";
	let holdIncomingPost = false;
	let seqId = 100;
	const postedMessages: Array<{ text?: string; clientId?: string; replyToId?: string }> = [];
	const heldPosts: Array<{ resolve: (mode: "ok" | "fail") => void }> = [];
	await withHarnessPage(
		t,
		async (req, res, path, url, sendJson) => {
			reqCounts[url] = (reqCounts[url] ?? 0) + 1;
			if (path === "/api/system") {
				return sendJson({
					serverId: "srv1", deviceId: "dev1", local: true, onboarded: true, modelReady: true, modelSetupDone: true,
					pi: { compatible: true, message: "ok" }, app: { version: "0.1.0", launcher: "source" }, credentialBackend: "file", workspaceRoot: "/tmp",
					tunnel: { enabled: false, state: "off" },
					sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: url.includes("probe=1") },
				});
			}
			if (path === "/api/host-control") return sendJson({ settings: { enabled: false, agents: "all", apps: [], workspaceFiles: true, tiers: {}, defaultTier: "bounded" }, tiers: {}, status: { enabled: false, tiers: {}, paused: false, daemon: { state: "idle", detail: "" }, platform: "darwin", installed: true, version: "1" }, manifest: "", manifestHash: "h" });
			if (path === "/api/subagents") return sendJson([{ id: "sa1", agent_id: "a1", conversation_id: "c1", task: "old", status: subagentMode, model_provider: "mock", model_id: "m", model_reason: "", thinking: null, last_activity_at: 1, error_reason: null, result_summary: null }]);
			if (path === "/api/conversations/c1/projects") return sendJson({ projects: [] });
			if (path === "/api/models/providers") return sendJson([{ id: "mock", name: "Mock", configured: true, modelCount: 1 }]);
			if (path === "/api/models") return sendJson([{ provider: "mock", id: "m1", name: "M1", reasoning: false, thinking: ["off"] }]);
			if (path === "/api/models/picks") return sendJson({ picks: {} });
			if (path === "/api/agents/a1/conversations") return sendJson({ current: "c1", items: [{ id: "c1", title: "对话", updated_at: 1 }] });
			if (req.method === "POST" && path === "/api/agents/a1/messages") {
				let raw = "";
				for await (const chunk of req) raw += chunk;
				const body = JSON.parse(raw || "{}") as { text?: string; clientId?: string; replyToId?: string };
				postedMessages.push(body);
				let mode: "ok" | "fail" = "ok";
				if (holdIncomingPost) mode = await new Promise<"ok" | "fail">((resolve) => heldPosts.push({ resolve }));
				if (mode === "fail") {
					res.writeHead(500, { "content-type": "application/json" });
					return void res.end(JSON.stringify({ error: "模拟断网失败" }));
				}
				return sendJson({
					id: `u-srv-${++seqId}`, clientId: body.clientId, agent_id: "a1", conversation_id: "c1", role: "user", content: body.text ?? "", meta: {}, replyToId: body.replyToId ?? null,
					reply: body.replyToId ? { messageId: body.replyToId, author: { id: "a1", name: "一号", role: "assistant" }, source: { kind: "conversation", id: "c1" }, excerpt: "答", attachments: [], truncated: false, edited: false, createdAt: seqId } : null,
					status: "done", created_at: seqId, updated_at: seqId,
				});
			}
			if (path === "/api/agents/a1/messages") return sendJson([]);
			if (path === "/api/agents/a1/delegations") return sendJson({ delegations: [] });
			if (path === "/api/proactive/inbox") return sendJson({ items: [], count: 0, defaultLevel: "low" });
			if (path.endsWith("/context")) return sendJson({ tokens: 100, contextWindow: 1000, ratio: 0.1, source: "none" });
			if (path === "/api/agent-folders") return sendJson([]);
			if (path === "/api/remote-peers") return sendJson({ peers: [] });
			if (path === "/api/agents/a1/browser/ticket") return sendJson({ ticket: "tk1" });
			if (path.endsWith("/read")) return sendJson({ ok: true });
		},
		async ({ page, pageErrors, setExpectHttp500 }) => {

		// 1. Markdown 流式追加期间 <pre> / <div data-testid="md-table-wrap"> 节点身份保持不变，零卸载重建
		await page.evaluate(() => {
			const w = window as any;
			w.__pre0 = document.querySelector('[data-testid="md-code-block"] pre');
			w.__tbl0 = document.querySelector('[data-testid="md-table-wrap"]');
		});
		for (let i = 1; i <= 10; i++) {
			await page.evaluate((n) => (window as any).__setMd(`# 标题\n\n\`\`\`\nconst x = ${n};\nfunction fn() { return ${n}; }\n\`\`\`\n\n| A | B |\n|---|---|\n| 1 | ${n} |`, true), i);
		}
		await page.evaluate(() => (window as any).__setMd(`# 标题\n\n\`\`\`\nconst x = 10;\nfunction fn() { return 10; }\n\`\`\`\n\n| A | B |\n|---|---|\n| 1 | 10 |\n\n[bad](javascript:alert(1))`, false));
		const mdRes = await page.evaluate(() => {
			const w = window as any;
			const preNow = document.querySelector('[data-testid="md-code-block"] pre');
			const tblNow = document.querySelector('[data-testid="md-table-wrap"]');
			return {
				samePre: preNow === w.__pre0,
				sameTbl: tblNow === w.__tbl0,
				hljsAdded: !!preNow?.querySelector(".hljs-keyword") || preNow?.innerHTML.includes("hljs-"),
				hasJsHref: !!document.querySelector('a[href^="javascript:"]'),
			};
		});
		assert.equal(mdRes.samePre, true, "流式更新与结束高亮期间 pre/HScroll 不应卸载重建");
		assert.equal(mdRes.sameTbl, true, "流式更新期间 table/HScroll 不应卸载重建");
		assert.equal(mdRes.hljsAdded, true, "streaming=false 后未标语言的围栏代码恢复完整自动高亮");
		assert.equal(mdRes.hasJsHref, false, "safeHref 安全拦截保持有效");

		// 2. 挂载 Sidebar + Chat(a1) + SidePanel + SidePanelDock，验证首挂去重、selector 隔离、普通 delta 不触发额外请求
		await page.evaluate(() => {
			const w = window as any;
			w.__store.setState({
				conn: "open",
				system: { serverId: "srv1", deviceId: "dev1", local: true, onboarded: true, modelReady: true, modelSetupDone: true, pi: { compatible: true, message: "ok" }, app: { version: "0.1.0", launcher: "source" }, credentialBackend: "file", workspaceRoot: "/tmp", tunnel: { enabled: false, state: "off" }, sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false } },
				agents: [
					{ id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "running", unread: 0 },
					{ id: "a2", name: "二号", avatar: "🦊", color: "#10b981", conversation_id: "c2", status: "idle", unread: 0 },
				],
				current: "a1",
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话", updated_at: 1 }] } },
				messages: {
					a1: [
						{ id: "u1", agent_id: "a1", role: "user", content: "问", meta: {}, status: "done", created_at: 1, updated_at: 1 },
						{ id: "m1", agent_id: "a1", role: "assistant", content: "答", meta: {}, status: "streaming", created_at: 2, updated_at: 2 },
					],
					a2: [{ id: "m2", agent_id: "a2", role: "assistant", content: "hi", meta: {}, status: "streaming", created_at: 1, updated_at: 1 }],
				},
				msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: false, window: null } },
			});
			w.__mountApp();
		});
		try {
			await page.waitForSelector('[data-testid="agent-detail-open"]', { timeout: 5000 });
		} catch (e) {
			throw new Error(`mount failed; pageErrors=${JSON.stringify(pageErrors)}; body=${await page.evaluate(() => document.body.innerHTML.slice(0, 500))}`, { cause: e });
		}
		await page.waitForTimeout(250);

		assert.equal(reqCounts["/api/host-control"], 1, "单聊挂载只发 1 次 /api/host-control");
		assert.equal(reqCounts["/api/conversations/c1/projects"], 1, "单聊挂载只发 1 次 /api/conversations/:cid/projects");
		assert.equal(reqCounts["/api/subagents?agent=a1&conversation=c1"], 1, "单聊挂载只发 1 次 conversation subagents");
		assert.equal(reqCounts["/api/subagents?agent=a1"] ?? 0, 0, "不再多发缺 conversation 的重复 /api/subagents");

		const beforeIdleSub = reqCounts["/api/subagents?agent=a1&conversation=c1"] ?? 0;
		const beforeModels = reqCounts["/api/models"] ?? 0;
		const c0 = await page.evaluate(() => ({ ...(window as any).__counts }));

		// 3. 无关 store 变化（a2 流式增量、tunnel.status、desktopVersion）不触发 Sidebar / Chat(a1) / SidePanelDock / histTurn 重渲染，也不重拉模型
		await page.evaluate(() => {
			const w = window as any;
			const st = w.__store.getState();
			for (let i = 0; i < 6; i++) st.handle({ type: "message.delta", id: "m2", agentId: "a2", delta: "x" });
			st.handle({ type: "tunnel.status", status: { enabled: true, state: "online" } });
			st.handle({ type: "desktop.changed" });
		});
		await page.waitForTimeout(100);
		const c1 = await page.evaluate(() => ({ ...(window as any).__counts }));
		assert.equal(c1.sidebar, c0.sidebar, "无关状态变化不触发 Sidebar 重渲染");
		assert.equal(c1.chat, c0.chat, "a2 增量与 tunnel/desktop 变化不触发 Chat(a1) 重渲染");
		assert.equal(c1.dock, c0.dock, "无关变化不触发 SidePanelDock 重渲染");
		assert.equal(c1.histTurn, c0.histTurn, "历史 BotTurn 不应重渲染");
		assert.equal(reqCounts["/api/models"] ?? 0, beforeModels, "tunnel.status 不应重拉模型目录");

		// 4. a1 自身流式增量 8 次：不触发 Sidebar / histTurn / /projects 重请求；收到项目卡事件或 host.changed 仍实时刷新
		await page.evaluate(() => {
			const st = (window as any).__store.getState();
			for (let i = 0; i < 8; i++) st.handle({ type: "message.delta", id: "m1", agentId: "a1", delta: `字${i}` });
		});
		await page.waitForTimeout(150);
		const c2 = await page.evaluate(() => ({ ...(window as any).__counts }));
		assert.equal(c2.sidebar, c0.sidebar, "a1 流式期间 Sidebar 零重渲染");
		assert.equal(c2.histTurn, c0.histTurn, "a1 流式期间历史 BotTurn 零重渲染");
		assert.equal(reqCounts["/api/conversations/c1/projects"], 1, "流式增量不触发 /projects 重请求");

		await page.evaluate(() => {
			const st = (window as any).__store.getState();
			st.handle({ type: "message.created", message: { id: "cp-n", agent_id: "a1", conversation_id: "c1", role: "system", content: "开始", meta: { kind: "chat-project", projectId: "cp1", event: "started" }, status: "done", created_at: 3, updated_at: 3 } });
			st.handle({ type: "host.changed" });
		});
		await page.waitForTimeout(150);
		assert.equal(reqCounts["/api/conversations/c1/projects"], 2, "收到 chat-project 消息后实时刷新 /projects");
		assert.equal(reqCounts["/api/host-control"], 2, "收到 host.changed 事件后实时刷新 /api/host-control");

		// 5. WS 在线且帮手全是终态：静置 3.3 秒零轮询；收到 subagent.updated 后立刻补拉 1 次
		await page.waitForTimeout(3300);
		assert.equal(reqCounts["/api/subagents?agent=a1&conversation=c1"], beforeIdleSub, "WS 在线且帮手全终态时停止 3s 静置轮询");
		subagentMode = "running";
		await page.evaluate(() => (window as any).__store.getState().handle({ type: "subagent.updated", subagent: { id: "sa1", agent_id: "a1", status: "running" } }));
		await page.waitForTimeout(150);
		assert.equal(reqCounts["/api/subagents?agent=a1&conversation=c1"], beforeIdleSub + 1, "收到 subagent.updated 事件后立即刷新");

		// 6. JumpToLatest away===false 短路与 useComposerInset paddingBottom 缓存
		await page.evaluate(() => (window as any).__showJumpProbe());
		await page.waitForSelector('[data-testid="probe-scroller"]');
		await page.evaluate(() => {
			const scroller = document.querySelector('[data-testid="probe-scroller"]') as HTMLElement;
			const parent = scroller.parentElement!;
			let qsaCalls = 0;
			const origQsa = parent.querySelectorAll.bind(parent);
			parent.querySelectorAll = ((sel: string) => { if (sel.includes("pa-room-status")) qsaCalls++; return origQsa(sel); }) as any;
			(window as any).__qsaCalls = () => qsaCalls;
			let padWrites = 0;
			const origSet = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, "paddingBottom")?.set;
			Object.defineProperty(scroller.style, "paddingBottom", {
				configurable: true,
				get() { return ""; },
				set(v) { padWrites++; origSet?.call(this, v); },
			});
			(window as any).__padWrites = () => padWrites;
			scroller.dispatchEvent(new Event("scroll"));
		});
		await page.evaluate(() => (window as any).__growProbe(240));
		await page.waitForTimeout(80);
		const probeRes = await page.evaluate(() => ({ qsa: (window as any).__qsaCalls(), padWrites: (window as any).__padWrites() }));
		assert.equal(probeRes.qsa, 0, "away===false 时 scroll 不调用 querySelectorAll(.pa-room-status)");
		assert.equal(probeRes.padWrites, 0, "正文高度变化但输入框未变高时不再同值写 paddingBottom");

		// 7. BrowserView hasDrawn 布尔化：第 1 帧确认重渲染，后续 5 帧零重渲染
		await page.evaluate(() => (window as any).__startBrowser());
		await page.waitForSelector('[data-testid="bv-probe"]');
		await page.waitForTimeout(80);
		const bv0 = await page.evaluate(() => (window as any).__counts.browserView);
		await page.evaluate(() => (window as any).__emitBrowserDrawn(1));
		await page.waitForFunction(() => document.querySelector('[data-testid="bv-probe"]')?.getAttribute("data-drawn") === "true", null, { timeout: 5000 });
		const bv1 = await page.evaluate(() => (window as any).__counts.browserView);
		await page.evaluate(() => {
			for (let i = 2; i <= 6; i++) (window as any).__emitBrowserDrawn(i);
		});
		await page.waitForTimeout(150);
		const bv2 = await page.evaluate(() => (window as any).__counts.browserView);
		assert.ok(bv1 > bv0, "首帧 drawn 使 hasDrawn 变为 true");
		assert.equal(bv2, bv1, "同表面后续 video/drawn 帧不再触发 BrowserWorkspace 重渲染");

		// 8. AboutTab 挂载触发 ?probe=1 探测 Docker 并启用按钮
		await page.evaluate(() => (window as any).__startAbout());
		const dockerBtn = page.locator('[data-testid="about-host"] button', { hasText: "Docker 容器" });
		await dockerBtn.waitFor();
		await page.waitForFunction(() => {
			const b = Array.from(document.querySelectorAll('[data-testid="about-host"] button')).find((x) => x.textContent?.includes("Docker 容器")) as HTMLButtonElement | undefined;
			return !!b && !b.disabled;
		}, null, { timeout: 5000 });
		assert.equal(reqCounts["/api/system?probe=1"], 1, "AboutTab 挂载仅触发 1 次 /api/system?probe=1 探测");
		assert.equal(await dockerBtn.isDisabled(), false, "探测到 Docker 可用后按钮解除禁用");

		// 9. 发送队列非阻塞插话回归：首条在途时不阻塞继续输入发送、FIFO 严格串行、不串引用、失败安全边界与双击防重
		const composer = page.locator(".pa-composer textarea");
		const sendBtn = page.locator('.pa-composer button[aria-label="发送"]');
		await composer.scrollIntoViewIfNeeded();

		holdIncomingPost = true;
		await page.evaluate(() => {
			(window as any).__setReplyDraft("a:a1:c1", { messageId: "m1", authorId: "a1", authorName: "一号", authorRole: "assistant", excerpt: "答", hasText: true, attachments: [] });
		});
		await composer.fill("慢慢数");
		await composer.press("Enter");
		await waitUntil(() => heldPosts.length === 1, "第 1 条 POST 到达服务端并挂起");
		assert.equal(postedMessages[0].text, "慢慢数");
		assert.equal(postedMessages[0].replyToId, "m1", "第 1 条应携带引用 m1");
		assert.equal(await page.evaluate(() => (window as any).__getReplyDraft("a:a1:c1")), null, "发后立即清空引用避免第 2 条串用");

		await composer.fill("改成数到5");
		assert.equal(await sendBtn.isDisabled(), false, "第 1 条在途时不得阻塞第 2 条插话发送");
		await composer.press("Enter");
		assert.equal(await composer.inputValue(), "", "第 2 条触发发送后输入框应立即清空");
		const optTexts = await page.locator(".pa-msg.user").allInnerTexts();
		assert.ok(optTexts.some((txt) => txt.includes("慢慢数")), "第 1 条乐观消息可见");
		assert.ok(optTexts.some((txt) => txt.includes("改成数到5")), "第 2 条乐观消息同时立即可见");
		await page.waitForTimeout(80);
		assert.equal(postedMessages.length, 1, "第 1 条未落定前，第 2 条不得抢发到服务端");

		heldPosts[0].resolve("ok");
		await waitUntil(() => heldPosts.length === 2, "第 1 条结束后 FIFO 发送第 2 条");
		assert.equal(postedMessages[1].text, "改成数到5");
		assert.equal(postedMessages[1].replyToId, undefined, "第 2 条不得继承第 1 条引用");
		heldPosts[1].resolve("ok");
		await page.waitForTimeout(60);

		const beforeDbl = postedMessages.length;
		await composer.fill("同帧防连击");
		await page.evaluate(() => {
			const b = document.querySelector('.pa-composer button[aria-label="发送"]') as HTMLButtonElement;
			b.click();
			b.click();
		});
		await waitUntil(() => heldPosts.length === 3, "连击后单次发送");
		await page.waitForTimeout(60);
		assert.equal(postedMessages.length, beforeDbl + 1, "同 tick 连击同一草稿只发 1 条 POST");
		heldPosts[2].resolve("ok");
		await page.waitForTimeout(60);

		await composer.fill("在途失败消息");
		await composer.press("Enter");
		await waitUntil(() => heldPosts.length === 4, "失败用例发出");
		await composer.fill("新打的字不能丢");
		setExpectHttp500(true);
		heldPosts[3].resolve("fail");
		await page.locator('[data-testid="send-error"]').waitFor({ timeout: 5000 });
		assert.equal(await composer.inputValue(), "新打的字不能丢", "失败回滚不得覆盖用户新输入的草稿");
		const afterFailTexts = await page.locator(".pa-msg.user").allInnerTexts();
		assert.equal(afterFailTexts.some((txt) => txt.includes("在途失败消息")), false, "失败应撤销自身乐观消息");
		setExpectHttp500(false);
		await composer.fill("");

		await page.evaluate(() => {
			(window as any).__setReplyDraft("a:a1:c1", { messageId: "m1", authorId: "a1", authorName: "一号", authorRole: "assistant", excerpt: "答", hasText: true, attachments: [] });
		});
		await composer.fill("空草稿还原重发");
		await composer.press("Enter");
		await waitUntil(() => heldPosts.length === 5, "重试用例首次发送");
		assert.equal(await page.locator('[data-testid="send-error"]').count(), 0);
		const failedClientId = postedMessages[4].clientId;
		setExpectHttp500(true);
		heldPosts[4].resolve("fail");
		await page.locator('[data-testid="send-error"]').waitFor({ timeout: 5000 });
		assert.equal(await composer.inputValue(), "空草稿还原重发", "草稿为空时还原文本");
		assert.equal(await page.evaluate(() => (window as any).__getReplyDraft("a:a1:c1")?.messageId), "m1", "引用为空时还原失败前引用");
		setExpectHttp500(false);
		await composer.press("Enter");
		await waitUntil(() => heldPosts.length === 6, "重试发出");
		assert.equal(postedMessages[5].clientId, failedClientId, "失败还原重试应复用原 clientId");
		assert.equal(postedMessages[5].replyToId, "m1", "重试应保留还原的引用");
		heldPosts[5].resolve("ok");
		holdIncomingPost = false;

		assert.deepEqual(pageErrors, []);
	});
});

test("真实无头 Chromium：连续两次添加模型不被首轮未落定 onReload 误关或阻塞保存", async (t) => {
	const putBodies: Array<{ models?: Array<{ id: string }> }> = [];
	await withHarnessPage(
		t,
		async (req, _res, path, _url, sendJson) => {
			if (path === "/api/models/custom/fetch-models") return sendJson({ models: [] });
			if (path === "/api/models/custom/relay1/add-preview") return sendJson({});
			if (req.method === "PUT" && path === "/api/models/custom/relay1") {
				let raw = "";
				for await (const chunk of req) raw += chunk;
				putBodies.push(JSON.parse(raw || "{}"));
				return sendJson({ ok: true });
			}
		},
		async ({ page, pageErrors }) => {
			await page.evaluate(() => (window as any).__startChannel());
			await page.getByTestId("relay-detail").waitFor();

			await page.getByTestId("relay-add-open").click();
			await page.getByTestId("relay-add-manual").click();
			await page.getByTestId("relay-add-input").fill("m-a");
			await page.getByTestId("relay-add-save").click();
			await waitUntil(() => putBodies.length === 1, "第 1 次 PUT 到达");
			assert.deepEqual(putBodies[0].models?.map((m) => m.id), ["m-a"]);
			await page.waitForFunction(() => (window as any).__reloadCount() === 1, null, { timeout: 3000 });
			await page.evaluate(() => (window as any).__setRelayModels([{ id: "m-a" }]));
			await page.locator('[data-testid="service-model"][data-model="m-a"]').waitFor();

			await page.getByTestId("relay-add-open").click();
			await page.getByTestId("relay-add-manual").click();
			assert.equal(await page.getByTestId("relay-add-input").inputValue(), "", "第 2 次打开应挂载空输入新面板");
			await page.getByTestId("relay-add-input").fill("m-b");

			await page.evaluate(() => (window as any).__resolveReload(0));
			await page.waitForTimeout(80);
			assert.equal(await page.getByTestId("relay-add-panel").count(), 1, "首轮延迟 onReload 结束不得误关闭当前面板");
			assert.equal(await page.getByTestId("relay-add-input").inputValue(), "m-b", "新面板输入保持完整");
			assert.equal(await page.getByTestId("relay-add-save").isDisabled(), false, "新面板保存按钮不得被上一轮 saving 禁用");

			await page.getByTestId("relay-add-save").click();
			await waitUntil(() => putBodies.length === 2, "第 2 次 PUT 到达");
			assert.deepEqual(putBodies[1].models?.map((m) => m.id), ["m-a", "m-b"], "第 2 次 PUT 应保留 m-a 并追加 m-b");
			await page.waitForFunction(() => (window as any).__reloadCount() === 2, null, { timeout: 3000 });
			await page.evaluate(() => {
				(window as any).__setRelayModels([{ id: "m-a" }, { id: "m-b" }]);
				(window as any).__resolveReload(1);
			});
			await page.getByTestId("relay-add-panel").waitFor({ state: "detached", timeout: 3000 });
			await page.locator('[data-testid="service-model"][data-model="m-b"]').waitFor();
			assert.deepEqual(pageErrors, []);
		},
	);
});
