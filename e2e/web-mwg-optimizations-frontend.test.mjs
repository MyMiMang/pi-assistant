/**
 * 现代 Web 体验优化专项单测（node:test，不启服务端、不碰真实数据）：
 * 1. 输入法组合态防误提交（isImeComposing / shouldSubmitImeEnter，兼容 isComposing、keyCode 229 与 WebKit 确认回车窗口）；
 * 2. 长对话屏幕外延迟渲染（OFFSCREEN_TAIL_ROWS / isMsgRowLive / isOffscreenMsgRow / .pa-msg-offscreen 渲染范围）；
 * 3. 弹窗无障碍语义与焦点闭环（modal-focus.ts：可见可聚焦枚举、初始聚焦、栈顶 Tab 循环与 portal 气泡放行、关闭还焦）。
 *
 * 运行：node --import tsx --test e2e/web-mwg-optimizations-frontend.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// ---- 轻量 Node DOM 桩（供 modal-focus.ts 与 SSR 导入共用，无布局副作用） ----
class StubNode {
	constructor(tag = "div") {
		this.tagName = tag.toUpperCase();
		this.parentElement = null;
		this.children = [];
		this.attrs = new Map();
		this.classList = new Set();
		this.disabled = false;
		this.hidden = false;
		this.tabIndex = -1;
		this.focusedCount = 0;
		this.isConnected = true;
		this.style = { display: "", visibility: "" };
	}
	append(child) {
		child.parentElement = this;
		this.children.push(child);
		return child;
	}
	setAttr(name, value = "") {
		this.attrs.set(name, String(value));
		if (name === "hidden") this.hidden = true;
		if (name === "disabled") this.disabled = true;
		if (name === "tabindex") this.tabIndex = Number(value);
	}
	hasAttribute(name) {
		return this.attrs.has(name);
	}
	getAttribute(name) {
		return this.attrs.has(name) ? this.attrs.get(name) : null;
	}
	contains(other) {
		let cur = other;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentElement;
		}
		return false;
	}
	matchesSelector(sel) {
		const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
		return parts.some((p) => {
			if (p === "[autofocus]") return this.hasAttribute("autofocus");
			if (p === "[hidden]") return this.hidden || this.hasAttribute("hidden");
			if (p === "[inert]") return this.hasAttribute("inert");
			if (p === "details:not([open])") return this.tagName === "DETAILS" && !this.hasAttribute("open");
			if (p === "summary") return this.tagName === "SUMMARY";
			if (p.startsWith(".")) return this.classList.has(p.slice(1));
			if (p === '[role="listbox"]') return this.getAttribute("role") === "listbox";
			if (p === '[role="menu"]') return this.getAttribute("role") === "menu";
			if (p === "a[href]") return this.tagName === "A" && this.hasAttribute("href");
			if (p === "button:not([disabled])") return this.tagName === "BUTTON" && !this.disabled;
			if (p === 'input:not([disabled]):not([type="hidden"])') return this.tagName === "INPUT" && !this.disabled && this.getAttribute("type") !== "hidden";
			if (p === "select:not([disabled])") return this.tagName === "SELECT" && !this.disabled;
			if (p === "textarea:not([disabled])") return this.tagName === "TEXTAREA" && !this.disabled;
			if (p === "details > summary:first-of-type") return this.tagName === "SUMMARY" && this.parentElement?.tagName === "DETAILS" && this.parentElement.children.find((c) => c.tagName === "SUMMARY") === this;
			if (p === '[tabindex]:not([tabindex="-1"])') return this.hasAttribute("tabindex") && this.getAttribute("tabindex") !== "-1";
			if (p === '[contenteditable]:not([contenteditable="false"])') return this.hasAttribute("contenteditable") && this.getAttribute("contenteditable") !== "false";
			return false;
		});
	}
	closest(sel) {
		let cur = this;
		while (cur) {
			if (cur.matchesSelector(sel)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}
	querySelector(sel) {
		for (const c of this.children) {
			if (c.matchesSelector(sel)) return c;
			const nested = c.querySelector(sel);
			if (nested) return nested;
		}
		return null;
	}
	querySelectorAll(sel) {
		const out = [];
		for (const c of this.children) {
			if (c.matchesSelector(sel)) out.push(c);
			out.push(...c.querySelectorAll(sel));
		}
		return out;
	}
	focus() {
		this.focusedCount += 1;
		globalThis.document.activeElement = this;
	}
}

globalThis.React = React;
globalThis.Node = StubNode;
globalThis.Element = StubNode;
globalThis.HTMLElement = StubNode;
const mem = new Map();
const stubStorage = {
	getItem: (k) => (mem.has(k) ? mem.get(k) : null),
	setItem: (k, v) => mem.set(k, String(v)),
	removeItem: (k) => mem.delete(k),
	clear: () => mem.clear(),
};
if (!globalThis.localStorage) globalThis.localStorage = stubStorage;
if (!globalThis.location) globalThis.location = new URL("http://127.0.0.1/");
if (!globalThis.matchMedia) globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
if (!globalThis.getComputedStyle) globalThis.getComputedStyle = (el) => ({ display: el?.style?.display || "block", visibility: el?.style?.visibility || "visible" });
if (!globalThis.window) {
	globalThis.window = {
		setTimeout,
		clearTimeout,
		addEventListener: () => {},
		removeEventListener: () => {},
		matchMedia: globalThis.matchMedia,
		localStorage: globalThis.localStorage,
	};
}
const stubBody = new StubNode("body");
const stubDocEl = new StubNode("html");
stubDocEl.dataset = {};
stubDocEl.style = { setProperty: () => {}, removeProperty: () => {} };
stubDocEl.classList = { toggle: () => {} };
globalThis.document = {
	visibilityState: "visible",
	body: stubBody,
	documentElement: stubDocEl,
	activeElement: stubBody,
	querySelector: () => null,
	addEventListener: () => {},
	removeEventListener: () => {},
};

const {
	IME_CONFIRM_WINDOW_MS,
	createCompositionGuard,
	isImeComposing,
	shouldSubmitImeEnter,
	useComposerKeys,
} = await import("../apps/web/src/composer.ts");
const {
	OFFSCREEN_TAIL_ROWS,
	isMsgRowLive,
	isOffscreenMsgRow,
} = await import("../apps/web/src/room-group.ts");
const {
	canRestoreModalFocus,
	focusInitialModalElement,
	getFocusableElements,
	isOutsidePortalOverlay,
	restoreModalFocus,
	trapModalTabKey,
} = await import("../apps/web/src/modal-focus.ts");
const {
	BotTurn,
	SystemMsg,
	UserMsg,
} = await import("../apps/web/src/components/ChatMessages.tsx");
const {
	LimitField,
	CTX_PRESETS,
} = await import("../apps/web/src/components/CustomProvider.tsx");

function makeMsg(over = {}) {
	return {
		id: "m1",
		agent_id: "a1",
		conversation_id: "c1",
		task_id: null,
		role: "user",
		content: "测试消息内容",
		meta: {},
		status: "done",
		created_at: 1_700_000_000_000,
		updated_at: 1_700_000_000_000,
		...over,
	};
}

function makeBotRow(parts, id = "b1") {
	return { kind: "bot", id, parts };
}

test("useComposerKeys：IME 优先于 ownKeyDown，普通 Enter / Tab 选人与发送不受影响", () => {
	let handlers;
	let sent = 0;
	const selected = [];
	function Harness() {
		({ handlers } = useComposerKeys(() => sent++, (e) => {
			if (e.key === "Enter" || e.key === "Tab") {
				selected.push(e.key);
				e.preventDefault();
				return true;
			}
			return false;
		}));
		return null;
	}
	renderToStaticMarkup(createElement(Harness));
	const press = (key = "Enter", nativeEvent = {}, timeStamp = 100) => {
		const e = { key, nativeEvent, timeStamp, defaultPrevented: false,
			preventDefault() { this.defaultPrevented = true; } };
		handlers.onKeyDown(e);
		return e.defaultPrevented;
	};
	handlers.onCompositionStart();
	assert.equal(press("Enter"), false); // 仅本地组合态
	handlers.onCompositionEnd({ timeStamp: 100 });
	assert.equal(press("Enter", { isComposing: true }), false);
	assert.equal(press("Enter", { keyCode: 229 }), false);
	handlers.onCompositionStart();
	assert.equal(press("Tab"), false);
	handlers.onCompositionEnd({ timeStamp: 100 });
	assert.equal(press("Enter", {}, 101), false); // WebKit 先 end 后 Enter
	assert.deepEqual(selected, []);
	assert.equal(sent, 0);
	assert.equal(press(), true);
	assert.equal(press("Tab"), true);
	assert.deepEqual(selected, ["Enter", "Tab"]);
	assert.equal(sent, 0);
});

test("IME 组合判定：覆盖 Chromium isComposing、Safari/WKWebView keyCode 229 及原生事件字段", () => {
	const g = createCompositionGuard();
	assert.equal(isImeComposing({ key: "Enter", keyCode: 13 }, g), false);
	assert.equal(isImeComposing({ key: "Enter", isComposing: true }, g), true);
	assert.equal(isImeComposing({ key: "Enter", nativeEvent: { isComposing: true, keyCode: 13 } }, g), true);
	assert.equal(isImeComposing({ key: "Enter", keyCode: 229 }, g), true);
	assert.equal(isImeComposing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } }, g), true);
	g.compositionStart();
	assert.equal(isImeComposing({ key: "Enter", keyCode: 13 }, g), true);
	g.reset();
	assert.equal(isImeComposing({ key: "Enter", keyCode: 13 }, g), false);
});

test("单行输入框回车提交判定：组合态 / 229 / WebKit 选词确认窗口绝不误提交，真回车正常提交", () => {
	const g = createCompositionGuard(() => 0);
	// 普通回车：放行
	assert.equal(shouldSubmitImeEnter({ key: "Enter", keyCode: 13, timeStamp: 100 }, g), true);
	// 修饰键 / repeat / defaultPrevented / 非 Enter：不提交
	assert.equal(shouldSubmitImeEnter({ key: "Enter", shiftKey: true, timeStamp: 100 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", ctrlKey: true, timeStamp: 100 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", metaKey: true, timeStamp: 100 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", repeat: true, timeStamp: 100 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", defaultPrevented: true, timeStamp: 100 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Escape", timeStamp: 100 }, g), false);
	// 选字中（isComposing / 229）：拦截
	assert.equal(shouldSubmitImeEnter({ key: "Enter", isComposing: true, keyCode: 13, timeStamp: 200 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", keyCode: 229, timeStamp: 210 }, g), false);
	assert.equal(shouldSubmitImeEnter({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 }, timeStamp: 220 }, g), false);

	// WebKit 次序：compositionstart → compositionend(1000) → 确认回车(1005) 不提交；紧接下一发真回车(1008) 提交
	const gWebKit = createCompositionGuard(() => 0);
	gWebKit.compositionStart();
	gWebKit.compositionEnd(1000);
	assert.equal(
		shouldSubmitImeEnter({ key: "Enter", keyCode: 13, timeStamp: 1000 + Math.min(10, IME_CONFIRM_WINDOW_MS) }, gWebKit),
		false,
		"WebKit compositionend 后紧随的选词确认回车不能提交",
	);
	assert.equal(
		shouldSubmitImeEnter({ key: "Enter", keyCode: 13, timeStamp: 1020 }, gWebKit),
		true,
		"确认选词消耗完本次确认键后，下一次真回车应正常提交",
	);
});

test("屏幕外延迟渲染：仅对末尾 8 行之外的历史已完成消息生效，流式 / 工具运行中 / 日期分隔行绝不退化", () => {
	assert.equal(OFFSCREEN_TAIL_ROWS, 8);
	const rows = [
		{ kind: "day", id: "d1", label: "今天" },
		...Array.from({ length: 24 }, (_, idx) => {
			const n = idx + 1;
			return n % 2 === 1
				? { kind: "user", m: makeMsg({ id: `u${n}`, role: "user", status: "done" }) }
				: makeBotRow([{ kind: "msg", m: makeMsg({ id: `a${n}`, role: "assistant", status: "done" }) }], `b${n}`);
		}),
	];
	// 共 25 行：索引 0 为 day，索引 1..16 (25 - i > 8) 应走 offscreen，末尾 8 行（17..24）不走
	assert.equal(isOffscreenMsgRow(0, rows.length, rows[0], false), false, "日期分隔行不加 pa-msg-offscreen");
	for (let i = 1; i <= 16; i++) {
		assert.equal(isOffscreenMsgRow(i, rows.length, rows[i], false), true, `历史第 ${i} 行应带 offscreen`);
	}
	for (let i = 17; i < rows.length; i++) {
		assert.equal(isOffscreenMsgRow(i, rows.length, rows[i], false), false, `末尾 8 行内第 ${i} 行禁止 offscreen`);
	}

	// 流式输出 / 工具执行中 / live 标志不得退化到屏幕外规则
	const streamingUser = { kind: "user", m: makeMsg({ id: "u-live", status: "streaming" }) };
	const streamingBot = makeBotRow([{ kind: "msg", m: makeMsg({ id: "b-live", role: "assistant", status: "streaming" }) }]);
	const runningToolBot = makeBotRow([{ kind: "steps", items: [makeMsg({ id: "t-live", role: "tool", status: "running", meta: { toolName: "bash" } })] }]);
	assert.equal(isMsgRowLive(streamingUser), true);
	assert.equal(isMsgRowLive(streamingBot), true);
	assert.equal(isMsgRowLive(runningToolBot), true);
	assert.equal(isOffscreenMsgRow(2, 30, streamingUser, false), false);
	assert.equal(isOffscreenMsgRow(2, 30, streamingBot, false), false);
	assert.equal(isOffscreenMsgRow(2, 30, runningToolBot, false), false);
	assert.equal(isOffscreenMsgRow(2, 30, rows[2], true), false, "显式 live=true 时绝不加 offscreen");
});

test("消息组件 SSR：UserMsg / BotTurn / SystemMsg 按 offscreen 与 streaming 准确切换 pa-msg-offscreen", () => {
	const agent = { id: "a1", avatar: "🤖", color: "#3b82f6" };
	const doneUser = renderToStaticMarkup(createElement(UserMsg, { m: makeMsg({ id: "u1", status: "done" }), offscreen: true }));
	const nearUser = renderToStaticMarkup(createElement(UserMsg, { m: makeMsg({ id: "u2", status: "done" }), offscreen: false }));
	assert.match(doneUser, /pa-msg-offscreen/);
	assert.doesNotMatch(nearUser, /pa-msg-offscreen/);

	const doneBot = renderToStaticMarkup(
		createElement(BotTurn, { row: makeBotRow([{ kind: "msg", m: makeMsg({ id: "b1", role: "assistant", status: "done", content: "完成答复" }) }]), agent, live: false, offscreen: true }),
	);
	const liveBot = renderToStaticMarkup(
		createElement(BotTurn, { row: makeBotRow([{ kind: "msg", m: makeMsg({ id: "b2", role: "assistant", status: "streaming", content: "生成中" }) }]), agent, live: true, offscreen: true }),
	);
	assert.match(doneBot, /pa-msg-offscreen/);
	assert.doesNotMatch(liveBot, /pa-msg-offscreen/, "live 或 streaming 的回复即使误传 offscreen 也不得挂 pa-msg-offscreen");

	const doneSys = renderToStaticMarkup(createElement(SystemMsg, { m: makeMsg({ id: "s1", role: "system", status: "done", content: "系统通知" }), offscreen: true }));
	const offSys = renderToStaticMarkup(createElement(SystemMsg, { m: makeMsg({ id: "s2", role: "system", status: "done", content: "系统通知" }), offscreen: false }));
	assert.match(doneSys, /pa-msg-offscreen/);
	assert.doesNotMatch(offSys, /pa-msg-offscreen/);

	// LimitField（自定义服务商 Token 上限控件）正常渲染出带输入控件的标记
	const limitHtml = renderToStaticMarkup(createElement(LimitField, { label: "上下文长度", value: 262144, presets: CTX_PRESETS, onChange: () => {}, testid: "ctx-input" }));
	assert.match(limitHtml, /data-testid="ctx-input"/);
});

test("弹窗焦点管理：枚举可见控件、初始聚焦、[Tab] 循环锁定、放行外置 portal 弹层、安全还焦", () => {
	stubBody.children = [];
	const trigger = new StubNode("button");
	trigger.tabIndex = 0;
	stubBody.append(trigger);

	const panel = new StubNode("div");
	panel.tabIndex = -1;
	stubBody.append(panel);

	const firstBtn = new StubNode("button");
	firstBtn.tabIndex = 0;
	const disabledBtn = new StubNode("button");
	disabledBtn.disabled = true;
	const hiddenInertWrap = new StubNode("div");
	hiddenInertWrap.setAttr("inert");
	const inertBtn = new StubNode("button");
	inertBtn.tabIndex = 0;
	hiddenInertWrap.append(inertBtn);
	const closedDetails = new StubNode("details");
	const summary = new StubNode("summary");
	summary.tabIndex = 0;
	const insideClosedDetails = new StubNode("button");
	insideClosedDetails.tabIndex = 0;
	closedDetails.append(summary);
	closedDetails.append(insideClosedDetails);
	const autoInput = new StubNode("input");
	autoInput.tabIndex = 0;
	autoInput.setAttr("autofocus");
	const lastBtn = new StubNode("button");
	lastBtn.tabIndex = 0;

	panel.append(firstBtn);
	panel.append(disabledBtn);
	panel.append(hiddenInertWrap);
	panel.append(closedDetails);
	panel.append(autoInput);
	panel.append(lastBtn);

	const focusables = getFocusableElements(panel);
	assert.deepEqual(focusables, [firstBtn, summary, autoInput, lastBtn], "应过滤 disabled / inert / 未展开 details 内部控件");

	// 打开时：优先聚焦 [autofocus]，但不抢弹窗内已聚焦控件
	globalThis.document.activeElement = trigger;
	focusInitialModalElement(panel);
	assert.equal(globalThis.document.activeElement, autoInput);
	firstBtn.focus();
	focusInitialModalElement(panel);
	assert.equal(globalThis.document.activeElement, firstBtn, "弹窗内已有焦点时不应被强行抢走");

	// Tab / Shift+Tab 锁定在首尾之间循环
	lastBtn.focus();
	let prevented = 0;
	const mkTab = (shiftKey, target) => ({ key: "Tab", shiftKey, defaultPrevented: false, target, preventDefault: () => { prevented += 1; } });
	assert.equal(trapModalTabKey(mkTab(false, lastBtn), panel), true);
	assert.equal(globalThis.document.activeElement, firstBtn, "末元素按 Tab 回到首元素");
	assert.equal(trapModalTabKey(mkTab(true, firstBtn), panel), true);
	assert.equal(globalThis.document.activeElement, lastBtn, "首元素按 Shift+Tab 回到末元素");
	assert.equal(prevented, 2);

	// 焦点逃到普通外部元素时拉回弹窗
	trigger.focus();
	assert.equal(trapModalTabKey(mkTab(false, trigger), panel), true);
	assert.equal(globalThis.document.activeElement, firstBtn);

	// 弹窗外 portal 下拉（Select / ModelPicker / Help）不阻断 Tab，也不错误 preventDefault
	const portalPop = new StubNode("div");
	portalPop.classList.add("pa-pop");
	const portalOption = new StubNode("button");
	portalOption.tabIndex = 0;
	portalPop.append(portalOption);
	stubBody.append(portalPop);
	portalOption.focus();
	assert.equal(isOutsidePortalOverlay(portalOption, panel), true);
	const prevBeforePortal = prevented;
	assert.equal(trapModalTabKey(mkTab(false, portalOption), panel), false);
	assert.equal(prevented, prevBeforePortal);

	// 关闭还焦：焦点仍在弹窗或 body 时安全回到原触发按钮；触发按钮失连或已切走时不乱抢焦点
	firstBtn.focus();
	restoreModalFocus(trigger, panel);
	assert.equal(globalThis.document.activeElement, trigger);

	const otherOutside = new StubNode("button");
	otherOutside.tabIndex = 0;
	stubBody.append(otherOutside);
	otherOutside.focus();
	assert.equal(canRestoreModalFocus(trigger, panel), false, "调用方已将焦点显式移至外部时不再夺回");

	trigger.isConnected = false;
	firstBtn.focus();
	assert.equal(canRestoreModalFocus(trigger, panel), false, "触发元素已卸载时不尝试还焦");
});
