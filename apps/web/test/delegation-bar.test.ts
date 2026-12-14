/**
 * 调用方跨助理委派状态条（DelegationBar）单测与浏览器交互回归：
 * - delegation-helpers.ts 纯逻辑（8 态/5 类失败文案、stateVersion 单调合并、乱序刷新不回退、优先级排序、已处理/已替代/回执未送达筛选、跳转定位队列）
 * - DelegationBarView SSR 契约（空态零渲染、回执未送达提醒与重新通知、advice 建议、持久化标记已处理、已处理/已替代标签）
 * - jumpToDelegationTarget、App.tsx 重连刷新、store.ts WS 事件与 Chat/styles.css 契约
 * - 无头 Chromium 交互验证（补投回执、409 冲突刷新、3s 取消二次确认、持久化标记已处理不回弹、看现场定位、切对话防串味、390px 深浅色零溢出）
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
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

Object.assign(globalThis, {
	React,
	localStorage: stubStorage,
	sessionStorage: stubStorage,
	location: new URL("http://127.0.0.1:8787/"),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	window: {
		setTimeout, clearTimeout, setInterval, clearInterval,
		addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "hidden",
		documentElement: { dataset: {}, classList: { toggle() {} }, style: { setProperty() {}, removeProperty() {} } },
		getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {},
	},
});

const helpers = await import("../src/components/delegation-helpers.ts");
const barMod = await import("../src/components/DelegationBar.tsx");
const { useStore } = await import("../src/store.ts");
const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");

type DelegationItem = import("../src/components/delegation-helpers.ts").DelegationItem;
type DelegationPhase = import("../src/components/delegation-helpers.ts").DelegationPhase;
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function makeItem(over: Partial<DelegationItem> = {}): DelegationItem {
	return {
		delegationId: over.delegationId ?? "del_1",
		phase: over.phase ?? "running",
		status: over.status ?? "pending",
		outcome: over.outcome ?? null,
		callerAgentId: over.callerAgentId ?? "agent_mgr",
		callerAgentName: "callerAgentName" in over ? over.callerAgentName! : "总管",
		callerAvatar: over.callerAvatar ?? "🧭",
		callerConversationId: over.callerConversationId ?? "conv_mgr_1",
		targetAgentId: over.targetAgentId ?? "agent_dev",
		targetAgentName: "targetAgentName" in over ? over.targetAgentName! : "Pi 开发助理",
		targetAvatar: over.targetAvatar ?? "🛠️",
		targetConversationId: over.targetConversationId ?? "conv_dev_1",
		title: over.title === undefined ? "实现委派状态接口" : over.title,
		doneCriteria: over.doneCriteria === undefined ? "单测全部通过" : over.doneCriteria,
		correlationId: over.correlationId ?? null,
		failureClass: over.failureClass ?? null,
		retryCount: over.retryCount ?? 0,
		maxRetries: over.maxRetries ?? 3,
		waitingReason: over.waitingReason ?? null,
		lastActivityAt: over.lastActivityAt ?? NOW - 120_000,
		stalledNotifiedAt: over.stalledNotifiedAt ?? null,
		summary: over.summary ?? null,
		error: over.error ?? null,
		deliveryStatus: over.deliveryStatus ?? null,
		executionGen: over.executionGen ?? 1,
		stateVersion: over.stateVersion ?? 1,
		advice: over.advice ?? null,
		deliveryAttempts: over.deliveryAttempts ?? 0,
		lastDeliveryError: over.lastDeliveryError ?? null,
		nextDeliveryAt: over.nextDeliveryAt ?? null,
		waitingKind: over.waitingKind ?? null,
		waitingRefId: over.waitingRefId ?? null,
		waitingCardMessageId: over.waitingCardMessageId ?? null,
		handledAt: over.handledAt ?? null,
		supersededBy: over.supersededBy ?? null,
		sourceMessageId: over.sourceMessageId ?? "msg_src_1",
		terminalMessageId: over.terminalMessageId ?? null,
		createdAt: over.createdAt ?? NOW - 300_000,
		startedAt: over.startedAt ?? NOW - 280_000,
		updatedAt: over.updatedAt ?? NOW - 120_000,
	};
}

afterEach(() => {
	memStorage.clear();
	helpers.clearPendingDelegationJump();
});

test("8 态状态与 5 类失败分类中文文案、排序优先级（含回执未送达靠前）", () => {
	const phases: Array<[DelegationPhase, string, string]> = [
		["queued", "排队中", "muted"], ["running", "进行中", "active"], ["waiting_user", "等你确认", "warn"],
		["stalled", "疑似卡住", "warn"], ["failed", "失败", "danger"], ["interrupted", "已中断", "danger"],
		["completed", "已完成", "ok"], ["cancelled", "已取消", "muted"],
	];
	for (const [phase, label, tone] of phases) {
		assert.equal(helpers.phaseLabel(phase), label);
		assert.equal(helpers.phaseTone(phase), tone);
	}
	assert.equal(helpers.phaseLabel("unknown_future_phase"), "处理中");
	assert.equal(helpers.failureClassLabel("rate_limit"), "限流");
	assert.equal(helpers.failureClassLabel("network"), "网络异常");
	assert.equal(helpers.failureClassLabel("auth"), "认证失败");
	assert.equal(helpers.failureClassLabel("context_overflow"), "上下文超长");
	assert.equal(helpers.failureClassLabel("tool_or_runtime"), "运行异常");
	assert.equal(helpers.failureClassLabel(null), "");

	const items = [
		makeItem({ delegationId: "d_cancel", phase: "cancelled", status: "cancelled", updatedAt: NOW }),
		makeItem({ delegationId: "d_done", phase: "completed", status: "fired", updatedAt: NOW }),
		makeItem({ delegationId: "d_queue", phase: "queued", updatedAt: NOW }),
		makeItem({ delegationId: "d_run_old", phase: "running", updatedAt: NOW - 5_000 }),
		makeItem({ delegationId: "d_run_new", phase: "running", updatedAt: NOW - 1_000 }),
		makeItem({ delegationId: "d_redeliver", phase: "completed", status: "fired", deliveryStatus: "failed", updatedAt: NOW - 8_000 }),
		makeItem({ delegationId: "d_int", phase: "interrupted", status: "fired", updatedAt: NOW - 10_000 }),
		makeItem({ delegationId: "d_fail", phase: "failed", status: "fired", updatedAt: NOW - 20_000 }),
		makeItem({ delegationId: "d_stall", phase: "stalled", updatedAt: NOW - 30_000 }),
		makeItem({ delegationId: "d_wait", phase: "waiting_user", updatedAt: NOW - 40_000 }),
	];
	assert.deepEqual(
		helpers.sortDelegations(items).map((x) => x.delegationId),
		["d_wait", "d_stall", "d_fail", "d_int", "d_redeliver", "d_run_new", "d_run_old", "d_queue", "d_done", "d_cancel"],
	);
});

test("stateVersion 单调合并与乱序列表刷新不回退", () => {
	const v2 = makeItem({ delegationId: "a", phase: "running", stateVersion: 2, updatedAt: NOW - 10_000 });
	const v5 = makeItem({ delegationId: "a", phase: "completed", status: "fired", stateVersion: 5, updatedAt: NOW - 5_000 });
	const v4Stale = makeItem({ delegationId: "a", phase: "failed", status: "fired", stateVersion: 4, updatedAt: NOW });

	// 单条合并：旧版本不得覆盖新版本（即使 updatedAt 更大）
	const m1 = helpers.mergeUpdatedDelegation([v5], v4Stale);
	assert.equal(m1[0].stateVersion, 5);
	assert.equal(m1[0].phase, "completed");

	// 新版本正常覆盖旧版本，未知项插入头部
	const m2 = helpers.mergeUpdatedDelegation([v2], v5);
	assert.equal(m2[0].stateVersion, 5);
	const m3 = helpers.mergeUpdatedDelegation(m2, makeItem({ delegationId: "b", phase: "queued", stateVersion: 1 }));
	assert.deepEqual(m3.map((x) => x.delegationId), ["b", "a"]);

	// 列表对账：慢 HTTP 响应返回旧 stateVersion 不得回退当前高版本，新项正常加入
	const reconciled = helpers.reconcileDelegations(
		[v5],
		[v4Stale, makeItem({ delegationId: "c", phase: "running", stateVersion: 3 })],
	);
	assert.equal(reconciled.find((x) => x.delegationId === "a")?.stateVersion, 5);
	assert.equal(reconciled.find((x) => x.delegationId === "a")?.phase, "completed");
	assert.equal(reconciled.find((x) => x.delegationId === "c")?.stateVersion, 3);
});

test("partitionDelegations：已处理、已替代归入 ended；回执未送达即使 completed 仍可见", () => {
	const active = makeItem({ delegationId: "a_run", phase: "running", updatedAt: NOW - 1_000 });
	const redeliverDone = makeItem({
		delegationId: "d_undelivered", phase: "completed", status: "fired", deliveryStatus: "failed",
		lastDeliveryError: "调用方繁忙", updatedAt: NOW - 2 * HOUR,
	});
	const handledFailed = makeItem({
		delegationId: "f_handled", phase: "failed", status: "fired", handledAt: NOW - 500, updatedAt: NOW - HOUR,
	});
	const supersededFailed = makeItem({
		delegationId: "f_superseded", phase: "interrupted", status: "fired", supersededBy: "a_run", updatedAt: NOW - HOUR,
	});
	const handledOld = makeItem({
		delegationId: "f_handled_old", phase: "failed", status: "fired", handledAt: NOW - 25 * HOUR, updatedAt: NOW - 25 * HOUR,
	});
	const handledRedeliver = makeItem({
		delegationId: "d_redeliver_handled", phase: "completed", status: "fired", deliveryStatus: "failed",
		handledAt: NOW - 10_000, updatedAt: NOW - HOUR,
	});
	const otherConv = makeItem({ delegationId: "other", phase: "waiting_user", callerConversationId: "conv_other" });

	const res = helpers.partitionDelegations(
		[active, redeliverDone, handledFailed, supersededFailed, handledOld, handledRedeliver, otherConv],
		{ agentId: "agent_mgr", conversationId: "conv_mgr_1", now: NOW },
	);
	assert.deepEqual(res.visible.map((x) => x.delegationId), ["d_undelivered", "a_run"]);
	assert.deepEqual(res.ended.map((x) => x.delegationId), ["f_handled", "f_superseded", "d_redeliver_handled"]);
	assert.equal(helpers.canRedeliverDelegation(redeliverDone), true);
	assert.equal(helpers.canRedeliverDelegation(handledRedeliver), false);
	assert.equal(helpers.canHandleDelegation(redeliverDone), true);
	assert.equal(helpers.canHandleDelegation(handledFailed), false);
	assert.equal(helpers.canResumeDelegation(supersededFailed), false);
	assert.equal(helpers.delegationTone(redeliverDone), "warn");
	assert.match(helpers.formatSingleDelegationLine(redeliverDone), /回执未送达/);
	assert.match(helpers.formatDelegationSummary(res.visible), /1 项回执未送达/);
});

test("DelegationBarView SSR：补投回执、处理建议、持久化标记已处理与已处理/已替代标签", () => {
	const noop = () => {};
	const baseProps = {
		agents: [{ id: "agent_dev", name: "Pi 开发助理" }],
		now: NOW, expanded: false, busyIds: {}, confirmCancelId: null, actionErrors: {},
		onToggleExpand: noop, onJump: noop, onResume: noop, onRedeliver: noop, onCancelClick: noop, onHandle: noop,
	};
	assert.equal(renderToStaticMarkup(React.createElement(barMod.DelegationBarView, { ...baseProps, visible: [], ended: [] })), "");

	// 回执未送达的 completed 项在单条模式显示「回执未送达」「重新通知」「标记已处理」
	const undelivered = makeItem({
		delegationId: "del_redel", phase: "completed", status: "fired", deliveryStatus: "failed",
		lastDeliveryError: "目标投递超时", title: "生成报告",
	});
	const redelHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps, visible: [undelivered], ended: [], expanded: true,
	}));
	assert.match(redelHtml, /已完成（回执未送达）：生成报告/);
	assert.match(redelHtml, /data-testid="delegation-redeliver"/);
	assert.match(redelHtml, /data-testid="delegation-handle"/);
	assert.match(redelHtml, /data-testid="delegation-delivery-alert"/);
	assert.match(redelHtml, /目标投递超时/);
	assert.doesNotMatch(redelHtml, /data-testid="delegation-dismiss"/);

	// 异常卡片展示 advice；已结束折叠标注「已处理」「已替代」
	const failed = makeItem({
		delegationId: "del_fail", phase: "failed", status: "fired", failureClass: "rate_limit",
		error: "429", advice: "稍后重试或换模型", retryCount: 1, maxRetries: 3, title: "拉取数据",
	});
	const endedHandled = makeItem({ delegationId: "e_h", phase: "failed", status: "fired", handledAt: NOW - 1000, title: "旧失败" });
	const endedSup = makeItem({ delegationId: "e_s", phase: "interrupted", status: "fired", supersededBy: "del_fail", title: "旧中断" });
	const failHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps, visible: [failed], ended: [endedHandled, endedSup], expanded: true,
	}));
	assert.match(failHtml, /data-testid="delegation-advice"/);
	assert.match(failHtml, /处理建议：.*稍后重试或换模型/);
	assert.match(failHtml, /data-testid="delegation-handled-tag"/);
	assert.match(failHtml, /data-testid="delegation-superseded-tag"/);
	assert.doesNotMatch(failHtml, /rate_limit/);
});

test("jumpToDelegationTarget 一次性定位、App 重连刷新与 store WS 缓存契约", async () => {
	const calls: string[] = [];
	let currentConv = "conv_dev_old";
	const fakeStore = {
		getState: () => ({
			agents: [{ id: "agent_dev", conversation_id: currentConv }],
			convs: { agent_dev: { current: currentConv, items: [] } },
			selectAgent: async (id: string) => { calls.push(`select:${id}`); },
			switchConversation: async (id: string, conv: string) => { calls.push(`switch:${id}:${conv}`); currentConv = conv; },
		}),
	} as unknown as typeof useStore;

	await barMod.jumpToDelegationTarget(
		{ targetAgentId: "agent_dev", targetConversationId: "conv_dev_target", phase: "waiting_user", waitingCardMessageId: "msg_card_9" },
		fakeStore,
	);
	assert.deepEqual(calls, ["select:agent_dev", "switch:agent_dev:conv_dev_target"]);
	assert.equal(helpers.consumeDelegationMessageJump("agent_dev", "conv_other"), null);
	assert.equal(helpers.consumeDelegationMessageJump("agent_dev", "conv_dev_target"), "msg_card_9");
	assert.equal(helpers.consumeDelegationMessageJump("agent_dev", "conv_dev_target"), null, "定位消息只能消费一次");

	// store 处理 agent_receipt.updated 递增 delegationsVersion 并轻量缓存 lastDelegation
	const prevVer = useStore.getState().delegationsVersion;
	const pushed = makeItem({ delegationId: "del_ws_1", stateVersion: 7, phase: "running" });
	useStore.getState().handle({ type: "agent_receipt.updated", delegation: pushed });
	assert.equal(useStore.getState().delegationsVersion, prevVer + 1);
	assert.equal(useStore.getState().lastDelegation?.delegationId, "del_ws_1");

	// App.tsx 重连分支递增 delegationsVersion；Chat.tsx 挂载顺序正确且行数守红线
	const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
	assert.match(appSrc, /delegationsVersion:\s*st\.delegationsVersion\s*\+\s*1/);
	const chatSrc = readFileSync(new URL("../src/components/Chat.tsx", import.meta.url), "utf8");
	const hostIdx = chatSrc.indexOf("<HostControlBar />");
	const barIdx = chatSrc.indexOf("<DelegationBar ");
	const inIdx = chatSrc.indexOf("<IncomingDelegationBar ");
	const scrollIdx = chatSrc.indexOf('className="pa-scroll"');
	assert.ok(hostIdx > 0 && barIdx > hostIdx && inIdx > barIdx && scrollIdx > inIdx);

	for (const [rel, max] of [
		["../src/store.ts", 580], ["../src/components/Chat.tsx", 520],
		["../src/components/DelegationBar.tsx", 550], ["../src/components/IncomingDelegationBar.tsx", 420],
		["../src/components/delegation-helpers.ts", 550],
	] as const) {
		const lines = readFileSync(new URL(rel, import.meta.url), "utf8").split("\n").length;
		assert.ok(lines <= max, `${rel} ${lines} 行超过 ${max} 行上限`);
	}
});

test("调用方无头浏览器交互：补投回执、409 冲突自动刷新、3s 取消确认、持久化标记已处理不回弹与 390px 零溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) { t.skip("未检测到本地 Chrome 可执行文件"); return; }

	const { jsCode, cssCode } = await buildFrontendTestBundle(
		`
			import * as React from "react";
			import { createRoot } from "react-dom/client";
			import { DelegationBar } from "./components/DelegationBar.tsx";
			import { useStore } from "./store.ts";
			const navCalls = [];
			useStore.setState({
				agents: [{ id: "agent_mgr", name: "总管", conversation_id: "conv_mgr_1" }, { id: "agent_dev", name: "Pi 开发助理", conversation_id: "conv_dev_old" }],
				convs: { agent_mgr: { current: "conv_mgr_1", items: [] }, agent_dev: { current: "conv_dev_old", items: [] } },
				selectAgent: async (id) => { navCalls.push({ kind: "select", id }); },
				switchConversation: async (id, cid) => { navCalls.push({ kind: "switch", id, cid }); },
			});
			window.__navCalls = navCalls;
			window.__emitReceipt = (d) => useStore.getState().handle({ type: "agent_receipt.updated", ...(d ? { delegation: d } : {}) });
			function Host() {
				const [scope, setScope] = React.useState({ agentId: "agent_mgr", conversationId: "conv_mgr_1" });
				window.__setScope = setScope;
				return React.createElement(DelegationBar, scope);
			}
			createRoot(document.getElementById("app")).render(React.createElement(Host));
		`,
		["components/DelegationBar.tsx", "components/delegation-helpers.ts"],
	);

	let delegations: DelegationItem[] = [];
	let holdMgr1 = false;
	let failConflictOnce = true;
	const releaseHold: Array<() => void> = [];
	const postBodies: Array<{ path: string; body: any }> = [];

	const readJson = (req: import("node:http").IncomingMessage) => new Promise<any>((resolve) => {
		let s = "";
		req.on("data", (c) => { s += c; });
		req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
	});

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><style>${cssCode}</style></head><body><div id="app"></div><script type="module">${jsCode}</script></body></html>`);
			return;
		}
		if (url.pathname === "/api/agents/agent_mgr/delegations") {
			const cid = url.searchParams.get("conversationId");
			const reply = () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ delegations: cid === "conv_mgr_1" ? delegations : [] }));
			};
			if (cid === "conv_mgr_1" && holdMgr1) { releaseHold.push(reply); return; }
			reply();
			return;
		}
		if (req.method === "POST" && url.pathname.startsWith("/api/delegations/")) {
			const body = await readJson(req);
			postBodies.push({ path: url.pathname, body });
			const [, , , id, action] = url.pathname.split("/");
			const target = delegations.find((d) => d.delegationId === id);
			if (!target) { res.writeHead(404); res.end(); return; }
			if (action === "resume" && failConflictOnce) {
				failConflictOnce = false;
				delegations = delegations.map((d) => d.delegationId === id ? { ...d, stateVersion: (d.stateVersion ?? 1) + 1, error: "已更新为最新错误" } : d);
				res.writeHead(409, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "委派状态已更新，请刷新后再试" }));
				return;
			}
			let next: DelegationItem = target;
			if (action === "redeliver") next = { ...target, deliveryStatus: "delivered", lastDeliveryError: null, stateVersion: (target.stateVersion ?? 1) + 1, updatedAt: Date.now() };
			if (action === "cancel") next = { ...target, phase: "cancelled", status: "cancelled", stateVersion: (target.stateVersion ?? 1) + 1, updatedAt: Date.now() };
			if (action === "handle") next = { ...target, handledAt: Date.now(), stateVersion: (target.stateVersion ?? 1) + 1, updatedAt: Date.now() };
			if (action === "resume") next = { ...target, phase: "running", status: "pending", error: null, failureClass: null, retryCount: target.retryCount + 1, stateVersion: (target.stateVersion ?? 1) + 1, updatedAt: Date.now() };
			delegations = delegations.map((d) => d.delegationId === id ? next : d);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, delegation: next }));
			return;
		}
		res.writeHead(404); res.end();
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.waitForTimeout(80);
		assert.equal(await page.getByTestId("delegation-bar").count(), 0);

		const nowTs = Date.now();
		delegations = [
			makeItem({ delegationId: "del_redel", phase: "completed", status: "fired", deliveryStatus: "failed", lastDeliveryError: "投递失败", stateVersion: 3, title: "回执补投任务", updatedAt: nowTs }),
			makeItem({ delegationId: "del_fail", phase: "failed", status: "fired", failureClass: "network", error: "连接重置", advice: "检查网络后重试", stateVersion: 2, retryCount: 1, maxRetries: 3, title: "异常任务", updatedAt: nowTs - 1_000 }),
			makeItem({ delegationId: "del_active", phase: "waiting_user", status: "pending", waitingReason: "等待确认方案", waitingCardMessageId: "msg_wait_1", stateVersion: 4, title: "活跃任务", updatedAt: nowTs - 2_000 }),
		];
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("delegation-summary-text").waitFor();
		assert.match(await page.getByTestId("delegation-summary-text").innerText(), /1 项回执未送达/);

		await page.getByTestId("delegation-toggle").click();
		await page.getByTestId("delegation-panel").waitFor();

		// 1. 补投回执携带 expectedVersion=3，成功后自动从 visible 移入 ended
		const redelCard = page.locator('[data-delegation-id="del_redel"]');
		await redelCard.getByTestId("delegation-redeliver").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="delegation-bar"]')?.getAttribute("data-count") === "2");
		assert.deepEqual(postBodies.find((x) => x.path.endsWith("/redeliver"))?.body, { expectedVersion: 3 });

		// 2. 续跑遇 409：显示冲突提示并立刻刷新列表拿最新 stateVersion=3
		const failCard = page.locator('[data-delegation-id="del_fail"]');
		assert.match(await failCard.getByTestId("delegation-advice").innerText(), /检查网络后重试/);
		await failCard.getByTestId("delegation-resume").click();
		await failCard.getByTestId("delegation-action-error").waitFor();
		assert.match(await failCard.getByTestId("delegation-action-error").innerText(), /已为你刷新/);
		await page.waitForFunction(() => document.querySelector('[data-delegation-id="del_fail"]')?.textContent?.includes("已更新为最新错误"));

		// 3. 持久化标记已处理：携带最新 expectedVersion=3，移入近期已结束且后续 WS 刷新不回弹
		await failCard.getByTestId("delegation-handle").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="delegation-bar"]')?.getAttribute("data-count") === "1");
		assert.deepEqual(postBodies.find((x) => x.path.endsWith("/handle"))?.body, { handled: true, expectedVersion: 3 });
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.waitForTimeout(80);
		assert.equal(await page.getByTestId("delegation-bar").getAttribute("data-count"), "1", "持久化标记已处理后刷新不回弹");

		// 4. 取消 3s 复原与看现场跳转 + 390px 窄屏无溢出 + 切对话防串味
		const cancelBtn = page.getByTestId("delegation-cancel");
		await cancelBtn.click();
		assert.equal(await cancelBtn.innerText(), "确认取消");
		await page.waitForTimeout(3_150);
		assert.equal(await cancelBtn.innerText(), "取消");

		await page.getByTestId("delegation-jump").first().click();
		await page.waitForFunction(() => (window as any).__navCalls.length === 2);

		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);
		await page.evaluate("document.documentElement.classList.remove('dark'); document.documentElement.dataset.mode = 'light';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);

		holdMgr1 = true;
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.evaluate(() => (window as any).__setScope({ agentId: "agent_mgr", conversationId: "conv_mgr_2" }));
		await page.waitForFunction(() => document.querySelectorAll('[data-testid="delegation-bar"]').length === 0);
		while (releaseHold.length) releaseHold.shift()?.();
		await page.waitForTimeout(80);
		assert.equal(await page.getByTestId("delegation-bar").count(), 0);
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
