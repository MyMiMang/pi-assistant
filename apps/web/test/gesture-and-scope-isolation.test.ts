import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { pasteFiles } from "../src/components/Attachments.tsx";
import { groupRoom } from "../src/room-group.ts";
import type { Message } from "../src/types.ts";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness.ts";

if (!("localStorage" in globalThis)) {
	(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} };
}
const { group, sameParts } = await import("../src/components/ChatMessages.tsx");

const mkCompactCard = (id: string, status: Message["status"], extra: Partial<Message> = {}): Message => ({
	id,
	agent_id: "a1",
	conversation_id: "c1",
	task_id: null,
	role: "card",
	content: "",
	meta: { kind: "compaction-progress", completed: status === "streaming" ? 2 : 1, total: 5, canResume: true, model: "gpt-test" },
	status,
	created_at: 1_700_000_000_000,
	updated_at: 1_700_000_000_000,
	...extra,
});

test("纯逻辑：group / groupRoom 标记旧整理卡 supersededCompaction 且 sameParts 感知变更", () => {
	const paused = mkCompactCard("cp1", "error", { created_at: 1000 });
	const running = mkCompactCard("cp2", "streaming", { created_at: 2000 });
	const userMid: Message = {
		id: "u1", agent_id: "a1", conversation_id: "c1", task_id: null, role: "user",
		content: "继续", meta: {}, status: "done", created_at: 1500, updated_at: 1500,
	};

	const soloBefore = group([paused]);
	const soloBotBefore = soloBefore.find((r) => r.kind === "bot");
	assert.ok(soloBotBefore && soloBotBefore.kind === "bot");
	assert.equal(soloBotBefore.parts[0]?.kind === "msg" && !!soloBotBefore.parts[0].supersededCompaction, false, "单张暂停卡不应被标记为过期");

	const soloAfter = group([paused, userMid, running]);
	const botRows = soloAfter.filter((r) => r.kind === "bot");
	assert.equal(botRows.length, 2);
	const oldPart = botRows[0].parts[0];
	const newPart = botRows[1].parts[0];
	assert.equal(oldPart.kind === "msg" && oldPart.supersededCompaction, true, "存在更新整理卡时旧暂停卡必须 supersededCompaction=true");
	assert.equal(newPart.kind === "msg" && !!newPart.supersededCompaction, false, "最新整理卡不应被标记为过期");
	assert.equal(sameParts(soloBotBefore.parts, botRows[0].parts), false, "sameParts 必须感知 supersededCompaction 变化以触发 memo 重渲染");

	// 群聊按成员/对话独立判定：a1 的旧卡被 a1 新卡覆盖，不误伤 a2 的暂停卡
	const a2Paused = mkCompactCard("cp_a2", "error", { agent_id: "a2", conversation_id: "c2", created_at: 1200 });
	const roomRows = groupRoom([paused, a2Paused, running]);
	const roomParts = roomRows.flatMap((r) => (r.kind === "bot" ? r.parts : [])).filter((p) => p.kind === "msg");
	const byId = new Map(roomParts.map((p) => [p.m.id, !!p.supersededCompaction]));
	assert.equal(byId.get("cp1"), true);
	assert.equal(byId.get("cp2"), false);
	assert.equal(byId.get("cp_a2"), false);
});

test("纯逻辑：pasteFiles 在异步读取期间切换草稿桶（shouldAccept=false）时不投递文件也不误报错", async () => {
	let resolveBuf!: (buf: ArrayBuffer) => void;
	const lazyFile = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
	Object.defineProperty(lazyFile, "arrayBuffer", {
		value: () => new Promise<ArrayBuffer>((r) => { resolveBuf = r; }),
	});
	let activeKey = "a:a1:c1";
	const capturedKey = activeKey;
	const added: File[] = [];
	const errors: string[] = [];
	const done = pasteFiles(
		{ clipboardData: { files: [lazyFile], items: [] } as unknown as DataTransfer, preventDefault: () => {} },
		(fs) => added.push(...fs),
		{ onError: (m) => errors.push(m), shouldAccept: () => activeKey === capturedKey },
	);
	activeKey = "a:a2:c2";
	resolveBuf(new Uint8Array([1, 2, 3]).buffer);
	await done;
	assert.deepEqual(added, []);
	assert.deepEqual(errors, []);

	let rejectBuf!: (e: Error) => void;
	const badFile = new File([new Uint8Array([4])], "bad.png", { type: "image/png" });
	Object.defineProperty(badFile, "arrayBuffer", {
		value: () => new Promise<ArrayBuffer>((_, rej) => { rejectBuf = rej; }),
	});
	let key2 = "a:a1:c1";
	const cap2 = key2;
	const done2 = pasteFiles(
		{ clipboardData: { files: [badFile], items: [] } as unknown as DataTransfer, preventDefault: () => {} },
		(fs) => added.push(...fs),
		{ onError: (m) => errors.push(m), shouldAccept: () => key2 === cap2 },
	);
	key2 = "a:a3:c3";
	rejectBuf(new Error("expired"));
	await done2;
	assert.deepEqual(errors, [], "切走后再失败不得污染新对话错误提示");
});

const HARNESS = `
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import Chat from "./components/Chat";
import { useCompactDialog } from "./components/CompactDialog";
import { ChatProjectsButton } from "./components/ChatProjects";
import { ImageViewerHost, openImageViewer } from "./components/ImageViewer";
import { Resizer } from "./components/Resizer";
import { RoomComposer } from "./components/RoomComposer";
import { SidePanelDock } from "./components/SidePanel";
import { useAgentFolderDrag } from "./components/useAgentFolderDrag";
import { useStore } from "./store";

const dragMoves: Array<[string, string]> = [];
const agentClicks: string[] = [];
let setCaptureCalls = 0;
const origSetCapture = HTMLElement.prototype.setPointerCapture;
HTMLElement.prototype.setPointerCapture = function (id: number) {
	setCaptureCalls += 1;
	return origSetCapture.call(this, id);
};

function DragHarness() {
	const drag = useAgentFolderDrag(true, (id, fid) => dragMoves.push([id, fid]));
	return (
		<div className="p-3" data-testid="drag-harness">
			<input data-testid="drag-composer" placeholder="测试输入" className="pa-input mb-2" />
			<div ref={drag.zone} onClickCapture={drag.guardClick} onPointerDownCapture={drag.resetClick} className="space-y-1">
				<button type="button" data-folder-drop="f1" data-testid="drop-f1" className="block w-48 border p-2 text-left">目标文件夹</button>
				<button type="button" data-testid="drag-agent-1" className="block w-48 border p-2 text-left"
					onPointerDown={(e) => drag.start(e, "a1", "助理一号")}
					onClick={() => agentClicks.push("a1")}>助理一号</button>
				<button type="button" data-testid="drag-agent-2" className="block w-48 border p-2 text-left"
					onPointerDown={(e) => drag.start(e, "a2", "助理二号")}
					onClick={() => agentClicks.push("a2")}>助理二号</button>
			</div>
			{drag.dragging && <div className="pa-folder-drag-preview" data-testid="drag-preview" style={{ left: drag.dragging.x + 12, top: drag.dragging.y + 12 }}>{drag.dragging.name}</div>}
		</div>
	);
}

function ResizerHarness() {
	const [show, setShow] = useState(true);
	const [w, setW] = useState(260);
	const [clicks, setClicks] = useState(0);
	(window as any).__resizer = { setShow, getW: () => w, getClicks: () => clicks };
	return (
		<div style={{ position: "relative", display: "flex", height: 120, width: 360, alignItems: "center", padding: 8 }} data-testid="resizer-harness">
			<div style={{ width: w, height: "100%", position: "relative" }} className="bg-hover">
				{show && <Resizer side="right" value={w} onChange={setW} onReset={() => setW(260)} label="调整宽度" />}
			</div>
			<button type="button" data-testid="resizer-peer-btn" style={{ marginLeft: 16 }} onClick={() => setClicks((c) => c + 1)}>点我</button>
		</div>
	);
}

function CompactAndProjectsHarness() {
	const [cid, setCid] = useState<string>("c1");
	const [ver, setVer] = useState("v1");
	const [node, openCompact] = useCompactDialog(cid);
	(window as any).__cp = { setCid, setVer, openCompact };
	return (
		<div style={{ display: "flex", height: "100%", padding: 12 }} data-testid="cp-harness">
			<div style={{ flex: 1 }}>
				<button type="button" data-testid="open-compact-btn" onClick={() => openCompact()}>打开整理</button>
				<ChatProjectsButton conversationId={cid} version={ver} />
				{node}
			</div>
			<SidePanelDock docked width={420} />
		</div>
	);
}

const ROOM_1 = {
	id: "r1", name: "一号群", managerId: "m1", paused: false, unread: 0,
	state: { running: false, current: null, queue: [] },
	members: [
		{ agentId: "m1", name: "甲助理", avatar: "甲", color: "#3b82f6" },
		{ agentId: "m2", name: "乙助理", avatar: "乙", color: "#10b981" },
		{ agentId: "m3", name: "丙助理", avatar: "丙", color: "#f59e0b" },
	],
};
const ROOM_2 = {
	id: "r2", name: "二号群", managerId: "m9", paused: false, unread: 0,
	state: { running: false, current: null, queue: [] },
	members: [{ agentId: "m9", name: "丁助理", avatar: "丁", color: "#8b5cf6" }],
};

function RoomComposerHarness() {
	const [room, setRoom] = useState<any>(ROOM_1);
	const compRef = useRef<any>(null);
	(window as any).__room = {
		switchRoom2: () => setRoom(ROOM_2),
		shrinkMembers: () => setRoom((r: any) => ({ ...r, members: r.members.slice(0, 1) })),
	};
	return (
		<div className="p-3" data-testid="room-composer-harness">
			<RoomComposer
				room={room}
				running={false}
				drag={false}
				ref={compRef}
				replyKey={"r:" + room.id}
				onSend={() => {}}
				onSentInHistory={() => {}}
				historySend={null}
				onViewLatest={() => {}}
				onDismissHistorySend={() => {}}
				onJump={() => {}}
				jumpState={null}
				onRetryJump={() => {}}
			/>
		</div>
	);
}

function App() {
	const [tab, setTab] = useState<"drag" | "resizer" | "chat" | "cp" | "room">("drag");
	const [agentId, setAgentId] = useState("a1");
	(window as any).__ctl = {
		setTab,
		setAgentId,
		useStore,
		dragMoves,
		agentClicks,
		getSetCaptureCalls: () => setCaptureCalls,
		resetCounters: () => { dragMoves.length = 0; agentClicks.length = 0; setCaptureCalls = 0; },
		openViewer: () => openImageViewer({ src: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='200' height='200'><rect width='200' height='200' fill='%233b82f6'/></svg>", name: "demo.svg" }),
	};
	return (
		<div style={{ height: "100vh", width: "100vw", overflow: "hidden" }}>
			{tab === "drag" && <DragHarness />}
			{tab === "resizer" && <ResizerHarness />}
			{tab === "chat" && <div style={{ height: "100%" }}><Chat agentId={agentId} /></div>}
			{tab === "cp" && <CompactAndProjectsHarness />}
			{tab === "room" && <RoomComposerHarness />}
			<ImageViewerHost />
		</div>
	);
}

useStore.setState({
	agents: [
		{ id: "a1", name: "助理甲", avatar: "甲", color: "#3b82f6", status: "idle", conversation_id: "c1", unread: 0, model: { provider: "mock", id: "m1" } } as any,
		{ id: "a2", name: "助理乙", avatar: "乙", color: "#10b981", status: "idle", conversation_id: "c3", unread: 0, model: { provider: "mock", id: "m1" } } as any,
	],
	convs: {
		a1: { current: "c1", items: [{ id: "c1", title: "对话一", updated_at: 1000, message_count: 3, last: "" }, { id: "c2", title: "对话二", updated_at: 900, message_count: 1, last: "" }] },
		a2: { current: "c3", items: [{ id: "c3", title: "乙对话", updated_at: 1000, message_count: 1, last: "" }] },
	},
	messages: {
		a1: [
			{ id: "cp-old", agent_id: "a1", conversation_id: "c1", task_id: null, role: "card", content: "", meta: { kind: "compaction-progress", completed: 1, total: 5, canResume: true, model: "mock" }, status: "error", created_at: 1000, updated_at: 1000 } as any,
			{ id: "cp-new", agent_id: "a1", conversation_id: "c1", task_id: null, role: "card", content: "", meta: { kind: "compaction-progress", completed: 2, total: 5, canResume: true, model: "mock" }, status: "streaming", created_at: 2000, updated_at: 2000 } as any,
		],
		a2: [],
	},
	msgState: {
		a1: { loading: false, error: null, loaded: true, conv: "c1", hasMore: false, window: null },
		a2: { loading: false, error: null, loaded: true, conv: "c3", hasMore: false, window: null },
	},
	current: "a1",
});

createRoot(document.getElementById("app")!).render(<App />);
`;

test("无头 Chromium：手势防卡死（拖拽/Resizer/ImageViewer/CompactDialog）与跨对话/跨群状态隔离全回归", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"components/useAgentFolderDrag.ts",
		"components/Resizer.tsx",
		"components/ImageViewer.tsx",
		"components/CompactDialog.tsx",
		"components/CompactionProgress.tsx",
		"components/Chat.tsx",
		"components/ChatMessages.tsx",
		"components/ChatProjects.tsx",
		"components/RoomWork.tsx",
		"components/SidePanel.tsx",
		"components/RoomComposer.tsx",
		"components/ui.tsx",
	]);

	let releaseCompact: (() => void) | null = null;
	const html = `<!doctype html><html lang="zh-CN" data-skin="default" data-mode="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${cssCode}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const sendJson = (obj: unknown, status = 200) => {
			res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(obj));
		};
		if (url.pathname === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			res.end(jsCode);
			return;
		}
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(html);
			return;
		}
		if (req.method === "POST" && url.pathname === "/api/agents/a1/messages") {
			return sendJson({ error: "正在整理上下文，本次未发送，请稍后再试" }, 409);
		}
		if (req.method === "POST" && url.pathname === "/api/rooms/r1/messages") {
			return sendJson({ error: "群发送临时失败" }, 500);
		}
		if (req.method === "POST" && url.pathname === "/api/conversations/c1/compact") {
			void new Promise<void>((r) => { releaseCompact = r; }).then(() => sendJson({ ok: true }));
			return;
		}
		if (url.pathname.endsWith("/compact/progress")) return sendJson({ progress: null });
		if (url.pathname === "/api/conversations/c1/projects") {
			const all = url.searchParams.get("all") === "1";
			const plan = { goal: "g1", stages: [{ name: "阶段1", output: "产物1" }], deliverables: "交付1", doneCriteria: "标准1" };
			return sendJson({
				projects: all
					? [
						{ id: "p1", title: "对话一进行中项目", status: "active", plan, createdAt: 1000, updatedAt: 1000 },
						{ id: "p1-end", title: "对话一已结束项目", status: "done", plan, createdAt: 900, updatedAt: 900 },
					]
					: [{ id: "p1", title: "对话一进行中项目", status: "active", plan, createdAt: 1000, updatedAt: 1000 }],
			});
		}
		if (url.pathname === "/api/conversations/c2/projects") {
			const plan = { goal: "g2", stages: [{ name: "阶段1", output: "产物2" }], deliverables: "交付2", doneCriteria: "标准2" };
			return sendJson({
				projects: [{ id: "p2", title: "对话二独立项目", status: "active", plan, createdAt: 2000, updatedAt: 2000 }],
			});
		}
		if (url.pathname.includes("/host-control")) return sendJson({ status: { enabled: false, paused: false }, settings: { agents: [], apps: [], defaultTier: "bounded" }, tiers: {} });
		if (url.pathname.includes("/delegations")) return sendJson({ delegations: [] });
		if (url.pathname.includes("/context")) return sendJson({ tokens: 1000, contextWindow: 100000, percent: 1, model: null, session: null });
		if (url.pathname.includes("/subagents")) return sendJson([]);
		if (url.pathname.includes("/models")) return sendJson({ providers: [], models: [] });
		if (url.pathname.includes("/voice")) return sendJson({ supported: false });
		return sendJson({});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
	const pageErrors: string[] = [];

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
		page.on("pageerror", (e) => pageErrors.push(String(e)));
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.getByTestId("drag-harness").waitFor();

		// ---- 1. useAgentFolderDrag：桌面不抢 setPointerCapture，丢 pointerup / blur / contextmenu / Esc 均立刻清浮标且不吞后续点击
		const a1Box = (await page.getByTestId("drag-agent-1").boundingBox())!;
		const f1Box = (await page.getByTestId("drop-f1").boundingBox())!;
		const startMouseDragOverF1 = async () => {
			await page.mouse.move(a1Box.x + a1Box.width / 2, a1Box.y + a1Box.height / 2);
			await page.mouse.down();
			await page.mouse.move(f1Box.x + f1Box.width / 2, f1Box.y + f1Box.height / 2, { steps: 6 });
			await page.getByTestId("drag-preview").waitFor();
		};
		const assertRecoveredAndClickable = async (label: string) => {
			await page.waitForTimeout(30);
			assert.equal(await page.getByTestId("drag-preview").count(), 0, `${label} 后浮标必须消失`);
			assert.equal(await page.locator("[data-drop-active]").count(), 0, `${label} 后高亮必须清除`);
			assert.deepEqual(await page.evaluate(() => (window as any).__ctl.dragMoves), [], `${label} 不得误移助理`);
			await page.getByTestId("drag-composer").click();
			await page.keyboard.type("ok");
			assert.ok((await page.getByTestId("drag-composer").inputValue()).endsWith("ok"), `${label} 后输入框可正常点击输入`);
			const before = await page.evaluate(() => (window as any).__ctl.agentClicks.length);
			await page.getByTestId("drag-agent-2").click();
			assert.equal(await page.evaluate(() => (window as any).__ctl.agentClicks.length), before + 1, `${label} 后正常点击不得被 suppressClick 吞掉`);
		};

		// 1a. 丢 pointerup（鼠标 buttons === 0 移动）
		await startMouseDragOverF1();
		assert.equal(await page.evaluate(() => (window as any).__ctl.getSetCaptureCalls()), 0, "桌面鼠标拖拽绝不调用 setPointerCapture");
		await page.evaluate(({ x, y }) => {
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: x, clientY: y, bubbles: true }));
		}, { x: f1Box.x + 20, y: f1Box.y + 10 });
		await page.mouse.up();
		await assertRecoveredAndClickable("丢 pointerup (buttons=0)");

		// 1b. window blur
		await startMouseDragOverF1();
		await page.evaluate(() => window.dispatchEvent(new Event("blur")));
		await page.mouse.up();
		await assertRecoveredAndClickable("blur 取消");

		// 1c. contextmenu
		await startMouseDragOverF1();
		await page.evaluate(() => window.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
		await page.mouse.up();
		await assertRecoveredAndClickable("contextmenu 取消");

		// 1d. Escape
		await startMouseDragOverF1();
		await page.keyboard.press("Escape");
		await page.mouse.up();
		await assertRecoveredAndClickable("Escape 取消");

		// 1e. 正常松手投放依然有效，且保持输入框焦点
		await page.getByTestId("drag-composer").focus();
		await startMouseDragOverF1();
		await page.mouse.up();
		assert.equal(await page.getByTestId("drag-preview").count(), 0);
		assert.deepEqual(await page.evaluate(() => (window as any).__ctl.dragMoves), [["a1", "f1"]]);
		assert.equal(await page.getByTestId("drag-composer").evaluate((el) => el === document.activeElement), true, "桌面拖拽保持输入框焦点");

		// ---- 2. Resizer：右键不锁全站；pointercancel / lostpointercapture / blur / buttons=0 / 卸载必清 body.pa-resizing
		await page.evaluate(() => (window as any).__ctl.setTab("resizer"));
		const resizer = page.locator('[role="separator"]');
		await resizer.waitFor();
		const rBox = (await resizer.boundingBox())!;
		const hasResizing = () => page.evaluate(() => document.body.classList.contains("pa-resizing"));

		await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
		await page.mouse.down({ button: "right" });
		assert.equal(await hasResizing(), false, "右键不得进入 pa-resizing");
		await page.mouse.up({ button: "right" });

		const startResize = async () => {
			await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
			await page.mouse.down({ button: "left" });
			assert.equal(await hasResizing(), true);
		};
		for (const [label, trigger] of [
			["pointercancel", () => page.evaluate(() => document.querySelector('[role="separator"]')?.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true })))],
			["lostpointercapture", () => page.evaluate(() => document.querySelector('[role="separator"]')?.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 1, bubbles: true })))],
			["blur", () => page.evaluate(() => window.dispatchEvent(new Event("blur")))],
			["buttons=0 move", () => page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", buttons: 0, bubbles: true })))],
		] as const) {
			await startResize();
			await trigger();
			assert.equal(await hasResizing(), false, `Resizer ${label} 必须清除 body.pa-resizing`);
			await page.mouse.up();
		}
		await startResize();
		await page.evaluate(() => (window as any).__resizer.setShow(false));
		await page.waitForTimeout(30);
		assert.equal(await hasResizing(), false, "Resizer 卸载必须清除 body.pa-resizing");
		await page.mouse.up();
		await page.getByTestId("resizer-peer-btn").click();
		assert.equal(await page.evaluate(() => (window as any).__resizer.getClicks()), 1);

		// ---- 3. ImageViewer：拖丢 pointerup 后经 buttons=0 / blur 恢复，点击背景可正常关闭
		await page.evaluate(() => (window as any).__ctl.openViewer());
		await page.getByTestId("image-viewer").waitFor();
		await page.evaluate(() => {
			const v = document.querySelector('[data-testid="image-viewer"]')!;
			v.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9, pointerType: "mouse", button: 0, buttons: 1, clientX: 400, clientY: 400, bubbles: true }));
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, pointerType: "mouse", buttons: 1, clientX: 430, clientY: 430 }));
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, pointerType: "mouse", buttons: 0, clientX: 435, clientY: 435 }));
		});
		await page.mouse.click(20, 400);
		await page.getByTestId("image-viewer").waitFor({ state: "detached" });

		// ---- 4. Chat：双整理卡旧卡隐藏「继续整理」+ sendErr 切助理清 / 点 × 清 / 整理结束自清
		await page.evaluate(() => (window as any).__ctl.setTab("chat"));
		await page.locator(".pa-composer textarea").waitFor();
		assert.equal(await page.getByTestId("compaction-progress").count(), 2);
		assert.equal(await page.getByTestId("compaction-resume").count(), 0, "存在更新整理卡时旧暂停卡不得显示僵尸继续整理按钮");

		await page.locator(".pa-composer textarea").fill("测试发送");
		await page.locator(".pa-composer textarea").press("Enter");
		await page.getByTestId("send-error").waitFor();
		assert.match(await page.getByTestId("send-error").innerText(), /正在整理上下文/);

		// 切到助理乙：红字立刻消失
		await page.evaluate(() => (window as any).__ctl.setAgentId("a2"));
		await page.waitForTimeout(40);
		assert.equal(await page.getByTestId("send-error").count(), 0, "切换助理后 sendErr 不得跨聊残留");

		// 切回助理甲触发 409 后点 × 手动关闭
		await page.evaluate(() => (window as any).__ctl.setAgentId("a1"));
		await page.locator(".pa-composer textarea").fill("再试一次");
		await page.locator(".pa-composer textarea").press("Enter");
		await page.getByTestId("send-error").waitFor();
		await page.getByRole("button", { name: "关闭发送错误提示" }).click();
		assert.equal(await page.getByTestId("send-error").count(), 0, "点击关闭按钮应清除 sendErr");

		// 再次触发 409，随后整理卡片结束 -> sendErr 自动清除
		await page.locator(".pa-composer textarea").fill("第三次");
		await page.locator(".pa-composer textarea").press("Enter");
		await page.getByTestId("send-error").waitFor();
		await page.evaluate(() => {
			const st = (window as any).__ctl.useStore.getState();
			const next = (st.messages.a1 ?? []).map((m: any) => (m.id === "cp-new" ? { ...m, status: "done" } : m));
			(window as any).__ctl.useStore.setState({ messages: { ...st.messages, a1: next } });
		});
		await page.waitForTimeout(40);
		assert.equal(await page.getByTestId("send-error").count(), 0, "整理结束后整理拦截提示应自动清除");

		// ---- 5. CompactDialog 整理中可退出 + ChatProjects 切对话不串台
		await page.evaluate(() => (window as any).__ctl.setTab("cp"));
		await page.getByTestId("open-compact-btn").click();
		await page.getByTestId("compact-dialog").waitFor();
		await page.getByTestId("compact-direct").click();
		await page.getByTestId("compact-bg-hint").waitFor();
		await page.keyboard.press("Escape");
		await page.getByTestId("compact-dialog").waitFor({ state: "hidden" });
		releaseCompact?.();

		// 打开 c1 项目面板并展开「已结束」，切到 c2 后面板重新挂载且不得残留 c1 的已结束项目
		await page.getByTestId("room-projects-chip").waitFor();
		assert.match(await page.getByTestId("room-projects-chip").innerText(), /对话一进行中项目/);
		await page.getByTestId("room-projects-chip").click();
		await page.getByTestId("room-projects-ended").locator("button").first().click();
		await page.getByText("对话一已结束项目").waitFor();
		await page.evaluate(() => (window as any).__cp.setCid("c2"));
		await page.waitForTimeout(80);
		assert.match(await page.getByTestId("room-projects-chip").innerText(), /对话二独立项目/);
		assert.equal(await page.getByText("对话一已结束项目").count(), 0, "切对话后 ChatProjects 不得残留旧对话已结束项目");
		await page.getByTestId("room-projects-chip").click();
		await page.getByTestId("room-projects-ended").locator("button").first().click();
		await page.getByText("还没有结束的项目。").waitFor();
		assert.equal(await page.getByText("对话一已结束项目").count(), 0, "新对话展开已结束项目不得串出旧对话数据");

		// ---- 6. RoomComposer：切群重置 err/picked/q/hi/sheet、不越界崩溃、移动 sheet 支持 Esc
		await page.evaluate(() => (window as any).__ctl.setTab("room"));
		const roomInput = page.getByTestId("room-input");
		await roomInput.waitFor();
		await roomInput.fill("触发报错");
		await roomInput.press("Enter");
		await page.getByTestId("room-send-error").waitFor();
		await roomInput.fill("@");
		await page.getByTestId("mention-list").waitFor();
		await roomInput.press("ArrowDown");
		await roomInput.press("ArrowDown");
		// 成员缩减后回车选人不得崩溃
		await page.evaluate(() => (window as any).__room.shrinkMembers());
		await page.waitForTimeout(30);
		await roomInput.press("Enter");
		// 切到二号群：错误与候选全部重置
		await roomInput.fill("@");
		await page.getByTestId("mention-list").waitFor();
		await page.evaluate(() => (window as any).__room.switchRoom2());
		await page.waitForTimeout(40);
		assert.equal(await page.getByTestId("room-send-error").count(), 0, "切群后群发送错误必须清零");
		assert.equal(await page.getByTestId("mention-list").count(), 0, "切群后 @ 候选层必须关闭");

		// 390px 窄屏打开移动提及 sheet，按 Esc 可关闭
		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByTestId("mention-btn").click();
		await page.getByTestId("mention-sheet").waitFor();
		await page.keyboard.press("Escape");
		await page.getByTestId("mention-sheet").waitFor({ state: "detached" });

		assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join(" | ")}`);
	} finally {
		releaseCompact?.();
		await browser.close();
		server.close();
	}
});
