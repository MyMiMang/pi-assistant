/**
 * 目标侧来单状态条（IncomingDelegationBar）、显式继续发送与非阻塞补关联单测 + 无头浏览器交互回归：
 * - partitionIncomingDelegations 与 findAttachableDelegation 全部正反例（唯一命中、多异常拒绝、活跃委派拒绝、中间插话拒绝、停止指令拒绝、超 24h 拒绝、锚点缺窗保守校验）
 * - agentSendBody 带 continueDelegationId/expectedVersion 契约
 * - IncomingDelegationBarView / ContinueDelegationBar SSR 契约
 * - 无头 Chromium 交互验证（激活继续发送与 409 不恢复陈旧武装并刷新、未激活普通发送弹出补关联确认条、确认条 409 刷新与 200 关联成功、再发新消息自动收起、标记已处理、390px 零溢出）
 */
import assert from "node:assert/strict";
import { once } from "node:events";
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
const incomingMod = await import("../src/components/IncomingDelegationBar.tsx");
const replies = await import("../src/replies.ts");
const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");

type DelegationItem = import("../src/components/delegation-helpers.ts").DelegationItem;
type Message = import("../src/types.ts").Message;
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function makeIncoming(over: Partial<DelegationItem> = {}): DelegationItem {
	return {
		delegationId: over.delegationId ?? "inc_1",
		phase: over.phase ?? "failed",
		status: over.status ?? "fired",
		outcome: over.outcome ?? "error",
		callerAgentId: over.callerAgentId ?? "agent_mgr",
		callerAgentName: "callerAgentName" in over ? over.callerAgentName! : "总管",
		callerAvatar: over.callerAvatar ?? "🧭",
		callerConversationId: over.callerConversationId ?? "conv_mgr_1",
		targetAgentId: over.targetAgentId ?? "agent_dev",
		targetAgentName: over.targetAgentName ?? "Pi 开发助理",
		targetAvatar: over.targetAvatar ?? "🛠️",
		targetConversationId: over.targetConversationId ?? "conv_dev_1",
		title: over.title === undefined ? "修复登录态缓存" : over.title,
		doneCriteria: over.doneCriteria ?? null,
		correlationId: over.correlationId ?? null,
		failureClass: over.failureClass ?? "network",
		retryCount: over.retryCount ?? 0,
		maxRetries: over.maxRetries ?? 3,
		waitingReason: over.waitingReason ?? null,
		lastActivityAt: over.lastActivityAt ?? NOW - 60_000,
		stalledNotifiedAt: over.stalledNotifiedAt ?? null,
		summary: over.summary ?? null,
		error: over.error === undefined ? "网络超时" : over.error,
		deliveryStatus: over.deliveryStatus ?? "delivered",
		executionGen: over.executionGen ?? 1,
		stateVersion: over.stateVersion ?? 2,
		advice: over.advice === undefined ? "检查网络后重试" : over.advice,
		waitingKind: over.waitingKind ?? null,
		waitingRefId: over.waitingRefId ?? null,
		waitingCardMessageId: over.waitingCardMessageId ?? null,
		handledAt: over.handledAt ?? null,
		supersededBy: over.supersededBy ?? null,
		sourceMessageId: over.sourceMessageId ?? "m_src",
		terminalMessageId: over.terminalMessageId === undefined ? "m_term" : over.terminalMessageId,
		createdAt: over.createdAt ?? NOW - 120_000,
		startedAt: over.startedAt ?? NOW - 110_000,
		updatedAt: over.updatedAt ?? NOW - 60_000,
	};
}

function makeMsg(over: Partial<Message> = {}): Message {
	return {
		id: over.id ?? "m_user_1",
		agent_id: over.agent_id ?? "agent_dev",
		conversation_id: over.conversation_id ?? "conv_dev_1",
		task_id: over.task_id ?? null,
		subagent_id: over.subagent_id ?? null,
		room_id: over.room_id ?? null,
		role: over.role ?? "user",
		content: over.content ?? "继续把登录态修完",
		meta: over.meta ?? { from: "web" },
		status: over.status ?? "done",
		created_at: over.created_at ?? NOW - 10_000,
		updated_at: over.updated_at ?? NOW - 10_000,
	};
}

afterEach(() => { memStorage.clear(); });

test("partitionIncomingDelegations 按目标作用域过滤活跃与 24h 未处理未替代异常", () => {
	const list = [
		makeIncoming({ delegationId: "act_wait", phase: "waiting_user", status: "pending", updatedAt: NOW - 48 * HOUR }),
		makeIncoming({ delegationId: "abn_ok", phase: "interrupted", status: "fired", updatedAt: NOW - 2 * HOUR }),
		makeIncoming({ delegationId: "abn_handled", phase: "failed", status: "fired", handledAt: NOW - 1000, updatedAt: NOW - HOUR }),
		makeIncoming({ delegationId: "abn_sup", phase: "failed", status: "fired", supersededBy: "act_wait", updatedAt: NOW - HOUR }),
		makeIncoming({ delegationId: "abn_old", phase: "failed", status: "fired", updatedAt: NOW - 24 * HOUR - 1 }),
		makeIncoming({ delegationId: "done", phase: "completed", status: "fired", updatedAt: NOW - HOUR }),
		makeIncoming({ delegationId: "other_conv", phase: "running", status: "pending", targetConversationId: "conv_other" }),
		makeIncoming({ delegationId: "other_agent", phase: "running", status: "pending", targetAgentId: "agent_other" }),
	];
	const res = helpers.partitionIncomingDelegations(list, { agentId: "agent_dev", conversationId: "conv_dev_1", now: NOW });
	assert.deepEqual(res.active.map((x) => x.delegationId), ["act_wait"]);
	assert.deepEqual(res.abnormal.map((x) => x.delegationId), ["abn_ok"]);
});

test("findAttachableDelegation 全部正反例：严格不乱猜", () => {
	const fail1 = makeIncoming({ delegationId: "inc_1", sourceMessageId: "m_src", terminalMessageId: "m_term", updatedAt: NOW - 60_000 });
	const srcMsg = makeMsg({ id: "m_src", meta: { delegated: true, delegationId: "inc_1" }, created_at: NOW - 120_000 });
	const termMsg = makeMsg({ id: "m_term", role: "assistant", content: "执行中断", created_at: NOW - 60_000 });
	const sent = makeMsg({ id: "m_new", content: "好的，换个方案继续修完", created_at: NOW - 5_000 });

	// 1. 正例：唯一异常、锚点在窗口内、中间无其他用户消息（允许中间有 assistant/system）
	const hit = helpers.findAttachableDelegation({
		incoming: [fail1],
		messages: [srcMsg, termMsg, makeMsg({ id: "m_sys", role: "system", content: "提示", created_at: NOW - 20_000 }), sent],
		sentMessage: sent,
		now: NOW,
	});
	assert.equal(hit?.delegationId, "inc_1");

	// 2. 反例：多条异常来单拒绝
	const fail2 = makeIncoming({ delegationId: "inc_2", updatedAt: NOW - 50_000 });
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1, fail2], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);

	// 3. 反例：存在活跃委派拒绝
	const act = makeIncoming({ delegationId: "inc_act", phase: "running", status: "pending" });
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1, act], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);

	// 4. 反例：锚点与 sentMessage 之间有其他用户插话拒绝
	const midUser = makeMsg({ id: "m_mid", content: "先别急，问你个问题", created_at: NOW - 30_000 });
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [srcMsg, termMsg, midUser, sent], sentMessage: sent, now: NOW }), null);

	// 5. 反例：停止指令拒绝；正常含“停止”一词的长任务允许
	for (const stopTxt of ["停", "停止！", "先停下吧", "stop", "/stop", "cancel", "别做了"]) {
		assert.equal(helpers.findAttachableDelegation({
			incoming: [fail1], messages: [srcMsg, termMsg, makeMsg({ id: "m_stop", content: stopTxt, created_at: NOW - 5_000 })],
			sentMessage: makeMsg({ id: "m_stop", content: stopTxt, created_at: NOW - 5_000 }), now: NOW,
		}), null, `停止指令「${stopTxt}」必须拒绝`);
	}
	const normalWithStop = makeMsg({ id: "m_norm_stop", content: "请停止旧的测试进程后继续跑完整回归", created_at: NOW - 5_000 });
	assert.equal(helpers.findAttachableDelegation({
		incoming: [fail1], messages: [srcMsg, termMsg, normalWithStop], sentMessage: normalWithStop, now: NOW,
	})?.delegationId, "inc_1");

	// 6. 反例：超 24h、达续跑上限、已处理、已替代、meta.delegated / meta.delegationId / recalled / failed / optimistic 均拒绝
	assert.equal(helpers.findAttachableDelegation({ incoming: [{ ...fail1, updatedAt: NOW - 24 * HOUR - 1 }], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [{ ...fail1, retryCount: 3, maxRetries: 3 }], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [{ ...fail1, handledAt: NOW - 1000 }], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [{ ...fail1, supersededBy: "inc_next" }], messages: [srcMsg, termMsg, sent], sentMessage: sent, now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [srcMsg, termMsg], sentMessage: makeMsg({ id: "m_d", meta: { delegated: true } }), now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [srcMsg, termMsg], sentMessage: makeMsg({ id: "m_id", meta: { delegationId: "inc_1" } }), now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [srcMsg, termMsg], sentMessage: makeMsg({ id: "m_r", meta: { recalled: true } }), now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [srcMsg, termMsg], sentMessage: makeMsg({ id: "m_f", meta: { delivery: "failed" } }), now: NOW }), null);

	// 7. 锚点不在当前分页窗口：sent.created_at >= updatedAt 且之后无其他用户消息命中，早于 updatedAt 或有其他用户消息拒绝
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [sent], sentMessage: sent, now: NOW })?.delegationId, "inc_1");
	const tooEarly = makeMsg({ id: "m_early", created_at: fail1.updatedAt - 1 });
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [tooEarly], sentMessage: tooEarly, now: NOW }), null);
	assert.equal(helpers.findAttachableDelegation({ incoming: [fail1], messages: [midUser, sent], sentMessage: sent, now: NOW }), null);
});

test("agentSendBody 兼容旧 5 参数并支持 continueDelegationId / expectedVersion", () => {
	const plain = replies.agentSendBody("你好", ["f1"], "c1", "r1", "cli1");
	assert.deepEqual(plain, { text: "你好", attachments: ["f1"], conversationId: "c1", replyToId: "r1", clientId: "cli1" });
	assert.equal("continueDelegationId" in plain, false);

	const cont = replies.agentSendBody("继续", [], "c1", null, "cli2", { continueDelegationId: "del_9", expectedVersion: 4 });
	assert.deepEqual(cont, { text: "继续", attachments: [], conversationId: "c1", clientId: "cli2", continueDelegationId: "del_9", expectedVersion: 4 });

	const contNoVer = replies.agentSendBody("继续", [], "c1", null, null, { continueDelegationId: "del_9" });
	assert.deepEqual(contNoVer, { text: "继续", attachments: [], conversationId: "c1", continueDelegationId: "del_9" });
});

test("IncomingDelegationBarView 与 ContinueDelegationBar SSR 契约", () => {
	const noop = () => {};
	const baseProps = {
		agents: [{ id: "agent_mgr", name: "总管" }],
		now: NOW, expanded: false, continueId: null, busyIds: {}, actionErrors: {},
		attachPrompt: null, attaching: false, attachError: null,
		onToggleExpand: noop, onJumpCaller: noop, onLocateCard: noop, onContinue: noop, onHandle: noop,
		onConfirmAttach: noop, onDismissAttach: noop, onDismissAttachError: noop,
	};
	assert.equal(renderToStaticMarkup(React.createElement(incomingMod.IncomingDelegationBarView, { ...baseProps, active: [], abnormal: [] })), "");

	const waitActive = makeIncoming({ delegationId: "act_1", phase: "waiting_user", status: "pending", waitingReason: "等待审批", waitingCardMessageId: "card_7" });
	const failAbn = makeIncoming({ delegationId: "abn_1", phase: "failed", status: "fired", advice: "重试网络", title: "修复上传" });
	const html = renderToStaticMarkup(React.createElement(incomingMod.IncomingDelegationBarView, {
		...baseProps, active: [waitActive], abnormal: [failAbn],
		attachPrompt: { delegation: failAbn, messageId: "m_u1" },
	}));
	assert.match(html, /来自 总管 的委派 · 等你确认：等待审批/);
	assert.match(html, /data-testid="incoming-delegation-locate-card"/);
	assert.match(html, /data-testid="incoming-delegation-jump-caller"/);
	assert.match(html, /data-testid="incoming-delegation-continue"/);
	assert.match(html, /data-testid="incoming-delegation-handle"/);
	assert.match(html, /处理建议：.*重试网络/);
	assert.match(html, /刚才发出的消息看起来是在继续「.*修复上传.*」，要关联到这条委派并同步给 总管 吗？/);
	assert.match(html, /data-testid="attach-delegation-confirm"/);
	assert.match(html, /data-testid="attach-delegation-dismiss"/);

	const contBar = renderToStaticMarkup(React.createElement(incomingMod.ContinueDelegationBar, {
		item: failAbn, agents: [{ id: "agent_mgr", name: "总管" }], onCancel: noop,
	}));
	assert.match(contBar, /将作为继续「.*修复上传.*」（来自 总管）发送/);
	assert.match(contBar, /data-testid="continue-delegation-cancel"/);
});

test("目标侧无头浏览器交互：显式继续发送（含 409 不恢复陈旧武装并刷新）、补关联确认条与 390px 零溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) { t.skip("未检测到本地 Chrome 可执行文件"); return; }

	const { jsCode, cssCode } = await buildFrontendTestBundle(
		`
			import * as React from "react";
			import { createRoot } from "react-dom/client";
			import { ApiError, api } from "./api.ts";
			import { ContinueDelegationBar, IncomingDelegationBar } from "./components/IncomingDelegationBar.tsx";
			import { formatDelegationActionError, useChatDelegationLink } from "./components/DelegationBar.tsx";
			import { useQueuedComposerSend } from "./composer.ts";
			import { setComposerDraft, useComposerDrafts } from "./composerDrafts.ts";
			import { agentSendBody, optimisticMessage } from "./replies.ts";
			import { useStore } from "./store.ts";

			const navCalls = [];
			const jumpCalls = [];
			useStore.setState({
				agents: [
					{ id: "agent_mgr", name: "总管", conversation_id: "conv_mgr_old", status: "idle" },
					{ id: "agent_dev", name: "Pi 开发助理", conversation_id: "conv_dev_1", status: "idle" },
				],
				convs: {
					agent_mgr: { current: "conv_mgr_old", items: [] },
					agent_dev: { current: "conv_dev_1", items: [] },
				},
				messages: {
					agent_dev: [
						{ id: "m_src", agent_id: "agent_dev", conversation_id: "conv_dev_1", task_id: null, role: "user", content: "派单", meta: { delegated: true, delegationId: "inc_1" }, status: "done", created_at: Date.now() - 120000, updated_at: Date.now() - 120000 },
						{ id: "m_term", agent_id: "agent_dev", conversation_id: "conv_dev_1", task_id: null, role: "assistant", content: "失败了", meta: {}, status: "done", created_at: Date.now() - 60000, updated_at: Date.now() - 60000 },
					],
				},
				msgState: { agent_dev: { loading: false, error: null, loaded: true, conv: "conv_dev_1", hasMore: false, window: null } },
				selectAgent: async (id) => { navCalls.push({ kind: "select", id }); },
				switchConversation: async (id, cid) => { navCalls.push({ kind: "switch", id, cid }); },
			});
			window.__navCalls = navCalls;
			window.__jumpCalls = jumpCalls;
			window.__emitReceipt = (d) => useStore.getState().handle({ type: "agent_receipt.updated", ...(d ? { delegation: d } : {}) });
			window.__getMsgIds = () => (useStore.getState().messages.agent_dev ?? []).map((m) => m.id);

			function Harness() {
				const [convId, setConvId] = React.useState("conv_dev_1");
				const [sendErr, setSendErr] = React.useState("");
				const taRef = React.useRef(null);
				const agents = useStore((s) => s.agents);
				const draftKey = "a:agent_dev:" + convId;
				const text = useComposerDrafts((s) => s.drafts[draftKey] ?? "");
				const link = useChatDelegationLink(draftKey, () => taRef.current?.focus());
				window.__setConv = setConvId;

				const send = useQueuedComposerSend({
					draftKey, replyKey: draftKey, files: [], uploading: 0, setFiles: () => {}, clearFiles: () => {},
					extra: link.continueTarget, onClearExtra: link.clearContinue, onError: setSendErr,
					onSubmit: ({ text: curText, extra: curContinue, clientId }) => {
						const st = useStore.getState();
						const body = agentSendBody(curText, [], convId, null, clientId, curContinue ? { continueDelegationId: curContinue.delegationId, expectedVersion: curContinue.stateVersion } : null);
						link.clearOrdinary();
						st.addOptimisticAgentMessage("agent_dev", convId, optimisticMessage(clientId, curText, [], null, { agentId: "agent_dev", convId }));
						return {
							post: async () => {
								try {
									const res = await api("/api/agents/agent_dev/messages", { method: "POST", json: body });
									useStore.getState().reconcileAgentMessage("agent_dev", clientId, res);
									if (!curContinue && res?.id) link.noteOrdinarySent(res);
									else if (res?.delegation) useStore.getState().handle({ type: "agent_receipt.updated", delegation: res.delegation });
								} catch (e) {
									if (curContinue && e instanceof ApiError && e.status === 409) {
										link.refreshOnConflict();
										throw new ApiError(409, formatDelegationActionError(e, "委派状态已更新，未能续跑，已为你刷新").message, e.data);
									}
									throw e;
								}
							},
							rollbackOptimistic: () => useStore.getState().removeOptimisticAgentMessage("agent_dev", clientId),
						};
					},
				});

				return React.createElement("div", { className: "flex flex-col" },
					React.createElement(IncomingDelegationBar, {
						agentId: "agent_dev", conversationId: convId,
						continueId: link.continueTarget?.delegationId ?? null,
						ordinarySent: link.ordinarySent,
						onJumpMessage: (mid) => jumpCalls.push(mid),
						onSelectContinue: link.selectContinue,
						onInvalidContinue: link.clearContinue,
						onClearOrdinarySent: link.clearOrdinary,
					}),
					React.createElement("div", { className: "pa-composer" },
						link.continueTarget && React.createElement(ContinueDelegationBar, { item: link.continueTarget, agents, onCancel: link.clearContinue }),
						sendErr && React.createElement("div", { "data-testid": "send-error" }, sendErr),
						React.createElement("textarea", { ref: taRef, "data-testid": "composer-input", value: text, onChange: (e) => setComposerDraft(draftKey, e.target.value) }),
						React.createElement("button", { type: "button", "data-testid": "composer-send", onClick: send }, "发送"),
					),
				);
			}
			createRoot(document.getElementById("app")).render(React.createElement(Harness));
		`,
		["components/IncomingDelegationBar.tsx", "components/DelegationBar.tsx", "components/delegation-helpers.ts", "composer.ts", "replies.ts"],
	);

	let incoming: DelegationItem[] = [];
	let msgSeq = 0;
	let continueConflictOnce = true;
	let attachConflictOnce = true;
	const sentBodies: any[] = [];
	const attachBodies: any[] = [];

	const readJson = (req: import("node:http").IncomingMessage) => new Promise<any>((resolve) => {
		let s = ""; req.on("data", (c) => { s += c; });
		req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
	});

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><style>${cssCode}</style></head><body><div id="app"></div><script type="module">${jsCode}</script></body></html>`);
			return;
		}
		if (url.pathname === "/api/agents/agent_dev/delegations") {
			const cid = url.searchParams.get("conversationId");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ delegations: cid === "conv_dev_1" ? incoming : [] }));
			return;
		}
		if (url.pathname === "/api/agents/agent_dev/messages" && req.method === "POST") {
			const body = await readJson(req);
			sentBodies.push(body);
			if (body.continueDelegationId && continueConflictOnce) {
				continueConflictOnce = false;
				incoming = incoming.map((d) => d.delegationId === body.continueDelegationId ? { ...d, stateVersion: (d.stateVersion ?? 2) + 1, error: "服务端版本已变更" } : d);
				res.writeHead(409, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "委派状态已更新，请刷新后再试" }));
				return;
			}
			const id = `m_sent_${++msgSeq}`;
			const nowTs = Date.now();
			const msg: Message = makeMsg({ id, content: body.text, clientId: body.clientId, meta: body.continueDelegationId ? { from: "web", delegated: true, delegationId: body.continueDelegationId } : { from: "web" }, created_at: nowTs, updated_at: nowTs });
			if (body.continueDelegationId) {
				incoming = incoming.map((d) => d.delegationId === body.continueDelegationId ? { ...d, phase: "running", status: "pending", stateVersion: (d.stateVersion ?? 2) + 1, sourceMessageId: id, updatedAt: nowTs } : d);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ...msg, delegation: incoming.find((d) => d.delegationId === body.continueDelegationId) }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(msg));
			return;
		}
		if (req.method === "POST" && url.pathname.endsWith("/attach-message")) {
			const body = await readJson(req);
			attachBodies.push(body);
			const id = url.pathname.split("/")[3];
			if (attachConflictOnce) {
				attachConflictOnce = false;
				res.writeHead(409, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "委派状态已更新，请刷新后再试" }));
				return;
			}
			incoming = incoming.map((d) => d.delegationId === id ? { ...d, phase: "running", status: "pending", stateVersion: (d.stateVersion ?? 2) + 1, sourceMessageId: body.messageId, updatedAt: Date.now() } : d);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, delegation: incoming.find((d) => d.delegationId === id) }));
			return;
		}
		if (req.method === "POST" && url.pathname.endsWith("/handle")) {
			const id = url.pathname.split("/")[3];
			incoming = incoming.map((d) => d.delegationId === id ? { ...d, handledAt: Date.now(), stateVersion: (d.stateVersion ?? 2) + 1, updatedAt: Date.now() } : d);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, delegation: incoming.find((d) => d.delegationId === id) }));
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
		assert.equal(await page.getByTestId("incoming-delegation-bar").count(), 0, "普通单聊无来单零负担");

		// 1. 推送唯一异常来单 -> 激活「继续这项委派」 -> 发送遇 409：回滚乐观消息、不恢复陈旧武装、展示报错并刷新列表
		incoming = [makeIncoming({ delegationId: "inc_1", stateVersion: 2, updatedAt: Date.now() - 30_000 })];
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("incoming-delegation-continue").waitFor();
		await page.getByTestId("incoming-delegation-continue").click();
		await page.getByTestId("continue-delegation-bar").waitFor();
		await page.getByTestId("composer-input").fill("我来接着修完");
		await page.getByTestId("composer-send").click();

		await page.getByTestId("send-error").waitFor();
		assert.match(await page.getByTestId("send-error").innerText(), /已为你刷新/);
		assert.equal(await page.getByTestId("continue-delegation-bar").count(), 0, "409 后绝不能恢复陈旧续跑武装");
		assert.deepEqual(await page.evaluate(() => (window as any).__getMsgIds()), ["m_src", "m_term"], "409 后必须回滚乐观消息");
		assert.equal(sentBodies[0].continueDelegationId, "inc_1");
		assert.equal(sentBodies[0].expectedVersion, 2);
		await page.waitForFunction(() => document.querySelector('[data-delegation-id="inc_1"]')?.textContent?.includes("服务端版本已变更"));

		// 2. 不武装续跑直接发普通消息 -> 唯一命中弹出补关联确认条 -> 点确认遇 409 展示报错并刷新 -> 再点确认 200 关联成功切为进行中
		await page.getByTestId("composer-send").click();
		await page.getByTestId("attach-delegation-prompt").waitFor();
		assert.match(await page.getByTestId("attach-delegation-prompt").innerText(), /刚才发出的消息看起来是在继续/);
		assert.equal("continueDelegationId" in sentBodies[1], false);

		await page.getByTestId("attach-delegation-confirm").click();
		await page.getByTestId("attach-delegation-error").waitFor();
		assert.match(await page.getByTestId("attach-delegation-error").innerText(), /已为你刷新/);

		await page.getByTestId("attach-delegation-confirm").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="incoming-delegation-text"]')?.textContent?.includes("进行中"));
		assert.equal(await page.getByTestId("attach-delegation-prompt").count(), 0);
		assert.deepEqual(attachBodies[0], { messageId: "m_sent_1", expectedVersion: 3 });

		// 3. 活跃 waiting_user 定位确认卡与看派单方 + 390px 窄屏无溢出
		incoming = [makeIncoming({ delegationId: "inc_wait", phase: "waiting_user", status: "pending", waitingReason: "等待确认", waitingCardMessageId: "card_42", stateVersion: 5 })];
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("incoming-delegation-locate-card").waitFor();
		await page.getByTestId("incoming-delegation-locate-card").click();
		assert.deepEqual(await page.evaluate(() => (window as any).__jumpCalls), ["card_42"]);
		await page.getByTestId("incoming-delegation-jump-caller").click();
		await page.waitForFunction(() => (window as any).__navCalls.length === 2);
		assert.deepEqual(await page.evaluate(() => (window as any).__navCalls), [
			{ kind: "select", id: "agent_mgr" },
			{ kind: "switch", id: "agent_mgr", cid: "conv_mgr_1" },
		]);

		// 4. 异常来单「标记已处理」后收起（普通单聊回归零渲染）
		incoming = [makeIncoming({ delegationId: "inc_done_h", phase: "interrupted", status: "fired", stateVersion: 6, updatedAt: Date.now() })];
		await page.evaluate(() => (window as any).__emitReceipt());
		await page.getByTestId("incoming-delegation-handle").waitFor();

		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);
		await page.evaluate("document.documentElement.classList.remove('dark'); document.documentElement.dataset.mode = 'light';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);

		await page.getByTestId("incoming-delegation-handle").click();
		await page.waitForFunction(() => document.querySelectorAll('[data-testid="incoming-delegation-bar"]').length === 0);
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
