/**
 * 模型与渠道提速 / 退出登录 / 高级记忆折叠模型选择器前端单测（node:test，不启服务、不碰真实数据）。
 * 运行：node --import tsx --test e2e/model-services-ux-frontend.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

globalThis.React = React;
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
if (!globalThis.document) {
	globalThis.document = {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null,
		addEventListener: () => {},
		removeEventListener: () => {},
	};
}

const {
	BRAIN_KINDS,
	CLI_KINDS,
	CLI_PROBE_CONCURRENCY,
	clearCliStatusSnapshot,
	orderedCliKinds,
	readCliStatusSnapshot,
	runCliProbeQueue,
	writeCliStatusSnapshot,
} = await import("../apps/web/src/components/CliAgentCard.tsx");
const { clearModelServicesSnapshot } = await import("../apps/web/src/components/ModelServices.tsx");
const { ProviderSetup } = await import("../apps/web/src/components/Models.tsx");
const { ModelMenu } = await import("../apps/web/src/components/ModelPicker.tsx");
const {
	buildMemoryPickerModels,
	formatMemoryModelText,
	isPureImageModel,
	mergeMemoryProviders,
} = await import("../apps/web/src/components/HindsightSettings.tsx");

test("CLI 探测队列：限流并发为 2、优先顺序为 BRAIN_KINDS 在前、不漏不重", async () => {
	assert.equal(CLI_PROBE_CONCURRENCY, 2);
	const order = orderedCliKinds();
	assert.deepEqual(order.slice(0, BRAIN_KINDS.length), BRAIN_KINDS);
	assert.equal(new Set(order).size, CLI_KINDS.length);
	assert.equal(order.length, CLI_KINDS.length);

	let active = 0;
	let maxActive = 0;
	const started = [];
	await runCliProbeQueue(order, CLI_PROBE_CONCURRENCY, async (kind) => {
		active += 1;
		if (active > maxActive) maxActive = active;
		started.push(kind);
		try {
			await new Promise((r) => setTimeout(r, 8));
			if (kind === "codex") throw new Error("模拟单个探测失败");
		} finally {
			active -= 1;
		}
	});

	// 若某项抛错也要把 active 统计还原；重新用独立计数器验证失败隔离
	assert.equal(started.length, order.length, "单个探测报错不得阻塞后续工具探测");
	assert.deepEqual(started.slice(0, BRAIN_KINDS.length), BRAIN_KINDS, "先探测核心编程工具");
	assert.ok(maxActive <= 2 && maxActive >= 1, `最大并发应严格 <= 2（实际 ${maxActive}）`);
});

test("CLI 探测队列：失败隔离且严格维持 <= 2 在飞请求", async () => {
	let inFlight = 0;
	let peak = 0;
	const done = [];
	const items = ["claude-code", "codex", "antigravity", "opencode-cli", "cursor", "goose"];
	await runCliProbeQueue(items, 2, async (item) => {
		inFlight += 1;
		peak = Math.max(peak, inFlight);
		try {
			await new Promise((r) => setTimeout(r, item === "antigravity" ? 25 : 5));
			if (item === "codex") throw new Error("timeout");
			done.push(item);
		} finally {
			inFlight -= 1;
		}
	});
	assert.equal(peak, 2);
	assert.equal(done.length, 5);
	assert.ok(!done.includes("codex"));
});

test("CLI 探测队列：卸载/取消 signal.abort() 后不再发起剩余请求", async () => {
	const controller = new AbortController();
	const started = [];
	const seenAborted = [];
	const items = orderedCliKinds();
	await runCliProbeQueue(
		items,
		CLI_PROBE_CONCURRENCY,
		async (kind, signal) => {
			started.push(kind);
			await new Promise((r) => setTimeout(r, 5));
			if (started.length >= 2) controller.abort();
			seenAborted.push(signal.aborted);
		},
		controller.signal,
	);
	assert.ok(started.length < items.length, `取消后应停止继续出队（started=${started.length}, total=${items.length}）`);
	assert.ok(seenAborted.some(Boolean));
});

test("模块级快照缓存：按 serverId 隔离且支持清理", () => {
	clearCliStatusSnapshot();
	clearModelServicesSnapshot();
	writeCliStatusSnapshot("srv-1", { codex: { installed: true, loggedIn: true, registered: true } });
	assert.equal(readCliStatusSnapshot("srv-1").codex?.loggedIn, true);
	assert.deepEqual(readCliStatusSnapshot("srv-2"), {});
	clearCliStatusSnapshot();
	assert.deepEqual(readCliStatusSnapshot("srv-1"), {});
});

test("ProviderSetup：已配置官方服务展示退出登录按钮，Mock 服务不展示", () => {
	const htmlConfigured = renderToStaticMarkup(
		createElement(ProviderSetup, {
			provider: { id: "openai", name: "OpenAI", configured: true, source: "stored", modelCount: 2, apiKey: { name: "API Key" } },
			onConfigured: () => {},
		}),
	);
	assert.match(htmlConfigured, /data-testid="provider-logout-openai"/);
	assert.match(htmlConfigured, /退出登录/);

	const htmlMock = renderToStaticMarkup(
		createElement(ProviderSetup, {
			provider: { id: "mock", name: "Mock", configured: true, modelCount: 2 },
			onConfigured: () => {},
		}),
	);
	assert.doesNotMatch(htmlMock, /退出登录/);
});

test("ModelMenu：defaultCollapsedGroups=true 默认全折叠；缺省保持原有展开逻辑", () => {
	const providers = [
		{ id: "mock", name: "Mock", configured: true, modelCount: 2 },
		{ id: "openai", name: "OpenAI", configured: true, modelCount: 2 },
	];
	const models = [
		{ provider: "mock", id: "echo", name: "Mock 回显", providerName: "Mock" },
		{ provider: "mock", id: "echo-think", name: "Mock 推理", providerName: "Mock" },
		{ provider: "openai", id: "gpt-4o", name: "GPT-4o", providerName: "OpenAI" },
	];
	const collapsedHtml = renderToStaticMarkup(
		createElement(ModelMenu, {
			id: "hs-llm-picker",
			models,
			providers,
			value: { provider: "mock", id: "echo" },
			defaultCollapsedGroups: true,
			onPick: () => {},
		}),
	);
	assert.match(collapsedHtml, /aria-expanded="false"[^>]*data-testid="hs-llm-picker-group-mock"/);
	assert.match(collapsedHtml, /aria-expanded="false"[^>]*data-testid="hs-llm-picker-group-openai"/);
	assert.doesNotMatch(collapsedHtml, /data-testid="hs-llm-picker-option"/, "默认全折叠时不渲染模型选项");

	const defaultHtml = renderToStaticMarkup(
		createElement(ModelMenu, {
			id: "default-model",
			models,
			providers,
			value: { provider: "mock", id: "echo" },
			onPick: () => {},
		}),
	);
	assert.match(defaultHtml, /aria-expanded="true"[^>]*data-testid="default-model-group-mock"/);
	assert.match(defaultHtml, /aria-expanded="false"[^>]*data-testid="default-model-group-openai"/);
	assert.match(defaultHtml, /data-testid="default-model-option"/, "缺省入口保持向后兼容默认展开当前组");
});

test("HindsightSettings 纯逻辑：精准过滤纯生图模型，绝不误伤对话模型、Mock 和已选中项", () => {
	const providers = [
		{ id: "mock", name: "Mock 服务", configured: true, modelCount: 2 },
		{ id: "openai", name: "OpenAI", configured: true, modelCount: 4 },
		{ id: "relay", name: "我的中转站", configured: true, modelCount: 4 },
	];
	const rawModels = [
		{ provider: "mock", id: "echo", name: "echo" },
		{ provider: "mock", id: "echo-think", name: "echo-think" },
		{ provider: "openai", id: "gpt-4o", name: "GPT-4o" },
		{ provider: "openai", id: "gpt-image-1", name: "gpt-image-1" },
		{ provider: "openai", id: "dall-e-3", name: "DALL·E 3" },
		{ provider: "relay", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
		{ provider: "relay", id: "gemini-2.5-flash-image", name: "Gemini 2.5 Flash Image" },
		{ provider: "relay", id: "black-forest-labs/flux-1.1-pro", name: "FLUX 1.1 Pro" },
		{ provider: "relay", id: "doubao-seedream-4-0-250828", name: "Seedream 4.0" },
		{ provider: "relay", id: "qwen-image", name: "Qwen Image" },
		{ provider: "relay", id: "custom-img-cap", name: "元数据标纯生图", capabilities: ["image"] },
		{ provider: "relay", id: "custom-multimodal", name: "多模态可对话也可生图", capabilities: ["chat", "image", "vision"] },
		{ provider: "relay", id: "typed-image", name: "type=image", type: "image" },
		{ provider: "relay", id: "imagen-4.0-generate-001", name: "已被用户选中的生图" },
	];
	const configuredModels = [
		{ provider: "openai", id: "gpt-4o", name: "GPT-4o", providerName: "OpenAI", reasoning: false },
		{ provider: "mock", id: "echo-think", name: "Mock 推理模型", providerName: "Mock 服务", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	assert.equal(isPureImageModel({ id: "gpt-image-1" }), true);
	assert.equal(isPureImageModel({ id: "dall-e-3" }), true);
	assert.equal(isPureImageModel({ id: "gemini-2.5-flash-image" }), true);
	assert.equal(isPureImageModel({ id: "gemini-2.5-flash" }), false);
	assert.equal(isPureImageModel({ id: "echo" }), false);
	assert.equal(isPureImageModel({ id: "echo-think" }), false);
	assert.equal(isPureImageModel({ id: "m", capabilities: ["image", "vision"] }), true);
	assert.equal(isPureImageModel({ id: "m", capabilities: ["chat", "image"] }), false);
	assert.equal(isPureImageModel({ id: "gpt-4o", type: "image" }), true);

	const mergedProviders = mergeMemoryProviders(rawModels, providers);
	const result = buildMemoryPickerModels(rawModels, configuredModels, mergedProviders, [
		{ provider: "relay", id: "imagen-4.0-generate-001" },
	]);
	const ids = result.map((m) => `${m.provider}/${m.id}`);
	assert.ok(ids.includes("mock/echo"));
	assert.ok(ids.includes("mock/echo-think"));
	assert.ok(ids.includes("openai/gpt-4o"));
	assert.ok(ids.includes("relay/gemini-2.5-flash"));
	assert.ok(ids.includes("relay/custom-multimodal"));
	assert.ok(ids.includes("relay/imagen-4.0-generate-001"), "当前已选中的模型绝不被误删");
	for (const blocked of [
		"openai/gpt-image-1",
		"openai/dall-e-3",
		"relay/gemini-2.5-flash-image",
		"relay/black-forest-labs/flux-1.1-pro",
		"relay/doubao-seedream-4-0-250828",
		"relay/qwen-image",
		"relay/custom-img-cap",
		"relay/typed-image",
	]) {
		assert.ok(!ids.includes(blocked), `纯生图模型应被过滤掉：${blocked}`);
	}
	assert.equal(formatMemoryModelText({ provider: "mock", id: "echo-think" }, result, mergedProviders), "Mock 服务 / echo-think");
});
