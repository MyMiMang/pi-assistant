import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { decodeBrowserFrame, parseBinaryBrowserFrame } from "../src/browser-frame.ts";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness.ts";

function makeBinaryFrame(header: unknown, jpeg: Uint8Array, overrideLen?: number): ArrayBuffer {
	const headerBytes = new TextEncoder().encode(JSON.stringify(header));
	const buf = new ArrayBuffer(4 + headerBytes.byteLength + jpeg.byteLength);
	new DataView(buf).setUint32(0, overrideLen ?? headerBytes.byteLength, false);
	new Uint8Array(buf, 4, headerBytes.byteLength).set(headerBytes);
	new Uint8Array(buf, 4 + headerBytes.byteLength).set(jpeg);
	return buf;
}

test("parseBinaryBrowserFrame 与 decodeBrowserFrame(Uint8Array)：严格校验头部且二进制免 atob / 安全释放 Blob URL", async () => {
	const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
	const validHdr = { type: "frame", runtimeId: "rt1", contextId: "ctx1", pageId: "p1", generation: 2, seq: 9, width: 640, height: 480 };
	const ok = parseBinaryBrowserFrame(makeBinaryFrame(validHdr, jpeg));
	assert.ok(ok);
	assert.deepEqual(ok.frame, { ...validHdr, data: "" });
	assert.deepEqual([...ok.jpeg], [...jpeg]);

	assert.equal(parseBinaryBrowserFrame(new ArrayBuffer(4)), null, "过短缓冲返回 null");
	assert.equal(parseBinaryBrowserFrame(makeBinaryFrame(validHdr, jpeg, 0)), null, "headerLen=0 返回 null");
	assert.equal(parseBinaryBrowserFrame(makeBinaryFrame(validHdr, jpeg, 65537)), null, "headerLen 超界返回 null");
	assert.equal(parseBinaryBrowserFrame(makeBinaryFrame(validHdr, new Uint8Array(0))), null, "缺少 JPEG 负载返回 null");
	const badJson = new ArrayBuffer(10);
	new DataView(badJson).setUint32(0, 4, false);
	new Uint8Array(badJson, 4, 4).set(new TextEncoder().encode("{bad"));
	assert.equal(parseBinaryBrowserFrame(badJson), null, "非法 JSON 头返回 null");
	assert.equal(parseBinaryBrowserFrame(makeBinaryFrame({ ...validHdr, type: "state" }, jpeg)), null, "非 frame 类型返回 null");
	assert.equal(parseBinaryBrowserFrame(makeBinaryFrame({ ...validHdr, width: 0 }, jpeg)), null, "非法尺寸返回 null");

	const g = globalThis as Record<string, unknown>;
	const origBitmap = g.createImageBitmap;
	const origAtob = g.atob;
	const origImage = g.Image;
	const origCreateUrl = URL.createObjectURL;
	const origRevokeUrl = URL.revokeObjectURL;
	try {
		let atobCalls = 0, closedBitmaps = 0;
		g.atob = () => { atobCalls++; return ""; };
		g.createImageBitmap = async (blob: Blob) => {
			assert.equal(blob.type, "image/jpeg");
			assert.equal(blob.size, 4);
			return { width: 640, height: 480, close: () => { closedBitmaps++; } };
		};
		const d1 = await decodeBrowserFrame(jpeg);
		assert.equal(atobCalls, 0, "Uint8Array 解码不得触发 atob");
		assert.equal(d1.width, 640);
		d1.close();
		assert.equal(closedBitmaps, 1);

		const revoked: string[] = [];
		g.createImageBitmap = async () => { throw new Error("unsupported"); };
		URL.createObjectURL = () => "blob:frame/1";
		URL.revokeObjectURL = (u: string) => void revoked.push(u);
		class FakeImg {
			naturalWidth = 320; naturalHeight = 240;
			onload: (() => void) | null = null; onerror: (() => void) | null = null;
			set src(v: string) {
				if (v === "blob:frame/1") queueMicrotask(() => (failNext ? this.onerror : this.onload)?.());
			}
		}
		let failNext = false;
		g.Image = FakeImg;
		const d2 = await decodeBrowserFrame(jpeg);
		assert.equal(d2.width, 320);
		assert.deepEqual(revoked, [], "drawImage 前不得提前 revoke");
		d2.close();
		assert.deepEqual(revoked, ["blob:frame/1"], "close 时释放 Blob URL");

		failNext = true;
		await assert.rejects(() => decodeBrowserFrame(jpeg), /网页画面解码失败/);
		assert.deepEqual(revoked, ["blob:frame/1", "blob:frame/1"], "onerror 时也释放 Blob URL");
	} finally {
		g.createImageBitmap = origBitmap;
		g.atob = origAtob;
		g.Image = origImage;
		URL.createObjectURL = origCreateUrl;
		URL.revokeObjectURL = origRevokeUrl;
	}
});

test("sw.js：内容哈希 /assets 走 Cache-First 零 fetch，导航保持 Network-First，升级清理 v4 缓存", async () => {
	const handlers: Record<string, (e: any) => void> = {};
	const store = new Map<string, { body: string; ok: boolean }>();
	store.set("http://localhost/assets/index-AbCd1234.js", { body: "cached-hashed", ok: true });
	store.set("http://localhost/", { body: "cached-index", ok: true });
	const deleted: string[] = [];
	const puts: string[] = [];
	let fetchCalls: string[] = [];
	let online = true;
	const cachesMock = {
		open: async () => ({
			addAll: async () => {},
			put: async (req: string | { url: string }, res: { body: string; ok: boolean }) => {
				const k = typeof req === "string" ? `http://localhost${req}` : req.url;
				puts.push(k);
				store.set(k, res);
			},
		}),
		match: async (req: string | { url: string }) => store.get(typeof req === "string" ? `http://localhost${req}` : req.url),
		keys: async () => ["pia-shell-v4", "pia-shell-v5"],
		delete: async (k: string) => void deleted.push(k),
	};
	const fetchMock = async (req: { url: string }) => {
		fetchCalls.push(req.url);
		if (!online) throw new Error("offline");
		const res = { body: `net:${req.url}`, ok: true, clone() { return { ...this }; } };
		return res;
	};
	runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
		URL,
		location: { origin: "http://localhost" },
		caches: cachesMock,
		fetch: fetchMock,
		self: {
			skipWaiting: async () => {},
			clients: { claim: async () => {} },
			addEventListener: (type: string, fn: (e: any) => void) => { handlers[type] = fn; },
		},
	});
	let actPromise!: Promise<unknown>;
	handlers.activate({ waitUntil: (p: Promise<unknown>) => { actPromise = p; } });
	await actPromise;
	assert.deepEqual(deleted, ["pia-shell-v4"], "激活新 SW 时清理 pia-shell-v4");

	const respond = (req: { method: string; url: string; mode?: string }) => {
		let out: Promise<any> | null = null;
		handlers.fetch({ request: req, respondWith: (p: Promise<any>) => { out = p; } });
		return out;
	};

	const hitRes = await respond({ method: "GET", url: "http://localhost/assets/index-AbCd1234.js" });
	assert.equal(hitRes?.body, "cached-hashed");
	assert.equal(fetchCalls.length, 0, "哈希资源命中缓存后必须 0 次 fetch");
	assert.equal(puts.length, 0, "哈希资源命中缓存后不得重复写缓存");

	const missRes = await respond({ method: "GET", url: "http://localhost/assets/PetWindow-XyZ98765.js" });
	assert.equal(missRes?.body, "net:http://localhost/assets/PetWindow-XyZ98765.js");
	assert.equal(fetchCalls.length, 1);
	await new Promise((r) => setTimeout(r, 0));
	assert.ok(puts.includes("http://localhost/assets/PetWindow-XyZ98765.js"), "未命中哈希资源拉取后写入缓存");

	fetchCalls = [];
	const navOnline = await respond({ method: "GET", url: "http://localhost/room/1", mode: "navigate" });
	assert.equal(navOnline?.body, "net:http://localhost/room/1", "导航请求保持 Network-First");
	assert.equal(fetchCalls.length, 1);

	online = false;
	const navOffline = await respond({ method: "GET", url: "http://localhost/", mode: "navigate" });
	assert.equal(navOffline?.body, "net:http://localhost/room/1", "离线导航回落缓存");
});

const HARNESS = `
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import Chat from "./components/Chat";
import { useBrowserView } from "./browser-view";
import PetWindow from "./pet/PetWindow";
import { useStore } from "./store";
import { locateMessage } from "./replies-api";

(window as any).__store = useStore;
(window as any).__locateMessage = locateMessage;

function makeJpegBytes() {
	const c = document.createElement("canvas");
	c.width = 2; c.height = 2;
	const b64 = c.toDataURL("image/jpeg").split(",")[1];
	const raw = atob(b64), u8 = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) u8[i] = raw.charCodeAt(i);
	return { b64, u8 };
}

function makeBinFrame(seq: number, u8: Uint8Array) {
	const hdr = new TextEncoder().encode(JSON.stringify({ type: "frame", runtimeId: "rt1", contextId: "ctx1", pageId: "p1", generation: 1, seq, width: 2, height: 2 }));
	const buf = new ArrayBuffer(4 + hdr.byteLength + u8.byteLength);
	new DataView(buf).setUint32(0, hdr.byteLength, false);
	new Uint8Array(buf, 4, hdr.byteLength).set(hdr);
	new Uint8Array(buf, 4 + hdr.byteLength).set(u8);
	return buf;
}

class FakeWS {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	static instances: FakeWS[] = [];
	readyState = 1; binaryType = "blob"; url: string; sent: any[] = [];
	onopen: (() => void) | null = null; onmessage: ((ev: { data: any }) => void) | null = null;
	onclose: (() => void) | null = null; onerror: (() => void) | null = null;
	constructor(rawUrl: string | URL) {
		this.url = String(rawUrl);
		FakeWS.instances.push(this);
		queueMicrotask(() => {
			this.onopen?.();
			if (this.url.includes("/browser/ws")) this.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
		});
	}
	send(raw: string) { try { this.sent.push(JSON.parse(raw)); } catch { this.sent.push(raw); } }
	close() { this.readyState = 3; }
}
(window as any).WebSocket = FakeWS;
(window as any).__wsDebug = {
	list: () => FakeWS.instances.filter((w) => w.url.includes("/browser/ws")).map((w) => ({ url: w.url, binaryType: w.binaryType, sent: w.sent })),
	sendBin: (seq: number) => {
		const { u8 } = makeJpegBytes();
		const ws = FakeWS.instances.find((w) => w.url.includes("/browser/ws"));
		ws?.onmessage?.({ data: makeBinFrame(seq, u8) });
	},
	sendJsonFrame: (seq: number) => {
		const { b64 } = makeJpegBytes();
		const ws = FakeWS.instances.find((w) => w.url.includes("/browser/ws"));
		ws?.onmessage?.({ data: JSON.stringify({ type: "frame", runtimeId: "rt1", contextId: "ctx1", pageId: "p1", generation: 1, seq, width: 2, height: 2, data: b64 }) });
	},
	sendDrawn: (seq: number) => {
		const ws = FakeWS.instances.find((w) => w.url.includes("/browser/ws"));
		ws?.onmessage?.({ data: JSON.stringify({ type: "drawn", runtimeId: "rt1", contextId: "ctx1", pageId: "p1", generation: 1, seq }) });
	},
};

function BrowserProbe() {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const view = useBrowserView("a1", "p1", true, canvasRef);
	return <div data-testid="bv-probe" data-drawn={String(view.hasDrawn)}><canvas ref={canvasRef} /></div>;
}

function App() {
	const [mode, setMode] = useState<"none" | "chat" | "browser" | "pet">("none");
	(window as any).__setMode = setMode;
	(window as any).__startPet = () => {
		const calls: any[] = [];
		(window as any).__hitCalls = calls;
		(window as any).__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: unknown) => { if (cmd === "pet_hitbox") calls.push(args); } };
		setMode("pet");
	};
	return (
		<div className="h-[600px] w-[900px]">
			{mode === "chat" && <Chat agentId="a1" />}
			{mode === "browser" && <BrowserProbe />}
			{mode === "pet" && <PetWindow />}
		</div>
	);
}
createRoot(document.getElementById("app")!).render(<App />);
`;

test("真实无头 Chromium：Steps 详情按需加载与缓存、compact=1 参数、二进制 WS 帧绘制、PetWindow hitbox IPC 去重", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, ["components/Chat.tsx", "components/ChatMessages.tsx", "pet/PetWindow.tsx"]);
	const requestedUrls: string[] = [];
	let detailT1Attempts = 0;
	let petFetches = 0;
	let petApproval = false;
	let expectHttp500 = false;
	let resolveT1Fail!: () => void;
	const t1Wait = new Promise<void>((r) => { resolveT1Fail = r; });

	const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const path = url.split("?")[0];
		requestedUrls.push(url);
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return void res.end(`<!doctype html><html><head><meta charset="utf-8"><style>${cssCode}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`);
		}
		if (path === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			return void res.end(jsCode);
		}
		const sendJson = (v: unknown, status = 200) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(v));
		};
		if (path === "/api/messages/t1") {
			detailT1Attempts++;
			if (detailT1Attempts === 1) {
				await t1Wait;
				return sendJson({ error: "详情临时超时" }, 500);
			}
			return sendJson({
				id: "t1", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", status: "done", created_at: 2, updated_at: 3,
				meta: { toolName: "bash", executionSource: "native-acp", title: "终端", args: { command: "ls -la" }, result: "输出OK", nativeContent: "过程TXT", locations: "file.ts:1" },
			});
		}
		if (path === "/api/messages/m0/context") return sendJson({ messages: [], hasOlder: false, hasNewer: false });
		if (path === "/api/agents/a1/browser/ticket") return sendJson({ ticket: "tk-bin" });
		if (path === "/api/pet/state") {
			petFetches++;
			return sendJson({
				enabled: true, scale: 0.8, agent: { id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6" },
				pet: { id: "cat", name: "小猫", url: tinyPng }, state: petApproval ? "waiting" : "idle", text: "",
				request: petApproval ? { id: "req1", kind: "approval", agentName: "一号", summary: "确认执行命令" } : null,
				queued: 0, busyOthers: 0,
			});
		}
		if (path === "/api/host-control") return sendJson({ settings: { enabled: false }, status: { enabled: false, tiers: {}, paused: false, daemon: { state: "idle", detail: "" }, platform: "darwin", installed: true, version: "1" }, tiers: {}, manifest: "", manifestHash: "h" });
		if (path === "/api/conversations/c1/projects") return sendJson({ projects: [] });
		if (path === "/api/agents/a1/delegations") return sendJson({ delegations: [] });
		if (path === "/api/models/providers") return sendJson([]);
		if (path === "/api/models") return sendJson([]);
		if (path === "/api/models/picks") return sendJson({ picks: {} });
		if (path === "/api/remote-peers") return sendJson({ peers: [] });
		sendJson([]);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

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

		// 1. Steps 详情按需加载 + 失败重试 + 缓存 + 非紧凑零请求
		await page.evaluate(() => {
			const st = (window as any).__store;
			st.setState({
				conn: "open",
				system: { serverId: "srv1", deviceId: "dev1", local: true, onboarded: true, modelReady: true, modelSetupDone: true, pi: { compatible: true, message: "ok" }, app: { version: "0.1.0", launcher: "source" }, credentialBackend: "file", workspaceRoot: "/tmp", tunnel: { enabled: false, state: "off" }, sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false } },
				agents: [{ id: "a1", name: "一号", avatar: "🤖", color: "#3b82f6", conversation_id: "c1", status: "idle", unread: 0 }],
				current: "a1",
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "对话", updated_at: 1 }] } },
				messages: {
					a1: [
						{ id: "u0", agent_id: "a1", conversation_id: "c1", role: "user", content: "hi", meta: {}, status: "done", created_at: 1, updated_at: 1 },
						{ id: "t1", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", meta: { toolName: "bash", detailCompact: true, brief: "ls -la" }, status: "done", created_at: 2, updated_at: 3 },
						{ id: "t2", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", meta: { toolName: "read", args: { path: "a.ts" }, result: "非紧凑结果" }, status: "done", created_at: 4, updated_at: 5 },
					],
				},
				msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: true, window: null } },
			});
			(window as any).__setMode("chat");
		});
		await page.locator('[data-testid="steps"] .pa-steps-head').click();
		const stepItems = page.locator('[data-testid="steps-list"] li');
		assert.equal(await stepItems.nth(0).locator("code").innerText(), "ls -la", "紧凑步骤显示 brief 摘要");
		expectHttp500 = true;
		await stepItems.nth(0).click();
		await page.getByTestId("step-detail-loading").waitFor();
		resolveT1Fail();
		await page.getByTestId("step-detail-error").waitFor();
		expectHttp500 = false;

		await page.getByTestId("step-detail-error").click();
		const t1Pre = stepItems.nth(0).getByTestId("step-detail-content");
		await t1Pre.waitFor();
		const t1Text = await t1Pre.innerText();
		assert.ok(t1Text.includes("ls -la") && t1Text.includes("输出OK") && t1Text.includes("过程TXT") && t1Text.includes("file.ts:1"));
		assert.equal(detailT1Attempts, 2);

		await stepItems.nth(0).locator(".pa-step-txt").click();
		assert.equal(await t1Pre.count(), 0);
		await stepItems.nth(0).locator(".pa-step-txt").click();
		await t1Pre.waitFor();
		assert.equal(detailT1Attempts, 2, "收起再展开不得重复请求步骤详情");

		await stepItems.nth(1).click();
		const t2Pre = stepItems.nth(1).getByTestId("step-detail-content");
		await t2Pre.waitFor();
		assert.ok((await t2Pre.innerText()).includes("非紧凑结果"));
		assert.equal(requestedUrls.filter((u) => u.startsWith("/api/messages/t2")).length, 0, "非紧凑步骤展开 0 网络请求");

		// 校验 compact=1 参数覆盖 store / locateMessage
		await page.evaluate(async () => {
			const st = (window as any).__store.getState();
			await st.loadMessages("a1", "c1");
			st.set({
				messages: { a1: [{ id: "m1", seq: 5, agent_id: "a1", conversation_id: "c1", role: "user", content: "x", meta: {}, status: "done", created_at: 5, updated_at: 5 }] },
				msgState: { a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: true, window: { hasNewer: true, newCount: 0 } } },
				roomMsgs: { r1: [{ id: "rm1", seq: 8, agent_id: "a1", room_id: "r1", role: "user", content: "y", meta: {}, status: "done", created_at: 8, updated_at: 8 }] },
				roomWindow: { r1: { hasNewer: true, newCount: 0 } },
			});
			await st.loadMoreMessages("a1");
			await st.loadNewerMessages("a1");
			await st.selectRoom("r1");
			await st.loadNewerRoomMessages("r1");
			await st.returnRoomToLatest("r1");
			await (window as any).__locateMessage("m0", { conversationId: "c1" });
		});
		const listUrls = requestedUrls.filter((u) => u.includes("/messages?") || u.includes("/context?"));
		assert.ok(listUrls.length >= 6 && listUrls.every((u) => u.includes("compact=1")), `所有列表/上下文请求须带 compact=1: ${JSON.stringify(listUrls)}`);
		assert.ok(requestedUrls.includes("/api/messages/t1?conversationId=c1"), "详情请求携带 conversationId");

		// 2. BrowserView 二进制 WS 帧 + JSON 文本回退
		await page.evaluate(() => (window as any).__setMode("browser"));
		await page.getByTestId("bv-probe").waitFor();
		await page.waitForFunction(() => (window as any).__wsDebug.list().length === 1);
		const wsInfo = await page.evaluate(() => (window as any).__wsDebug.list()[0]);
		assert.ok(wsInfo.url.includes("binary=1"), "WS 连接应附带 binary=1");
		assert.equal(wsInfo.binaryType, "arraybuffer");

		await page.evaluate(() => (window as any).__wsDebug.sendBin(1));
		await page.waitForFunction(() => (window as any).__wsDebug.list()[0].sent.some((m: any) => m.type === "ack" && m.seq === 1));
		await page.evaluate(() => (window as any).__wsDebug.sendDrawn(1));
		await page.waitForFunction(() => document.querySelector('[data-testid="bv-probe"]')?.getAttribute("data-drawn") === "true");
		await page.evaluate(() => (window as any).__wsDebug.sendJsonFrame(2));
		await page.waitForFunction(() => (window as any).__wsDebug.list()[0].sent.some((m: any) => m.type === "ack" && m.seq === 2));

		// 3. PetWindow hitbox IPC 去重（状态不变 0 次重复调用，布局变化立即重发）
		await page.evaluate(() => (window as any).__startPet());
		await page.getByTestId("pet-window").waitFor();
		await page.waitForFunction(() => (window as any).__hitCalls.length >= 1);
		const hit1 = await page.evaluate(() => (window as any).__hitCalls.length);
		const baseFetches = petFetches;
		while (petFetches < baseFetches + 2) await page.waitForTimeout(100);
		await page.waitForTimeout(80);
		assert.equal(await page.evaluate(() => (window as any).__hitCalls.length), hit1, "相同布局连续轮询不得重复发 pet_hitbox IPC");

		petApproval = true;
		await page.getByTestId("pet-request").waitFor({ timeout: 3000 });
		await page.waitForFunction((n: number) => (window as any).__hitCalls.length > n, hit1);
		const hitAfter = await page.evaluate(() => (window as any).__hitCalls);
		assert.ok(hitAfter[hitAfter.length - 1].rects.length > hitAfter[0].rects.length, "弹出批准气泡后应立即上报更新后的 rects");
		assert.notDeepEqual(hitAfter[hitAfter.length - 1].rects, hitAfter[0].rects);

		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
});
