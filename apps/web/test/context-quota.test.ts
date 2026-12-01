/**
 * 上下文圆圈与多渠道额度首帧展示 / 缓存 / 状态保持单测（Node SSR + 纯状态，不启动服务或浏览器）。
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
	location: new URL("http://127.0.0.1/"),
	matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
	window: {
		setTimeout,
		clearTimeout,
		addEventListener: () => {},
		removeEventListener: () => {},
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null,
		addEventListener: () => {},
		removeEventListener: () => {},
	},
});

const {
	ProviderQuotaSection,
	clearProviderQuotaCache,
	deleteCachedProviderQuota,
	knownQuotaMode,
	readCachedProviderQuota,
	writeCachedProviderQuota,
} = await import("../src/components/ProviderQuotaSection.tsx");
const { ContextDetails, resolveContextDetailsState } = await import("../src/components/ContextRing.tsx");
import type { Ctx } from "../src/components/ContextRing.tsx";
import type { ProviderQuotaSnapshot } from "../../../packages/shared/src/provider-quota.ts";

afterEach(() => {
	clearProviderQuotaCache();
});

const makeSnapshot = (provider: string, remaining = 0.85, mode: ProviderQuotaSnapshot["mode"] = "active"): ProviderQuotaSnapshot => ({
	provider,
	mode,
	status: "ok",
	tier: mode === "active" ? "Pro" : undefined,
	fetchedAt: 1_796_000_000_000,
	cached: false,
	windows: [{ id: "w5h", label: "5 小时额度", remainingFraction: remaining, current: true }],
});

test("knownQuotaMode 精确区分主动查询、被动限额与未知渠道", () => {
	assert.equal(knownQuotaMode("antigravity"), "active");
	assert.equal(knownQuotaMode("codex"), "active");
	assert.equal(knownQuotaMode("openai-codex"), "passive");
	assert.equal(knownQuotaMode("anthropic"), "passive");
	assert.equal(knownQuotaMode("claude-code"), "passive");

	for (const unknown of ["mock", "custom-relay", "opencode-cli", "my-relay", "", "toString"]) {
		assert.equal(knownQuotaMode(unknown), null, `${unknown} 应判定为未知渠道`);
	}
});

test("(a) 首次冷加载：已知支持渠道首帧显示 loading 占位，未知渠道绝不闪出占位", () => {
	for (const provider of ["antigravity", "codex"]) {
		const html = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider, modelId: "m1", active: true }));
		assert.match(html, /data-testid="context-quota-section"/);
		assert.match(html, /data-status="loading"/);
		assert.match(html, /data-mode="active"/);
		assert.match(html, /渠道额度/);
		assert.match(html, /正在读取额度…/);
	}

	for (const provider of ["openai-codex", "anthropic", "claude-code"]) {
		const html = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider, modelId: "m1", active: true }));
		assert.match(html, /data-testid="context-quota-section"/);
		assert.match(html, /data-status="loading"/);
		assert.match(html, /data-mode="passive"/);
		assert.match(html, /渠道限额/);
		assert.match(html, /正在读取限额…/);
	}

	for (const provider of ["mock", "custom-relay", "opencode-cli", "new-custom-provider"]) {
		const html = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider, modelId: "m1", active: true }));
		assert.equal(html, "", `未知渠道 ${provider} 冷加载绝不能渲染加载占位`);
	}

	const inactiveHtml = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider: "codex", active: false }));
	assert.equal(inactiveHtml, "", "active=false 时即使已知渠道也不得显示占位");
});

test("(b) 内存缓存命中首帧秒显、按 provider+modelId 隔离、上限 32 条及清理", () => {
	const snapA = makeSnapshot("antigravity", 0.72, "active");
	const snapB = makeSnapshot("antigravity", 0.44, "active");
	writeCachedProviderQuota("antigravity", "claude-sonnet-4-5", snapA);
	writeCachedProviderQuota("antigravity", "gemini-2.5-pro", snapB);

	// 命中缓存时首帧直接渲染数据，不出现 loading
	const htmlA = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider: "antigravity", modelId: "claude-sonnet-4-5" }));
	assert.match(htmlA, /data-status="ok"/);
	assert.doesNotMatch(htmlA, /data-status="loading"/);
	assert.match(htmlA, /72%/);

	const htmlB = renderToStaticMarkup(React.createElement(ProviderQuotaSection, { provider: "antigravity", modelId: "gemini-2.5-pro" }));
	assert.match(htmlB, /44%/);

	// unsupported 绝不进入缓存
	writeCachedProviderQuota("custom-relay", "deepseek-v3", makeSnapshot("custom-relay", 0.5, "unsupported"));
	assert.equal(readCachedProviderQuota("custom-relay", "deepseek-v3"), null);

	// 清理单个与按 provider 清理
	deleteCachedProviderQuota("antigravity", "claude-sonnet-4-5");
	assert.equal(readCachedProviderQuota("antigravity", "claude-sonnet-4-5"), null);
	assert.equal(readCachedProviderQuota("antigravity", "gemini-2.5-pro")?.windows[0]?.remainingFraction, 0.44);
	deleteCachedProviderQuota("antigravity");
	assert.equal(readCachedProviderQuota("antigravity", "gemini-2.5-pro"), null);

	// 上限 32 条淘汰最老条目
	clearProviderQuotaCache();
	for (let i = 0; i < 33; i++) {
		writeCachedProviderQuota("codex", `m-${i}`, makeSnapshot("codex", 0.5));
	}
	assert.equal(readCachedProviderQuota("codex", "m-0"), null, "超过 32 条后应淘汰最早的条目");
	assert.ok(readCachedProviderQuota("codex", "m-1"), "第 2 条应仍保留");
	assert.ok(readCachedProviderQuota("codex", "m-32"), "最新写入的第 33 条应保留");
});

test("(c) ContextDetails 复用 initialContext 首帧立即可见，且同 cid 下 running 变化保留状态不清空", () => {
	const ctxA: Ctx = {
		tokens: 24_500,
		contextWindow: 200_000,
		percent: 12,
		model: { provider: "antigravity", providerName: "Antigravity", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
		session: { tokens: { input: 18_200, output: 6_300, cacheRead: 12_000, cacheWrite: 1_500, total: 38_000 }, cost: 0.0123, userMessages: 3, assistantMessages: 3, toolCalls: 2 },
	};
	const ctxB: Ctx = {
		tokens: 1_000,
		contextWindow: 128_000,
		percent: 1,
		model: { provider: "mock", id: "mock" },
		session: null,
	};

	// 首帧传入 initialContext（且尚未命中额度缓存）：立即展示上下文 + 已知渠道 loading 占位
	const coldHtml = renderToStaticMarkup(React.createElement(ContextDetails, { conversationId: "c1", running: false, initialContext: ctxA }));
	assert.match(coldHtml, /24\.5k \/ 200k/);
	assert.match(coldHtml, /12%/);
	assert.match(coldHtml, /data-testid="context-quota-section"/);
	assert.match(coldHtml, /data-status="loading"/);

	// 命中额度缓存后：ContextDetails 首帧直接同时展示上下文和具体额度百分比
	writeCachedProviderQuota("antigravity", "claude-sonnet-4-5", makeSnapshot("antigravity", 0.88, "active"));
	const warmHtml = renderToStaticMarkup(React.createElement(ContextDetails, { conversationId: "c1", running: false, initialContext: ctxA }));
	assert.match(warmHtml, /24\.5k \/ 200k/);
	assert.match(warmHtml, /data-status="ok"/);
	assert.match(warmHtml, /88%/);

	// 未传 initialContext 时首帧保持占位，不越权渲染额度区
	const emptyHtml = renderToStaticMarkup(React.createElement(ContextDetails, { conversationId: "c1", running: false }));
	assert.match(emptyHtml, /发送消息后显示用量/);
	assert.doesNotMatch(emptyHtml, /context-quota-section/);

	// 状态转换纯函数：同 cid（模拟 running 切换）保留上一份 ctx，切换 cid 才按新 initialContext 重置
	const loadedState = { cid: "c1", ctx: ctxA };
	const afterRunningToggle = resolveContextDetailsState(loadedState, "c1", null);
	assert.equal(afterRunningToggle, loadedState, "同 cid 重渲染（即使 running 变化且 initialContext 为空）不得清空已有 ctx");
	assert.equal(afterRunningToggle.ctx, ctxA);

	const lateInitial = resolveContextDetailsState({ cid: "c1", ctx: null }, "c1", ctxA);
	assert.equal(lateInitial.ctx, ctxA, "同 cid 尚为空时，晚到的 initialContext 应立即填入");

	const switchedCid = resolveContextDetailsState(loadedState, "c2", ctxB);
	assert.equal(switchedCid.cid, "c2");
	assert.equal(switchedCid.ctx, ctxB, "切换 cid 时应重置为新对话的 initialContext");

	const switchedEmpty = resolveContextDetailsState(loadedState, "c3", null);
	assert.equal(switchedEmpty.cid, "c3");
	assert.equal(switchedEmpty.ctx, null, "切换 cid 且无 initialContext 时才重置为 null");
});
