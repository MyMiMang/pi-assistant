import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { createModelSaveController } from "../src/model-save-queue.ts";
import { isConversationReadable } from "../src/read-visibility.ts";
import { captureTailAnchor, countNewTailMessages } from "../src/components/JumpToLatest.tsx";
import type { Message } from "../src/types.ts";
import { buildFrontendTestBundle, findChromeExecutable, SRC_DIR } from "./browser-test-harness.ts";

const mkMsg = (id: string, seq: number, extra: Partial<Message> = {}): Message => ({
	id, agent_id: "a1", conversation_id: "c1", role: "user", content: id, meta: {}, status: "done", created_at: seq * 1000, updated_at: seq * 1000, seq, ...extra,
});

test("A1 模型保存队列：切电脑丢弃旧目标排队 PATCH 与 Fast 写入，不污染新目标", async () => {
	let epoch = 1;
	let agentFast = false;
	const calls: Array<{ agentId: string; body: Record<string, unknown>; epoch: number }> = [];
	const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => { releaseFirst = r; });
	let releaseFast!: () => void;
	const fastGate = new Promise<void>((r) => { releaseFast = r; });

	const ctl = createModelSaveController({
		getEpoch: () => epoch,
		patch: async (agentId, body) => {
			calls.push({ agentId, body, epoch });
			if ("model" in body && calls.filter((c) => "model" in c.body).length === 1) await firstGate;
			if ("fast" in body && calls.filter((c) => "fast" in c.body).length === 1) await fastGate;
			return { model: body.model, model_provider: "p", model_id: (body.model as any)?.id, thinking: "medium", thinkingSetting: null, thinkingSource: "default", thinkingDefault: "medium", fast: body.fast === true };
		},
		listAgents: async () => [{ id: "a1", fast: false }],
		getAgentFast: () => agentFast,
		updateAgent: (id, patch) => {
			if (typeof patch.fast === "boolean") agentFast = patch.fast;
			updates.push({ id, patch });
		},
	});

	const p1 = ctl.patchAgent("a1", { model: { provider: "p", id: "m1" } });
	const p2 = ctl.patchAgent("a1", { model: { provider: "p", id: "m2" } });
	const p3 = ctl.patchAgentFast("a1", true);
	const p4 = ctl.patchAgentFast("a1", false);
	await Promise.resolve();
	assert.equal(calls.length, 2, "第一条模型与第一条 Fast 请求已在飞");

	// 切到电脑 B：epoch 递增并重置队列；模拟电脑 B 初始状态
	epoch = 2;
	agentFast = false;
	updates.length = 0;
	ctl.reset();
	releaseFirst();
	releaseFast();
	assert.deepEqual(await Promise.all([p1, p2, p3, p4]), [false, false, false, false]);
	assert.equal(calls.length, 2, "排队的第二条模型 PATCH 与第二条 Fast PATCH 不得发往电脑 B");
	assert.deepEqual(updates, [], "旧电脑响应不得覆写电脑 B 状态");

	assert.equal(await ctl.patchAgent("a1", { model: { provider: "p", id: "mB" } }), true);
	assert.equal(updates.at(-1)?.patch.model_id, "mB");
});

test("A2 纯逻辑：六态已读判定与 JumpToLatest 尾端 ID 计数（上翻旧历史不涨红点）", () => {
	const base = { visibilityState: "visible" as DocumentVisibilityState, settings: null, subagent: null, workspaceCoversChat: false, current: "a1", room: null, hasNewer: false };
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, base), true);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, visibilityState: "hidden" }), false);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, settings: "models" }), false);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, subagent: "s1" }), false);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, workspaceCoversChat: true }), false);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, hasNewer: true }), false);
	assert.equal(isConversationReadable({ kind: "agent", id: "a1" }, { ...base, room: "r1" }), false);
	assert.equal(isConversationReadable({ kind: "room", id: "r1" }, base), false);
	assert.equal(isConversationReadable({ kind: "room", id: "r1" }, { ...base, room: "r1" }), true);

	const init = [mkMsg("m10", 10), mkMsg("m11", 11), mkMsg("m12", 12)];
	const anchor = captureTailAnchor(init);
	assert.equal(countNewTailMessages([mkMsg("m7", 7), mkMsg("m8", 8), mkMsg("m9", 9), ...init], anchor), 0);
	assert.equal(countNewTailMessages([...init, mkMsg("m13", 13), mkMsg("m14", 14)], anchor), 2);
	const optAnchor = captureTailAnchor([...init, mkMsg("tmp1", 15, { clientId: "cid-1" })]);
	assert.equal(countNewTailMessages([...init, mkMsg("srv1", 15, { clientId: "cid-1" })], optAnchor), 0);
});

test("A3 CSS 卫生：单份 pa-pulse、无未定义 --pa-fg/--accent、default 皮肤保留 safe-top", () => {
	const baseCss = readFileSync(join(SRC_DIR, "themes/base.css"), "utf8");
	assert.equal((baseCss.match(/@keyframes\s+pa-pulse\b/g) ?? []).length, 1);
	for (const rel of ["styles.css", "themes/app.css", "themes/base.css", "components/PetSettings.tsx"]) {
		const txt = readFileSync(join(SRC_DIR, rel), "utf8");
		assert.equal(/var\(--pa-fg\b/.test(txt), false, `${rel} 不得残留 var(--pa-fg)`);
		assert.equal(/var\(--accent\b/.test(txt), false, `${rel} 不得残留 var(--accent)`);
	}
	const defCss = readFileSync(join(SRC_DIR, "themes/default.css"), "utf8");
	assert.match(defCss, /\.pa-chat-head\.safe-top[\s\S]*env\(safe-area-inset-top/);
	assert.match(defCss, /\.pa-sidebar\.safe-top[\s\S]*env\(safe-area-inset-top/);
});

const HARNESS = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import AppMain from "./App";
import Chat from "./components/Chat";
import RoomChat from "./components/RoomChat";
import { SubagentChat } from "./components/Subagents";
import { RemotePeerBanner } from "./components/RemotePeerBanner";
import Settings from "./components/Settings";
import { LocalAsrModels } from "./components/LocalAsrModels";
import { ApprovalCard, QuestionCard } from "./components/Cards";
import { Overview } from "./components/InfoPane";
import { ResponsiveTabs } from "./components/ResponsiveTabs";
import { ConversationMenu } from "./components/Conversations";
import { useStore } from "./store";
import { useWorkspace, registerWorkspace } from "./workspace";
import { useRemotePeers } from "./remote-peers";
import { setActivePeer } from "./api";
import { resetTargetState } from "./store-reset";
import { applyTheme } from "./theme-apply";

class FakeWS {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	readyState = 1; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
	constructor() { queueMicrotask(() => this.onopen?.()); }
	send() {}
	close() { this.readyState = 3; }
}
(window as any).WebSocket = FakeWS;
let fakeVis: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => fakeVis });
(window as any).__api = {
	useStore, useWorkspace, registerWorkspace, useRemotePeers, setActivePeer, resetTargetState, applyTheme,
	setVis: (v: DocumentVisibilityState) => { fakeVis = v; },
	pushAgent: (id: string) => useStore.getState().handle({ type: "message.created", agentId: "a1", message: { id, agent_id: "a1", conversation_id: "c1", role: "assistant", content: id, meta: {}, status: "done", created_at: 10, updated_at: 10 } }),
	pushRoom: (id: string) => useStore.getState().handle({ type: "message.created", roomId: "r1", message: { id, agent_id: "a1", room_id: "r1", role: "assistant", content: id, meta: {}, status: "done", created_at: 10, updated_at: 10 } }),
};
(window as any).__color = (badgeSel: string, activeSel: string) => {
	const toRgb = (css: string) => { const c = document.createElement("canvas"); c.width = 1; c.height = 1; const x = c.getContext("2d")!; x.fillStyle = css; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data]; };
	const lum = ([r, g, b]: number[]) => [r, g, b].reduce((acc, v, i) => { const s = v / 255; const l = s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; return acc + [0.2126, 0.7152, 0.0722][i] * l; }, 0);
	const st = getComputedStyle(document.querySelector(badgeSel)!);
	const l1 = lum(toRgb(st.color)), l2 = lum(toRgb(st.backgroundColor));
	return { ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05), activeAlpha: toRgb(getComputedStyle(document.querySelector(activeSel)!).backgroundColor)[3] };
};
const TABS8 = [["overview","概览"],["models","模型"],["profile","资料"],["capabilities","能力"],["tasks","任务"],["memory","记忆"],["files","文件"],["computer","电脑"]] as const;

function Harness() {
	const [mode, setMode] = useState("none");
	const [wsMode, setWsMode] = useState<"expanded" | "mobile" | "docked">("expanded");
	const [roomId, setRoomId] = useState("r1");
	const [tabVal, setTabVal] = useState("overview");
	(window as any).__set = (m: string, extra?: any) => {
		if (extra?.wsMode) setWsMode(extra.wsMode);
		if (extra?.roomId) setRoomId(extra.roomId);
		setMode(m);
	};
	useEffect(() => { document.documentElement.classList.toggle("pa-peer-control", !!useRemotePeers.getState().activePeerId); });
	const appCard = { id: "c-app", agent_id: "a1", conversation_id: "c1", role: "card" as const, content: "", status: "done" as const, created_at: 1, updated_at: 1, meta: { kind: "approval", requestId: "req-app", status: "pending", summary: "执行命令：ls", toolName: "bash", input: { command: "ls" } } };
	const qCard = { id: "c-q", agent_id: "a1", conversation_id: "c1", role: "card" as const, content: "", status: "done" as const, created_at: 2, updated_at: 2, meta: { kind: "question", requestId: "req-q", status: "pending", question: "选哪一项？", options: ["方案一", "方案二"], allowFreeText: true } };
	if (mode === "app") return <div style={{ height: "100%", width: "100%" }}><AppMain /></div>;
	if (mode === "chat") return <div style={{ height: 700, width: 900 }}><Chat agentId="a1" /></div>;
	if (mode === "room") return <div style={{ height: 700, width: 900 }}><RoomChat roomId={roomId} /></div>;
	if (mode === "subagent") return <div style={{ height: 700, width: 900 }}><SubagentChat id="sub1" visible /></div>;
	if (mode === "peer-ws") return <div className="pa-target-shell"><RemotePeerBanner /><div className="pa-target-content"><div className="pa-app"><main className="pa-chat" /><aside className="pa-workspace" data-mode={wsMode} data-testid="probe-ws"><div className="pa-workspace-header">工作区</div></aside></div></div></div>;
	if (mode === "settings") return <div style={{ height: "100%", width: "100%" }}><Settings /></div>;
	if (mode === "asr") return <div className="p-4"><LocalAsrModels /></div>;
	if (mode === "cards") return <div className="space-y-4 p-4"><ApprovalCard m={appCard} /><QuestionCard m={qCard} /><button className="pa-jump-latest" type="button">回底<span className="pa-jump-latest-n" data-testid="jump-badge-probe">3</span></button><div className="bg-active" style={{ height: 24, width: 48 }} data-testid="bg-active-probe" /></div>;
	if (mode === "overview") return <div className="p-4"><Overview agentId="a1" go={() => {}} /></div>;
	if (mode === "mobile-ui") return <div className="p-2"><ResponsiveTabs tabs={TABS8} value={tabVal} onChange={setTabVal} variant="plain" className="pa-info-tabs" testId="info-tabs" /><div className="mt-4"><ConversationMenu agentId="a1" /></div></div>;
	return null;
}
createRoot(document.getElementById("app")!).render(<Harness />);
`;

test("真实无头 Chromium：A1–A3 全场景回归验证", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"App.tsx", "components/Chat.tsx", "components/RoomChat.tsx", "components/RoomComposer.tsx", "components/RoomModals.tsx", "components/Subagents.tsx",
		"components/RemotePeerBanner.tsx", "components/Settings.tsx", "components/SettingsShell.tsx", "components/LocalAsrModels.tsx",
		"components/Cards.tsx", "components/InfoPane.tsx", "components/ResponsiveTabs.tsx", "components/HostControl.tsx",
		"components/Conversations.tsx", "components/ModelServices.tsx", "components/Sidebar.tsx", "components/MemoryHealthDot.tsx",
		"components/MessageReply.tsx", "components/JumpToLatest.tsx", "components/ui.tsx",
	]);
	const extraCss = readFileSync(join(SRC_DIR, "themes/macos-titlebar.css"), "utf8") + "\n" + readFileSync(join(SRC_DIR, "themes/remote-peer.css"), "utf8");

	const logs: Array<{ method: string; url: string; body?: any }> = [];
	const gates: Record<string, { p: Promise<void>; release: () => void }> = {};
	const makeGate = (k: string) => { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); gates[k] = { p, release }; return gates[k]; };
	let failAgentMsgs = false, expectHttp500 = false, hostEnabled = false, convCallIdx = 0;
	let cardReply: { ok: boolean; error?: string } | "500" = { ok: false, error: "already_resolved" };
	let asrMode: "installed" | "empty" = "installed";

	const roomR1Msgs = Array.from({ length: 50 }, (_, i) => mkMsg(`rm-${i + 1}`, i + 1, { room_id: "r1", conversation_id: null, content: `群消息 ${i + 1}` }));
	const roomR2Msgs = [mkMsg("r2-1", 1, { room_id: "r2", conversation_id: null, content: "二群消息" })];
	const sys = {
		serverId: "srv1", deviceId: "dev1", local: true, owner: true, onboarded: true, modelReady: true, modelSetupDone: true,
		pi: { compatible: true, message: "ok" }, app: { version: "0.1.0", launcher: "source" }, credentialBackend: "file", workspaceRoot: "/tmp",
		tunnel: { enabled: false, state: "off", mode: "quick", rendezvous: { state: "ok" }, named: {} },
		sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false },
		memoryHealth: { level: "failing", summary: "记忆服务异常" },
	};
	const a1 = { id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "idle", unread: 0, system_prompt: "", workspace: "/tmp" };
	const mkRoom = (id: string, name: string, unread = 0) => ({ id, name, purpose: "", managerId: "a1", caps: { maxTurns: 10, maxDepth: 3, perAgent: 4, followup: true }, paused: null, created_at: 1, updated_at: 1, members: [{ agentId: "a1", conversationId: null, name: "一号", avatar: "🤖", color: "#3b82f6", left: false, deleted: false, scope: "personal", status: "idle" }], state: { running: false, current: null, queue: [] }, projects: [], unread });
	const r1 = mkRoom("r1", "Alpha Team", 2), r2 = mkRoom("r2", "Beta Squad", 0);

	const readBody = (req: any) => new Promise<any>((resolve) => {
		let s = ""; req.on("data", (c: Buffer) => { s += c.toString(); });
		req.on("end", () => { try { resolve(s ? JSON.parse(s) : undefined); } catch { resolve(s); } });
	});

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/", method = req.method ?? "GET", path = url.split("?")[0];
		const body = ["POST", "PUT", "PATCH", "DELETE"].includes(method) ? await readBody(req) : undefined;
		logs.push({ method, url, body });
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return void res.end(`<!doctype html><html data-skin="default"><head><meta charset="utf-8"><style>${cssCode}\n${extraCss}\nhtml,body,#app{height:100%;margin:0;}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`);
		}
		if (path === "/app.js") { res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" }); return void res.end(jsCode); }
		const json = (v: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };

		if (path === "/api/system") return json(sys);
		if (path === "/api/agents") return json([a1]);
		if (path === "/api/rooms") return json([r1, r2]);
		if (path === "/api/agents/a1/messages" && method === "POST") {
			if (body?.text === "msg-A1" && gates.msgA1) { await gates.msgA1.p; return json({ error: "电脑A断线" }, 500); }
			return json({ ok: true, id: `srv-${Date.now()}` });
		}
		if (path === "/api/agents/a1/messages" && method === "GET") {
			if (failAgentMsgs) return json({ error: "加载失败" }, 500);
			if (url.includes("before=")) return json(Array.from({ length: 5 }, (_, i) => mkMsg(`auto-old-${i}`, i + 1, { content: `自动旧消息 ${i}` })));
			return json([mkMsg("latest-1", 100, { content: "最新消息100" })]);
		}
		if (path === "/api/agents/a1/conversations") {
			if (++convCallIdx === 1 && gates.convSlow) { await gates.convSlow.p; return json({ current: "c-old", items: [{ id: "c-old", title: "旧对话A", updated_at: 1 }] }); }
			return json({ current: "c-new", items: [{ id: "c-new", title: "新对话B", updated_at: 2 }] });
		}
		if (path === "/api/rooms/r1/messages" && url.includes("before=")) {
			if (gates.roomOlder) await gates.roomOlder.p;
			return json([mkMsg("rm-old-0", 0, { room_id: "r1", conversation_id: null, content: "污染旧页" })]);
		}
		if (path === "/api/rooms/r1/messages") return json(roomR1Msgs);
		if (path === "/api/rooms/r2/messages") return json(roomR2Msgs);
		if (path === "/api/subagents/sub1") return json({ subagent: { id: "sub1", agent_id: "a1", conversation_id: "c1", task: "跑任务", status: "running", model_provider: "p", model_id: "m1", model_reason: "", thinking: null, last_activity_at: Date.now(), error_reason: null, result_summary: null }, messages: [] });
		if (path === "/api/host-control") return json({ settings: { enabled: hostEnabled, agents: "all", defaultTier: "bounded" }, status: { enabled: hostEnabled, paused: false, daemon: { state: "running", detail: "" }, platform: "darwin", installed: true, version: "1" }, activity: hostEnabled ? { active: true, agent: "一号", summary: "点击按钮" } : null, tiers: {}, manifest: "", manifestHash: "h" });
		if (path === "/api/devices" && method === "GET") return json([{ id: "dev1", name: "本机 Mac", status: "active", owner: 1, created_at: 1 }, { id: "d2", name: "测试手机", status: "active", owner: 0, created_at: 2 }]);
		if (path === "/api/local-models/asr/catalog") {
			const m = {
				id: "whisper-small", name: "Whisper Small", nameEn: "whisper-small", provider: "local-whisper", tier: "balanced", capabilities: ["多语"], languages: ["zh"], note: "",
				recommended: true, recommendationReason: "推荐", available: true, weightsBytes: 100e6, depsBytes: null, depsNote: "", suggestedMemoryBytes: 2e9, memoryNote: "",
				installed: true, selected: false, downloadId: "asr:whisper-small",
				source: { project: "test", repoUrl: "", weightsRepo: "", revision: "", weightsLicense: "MIT", engineLicense: "MIT", engineVersion: "1", note: "", files: [] },
				install: { state: "installed", phase: "done", phaseLabel: "完成", received: 100e6, total: 100e6, percent: 100, error: null, installedAt: 1, source: "download", jobId: null, attempt: 1 },
				runtime: { state: "stopped", restarts: 0, lastError: null },
				license: { licenseName: "MIT", termsVersion: "1", decision: "cleared", selfServe: true, redistribution: true, attribution: "", links: { modelCard: "", modelLicense: "", issue: "", engineLicense: "" }, restrictions: [], reason: "", agreementRequired: false, acceptValue: "1" },
			};
			return json({ hardware: { os: "darwin", arch: "arm64", cpuCores: 8, memoryBytes: 16e9, tier: "balanced", tierNote: "16GB" }, runtime: { engine: "sherpa-onnx", version: "1.0", python: "3.11", depsBytes: null, depsNote: "", downloadBytes: null, present: true }, recommendedId: asrMode === "installed" ? "whisper-small" : null, models: asrMode === "empty" ? [] : [m], notes: [] });
		}
		if (path === "/api/voice/default-prep") return json({ ok: false, state: "not_applicable" });
		if (path.startsWith("/api/requests/") && method === "POST") return cardReply === "500" ? json({ error: "服务不可达" }, 500) : json(cardReply);
		if (path === "/api/remote-peers") return json({ peers: [{ id: "p2", name: "远端工作站", serverId: "s2", baseUrl: "https://p2.test", hasEntry: false, owner: true, createdAt: 1, lastUsedAt: 1 }] });
		if (path === "/api/usage/summary") return json({ totals: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknownCalls: 0 } });
		if (path === "/api/themes") return json({ themes: [] });
		if (path === "/api/models/picks") return json({ picks: {} });
		if (path === "/api/proactive/inbox") return json({ items: [], defaultLevel: "low" });
		if (path === "/api/conversations/c1/projects" || path.endsWith("/delegations")) return json({ projects: [], delegations: [] });
		if (path.startsWith("/peer/")) return json(method === "GET" ? [] : { ok: true });
		json(method === "GET" ? [] : { ok: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
		page.setDefaultTimeout(8000);
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => { pageErrors.push(e.stack || e.message); console.error("[pageerror]", e.stack || e.message); });
		page.on("console", (m) => { if (m.type() === "error" && !(expectHttp500 && m.text().includes("status of 500"))) { pageErrors.push(m.text()); console.error("[console.error]", m.text()); } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });

		// 1. A1 跨电脑发送队列 0 错投 + 草稿隔离
		makeGate("msgA1");
		await page.evaluate(({ sys, a1 }) => {
			(window as any).__api.useStore.setState({ conn: "open", system: sys, agents: [a1], current: "a1", convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话", updated_at: 1 }] } }, messages: { a1: [] }, msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: false, window: null } } });
			(window as any).__set("chat");
		}, { sys, a1 });
		const ta = page.locator("textarea");
		await ta.waitFor();
		await ta.fill("msg-A1"); await page.locator('.pa-send[aria-label="发送"]').click();
		await ta.fill("msg-A2"); await page.locator('.pa-send[aria-label="发送"]').click();
		await page.waitForFunction(() => (window as any).__api.useStore.getState().messages.a1?.length === 2);

		await page.evaluate((a1) => {
			const { setActivePeer, resetTargetState, useStore } = (window as any).__api;
			setActivePeer("peer-b"); resetTargetState();
			useStore.setState({ conn: "open", agents: [{ ...a1, name: "电脑B助理" }], current: "a1", convs: { a1: { current: "c1", items: [{ id: "c1", title: "B对话", updated_at: 2 }] } }, messages: { a1: [] }, msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: false, window: null } } });
		}, a1);
		await ta.fill("draft-B");
		expectHttp500 = true; gates.msgA1.release(); await page.waitForTimeout(120); expectHttp500 = false;
		assert.equal(logs.filter((l) => l.method === "POST" && l.body?.text === "msg-A2").length, 0);
		assert.equal(logs.filter((l) => l.method === "POST" && l.url.startsWith("/peer/peer-b/")).length, 0);
		assert.equal(await ta.inputValue(), "draft-B");
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().messages.a1?.length ?? 0), 0);
		await page.evaluate(() => { const { setActivePeer, resetTargetState } = (window as any).__api; setActivePeer(null); resetTargetState(); });

		// 2. A2 六态已读隔离
		logs.length = 0;
		await page.evaluate(({ a1, r1 }) => {
			const { useStore, useWorkspace, registerWorkspace, setVis, pushAgent, pushRoom } = (window as any).__api;
			useStore.setState({ conn: "open", agents: [{ ...a1, unread: 0 }], rooms: [{ ...r1, unread: 0 }], current: "a1", room: null, settings: null, subagent: null, messages: { a1: [] }, msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: false, window: null } }, roomMsgs: { r1: [] }, roomWindow: {} });
			setVis("hidden"); pushAgent("u1"); setVis("visible");
			useStore.setState({ settings: "models" }); pushAgent("u2"); useStore.setState({ settings: null });
			useStore.setState({ subagent: "s1" }); pushAgent("u3"); useStore.setState({ subagent: null });
			registerWorkspace({ key: "k1", kind: "settings", title: "W", content: null });
			useWorkspace.setState({ active: "k1", collapsed: false, expanded: true }); pushAgent("u4"); useWorkspace.setState({ active: null, collapsed: true, expanded: false });
			useStore.setState((s: any) => ({ msgState: { ...s.msgState, a1: { ...s.msgState.a1, window: { hasNewer: true, newCount: 0 } } } })); pushAgent("u5");
			useStore.setState((s: any) => ({ msgState: { ...s.msgState, a1: { ...s.msgState.a1, window: null } }, room: "r1" })); pushAgent("u6");
			useStore.setState({ room: null }); pushRoom("u7");
		}, { a1, r1 });
		await page.waitForTimeout(480);
		assert.equal(logs.filter((l) => l.url.endsWith("/read")).length, 0);
		assert.deepEqual(await page.evaluate(() => { const s = (window as any).__api.useStore.getState(); return { a: s.agents[0].unread, r: s.rooms[0].unread }; }), { a: 6, r: 1 });
		await page.evaluate(() => {
			const { useStore } = (window as any).__api;
			useStore.setState((s: any) => ({ agents: s.agents.map((x: any) => ({ ...x, unread: 0 })), current: "a1", room: null, settings: null, subagent: null }));
			useStore.getState().handle({ type: "message.created", agentId: "a1", message: { id: "u-ok", agent_id: "a1", conversation_id: "c1", role: "assistant", content: "ok", meta: {}, status: "done", created_at: 20, updated_at: 20 } });
		});
		await page.waitForTimeout(480);
		assert.equal(logs.filter((l) => l.url === "/api/agents/a1/read").length, 1);

		// 3. A2 切群单次请求 + 清 roomWindow + 群分页 Abort + loadConversations 乱序 + A3 侧栏搜索/设置
		await page.evaluate(() => (window as any).__set("app"));
		await page.locator('[data-testid="sidebar-room"]').first().waitFor();
		await page.evaluate(() => (window as any).__api.useStore.setState({ roomWindow: { r1: { hasNewer: true, newCount: 3 } } }));
		logs.length = 0;
		await page.locator('[data-testid="sidebar-room"]', { hasText: "Alpha Team" }).click();
		await page.getByTestId("room-load-older").waitFor();
		await page.waitForTimeout(450);
		assert.equal(logs.filter((l) => l.method === "GET" && l.url.startsWith("/api/rooms/r1/messages")).length, 1);
		assert.ok(logs.filter((l) => l.url === "/api/rooms/r1/read").length <= 1);
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().roomWindow.r1), null);

		makeGate("roomOlder");
		await page.getByTestId("room-load-older").click();
		await page.locator('[data-testid="sidebar-room"]', { hasText: "Beta Squad" }).click();
		await page.waitForFunction(() => (window as any).__api.useStore.getState().room === "r2");
		gates.roomOlder.release(); await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => { const s = (window as any).__api.useStore.getState(); return { r1: (s.roomMsgs.r1 ?? []).some((m: any) => m.id === "rm-old-0"), r2: (s.roomMsgs.r2 ?? []).some((m: any) => m.id === "rm-old-0") }; }), { r1: false, r2: false });

		convCallIdx = 0; makeGate("convSlow");
		const afterFast = await page.evaluate(async () => {
			const st = (window as any).__api.useStore.getState();
			const p1 = st.loadConversations("a1"); void p1;
			await st.loadConversations("a1");
			return (window as any).__api.useStore.getState().convs.a1?.items[0]?.title;
		});
		assert.equal(afterFast, "新对话B");
		gates.convSlow.release(); await page.waitForTimeout(80);
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().convs.a1?.items[0]?.title), "新对话B");

		await page.locator(".pa-search input").fill("alpha");
		assert.equal(await page.locator('[data-testid="sidebar-room"]', { hasText: "Alpha Team" }).isVisible(), true);
		assert.equal(await page.locator('[data-testid="sidebar-room"]', { hasText: "Beta Squad" }).count(), 0);
		await page.locator(".pa-search input").fill("");
		assert.equal(await page.locator('.pa-side-foot [data-testid="memory-health-dot"]').isVisible(), true);
		await page.locator('.pa-side-foot button[aria-label="设置"]').click();
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().settings), "models");
		await page.evaluate(() => (window as any).__api.useStore.setState({ settings: null, room: null, current: "a1" }));

		// 4. A2 JumpToLatest + hasNewer 发送反馈与失败保历史/草稿 + A3 单聊停止键
		await page.evaluate((a1) => {
			const seed = Array.from({ length: 32 }, (_, i) => ({ id: `m-${i + 10}`, seq: i + 10, agent_id: "a1", conversation_id: "c1", role: i % 2 ? "assistant" : "user", content: `长文本消息 ${i + 10}\n行二\n行三\n行四`, meta: {}, status: "done", created_at: (i + 10) * 1000, updated_at: (i + 10) * 1000 }));
			(window as any).__api.useStore.setState({ agents: [{ ...a1, status: "running" }], current: "a1", room: null, messages: { a1: seed }, msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: true, window: null } } });
			(window as any).__set("chat");
		}, a1);
		await page.locator(".pa-scroll").waitFor();
		await page.evaluate(() => { const el = document.querySelector(".pa-scroll")!; el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
		await page.getByTestId("jump-latest").waitFor();
		await page.evaluate(() => {
			const older = Array.from({ length: 5 }, (_, i) => ({ id: `old-${i}`, seq: i + 1, agent_id: "a1", conversation_id: "c1", role: "user", content: `旧消息 ${i}`, meta: {}, status: "done", created_at: (i + 1) * 1000, updated_at: (i + 1) * 1000 }));
			(window as any).__api.useStore.setState((s: any) => ({ messages: { ...s.messages, a1: [...older, ...s.messages.a1] } }));
		});
		await page.waitForTimeout(40);
		assert.equal(await page.locator('[data-testid="jump-latest"] .pa-jump-latest-n').count(), 0);
		await page.evaluate(() => {
			const newer = [1, 2].map((k) => ({ id: `tail-${k}`, seq: 100 + k, agent_id: "a1", conversation_id: "c1", role: "assistant", content: `新回复 ${k}`, meta: {}, status: "done", created_at: (100 + k) * 1000, updated_at: (100 + k) * 1000 }));
			(window as any).__api.useStore.setState((s: any) => ({ messages: { ...s.messages, a1: [...s.messages.a1, ...newer] } }));
		});
		assert.equal(await page.locator('[data-testid="jump-latest"] .pa-jump-latest-n').innerText(), "2");

		await page.locator("textarea").fill("");
		assert.equal(await page.getByTestId("chat-stop").isVisible(), true);
		assert.equal(await page.locator('.pa-send[aria-label="发送"]').count(), 0);
		await page.locator("textarea").fill("单聊草稿");
		assert.equal(await page.locator('.pa-send[aria-label="发送"]').isEnabled(), true);
		assert.equal(await page.getByTestId("chat-stop").count(), 0);
		await page.locator("textarea").fill("");
		assert.equal(await page.getByTestId("chat-stop").isVisible(), true);
		assert.equal(await page.locator('.pa-send[aria-label="发送"]').count(), 0);
		logs.length = 0; await page.getByTestId("chat-stop").click(); await page.waitForTimeout(50);
		assert.equal(logs.filter((l) => l.method === "POST" && l.url.startsWith("/api/agents/a1/abort")).length, 1);

		await page.evaluate(() => (window as any).__api.useStore.setState((s: any) => ({ agents: s.agents.map((x: any) => ({ ...x, status: "idle" })), msgState: { ...s.msgState, a1: { ...s.msgState.a1, window: { hasNewer: true, newCount: 0 } } } })));
		const histLen = await page.evaluate(() => (window as any).__api.useStore.getState().messages.a1.length);
		await page.locator("textarea").fill("history-msg"); await page.locator('.pa-send[aria-label="发送"]').click();
		await page.getByTestId("history-send-notice").waitFor();
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().messages.a1.length), histLen);
		failAgentMsgs = true; expectHttp500 = true;
		await page.locator("textarea").fill("keep-draft"); await page.getByTestId("history-send-view-latest").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="history-send-notice"]')?.textContent?.includes("失败"));
		expectHttp500 = false; failAgentMsgs = false;
		assert.equal(await page.evaluate(() => (window as any).__api.useStore.getState().messages.a1.length), histLen);
		assert.equal(await page.locator("textarea").inputValue(), "keep-draft");
		await page.getByTestId("history-send-view-latest").click();
		await page.waitForFunction(() => !(window as any).__api.useStore.getState().msgState.a1?.window);

		// 5. A3 群聊 / 帮手独立停止键 + 群聊 HostControlBar
		hostEnabled = true;
		await page.evaluate((r1) => {
			(window as any).__api.useStore.setState((s: any) => ({ hostVersion: s.hostVersion + 1, rooms: [{ ...r1, state: { running: true, current: { agentId: "a1", reason: "reply" }, queue: [] } }], room: "r1", roomMsgs: { r1: [] } }));
			(window as any).__set("room", { roomId: "r1" });
		}, r1);
		await page.getByTestId("host-bar").waitFor();
		const roomTa = page.locator('[data-testid="room-chat"] textarea');
		await roomTa.fill("");
		assert.equal(await page.getByTestId("room-stop").isVisible(), true);
		assert.equal(await page.getByTestId("room-send").count(), 0);
		await roomTa.fill("群草稿");
		assert.equal(await page.getByTestId("room-send").isEnabled(), true);
		assert.equal(await page.getByTestId("room-stop").count(), 0);
		await roomTa.fill("");
		assert.equal(await page.getByTestId("room-stop").isVisible(), true);
		assert.equal(await page.getByTestId("room-send").count(), 0);
		logs.length = 0; await page.getByTestId("room-stop").click(); await page.getByTestId("host-pause").click(); await page.waitForTimeout(50);
		assert.equal(logs.filter((l) => l.method === "POST" && l.url === "/api/rooms/r1/stop").length, 1);
		assert.equal(logs.filter((l) => l.method === "POST" && l.url === "/api/host-control/pause").length, 1);

		await page.evaluate(() => (window as any).__set("subagent"));
		await page.getByTestId("subagent-detail").waitFor();
		const subTa = page.locator('[data-testid="subagent-detail"] textarea');
		const subStop = page.locator('[data-testid="subagent-detail"] button[aria-label="停止帮手"]');
		const subSend = page.locator('[data-testid="subagent-detail"] button[aria-label="发送给帮手"]');
		assert.equal(await page.locator('[data-testid="subagent-detail"] [data-testid="subagent-stop"]').count(), 0);
		await subTa.fill("");
		assert.equal(await subStop.isVisible(), true);
		assert.equal(await subSend.count(), 0);
		await subTa.fill("帮手草稿");
		assert.equal(await subSend.isEnabled(), true);
		assert.equal(await subStop.count(), 0);
		await subTa.fill("");
		assert.equal(await subStop.isVisible(), true);
		assert.equal(await subSend.count(), 0);
		logs.length = 0; await subStop.click(); await page.waitForTimeout(50);
		assert.equal(logs.filter((l) => l.method === "POST" && l.url === "/api/subagents/sub1/stop").length, 1);

		// 6. A3 远程条不被工作区遮挡 + 点击命中 + macOS 停靠偏移
		await page.evaluate(() => {
			(window as any).__api.useRemotePeers.setState({ available: true, activePeerId: "p2", peers: [{ id: "p2", name: "远端工作站", serverId: "s2", baseUrl: "https://p2.test", hasEntry: false, owner: true, createdAt: 1, lastUsedAt: 1 }] });
			document.documentElement.classList.add("pa-peer-control");
			(window as any).__set("peer-ws", { wsMode: "expanded" });
		});
		await page.getByTestId("remote-peer-banner").waitFor(); await page.waitForTimeout(60);
		const geom = await page.evaluate(() => {
			const b = document.querySelector('[data-testid="remote-peer-banner"]')!.getBoundingClientRect();
			const w = document.querySelector('[data-testid="probe-ws"]')!.getBoundingClientRect();
			const btn = document.querySelector('[data-testid="remote-peer-back-local"]')!;
			const br = btn.getBoundingClientRect();
			const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
			return { bBottom: b.bottom, wTop: w.top, hitOk: !!hit && (hit === btn || btn.contains(hit)) };
		});
		assert.ok(geom.wTop >= geom.bBottom - 1);
		assert.equal(geom.hitOk, true);
		const macPad = await page.evaluate(() => {
			(window as any).__set("peer-ws", { wsMode: "docked" });
			const ws = document.querySelector('[data-testid="probe-ws"]') as HTMLElement;
			document.documentElement.classList.add("macos-tauri", "pa-peer-control");
			const withPeer = parseFloat(getComputedStyle(ws).paddingTop);
			document.documentElement.classList.remove("pa-peer-control");
			const withoutPeer = parseFloat(getComputedStyle(ws).paddingTop);
			document.documentElement.classList.remove("macos-tauri");
			document.documentElement.classList.add("pa-peer-control");
			return { withPeer, withoutPeer };
		});
		assert.deepEqual(macPad, { withPeer: 0, withoutPeer: 28 });
		await page.getByTestId("remote-peer-back-local").click();
		assert.equal(await page.evaluate(() => (window as any).__api.useRemotePeers.getState().activePeerId), null);
		await page.evaluate(() => document.documentElement.classList.remove("pa-peer-control"));

		// 7. A3 暗色对比度 >= 4.5:1 + bg-active + Cards 业务与网络失败显错
		await page.evaluate(() => { (window as any).__api.applyTheme("dark", "indigo", "default"); (window as any).__set("cards"); });
		await page.getByTestId("jump-badge-probe").waitFor();
		const color = await page.evaluate(() => (window as any).__color('[data-testid="jump-badge-probe"]', '[data-testid="bg-active-probe"]'));
		assert.ok(color.ratio >= 4.5, `暗色对比度应 >= 4.5，实际 ${color.ratio.toFixed(2)}`);
		assert.ok(color.activeAlpha > 0);

		cardReply = { ok: false, error: "already_resolved" };
		await page.locator('[data-testid="approval-card"] button', { hasText: "批准" }).click();
		assert.match(await page.getByTestId("approval-card-error").innerText(), /已经处理/);
		cardReply = { ok: false, error: "not_found" };
		await page.locator('[data-testid="question-card"] button', { hasText: "方案一" }).click();
		assert.match(await page.getByTestId("question-card-error").innerText(), /已过期或不存在/);
		cardReply = "500"; expectHttp500 = true;
		await page.locator('[data-testid="approval-card"] button', { hasText: "拒绝" }).click();
		await page.waitForFunction(() => document.querySelector('[data-testid="approval-card-error"]')?.textContent?.includes("提交失败"));
		expectHttp500 = false;

		// 8. A3 二次确认（删设备、删语音模型权重）+ 清理自辩文案 + InfoPane Overview 删助理不崩
		await page.evaluate((sys) => { (window as any).__api.useStore.setState({ system: sys, settings: "remote" }); (window as any).__set("settings"); }, sys);
		await page.getByTestId("device-remove-d2").waitFor(); logs.length = 0;
		await page.getByTestId("device-remove-d2").click(); await page.getByTestId("confirm-cancel").click();
		assert.equal(logs.filter((l) => l.method === "DELETE" && l.url === "/api/devices/d2").length, 0);
		await page.getByTestId("device-remove-d2").click(); await page.getByTestId("confirm-ok").click(); await page.waitForTimeout(80);
		assert.equal(logs.filter((l) => l.method === "DELETE" && l.url === "/api/devices/d2").length, 1);

		await page.evaluate(() => (window as any).__set("asr"));
		await page.getByTestId("local-asr-details-toggle").click(); await page.getByTestId("local-asr-remove").waitFor(); logs.length = 0;
		await page.getByTestId("local-asr-remove").click(); await page.getByTestId("confirm-cancel").click();
		assert.equal(logs.filter((l) => l.method === "DELETE" && l.url.includes("/local-models/asr/models/")).length, 0);
		await page.getByTestId("local-asr-remove").click(); await page.getByTestId("confirm-ok").click(); await page.waitForTimeout(80);
		assert.equal(logs.filter((l) => l.method === "DELETE" && l.url.includes("/local-models/asr/models/")).length, 1);

		asrMode = "empty"; await page.evaluate(() => (window as any).__set("none")); await page.evaluate(() => (window as any).__set("asr"));
		await page.getByTestId("local-asr-empty").waitFor();
		assert.equal((await page.getByTestId("local-asr-empty").innerText()).includes("不是前端写死了清单"), false);

		await page.evaluate((a1) => { (window as any).__api.useStore.setState({ agents: [a1] }); (window as any).__set("overview"); }, a1);
		await page.getByTestId("agent-overview").waitFor();
		await page.evaluate(() => (window as any).__api.useStore.setState({ agents: [] }));
		await page.waitForFunction(() => !document.querySelector('[data-testid="agent-overview"]'));

		// 9. A3 移动端（390x844）：ResponsiveTabs 不吸底 + Conversations 焦点可达 + 移动工作区不遮挡远程条
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate((a1) => { (window as any).__api.useStore.setState({ agents: [a1], convs: { a1: { current: "c1", items: [{ id: "c1", title: "测试对话", updated_at: 1 }] } } }); (window as any).__set("mobile-ui"); }, a1);
		await page.getByTestId("info-tabs-more").click();
		const mBox = await page.getByTestId("info-tabs-menu").evaluate((el) => ({ top: el.getBoundingClientRect().top, pos: getComputedStyle(el).position }));
		assert.equal(mBox.pos, "absolute");
		assert.ok(mBox.top < 250);
		await page.getByTestId("conv-menu").click();
		await page.getByTestId("conv-rename-c-new").waitFor();
		await page.getByTestId("conv-rename-c-new").focus();
		await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="conv-rename-c-new"]')!).opacity === "1");
		const hasTouchRule = await page.evaluate(() => [...document.styleSheets].some((s) => [...s.cssRules].some((r) => /hover:\s*none/.test(r.cssText) && r.cssText.includes(".pa-hover-action"))));
		assert.equal(hasTouchRule, true, "触屏 @media (hover: none) 下 .pa-hover-action 必须常显");

		await page.evaluate(() => { (window as any).__api.useRemotePeers.setState({ available: true, activePeerId: "p2" }); document.documentElement.classList.add("pa-peer-control"); (window as any).__set("peer-ws", { wsMode: "mobile" }); });
		await page.getByTestId("remote-peer-banner").waitFor(); await page.waitForTimeout(60);
		const mob = await page.evaluate(() => ({ b: document.querySelector('[data-testid="remote-peer-banner"]')!.getBoundingClientRect().bottom, w: document.querySelector('[data-testid="probe-ws"]')!.getBoundingClientRect().top }));
		assert.ok(mob.w >= mob.b - 1);

		assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
});
