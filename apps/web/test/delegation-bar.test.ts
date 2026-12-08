/**
 * 跨助理委派状态条（DelegationBar）单测与浏览器交互回归：
 * - delegation-helpers.ts 纯逻辑（8 态/5 类失败文案、优先级排序、24h 异常/活跃筛选、忽略与复现、续跑/取消边界、汇总与相对时间）
 * - DelegationBarView SSR 契约（零打扰空态、单条/多条汇总、展开详情、二次确认、行内错误、近期已结束折叠、无 raw 英文状态泄漏）
 * - jumpToDelegationTarget、store.ts WS 事件与 Chat.tsx/styles.css 集成契约
 * - 真实无头 Chromium 交互验证（动态拉取、WS 刷新、3s 取消确认复原、409 续跑报错、忽略与状态变更复现、切对话丢弃旧响应、390px 深浅色无溢出）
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
		createdAt: over.createdAt ?? NOW - 300_000,
		startedAt: over.startedAt ?? NOW - 280_000,
		updatedAt: over.updatedAt ?? NOW - 120_000,
	};
}

afterEach(() => { memStorage.clear(); });

test("8 态状态与 5 类失败分类中文文案映射及 tone 语义", () => {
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
	assert.equal(helpers.phaseTone("unknown_future_phase"), "muted");

	assert.equal(helpers.failureClassLabel("rate_limit"), "限流");
	assert.equal(helpers.failureClassLabel("network"), "网络异常");
	assert.equal(helpers.failureClassLabel("auth"), "认证失败");
	assert.equal(helpers.failureClassLabel("context_overflow"), "上下文超长");
	assert.equal(helpers.failureClassLabel("tool_or_runtime"), "运行异常");
	assert.equal(helpers.failureClassLabel(null), "");
	assert.equal(helpers.failureClassLabel("unexpected"), "运行异常");
});

test("排序优先级严格按 waiting_user > stalled > failed > interrupted > running > queued > completed > cancelled，同级按 updatedAt 倒序", () => {
	const items = [
		makeItem({ delegationId: "d_cancel", phase: "cancelled", updatedAt: NOW }),
		makeItem({ delegationId: "d_done", phase: "completed", updatedAt: NOW }),
		makeItem({ delegationId: "d_queue", phase: "queued", updatedAt: NOW }),
		makeItem({ delegationId: "d_run_old", phase: "running", updatedAt: NOW - 5_000 }),
		makeItem({ delegationId: "d_run_new", phase: "running", updatedAt: NOW - 1_000 }),
		makeItem({ delegationId: "d_int", phase: "interrupted", updatedAt: NOW - 10_000 }),
		makeItem({ delegationId: "d_fail", phase: "failed", updatedAt: NOW - 20_000 }),
		makeItem({ delegationId: "d_stall", phase: "stalled", updatedAt: NOW - 30_000 }),
		makeItem({ delegationId: "d_wait", phase: "waiting_user", updatedAt: NOW - 40_000 }),
	];
	const sorted = helpers.sortDelegations(items);
	assert.deepEqual(
		sorted.map((x) => x.delegationId),
		["d_wait", "d_stall", "d_fail", "d_int", "d_run_new", "d_run_old", "d_queue", "d_done", "d_cancel"],
	);
});

test("partitionDelegations：活跃常驻、24h 异常终态展示与本地忽略、正常终态收进 ended、严格按对话隔离", () => {
	const oldActive = makeItem({ delegationId: "a_old", phase: "stalled", updatedAt: NOW - 48 * HOUR, createdAt: NOW - 49 * HOUR });
	const recentFailed = makeItem({ delegationId: "f_recent", phase: "failed", failureClass: "rate_limit", updatedAt: NOW - 2 * HOUR });
	const expiredFailed = makeItem({ delegationId: "f_old", phase: "failed", updatedAt: NOW - 24 * HOUR - 1, createdAt: NOW - 25 * HOUR });
	const recentInterrupted = makeItem({ delegationId: "i_recent", phase: "interrupted", updatedAt: NOW - 23 * HOUR });
	const recentDone = makeItem({ delegationId: "c_recent", phase: "completed", updatedAt: NOW - HOUR });
	const oldDone = makeItem({ delegationId: "c_old", phase: "completed", updatedAt: NOW - 25 * HOUR });
	const otherConv = makeItem({ delegationId: "other_conv", phase: "waiting_user", callerConversationId: "conv_other" });
	const otherAgent = makeItem({ delegationId: "other_agent", phase: "running", callerAgentId: "agent_other" });

	const all = [oldActive, recentFailed, expiredFailed, recentInterrupted, recentDone, oldDone, otherConv, otherAgent];
	const res1 = helpers.partitionDelegations(all, { agentId: "agent_mgr", conversationId: "conv_mgr_1", now: NOW });
	assert.deepEqual(res1.visible.map((x) => x.delegationId), ["a_old", "f_recent", "i_recent"]);
	assert.deepEqual(res1.ended.map((x) => x.delegationId), ["c_recent"]);

	// 忽略异常：同 phase:updatedAt 隐藏；状态或时间更新后自动恢复展示
	const dismissed = { f_recent: helpers.delegationDismissKey(recentFailed) };
	const res2 = helpers.partitionDelegations(all, { agentId: "agent_mgr", conversationId: "conv_mgr_1", now: NOW, dismissed });
	assert.deepEqual(res2.visible.map((x) => x.delegationId), ["a_old", "i_recent"]);

	const updatedFailed = { ...recentFailed, updatedAt: recentFailed.updatedAt + 1000 };
	const res3 = helpers.partitionDelegations([updatedFailed], { agentId: "agent_mgr", conversationId: "conv_mgr_1", now: NOW, dismissed });
	assert.deepEqual(res3.visible.map((x) => x.delegationId), ["f_recent"]);
});

test("续跑 / 取消 / 忽略权限边界、文案格式化、相对时间与就地合并", () => {
	assert.equal(helpers.canResumeDelegation({ phase: "failed", retryCount: 0, maxRetries: 3 }), true);
	assert.equal(helpers.canResumeDelegation({ phase: "interrupted", retryCount: 2, maxRetries: 3 }), true);
	assert.equal(helpers.canResumeDelegation({ phase: "failed", retryCount: 3, maxRetries: 3 }), false);
	assert.equal(helpers.canResumeDelegation({ phase: "interrupted", retryCount: 0, maxRetries: 0 }), false);
	assert.equal(helpers.canResumeDelegation({ phase: "stalled", retryCount: 0, maxRetries: 3 }), false);
	assert.equal(helpers.canResumeDelegation({ phase: "running", retryCount: 0, maxRetries: 3 }), false);
	assert.equal(helpers.canResumeDelegation({ phase: "completed", retryCount: 0, maxRetries: 3 }), false);

	for (const p of ["queued", "running", "waiting_user", "stalled"] as const) {
		assert.equal(helpers.canCancelDelegation({ phase: p }), true);
		assert.equal(helpers.canDismissDelegation({ phase: p }), false);
	}
	for (const p of ["completed", "failed", "interrupted", "cancelled"] as const) {
		assert.equal(helpers.canCancelDelegation({ phase: p }), false);
		assert.equal(helpers.canDismissDelegation({ phase: p }), p === "failed" || p === "interrupted");
	}

	const waitLine = helpers.formatSingleDelegationLine(
		makeItem({ phase: "waiting_user", waitingReason: "等待确认方案", title: "前端状态条" }),
	);
	assert.equal(waitLine, "委派给 Pi 开发助理 · 等你确认：等待确认方案");

	const failLine = helpers.formatSingleDelegationLine(
		makeItem({ phase: "failed", failureClass: "rate_limit", title: null, targetAgentName: null, targetAgentId: "a_x" }),
		[{ id: "a_x", name: "Pi 测试助理" }],
	);
	assert.equal(failLine, "委派给 Pi 测试助理 · 失败（限流）");
	assert.equal(helpers.targetDisplayName({ targetAgentId: "missing", targetAgentName: null }), "其他助理");

	const summary = helpers.formatDelegationSummary([
		makeItem({ delegationId: "1", phase: "waiting_user" }),
		makeItem({ delegationId: "2", phase: "running" }),
	]);
	assert.equal(summary, "2 项跨助理委派 · 1 项等你确认 · 1 项进行中");
	assert.equal(helpers.formatDelegationSummary([]), "");

	assert.equal(helpers.formatDelegationRelativeTime(NOW - 30_000, NOW), "刚刚");
	assert.equal(helpers.formatDelegationRelativeTime(NOW - 5 * 60_000, NOW), "5 分钟前");
	assert.equal(helpers.formatDelegationRelativeTime(NOW - 3 * HOUR, NOW), "3 小时前");
	assert.equal(helpers.formatDelegationRelativeTime(NOW - 30 * HOUR, NOW), "昨天");
	assert.equal(helpers.formatDelegationRelativeTime(null, NOW), "");

	const merged = helpers.mergeUpdatedDelegation([makeItem({ delegationId: "a", phase: "running" })], makeItem({ delegationId: "a", phase: "completed" }));
	assert.equal(merged.length, 1);
	assert.equal(merged[0].phase, "completed");
	const inserted = helpers.mergeUpdatedDelegation(merged, makeItem({ delegationId: "b", phase: "queued" }));
	assert.deepEqual(inserted.map((x) => x.delegationId), ["b", "a"]);
});

test("DelegationBarView SSR：空态零渲染、单条/多条汇总、展开详情、二次确认、错误提示与无 raw 枚举文本", () => {
	const noop = () => {};
	const baseProps = {
		agents: [{ id: "agent_dev", name: "Pi 开发助理" }],
		now: NOW, expanded: false, busyIds: {}, confirmCancelId: null, actionErrors: {},
		onToggleExpand: noop, onJump: noop, onResume: noop, onCancelClick: noop, onDismiss: noop,
	};
	// 仅正常终态时不占位
	const hiddenHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps, visible: [], ended: [makeItem({ phase: "completed" })],
	}));
	assert.equal(hiddenHtml, "");

	// 单条 waiting_user 收起态：无续跑、有取消（确认态）、无忽略
	const waitingItem = makeItem({ phase: "waiting_user", waitingReason: "等待确认方案", title: "前端委派栏" });
	const waitHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps, visible: [waitingItem], ended: [], confirmCancelId: waitingItem.delegationId,
	}));
	assert.match(waitHtml, /委派给 Pi 开发助理 · 等你确认：等待确认方案/);
	assert.match(waitHtml, /data-testid="delegation-jump"/);
	assert.match(waitHtml, /data-testid="delegation-cancel"/);
	assert.match(waitHtml, /确认取消/);
	assert.match(waitHtml, /data-confirming="true"/);
	assert.doesNotMatch(waitHtml, /data-testid="delegation-resume"/);
	assert.doesNotMatch(waitHtml, /data-testid="delegation-dismiss"/);
	assert.doesNotMatch(waitHtml, />waiting_user</);

	// 单条 failed 展开态 + 近期已结束默认折叠
	const failedItem = makeItem({
		delegationId: "del_fail", phase: "failed", failureClass: "rate_limit",
		error: "429 请求过于频繁", retryCount: 1, maxRetries: 3, summary: "已完成前半段分析", title: "生成周报",
	});
	const endedItem = makeItem({ delegationId: "del_done", phase: "completed", title: "已归档任务" });
	const failExpandedHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps, visible: [failedItem], ended: [endedItem], expanded: true,
		actionErrors: { del_fail: "续跑失败，请稍后重试" },
	}));
	assert.match(failExpandedHtml, /委派给 Pi 开发助理 · 失败（限流）：生成周报/);
	assert.match(failExpandedHtml, /data-testid="delegation-resume"/);
	assert.match(failExpandedHtml, /data-testid="delegation-dismiss"/);
	assert.match(failExpandedHtml, /data-testid="delegation-panel"/);
	assert.match(failExpandedHtml, /续跑进度：1\/3/);
	assert.match(failExpandedHtml, /异常原因：.*限流 — 429 请求过于频繁/);
	assert.match(failExpandedHtml, /完成标准：.*单测全部通过/);
	assert.match(failExpandedHtml, /已完成前半段分析/);
	assert.match(failExpandedHtml, /续跑失败，请稍后重试/);
	assert.match(failExpandedHtml, /data-testid="delegation-ended-fold"/);
	assert.doesNotMatch(failExpandedHtml, /<details[^>]*open[\s>]/);
	assert.match(failExpandedHtml, /近期已结束（1）/);
	assert.doesNotMatch(failExpandedHtml, /rate_limit/);

	// 多条模式汇总 + 展开卡片列表
	const multiHtml = renderToStaticMarkup(React.createElement(barMod.DelegationBarView, {
		...baseProps,
		visible: [waitingItem, makeItem({ delegationId: "del_2", phase: "running", title: "编写单测" })],
		ended: [], expanded: true,
	}));
	assert.match(multiHtml, /2 项跨助理委派 · 1 项等你确认 · 1 项进行中/);
	assert.equal((multiHtml.match(/data-testid="delegation-card"/g) ?? []).length, 2);
});

test("jumpToDelegationTarget、store 事件与 Chat/styles.css 契约", async () => {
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

	await barMod.jumpToDelegationTarget({ targetAgentId: "agent_dev", targetConversationId: "conv_dev_target" }, fakeStore);
	assert.deepEqual(calls, ["select:agent_dev", "switch:agent_dev:conv_dev_target"]);

	calls.length = 0;
	await barMod.jumpToDelegationTarget({ targetAgentId: "agent_dev", targetConversationId: "conv_dev_target" }, fakeStore);
	assert.deepEqual(calls, ["select:agent_dev"], "目标对话已激活时不重复切换");

	calls.length = 0;
	await barMod.jumpToDelegationTarget({ targetAgentId: "agent_dev", targetConversationId: "conv_other" }, fakeStore, () => false);
	assert.deepEqual(calls, ["select:agent_dev"], "过期跳转请求不得在切走后切换对话");

	const prevVer = useStore.getState().delegationsVersion;
	useStore.getState().handle({ type: "agent_receipt.updated", phase: "running" });
	assert.equal(useStore.getState().delegationsVersion, prevVer + 1);

	const chatSrc = readFileSync(new URL("../src/components/Chat.tsx", import.meta.url), "utf8");
	const hostIdx = chatSrc.indexOf("<HostControlBar />");
	const barIdx = chatSrc.indexOf("<DelegationBar ");
	const scrollIdx = chatSrc.indexOf('className="pa-scroll"');
	assert.ok(hostIdx > 0 && barIdx > hostIdx && scrollIdx > barIdx, "Chat.tsx 必须将 DelegationBar 挂在 HostControlBar 之后、.pa-scroll 之前");

	const stylesSrc = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
	assert.match(stylesSrc, /\.pa-delegation-bar/);
	assert.match(stylesSrc, /\.pa-delegation-confirm/);
	assert.match(stylesSrc, /prefers-reduced-motion:\s*reduce/);

	const storeLines = readFileSync(new URL("../src/store.ts", import.meta.url), "utf8").split("\n").length;
	const barLines = readFileSync(new URL("../src/components/DelegationBar.tsx", import.meta.url), "utf8").split("\n").length;
	assert.ok(storeLines <= 600, `store.ts ${storeLines} 行超过 600 行限制`);
	assert.ok(barLines <= 350, `DelegationBar.tsx ${barLines} 行超过 350 行限制`);
});

test("真实无头浏览器交互：WS 刷新、3s 取消二次确认复原、409 续跑错误、忽略复现、切对话丢弃旧响应与 390px 深浅色无溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) {
		t.skip("未检测到本地 Chrome 可执行文件");
		return;
	}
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
			window.__emitReceipt = () => useStore.getState().handle({ type: "agent_receipt.updated" });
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
	let resumeStatus = 409;
	const releaseHold: Array<() => void> = [];
	const reqLog: string[] = [];

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		reqLog.push(`${req.method} ${url.pathname}${url.search}`);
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
		if (url.pathname === "/api/delegations/del_active/cancel" && req.method === "POST") {
			delegations = delegations.map((d) => d.delegationId === "del_active" ? { ...d, phase: "cancelled", status: "cancelled", updatedAt: Date.now() } : d);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, delegation: delegations.find((d) => d.delegationId === "del_active") }));
			return;
		}
		if (url.pathname === "/api/delegations/del_fail/resume" && req.method === "POST") {
			if (resumeStatus === 409) {
				res.writeHead(409, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "续跑次数已达上限（3 次），请纠正问题后重新派单" }));
				return;
			}
			delegations = delegations.map((d) => d.delegationId === "del_fail" ? { ...d, phase: "running", status: "pending", failureClass: null, error: null, retryCount: 2, updatedAt: Date.now() } : d);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, delegation: delegations.find((d) => d.delegationId === "del_fail") }));
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true });

	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));
		await page.addInitScript(() => { (window as any).confirm = () => { throw new Error("禁止调用 window.confirm"); }; });
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.waitForTimeout(80);
		assert.equal(await page.getByTestId("delegation-bar").count(), 0, "无委派时完全不渲染");

		// 1. 推送两条委派并检查多条汇总与展开
		const nowTs = Date.now();
		delegations = [
			makeItem({ delegationId: "del_active", phase: "running", title: "开发前端状态条", updatedAt: nowTs }),
			makeItem({ delegationId: "del_fail", phase: "failed", failureClass: "network", error: "连接重置", retryCount: 1, maxRetries: 3, title: "拉取远端状态", updatedAt: nowTs - 10_000 }),
		];
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("delegation-summary-text").waitFor();
		assert.match(await page.getByTestId("delegation-summary-text").innerText(), /2 项跨助理委派 · 1 项失败 · 1 项进行中/);

		await page.getByTestId("delegation-toggle").click();
		await page.getByTestId("delegation-panel").waitFor();

		// 2. 续跑 409 温和行内错误提示 -> 改为 200 后续跑成功
		const failCard = page.locator('[data-delegation-id="del_fail"]');
		await failCard.getByTestId("delegation-resume").click();
		await failCard.getByTestId("delegation-action-error").waitFor();
		assert.match(await failCard.getByTestId("delegation-action-error").innerText(), /续跑次数已达上限/);

		// 3. 取消 3s 自动复原 -> 再点二次确认取消
		const activeCard = page.locator('[data-delegation-id="del_active"]');
		const cancelBtn = activeCard.getByTestId("delegation-cancel");
		await cancelBtn.click();
		assert.equal(await cancelBtn.innerText(), "确认取消");
		await page.waitForTimeout(3_150);
		assert.equal(await cancelBtn.innerText(), "取消", "超过 3 秒应自动复原");
		await cancelBtn.click();
		assert.equal(await cancelBtn.innerText(), "确认取消");
		await cancelBtn.click();
		await page.waitForFunction(() => document.querySelector('[data-testid="delegation-bar"]')?.getAttribute("data-count") === "1");
		const endedFold = page.getByTestId("delegation-ended-fold");
		await endedFold.waitFor();
		assert.equal(await endedFold.getAttribute("open"), null, "近期已结束折叠区默认收起");
		assert.match(await endedFold.innerText(), /近期已结束（1）/);

		// 4. 点忽略隐藏异常 -> 状态更新后重新出现 -> 续跑成功变进行中
		await page.getByTestId("delegation-dismiss").click();
		assert.equal(await page.getByTestId("delegation-bar").count(), 0);
		delegations = delegations.map((d) => d.delegationId === "del_fail" ? { ...d, updatedAt: Date.now() + 5_000 } : d);
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("delegation-single-text").waitFor();

		resumeStatus = 200;
		await page.getByTestId("delegation-resume").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="delegation-single-text"]')?.textContent?.includes("进行中"));

		// 5. 看现场跳转到目标助理与对话
		await page.getByTestId("delegation-jump").first().click();
		await page.waitForFunction(() => (window as any).__navCalls.length === 2);
		assert.deepEqual(await page.evaluate(() => (window as any).__navCalls), [
			{ kind: "select", id: "agent_dev" },
			{ kind: "switch", id: "agent_dev", cid: "conv_dev_1" },
		]);

		// 6. 390px 暗色与浅色窄屏无溢出 + 切对话丢弃迟到响应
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
		assert.equal(await page.getByTestId("delegation-bar").count(), 0, "切对话后迟到的旧响应不得再渲染");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
