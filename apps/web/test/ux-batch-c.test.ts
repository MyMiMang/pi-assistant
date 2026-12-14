import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setActivePeer } from "../src/api.ts";
import { clearAllSubagentDrafts, getSubagentDraft, getSubagentScroll, setSubagentDraft, setSubagentScroll, subagentDraftCacheSize } from "../src/subagent-drafts.ts";
import { buildFrontendTestBundle, findChromeExecutable, SRC_DIR } from "./browser-test-harness.ts";

test("C2-2 纯单测：subagent-drafts 分桶隔离、滚动保留与 40 条 LRU 上限", () => {
	setActivePeer(null);
	clearAllSubagentDrafts();
	setSubagentDraft("sub-1", "草稿A");
	setSubagentScroll("sub-1", { scrollTop: 120, stick: false });
	assert.equal(getSubagentDraft("sub-1"), "草稿A");
	assert.deepEqual(getSubagentScroll("sub-1"), { scrollTop: 120, stick: false });

	setActivePeer("peerB");
	assert.equal(getSubagentDraft("sub-1"), "");
	setSubagentDraft("sub-1", "远端草稿");
	assert.equal(getSubagentDraft("sub-1"), "远端草稿");

	setActivePeer(null);
	assert.equal(getSubagentDraft("sub-1"), "", "切换目标电脑后 targetEpoch 递增，旧草稿自动隔离");
	setSubagentDraft("sub-2", "本机新草稿");
	assert.equal(getSubagentDraft("sub-2"), "本机新草稿");
	clearAllSubagentDrafts();
	for (let i = 0; i < 45; i++) setSubagentDraft(`sub-${i}`, `t-${i}`);
	assert.equal(subagentDraftCacheSize(), 40);
	assert.equal(getSubagentDraft("sub-0"), "");
	assert.equal(getSubagentDraft("sub-4"), "");
	assert.equal(getSubagentDraft("sub-5"), "t-5");
	assert.equal(getSubagentDraft("sub-44"), "t-44");
	clearAllSubagentDrafts();
});

const HARNESS = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Chat from "./components/Chat";
import { EgressProxySettings } from "./components/EgressProxySettings";
import Markdown, { extractCodeLanguage } from "./components/Markdown";
import Onboarding from "./components/Onboarding";
import RoomChat from "./components/RoomChat";
import { SidePanelDock } from "./components/SidePanel";
import { parseToolStepSummary } from "./components/ToolStepDetail";
import { useStore } from "./store";
import { clearAllSubagentDrafts } from "./subagent-drafts";

const origFetch = window.fetch.bind(window);
const state = {
	decideBodies: [], workItemsGets: 0, decideConflict: true,
	subagentGets: { subA: 0, subB: 0 }, patchAgentFail: false,
	probeCalls: 0, desktopPuts: [], settingsPuts: [],
	customSaved: false, defaultModel: { provider: "anthropic", id: "claude-sonnet-4" }, stepLazyReadHits: 0,
};

const mkSubMsg = (id, seq, text) => ({
	id, agent_id: "a1", conversation_id: "c1", role: seq % 2 ? "user" : "assistant",
	content: text, meta: {}, status: "done", created_at: seq * 1000, updated_at: seq * 1000, seq,
});
const longSubAMsgs = Array.from({ length: 24 }, (_, i) =>
	mkSubMsg("sa-" + (i + 1), i + 1, "帮手 A 长内容第 " + (i + 1) + " 段\\n".repeat(4)),
);

const workItemW1 = () => ({
	id: "w1", roomId: "r1", title: "接口契约核验", status: "blocked", statusLabel: "等你决定",
	ownerAgentId: "a1", ownerName: "开发助理", latestProgress: "等待确认方案", blocker: null,
	revision: 1, updatedAt: 2000, createdAt: 1000, board: "decision", boardLabel: "等你决定",
	needsUser: state.decideConflict
		? { question: "选哪个方案？", options: ["方案A"], reason: "影响接口结构", requestId: "req-1", messageId: "m-wait-card", at: 12345 }
		: null,
	escalation: null, runState: "finished",
});

window.fetch = async (input, init) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
	const method = (init?.method || "GET").toUpperCase();
	const u = new URL(url, location.origin);
	const p = u.pathname;
	const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
	const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;

	if (p === "/api/system") {
		return json({
			serverId: "srv1", deviceId: "dev1", local: true, owner: true,
			onboarded: true, modelSetupDone: true, modelReady: true, defaultModel: state.defaultModel,
			pi: { compatible: true, message: "ok" }, app: { version: "1.0.0", launcher: "source" },
			credentialBackend: "file", workspaceRoot: "/tmp",
			tunnel: { enabled: false, state: "off", mode: "quick", rendezvous: { state: "ok" }, named: {} },
			sandbox: { mode: "workspace", preference: "workspace", dockerAvailable: false },
		});
	}
	if (p === "/api/agents" && method === "GET") {
		return json([baseAgent]);
	}
	if (p === "/api/agents/a1" && method === "PATCH") {
		if (state.patchAgentFail) return json({ error: "模型保存失败：服务暂不可用" }, 500);
		return json({ ...baseAgent, thinking: body?.thinking ?? "high" });
	}
	if (p === "/api/agents/a1/conversations") return json({ current: "c1", items: [{ id: "c1", title: "当前对话", pinned: 0, created_at: 1, updated_at: 2 }] });
	if (p === "/api/agents/a1/messages") return json([]);
	if (p === "/api/agents/a1/projects") return json({ projects: [] });
	if (p === "/api/agents/a1/tasks") return json([]);
	if (p === "/api/agents/a1/delegations") return json({ delegations: [] });
	if (p === "/api/host-control") {
		return json({
			settings: { enabled: true, agents: "all", apps: [], workspaceFiles: true, defaultTier: "bounded", tiers: { a1: "bounded" } },
			tiers: { a1: "bounded" },
			status: { enabled: true, tiers: { a1: "bounded" }, paused: false, daemon: { state: "running", detail: "运行中" }, platform: "darwin", installed: true, version: "1.0" },
			manifest: "", manifestHash: "h1", permissions: { accessibility: "granted", screenRecording: "granted" }, activity: null,
		});
	}
	if (p === "/api/agents/a1/read" || p === "/api/rooms/r1/read") return json({ ok: true });
	if (p === "/api/rooms") return json([]);
	if (p === "/api/remote-peers") return json({ peers: [] });
	if (p === "/api/themes") return json({ themes: [] });
	if (p === "/api/models/picks") return json({ picks: {} });
	if (p === "/api/proactive/inbox") return json({ items: [], defaultLevel: "low" });
	if (p === "/api/fast-executor") return json({ settings: { enabled: false, provider: null, id: null, images: false }, models: [], effective: null });
	if (p === "/api/cli-agents") return json({ agents: {} });
	if (p === "/api/image-models") return json({ models: [], default: null, providers: [] });
	if (p === "/api/agents/a1/context") return json({ tokens: 1000, contextWindow: 128000, percent: 1, model: { provider: "anthropic", providerName: "Anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" } });
	if (p === "/api/rooms/r1/work-items" && method === "GET") {
		state.workItemsGets += 1;
		const item = workItemW1();
		return json({ items: [item], groups: { decision: item.needsUser ? 1 : 0, doing: 0, stuck: 0, done: 0, stopped: 0 }, hasMore: false, nextBefore: null });
	}
	if (p === "/api/work-items/w1" && method === "GET") {
		return json({
			item: { ...workItemW1(), requirement: "完成契约改造", doneCriteria: "单测全绿", verification: null, completedAt: null, sourceMessageId: null },
			runs: [], events: [], asks: [],
		});
	}
	if (p === "/api/work-items/w1/decide" && method === "POST") {
		state.decideBodies.push(body);
		if (state.decideConflict) {
			return json({ error: "这个问题已经更新或已处理，请刷新后查看最新问题", code: "stale_decision" }, 409);
		}
		return json({ ok: true });
	}
	if (p === "/api/subagents/subA" && method === "GET") {
		state.subagentGets.subA += 1;
		return json({
			subagent: { id: "subA", agent_id: "a1", conversation_id: "c1", task: "帮手A任务", status: "running", model_provider: "anthropic", model_id: "claude-sonnet-4", thinking: "medium", resolvedThinking: "medium", created_at: 1000, updated_at: 2000 },
			messages: longSubAMsgs,
		});
	}
	if (p === "/api/subagents/subB" && method === "GET") {
		state.subagentGets.subB += 1;
		return json({
			subagent: { id: "subB", agent_id: "a1", conversation_id: "c1", task: "帮手B任务", status: "done", model_provider: "anthropic", model_id: "claude-sonnet-4", thinking: "low", resolvedThinking: "low", created_at: 1000, updated_at: 2000 },
			messages: [mkSubMsg("sb-1", 1, "帮手 B 已完成")],
		});
	}
	if (p.startsWith("/api/subagents/cap-") && method === "GET") {
		const sid = p.slice("/api/subagents/".length);
		return json({
			subagent: { id: sid, agent_id: "a1", conversation_id: "c1", task: sid, status: "done", model_provider: "anthropic", model_id: "claude-sonnet-4", thinking: null, resolvedThinking: "high", created_at: 1000, updated_at: 2000 },
			messages: [],
		});
	}
	if (p === "/api/subagents") return json([]);
	if (p === "/api/models") {
		return json([
			{ provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true, thinking: ["low", "medium", "high"], fast: { capability: "unsupported", reason: "暂不支持" } },
			...(state.customSaved ? [{ provider: "custom-1", id: "custom-m1", name: "Custom M1", reasoning: false, thinking: [] }] : []),
		]);
	}
	if (p === "/api/models/providers") {
		return json([
			{ id: "anthropic", name: "Anthropic", configured: true, modelCount: 1 },
			...(state.customSaved ? [{ id: "custom-1", name: "测试中转站", configured: true, custom: true, modelCount: 1 }] : []),
		]);
	}
	if (p === "/api/models/custom" && method === "GET") return json({ providers: [], apis: [{ id: "openai-completions", label: "OpenAI 兼容" }] });
	if (p === "/api/models/custom" && method === "POST") {
		state.customSaved = true;
		return json({ id: "custom-1", name: body?.name || "测试中转站", api: body?.api || "openai-completions", baseUrl: body?.baseUrl || "", models: body?.models || [{ id: "custom-m1" }] });
	}
	if (p === "/api/models/custom/guess") return json({});
	if (p === "/api/models/defaults") return json({ thinkingSetting: null });
	if (p === "/api/models/default" && method === "PUT") {
		state.defaultModel = { provider: body.provider, id: body.model };
		return json({ ok: true });
	}
	if (p === "/api/models/test" && method === "POST") return json({ ok: true, message: "连通正常" });
	if (p === "/api/desktop" && method === "PUT") {
		state.desktopPuts.push(body);
		return json({ enabled: !!body?.enabled });
	}
	if (p === "/api/settings" && method === "PUT") {
		state.settingsPuts.push(body);
		return json({ ok: true });
	}
	if (p === "/api/egress" || p === "/api/egress/pool") {
		return json({
			available: true,
			proxies: [{ id: "px1", name: "日本静态住宅", protocol: "http", host: "203.0.113.10", port: 8080, hasPassword: true, forceIpv4: true, lockedIp: "203.0.113.10", lockedCountry: "JP", usedBy: [{ channel: "claude", scope: "channel", enabled: true }], createdAt: 1, updatedAt: 1 }],
			bindings: {
				claude: { enabled: true, proxyId: "px1", lockExitIp: true },
				antigravity: { enabled: true, proxyId: "px1", lockExitIp: false, accountProxyIds: { acc1: "px1", acc2: "px1" } },
			},
			probes: {
				px1: { ok: true, claudeOk: true, antigravityOk: true, exitIp: "203.0.113.10", country: "JP", checkedAt: 2000, blockReasons: [] },
			},
			activeProxyIds: ["px1"],
		});
	}
	if (p.includes("/api/egress") && p.includes("probe")) {
		state.probeCalls += 1;
		return json({ result: { ok: true } });
	}
	if (p.startsWith("/api/")) return json({});
	return origFetch(input, init);
};

class MockWS {
	static OPEN = 1;
	readyState = 1;
	onopen = null; onmessage = null; onclose = null; onerror = null;
	constructor() { setTimeout(() => this.onopen?.(), 10); }
	send() {}
	close() { this.readyState = 3; }
	addEventListener() {}
	removeEventListener() {}
}
window.WebSocket = MockWS;

let setSceneRef = null;
function Harness() {
	const [scene, setScene] = useState("empty");
	setSceneRef = setScene;
	useEffect(() => () => { setSceneRef = null; }, []);
	if (scene === "room") {
		return React.createElement("div", { className: "pa-app side-hidden", style: { height: "100vh" } },
			React.createElement("main", { className: "pa-chat" }, React.createElement(RoomChat, { roomId: "r1" })),
			React.createElement(SidePanelDock, { docked: true, width: 420 }),
		);
	}
	if (scene === "app") return React.createElement(App, null);
	if (scene === "narrow") {
		return React.createElement("div", { className: "pa-app side-hidden", style: { height: "100vh" } },
			React.createElement("main", { className: "pa-chat" }, React.createElement(Chat, { agentId: "a1" })),
		);
	}
	if (scene === "egress") {
		return React.createElement("div", { className: "p-4", style: { maxWidth: 960, margin: "0 auto" } }, React.createElement(EgressProxySettings, null));
	}
	if (scene === "onboarding") return React.createElement(Onboarding, null);
	if (scene === "code-steps") {
		const md = "\`\`\`ts\\n" + "const veryLongLine = '" + "x".repeat(160) + "';\\n" + "\`\`\`\\n\\n\`\`\`\\nplain text line\\n\`\`\`";
		return React.createElement("div", { className: "pa-app side-hidden", style: { height: "100vh", display: "flex", flexDirection: "column" } },
			React.createElement("div", { className: "p-4", style: { maxWidth: 520 }, "data-testid": "md-host" }, React.createElement(Markdown, { text: md })),
			React.createElement("div", { className: "pa-chat", style: { flex: 1, minHeight: 0 } }, React.createElement(Chat, { agentId: "a1" })),
		);
	}
	return null;
}

const baseAgent = { id: "a1", name: "前端助理", avatar: "🎨", color: "#4f46e5", conversation_id: "c1", status: "idle", unread: 0, system_prompt: "", workspace: "/tmp", model: { provider: "anthropic", id: "claude-sonnet-4" }, thinking: "high", created_at: 1 };
const baseRoom = {
	id: "r1", name: "联调群", purpose: "", managerId: "a1",
	caps: { maxTurns: 10, maxDepth: 3, perAgent: 4, followup: true }, paused: null, created_at: 1, updated_at: 1, unread: 0,
	members: [{ agentId: "a1", conversationId: null, name: "前端助理", avatar: "🎨", color: "#4f46e5", left: false, deleted: false, scope: "personal", status: "idle" }],
	state: { running: false, current: null, queue: [] },
	projects: [
		{ id: "p1", roomId: "r1", title: "项目甲", status: "active", plan: { title: "项目甲", goal: "目标A", stages: [], doneCriteria: "完成", deliverables: "代码" }, waiting: { checkpoint: "核验接口", message: "请看提问卡", messageId: "m-wait-card", at: 1000 }, createdAt: 1000, updatedAt: 2000 },
		{ id: "p2", roomId: "r1", title: "项目乙", status: "active", plan: { title: "项目乙", goal: "目标B", stages: [], doneCriteria: "完成", deliverables: "文档" }, createdAt: 1000, updatedAt: 2000 },
	],
};

function setupRoomStore() {
	useStore.setState({
		agents: [baseAgent], rooms: [baseRoom], current: null, room: "r1",
		roomMsgs: {
			r1: [
				{ id: "m-wait-card", agent_id: "a1", room_id: "r1", conversation_id: null, role: "card", content: "", meta: { kind: "question", projectId: "p1", status: "pending", requestId: "req-1", question: "选哪个方案？", options: ["方案A"] }, status: "done", created_at: 1000, updated_at: 1000, seq: 1 },
				{ id: "m-p2", agent_id: "a1", room_id: "r1", conversation_id: null, role: "assistant", content: "项目乙普通消息", meta: { projectId: "p2" }, status: "done", created_at: 2000, updated_at: 2000, seq: 2 },
				{ id: "m-res", agent_id: "a1", room_id: "r1", conversation_id: null, role: "card", content: "", meta: { kind: "work-result", projectId: "p2", roomId: "r1", workItemId: "w1", title: "接口契约核验", summary: "已提交待查", status: "review" }, status: "done", created_at: 3000, updated_at: 3000, seq: 3 },
			],
		},
	});
}

function setupStepsStore() {
	state.stepLazyReadHits = 0;
	const editArgs = { path: "apps/web/src/demo.ts", newText: "const ok = true;" };
	Object.defineProperty(editArgs, "oldText", {
		enumerable: true,
		get() { state.stepLazyReadHits += 1; return "const ok = false;"; },
	});
	const bashMeta = { toolName: "bash", args: JSON.stringify({ command: "npm run typecheck", cwd: "/repo" }) };
	Object.defineProperty(bashMeta, "result", {
		enumerable: true,
		get() { state.stepLazyReadHits += 1; return "typecheck ok"; },
	});
	useStore.setState({
		agents: [baseAgent], current: "a1", room: null,
		convs: { a1: { current: "c1", items: [{ id: "c1", title: "当前对话", updated_at: 2 }] } },
		messages: {
			a1: [
				{ id: "u1", agent_id: "a1", conversation_id: "c1", role: "user", content: "检查代码", meta: {}, status: "done", created_at: 1000, updated_at: 1000, seq: 1 },
				{ id: "st-bash", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", meta: bashMeta, status: "done", created_at: 2000, updated_at: 2500, seq: 2 },
				{ id: "st-edit", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", meta: { toolName: "edit_file", args: editArgs, result: "已更新 1 处" }, status: "done", created_at: 2600, updated_at: 2900, seq: 3 },
				{ id: "st-read", agent_id: "a1", conversation_id: "c1", role: "tool", content: "", meta: { toolName: "read_file", args: { path: "apps/web/src/App.tsx", StartLine: 10, EndLine: 30 }, result: "line 10 content" }, status: "done", created_at: 3000, updated_at: 3200, seq: 4 },
				{ id: "b1", agent_id: "a1", conversation_id: "c1", role: "assistant", content: "处理完成。", meta: {}, status: "done", created_at: 3500, updated_at: 3500, seq: 5 },
			],
		},
		msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
	});
}

window.__api = {
	state,
	checkPureHelpers() {
		const lang1 = extractCodeLanguage({ children: [{ tagName: "code", properties: { className: ["language-TSX"] } }] });
		const lang2 = extractCodeLanguage({ children: [{ tagName: "code", properties: {} }] });
		const sBash = parseToolStepSummary("bash", { args: { command: "echo hi" }, result: "hi" });
		const sEdit = parseToolStepSummary("edit_file", { args: { path: "a.ts", oldText: "a", newText: "b" } });
		const sRead = parseToolStepSummary("read", { args: { path: "b.ts", offset: 5, limit: 10 }, result: "txt" });
		return { lang1, lang2, sBash, sEdit, sRead };
	},
	mount(scene) {
		if (scene === "room") setupRoomStore();
		if (scene === "narrow") {
			state.patchAgentFail = false;
			useStore.setState({
				agents: [baseAgent], current: "a1", room: null,
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "当前对话", updated_at: 2 }] } },
				messages: { a1: [] }, msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
			});
		}
		if (scene === "app") {
			clearAllSubagentDrafts();
			state.subagentGets.subA = 0; state.subagentGets.subB = 0;
			useStore.setState({
				agents: [baseAgent], current: "a1", room: null, subagent: null, subagentTabs: [],
				convs: { a1: { current: "c1", items: [{ id: "c1", title: "当前对话", updated_at: 2 }] } },
				messages: { a1: [] }, msgState: { a1: { conv: "c1", loaded: true, loading: false, hasMore: false, error: null, window: null } },
				conn: "open",
			});
		}
		if (scene === "onboarding") {
			state.desktopPuts.length = 0; state.settingsPuts.length = 0; state.customSaved = false; state.defaultModel = null;
			useStore.setState({ system: { version: "1.0.0", onboarded: false, modelSetupDone: false, defaultModel: null } });
		}
		if (scene === "code-steps") setupStepsStore();
		setSceneRef?.(scene);
	},
	openSubagent(id, title) { useStore.getState().openSubagent({ id, agent_id: "a1", conversation_id: "c1", roomId: null, title: title || id }); },
	closeSubagent() { useStore.getState().set({ subagent: null }); },
	subagentTabCount() { return useStore.getState().subagentTabs.length; },
	setPatchAgentFail(v) { state.patchAgentFail = v; },
};

createRoot(document.getElementById("root")).render(React.createElement(Harness));
`;

test("Batch C2 无头浏览器回归：C2-1 待处理定位/409 + C2-2 单活动帮手 + C2-3 窄屏模型 + C2-4 代理与向导 + C2-5 代码块与步骤", async (t) => {
	const { chromium } = await import("playwright-core");
	const chrome = findChromeExecutable(chromium.executablePath());
	if (!chrome) return void t.skip("未检测到可用 Chrome/Chromium，跳过无头浏览器回归");
	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"App.tsx", "components/Chat.tsx", "components/RoomChat.tsx", "components/RoomComposer.tsx", "components/RoomModals.tsx", "components/RoomWork.tsx",
		"components/WorkItems.tsx", "components/WorkItemDetail.tsx", "components/Subagents.tsx",
		"components/ModelPicker.tsx", "components/ModelPoolPicker.tsx", "components/ThinkingSlider.tsx",
		"components/HostControl.tsx", "components/EgressProxySettings.tsx", "components/Onboarding.tsx",
		"components/ChannelAddWizard.tsx", "components/Models.tsx", "components/Markdown.tsx",
		"components/ChatMessages.tsx", "components/ToolStepDetail.tsx", "components/SidePanel.tsx", "components/ui.tsx",
	]);
	const peerCss = readFileSync(join(SRC_DIR, "themes/remote-peer.css"), "utf8");
	const html = `<!doctype html><html lang="zh-CN" data-skin="default"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${cssCode}\n${peerCss}\n:root{--pa-vvh:100vh}html,body,#root{height:100%;margin:0;overflow:hidden;}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
	const srv = createServer((req, res) => {
		if (req.url === "/app.js") { res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }); res.end(jsCode); return; }
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html);
	});
	srv.listen(0, "127.0.0.1");
	await once(srv, "listening");
	const port = (srv.address() as { port: number }).port;

	const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
	const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
	page.setDefaultTimeout(8000);
	const pageErrors: string[] = [];
	page.on("pageerror", (e) => { pageErrors.push(e.message); console.error("[pageerror]", e.stack || e.message); });
	page.on("console", (m) => { if (m.type() === "error") console.error("[console.error]", m.text()); });

	try {
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => Boolean((window as unknown as { __api?: unknown }).__api));

		// 纯逻辑核验（语言提取 + 工具步骤解析）
		const helpers = await page.evaluate(() => (window as unknown as { __api: { checkPureHelpers: () => Record<string, unknown> } }).__api.checkPureHelpers());
		assert.equal(helpers.lang1, "tsx");
		assert.equal(helpers.lang2, "code");
		assert.equal((helpers.sBash as { kind: string; command: string }).kind, "bash");
		assert.equal((helpers.sEdit as { kind: string; diff: string }).diff, "-a\n+b");
		assert.equal((helpers.sRead as { kind: string; range: string }).range, "第 5–14 行");

		// ---------- C2-1：项目关键点跳原卡片 + 筛选恢复 + 看板 409 陈旧决定 + WorkResultCard 两按钮 ----------
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("room"));
		await page.getByTestId("room-project-filter").waitFor();
		await page.getByTestId("room-project-filter").click();
		await page.getByRole("option", { name: "项目乙" }).click();
		await page.waitForFunction(() => document.querySelectorAll('[data-mid="m-wait-card"]').length === 0);
		assert.equal(await page.locator('[data-mid="m-wait-card"]').count(), 0, "按项目乙筛选时，项目甲提问卡被过滤隐藏");

		await page.getByTestId("room-projects-chip").click();
		await page.getByTestId("room-project-waiting-jump").waitFor();
		await page.getByTestId("room-project-waiting-jump").click();
		await page.locator('[data-mid="m-wait-card"].pa-msg-flash').waitFor({ timeout: 3000 });
		assert.equal(await page.locator("text=原消息已删除").count(), 0, "清除筛选后直接高亮原卡片，不得误报已删除");

		await page.getByTestId("room-work-items").click();
		await page.getByTestId("work-decision-option").waitFor();
		const getsBefore = await page.evaluate(() => (window as unknown as { __api: { state: { workItemsGets: number } } }).__api.state.workItemsGets);
		await page.getByTestId("work-decision-option").click();
		await page.getByTestId("work-decision-error").waitFor();
		const errText = await page.getByTestId("work-decision-error").innerText();
		assert.ok(errText.includes("更新或已处理") && !errText.startsWith("Error:"), `409 应显示清晰中文提示，实际：${errText}`);
		const decidedState = await page.evaluate(() => (window as unknown as { __api: { state: { decideBodies: unknown[]; workItemsGets: number } } }).__api.state);
		assert.deepEqual(decidedState.decideBodies[0], { answer: "方案A", expectedRequestId: "req-1", expectedAt: 12345 });
		assert.ok(decidedState.workItemsGets > getsBefore, "409 冲突后应自动刷新任务看板");
		assert.equal(await page.getByTestId("work-decision-jump").isVisible(), true);
		await page.getByTestId("work-decision-jump").click();
		await page.locator('[data-mid="m-wait-card"].pa-msg-flash').waitFor({ timeout: 3000 });

		// WorkResultCard 区分「查看任务」与「有问题，在群里说」
		await page.getByTestId("work-result-open").click();
		await page.getByTestId("work-feedback-text").waitFor();
		const focusedOnOpen = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
		assert.notEqual(focusedOnOpen, "work-feedback-text", "「查看任务」不应自动抢焦点到反馈框");
		await page.getByTestId("work-result-feedback").click();
		await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "work-feedback-text", null, { timeout: 3000 });

		// ---------- C2-2：帮手单活动查看器 + 卸载零轮询 + 草稿/滚动恢复 + 上限 ----------
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("app"));
		await page.waitForSelector(".pa-app");
		await page.evaluate(() => (window as unknown as { __api: { openSubagent: (id: string, t: string) => void } }).__api.openSubagent("subA", "帮手A"));
		await page.getByTestId("subagent-detail").waitFor();
		await page.locator('[data-testid="subagent-detail"] .pa-msg').first().waitFor();
		assert.equal(await page.getByTestId("subagent-detail").count(), 1);
		const subTa = page.locator('[data-testid="subagent-detail"] textarea[aria-label="给帮手发消息"]');
		await subTa.fill("帮手 A 专属草稿");
		await page.evaluate(() => {
			const el = document.querySelector('[data-testid="subagent-detail"] .pa-scroll') as HTMLElement;
			el.scrollTop = 45;
			el.dispatchEvent(new Event("scroll"));
		});

		await page.evaluate(() => (window as unknown as { __api: { openSubagent: (id: string, t: string) => void } }).__api.openSubagent("subB", "帮手B"));
		await page.waitForFunction(() => document.body.innerText.includes("帮手 B 已完成"));
		assert.equal(await page.getByTestId("subagent-detail").count(), 1, "切到帮手 B 后只应挂载 1 个活动查看器");
		assert.equal(await subTa.inputValue(), "", "帮手 B 草稿独立为空");
		await subTa.fill("帮手 B 草稿");
		const subAGetsBefore = await page.evaluate(() => (window as unknown as { __api: { state: { subagentGets: { subA: number } } } }).__api.state.subagentGets.subA);
		await page.waitForTimeout(1250);
		const subAGetsAfter = await page.evaluate(() => (window as unknown as { __api: { state: { subagentGets: { subA: number } } } }).__api.state.subagentGets.subA);
		assert.equal(subAGetsAfter, subAGetsBefore, "未显示的帮手 A 必须彻底卸载、零轮询");

		await page.evaluate(() => (window as unknown as { __api: { openSubagent: (id: string, t: string) => void } }).__api.openSubagent("subA", "帮手A"));
		await page.waitForFunction(() => document.body.innerText.includes("帮手 A 长内容第 1 段"));
		assert.equal(await subTa.inputValue(), "帮手 A 专属草稿");
		const restoredScroll = await page.evaluate(() => (document.querySelector('[data-testid="subagent-detail"] .pa-scroll') as HTMLElement).scrollTop);
		assert.ok(restoredScroll >= 30 && restoredScroll <= 70, `应恢复原滚动位置 (~45)，实际 ${restoredScroll}`);

		await page.evaluate(() => (window as unknown as { __api: { closeSubagent: () => void } }).__api.closeSubagent());
		assert.equal(await page.getByTestId("subagent-detail").count(), 0, "返回主会话后卸载帮手查看器");
		for (let i = 0; i < 15; i++) {
			await page.evaluate((idx) => (window as unknown as { __api: { openSubagent: (id: string, t: string) => void } }).__api.openSubagent("cap-" + idx, "任务" + idx), i);
		}
		assert.equal(await page.evaluate(() => (window as unknown as { __api: { subagentTabCount: () => number } }).__api.subagentTabCount()), 12, "subagentTabs 必须限制上限 12");

		// ---------- C2-3：390px / 560px 窄屏模型名+思考+权限同屏可见 & 保存失败留错 ----------
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("narrow"));
		await page.getByTestId("model-picker").waitFor();
		for (const vp of [{ width: 390, height: 844 }, { width: 560, height: 800 }]) {
			await page.setViewportSize(vp);
			await page.waitForTimeout(80);
			assert.equal(await page.getByTestId("model-picker-label").isVisible(), true, `${vp.width}px 模型名必须可见`);
			assert.equal(await page.getByTestId("model-picker-thinking").isVisible(), true, `${vp.width}px 思考档位必须可见`);
			assert.equal(await page.getByTestId("host-tier-button").isVisible(), true, `${vp.width}px 权限按钮必须可见`);
			const mBox = await page.getByTestId("model-picker").boundingBox();
			const hBox = await page.getByTestId("host-tier-button").boundingBox();
			assert.ok(mBox && mBox.height >= 36, `${vp.width}px 模型按钮热区 >= 36px`);
			assert.ok(hBox && hBox.height >= 36, `${vp.width}px 权限按钮热区 >= 36px`);
			const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
			assert.ok(overflow <= 1, `${vp.width}px 零横向溢出，实际溢出 ${overflow}`);
		}
		await page.evaluate(() => (window as unknown as { __api: { setPatchAgentFail: (v: boolean) => void } }).__api.setPatchAgentFail(true));
		await page.getByTestId("model-picker").click();
		await page.getByTestId("model-picker-compact").waitFor();
		assert.ok((await page.getByTestId("thinking-model").innerText()).includes("切换/搜索"));
		await page.getByTestId("thinking-low").click();
		await page.getByTestId("model-save-error").waitFor();
		assert.equal(await page.getByTestId("model-picker-compact").isVisible(), true, "保存失败时紧凑选单不得悄悄关闭");

		// ---------- C2-4a：固定代理只读绑定总览 + 零自动体检 ----------
		await page.setViewportSize({ width: 1280, height: 820 });
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("egress"));
		await page.getByTestId("egress-bindings-overview").waitFor();
		const claudeText = await page.getByTestId("egress-overview-claude").innerText();
		const agyText = await page.getByTestId("egress-overview-antigravity").innerText();
		assert.ok(claudeText.includes("日本静态住宅") && claudeText.includes("已锁定 203.0.113.10") && claudeText.includes("体检通过"));
		assert.ok(agyText.includes("另有 2 个账号单独绑定代理"));
		await page.waitForTimeout(250);
		assert.equal(await page.evaluate(() => (window as unknown as { __api: { state: { probeCalls: number } } }).__api.state.probeCalls), 0, "固定代理总览绝不自动发起体检");

		// ---------- C2-4b：Onboarding 默认勾选 + 退回取消发 enabled:false + 自定义渠道直达 Step 3 + Step 3 停留 ----------
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("onboarding"));
		await page.getByTestId("onboarding-desktop").waitFor();
		assert.equal(await page.getByTestId("onboarding-desktop").isChecked(), true, "onboarding-desktop 必须保留默认勾选");
		assert.ok((await page.locator("body").innerText()).includes("预计下载 ≈1.5 GB"));
		await page.getByRole("button", { name: "开始设置" }).click();
		await page.getByRole("button", { name: "上一步" }).click();
		await page.getByTestId("onboarding-desktop").uncheck();
		await page.getByRole("button", { name: "开始设置" }).click();
		const deskPuts = await page.evaluate(() => (window as unknown as { __api: { state: { desktopPuts: Array<{ enabled: boolean }> } } }).__api.state.desktopPuts);
		assert.deepEqual(deskPuts, [{ enabled: true }, { enabled: false }]);

		await page.getByRole("button", { name: /自定义服务/ }).click();
		await page.getByTestId("wizard-name").fill("测试中转站");
		await page.getByTestId("wizard-url").fill("https://relay.example.com/v1");
		await page.getByTestId("wizard-key").fill("sk-test-123");
		await page.getByTestId("wizard-manual").click();
		await page.getByTestId("wizard-paste-input").fill("custom-m1");
		await page.getByTestId("wizard-finish").click();
		await page.getByRole("heading", { name: "选择默认模型" }).waitFor();
		await page.getByRole("button", { name: "上一步" }).click();
		await page.getByTestId("onboarding-custom-saved").waitFor();
		await page.getByRole("button", { name: "下一步" }).click();
		await page.getByTestId("default-model-picker").click();
		await page.locator('[data-testid="default-model-option"][data-model="custom-1/custom-m1"]').click();
		await page.getByTestId("onboarding-model-saved").waitFor();
		assert.equal(await page.getByRole("button", { name: "测试连接" }).isEnabled(), true, "保存默认模型后停留在 Step 3 以便点测试连接");
		const settingsPuts = await page.evaluate(() => (window as unknown as { __api: { state: { settingsPuts: Array<{ onboarded?: boolean }> } } }).__api.state.settingsPuts);
		assert.ok(settingsPuts.some((x) => x.onboarded === true), "Step 3 保存默认模型仍应写入 onboarded 进度标志");
		await page.getByRole("button", { name: "下一步" }).click();
		await page.getByRole("heading", { name: "创建你的第一个助理" }).waitFor();

		// ---------- C2-5：代码块吸顶语言栏/软换行 + 工具步骤零预解析与结构化详情 ----------
		await page.evaluate(() => (window as unknown as { __api: { mount: (s: string) => void } }).__api.mount("code-steps"));
		await page.getByTestId("md-code-block").first().waitFor();
		const langs = await page.getByTestId("code-lang").allInnerTexts();
		assert.deepEqual(langs, ["ts", "code"]);
		const headPos = await page.getByTestId("code-head").first().evaluate((el) => getComputedStyle(el).position);
		assert.equal(headPos, "sticky");
		const wrapBtn = page.getByTestId("code-wrap-btn").first();
		assert.equal(await wrapBtn.getAttribute("aria-pressed"), "false");
		await wrapBtn.click();
		assert.equal(await wrapBtn.getAttribute("aria-pressed"), "true");
		const codeWs = await page.locator('[data-testid="md-code-block"]').first().locator("code").evaluate((el) => getComputedStyle(el).whiteSpace);
		assert.equal(codeWs, "pre-wrap");

		// 折叠态零预解析断言
		assert.equal(await page.getByTestId("step-detail-structured").count(), 0);
		assert.equal(await page.evaluate(() => (window as unknown as { __api: { state: { stepLazyReadHits: number } } }).__api.state.stepLazyReadHits), 0, "折叠中的工具步骤绝不能提前解析 result 或 edit diff");
		await page.locator('[data-testid="steps"] .pa-steps-head').click();
		assert.equal(await page.evaluate(() => (window as unknown as { __api: { state: { stepLazyReadHits: number } } }).__api.state.stepLazyReadHits), 0, "仅展开步骤列表但未展开单步详情时仍应保持零预解析");

		const stepLis = page.locator('[data-testid="steps-list"] ol > li');
		await stepLis.nth(0).click();
		await page.locator('[data-testid="step-detail-structured"][data-kind="bash"]').waitFor();
		assert.ok((await page.getByTestId("step-detail-content").innerText()).includes("npm run typecheck"));
		assert.equal(await page.getByTestId("step-detail-raw").evaluate((el) => (el as HTMLDetailsElement).open), false);

		await stepLis.nth(1).click();
		await page.locator('[data-testid="step-detail-structured"][data-kind="edit"]').waitFor();
		await page.getByTestId("diff").waitFor();
		assert.ok((await page.getByTestId("step-detail-content").innerText()).includes("apps/web/src/demo.ts"));

		await stepLis.nth(2).click();
		await page.locator('[data-testid="step-detail-structured"][data-kind="read"]').waitFor();
		const readText = await page.getByTestId("step-detail-content").innerText();
		assert.ok(readText.includes("apps/web/src/App.tsx") && readText.includes("第 10–30 行") && readText.includes("line 10 content"));

		assert.deepEqual(pageErrors, [], `运行期间不应产生未捕获 pageerror：${pageErrors.join("; ")}`);
	} finally {
		await browser.close();
		srv.close();
	}
});
