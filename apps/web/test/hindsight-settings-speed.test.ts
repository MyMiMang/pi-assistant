/**
 * 记忆设置页测速快慢提示与健康分级前端回归测试：
 * - speedBadgeMeta 三档（fast / moderate / slow）标签、徽标色调与深浅高对比样式；
 * - 真实无头浏览器渲染 HindsightSettings：
 *   1) health.level === "slow" 显示琥珀色「变慢」而非红色「有问题」，failing 显示红色「有问题」；
 *   2) 重排序 <Help> 包含精排限流与速度取舍提示；
 *   3) test-model 返回 fast / moderate / slow / null 时正确在 hs-test-steps 上方渲染或隐藏 hs-test-speed；
 *   4) 切换主记忆模型（选具体模型或切回「自动」）立即清空旧 steps 与 speed；
 *   5) 390px 深色窄屏无水平溢出。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import * as React from "react";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness";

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
	location: new URL("http://127.0.0.1:8787/"),
	matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
	window: {
		setTimeout, clearTimeout, setInterval, clearInterval,
		addEventListener: () => {}, removeEventListener: () => {},
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {},
	},
});

const { speedBadgeMeta } = await import("../src/components/HindsightSettings.tsx");

afterEach(() => {
	memStorage.clear();
});

test("speedBadgeMeta 三档返回正确的文案、徽标 tone 与浅深高对比样式", () => {
	const fast = speedBadgeMeta({ level: "fast" });
	assert.equal(fast.label, "很快");
	assert.equal(fast.tone, "green");
	assert.match(fast.boxClass, /text-emerald-700/);
	assert.match(fast.boxClass, /dark:text-emerald-300/);

	const moderate = speedBadgeMeta({ level: "moderate" });
	assert.equal(moderate.label, "速度一般");
	assert.equal(moderate.tone, "amber");
	assert.match(moderate.boxClass, /text-amber-700/);
	assert.match(moderate.boxClass, /dark:text-amber-300/);

	const slow = speedBadgeMeta({ level: "slow" });
	assert.equal(slow.label, "偏慢");
	assert.equal(slow.tone, "red");
	assert.match(slow.boxClass, /text-red-700/);
	assert.match(slow.boxClass, /dark:text-red-300/);
});

test("HindsightSettings 真实无头浏览器：测速快慢提示、切换模型清空、slow/failing 健康分级与 390px 暗色无溢出", async (t) => {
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
			import { HindsightSettings } from "./components/HindsightSettings.tsx";
			import { useStore } from "./store.ts";
			createRoot(document.getElementById("app")).render(React.createElement(HindsightSettings));
			window.__emitHindsightChanged = () => useStore.getState().handle({ type: "memory.hindsight" });
		`,
		["components/HindsightSettings.tsx", "components/ModelPicker.tsx", "components/Downloads.tsx", "components/ui.tsx"],
	);

	const state = {
		healthLevel: "slow" as "ok" | "slow" | "failing",
		healthSummary: "反思最近超时 2 次，核心召回正常",
		speedMode: "fast" as "fast" | "moderate" | "slow" | "null",
		holdTest: false,
		releaseTests: [] as Array<() => void>,
	};

	const models = [
		{ provider: "mock", id: "fast-mini", name: "Fast Mini", providerName: "Mock" },
		{ provider: "mock", id: "think-slow", name: "Think Slow", providerName: "Mock" },
	];

	const makeHindsightPayload = () => ({
		settings: {
			mode: "local",
			llm: { provider: "mock", id: "fast-mini" },
			llmFallbacks: [],
			embedding: { kind: "local", model: "bge-m3" },
			reranker: { kind: "local", model: "bge-reranker" },
			mirror: "auto",
			embeddingKey: "",
			rerankerKey: "",
			remoteKey: "",
		},
		status: {
			state: "ready",
			detail: "运行中（本机模式）",
			pending: 0,
			lastError: null,
			restarts: 0,
			health: {
				level: state.healthLevel,
				summary: state.healthSummary,
				ops: { recall: { total: 6, failed: 0, slow: 0, lastMs: 280 }, reflect: { total: 2, failed: 1, slow: 2, lastMs: 12400 } },
			},
			version: "0.4.19",
		},
		inUse: true,
		models,
		autoModel: models[0],
		effectiveModel: models[0],
		localEmbeddings: [{ id: "bge-m3", name: "BGE M3" }],
		localRerankers: [{ id: "bge-reranker", name: "BGE Reranker" }],
		usage: { requests: 8, errors: 1, input: 1200, output: 300 },
	});

	const speedMap = {
		fast: { avgModelMs: 2100, level: "fast", hint: "响应很快，适合记忆提取与反思" },
		moderate: { avgModelMs: 5400, level: "moderate", hint: "速度一般，日常召回可用，反思可能稍慢" },
		slow: { avgModelMs: 9600, level: "slow", hint: "响应偏慢，记忆反思容易超时，建议换更快的非深度思考模型" },
		null: null,
	};

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const method = (req.method ?? "GET").toUpperCase();
		if (url === "/" && method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html data-skin="default" data-mode="light"><head><meta charset="utf-8"><style>${cssCode}</style></head><body class="bg-bg text-fg p-4"><main id="app" class="mx-auto max-w-2xl"></main><script type="module" src="/app.js"></script></body></html>`);
			return;
		}
		if (url === "/app.js" && method === "GET") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			res.end(jsCode);
			return;
		}
		const sendJson = (data: unknown) => {
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(data));
		};
		if (url === "/api/memory/hindsight" && method === "GET") return sendJson(makeHindsightPayload());
		if (url === "/api/memory/hindsight/test-model" && method === "POST") {
			if (state.holdTest) {
				await new Promise<void>((resolve) => state.releaseTests.push(resolve));
			}
			const speed = speedMap[state.speedMode];
			return sendJson({
				ok: true,
				message: "mock/fast-mini 三项检查都通过",
				steps: [
					{ name: "多轮工具调用", ok: true, ms: speed ? speed.avgModelMs * 2 : 900, detail: "正常" },
					{ name: "JSON 输出", ok: true, ms: speed ? speed.avgModelMs : 450, detail: "正常" },
					{ name: "真实召回", ok: true, ms: 210, detail: "正常" },
				],
				speed,
			});
		}
		if (url === "/api/models/providers") return sendJson([{ id: "mock", name: "Mock", configured: true, modelCount: 2 }]);
		if (url === "/api/models") return sendJson(models);
		if (url === "/api/models/picks") return sendJson(method === "POST" ? { ok: true } : []);
		if (url === "/api/downloads") return sendJson([]);
		res.writeHead(404).end();
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

	const browser = await chromium.launch({ executablePath, headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 960, height: 900 }, colorScheme: "light" });
		const pageErrors: string[] = [];
		page.on("pageerror", (e) => pageErrors.push(e.message));

		await page.goto(baseUrl, { waitUntil: "networkidle" });
		await page.getByTestId("hindsight-settings").waitFor();

		// 1. slow 健康分级显示琥珀「变慢」，不显示「有问题」
		const badge = page.getByTestId("hs-badge");
		assert.equal(await badge.getAttribute("data-level"), "slow");
		assert.match(await badge.innerText(), /变慢/);
		assert.doesNotMatch(await badge.innerText(), /有问题/);
		const health = page.getByTestId("hs-health");
		assert.match(await health.getAttribute("class") ?? "", /text-amber-700/);
		assert.match(await health.getAttribute("class") ?? "", /dark:text-amber-400/);

		// 2. 切换成 failing 验证红色「有问题」与高对比色
		state.healthLevel = "failing";
		state.healthSummary = "服务不可达";
		await page.evaluate(() => (window as any).__emitHindsightChanged());
		await page.waitForFunction(() => document.querySelector('[data-testid="hs-badge"]')?.getAttribute("data-level") === "failing");
		assert.match(await badge.innerText(), /有问题/);
		assert.match(await health.getAttribute("class") ?? "", /text-red-600/);
		assert.match(await health.getAttribute("class") ?? "", /dark:text-red-400/);

		// 3. 展开高级，核对重排序 <Help> 文案
		await page.getByTestId("hs-advanced").evaluate((d: HTMLDetailsElement) => { d.open = true; });
		await page.getByTestId("hs-reranker").getByTestId("help").hover();
		await page.getByTestId("help-pop").waitFor();
		assert.match(await page.getByTestId("help-pop").innerText(), /本地多语言重排序已自动限制精排条数以平衡速度；追求最快召回可选云端重排序或关闭重排序/);
		await page.mouse.move(0, 0);

		// 4. fast / moderate / slow 三档测速提示渲染在 hs-test-steps 上方
		await page.getByRole("button", { name: "测试", exact: true }).click();
		const speedBox = page.getByTestId("hs-test-speed");
		await speedBox.waitFor();
		assert.equal(await speedBox.getAttribute("data-level"), "fast");
		assert.equal(await speedBox.getAttribute("role"), "status");
		assert.match(await speedBox.innerText(), /很快/);
		assert.match(await speedBox.innerText(), /平均单次 2\.1 秒/);
		assert.match(await speedBox.innerText(), /响应很快，适合记忆提取与反思/);
		const aboveSteps = await page.evaluate(() => {
			const s = document.querySelector('[data-testid="hs-test-speed"]');
			const st = document.querySelector('[data-testid="hs-test-steps"]');
			return Boolean(s && st && (s.compareDocumentPosition(st) & Node.DOCUMENT_POSITION_FOLLOWING));
		});
		assert.equal(aboveSteps, true, "hs-test-speed 应显示在 hs-test-steps 上方");

		state.speedMode = "moderate";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		await page.waitForFunction(() => document.querySelector('[data-testid="hs-test-speed"]')?.getAttribute("data-level") === "moderate");
		assert.match(await speedBox.innerText(), /速度一般/);
		assert.match(await speedBox.innerText(), /平均单次 5\.4 秒/);

		state.speedMode = "slow";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		await page.waitForFunction(() => document.querySelector('[data-testid="hs-test-speed"]')?.getAttribute("data-level") === "slow");
		assert.match(await speedBox.innerText(), /偏慢/);
		assert.match(await speedBox.innerText(), /平均单次 9\.6 秒/);
		assert.match(await speedBox.innerText(), /响应偏慢，记忆反思容易超时，建议换更快的非深度思考模型/);

		// 5. 切换记忆模型后旧测速与 steps 立即清空
		await page.getByTestId("hs-llm-picker").click();
		const menu = page.getByTestId("hs-llm-picker-menu");
		await menu.waitFor();
		await menu.getByTestId("hs-llm-picker-group-mock").click();
		await menu.locator('[data-testid="hs-llm-picker-option"][data-model="mock/think-slow"]').click();
		await menu.waitFor({ state: "detached" });
		assert.equal(await page.getByTestId("hs-test-speed").count(), 0);
		assert.equal(await page.getByTestId("hs-test-steps").count(), 0);

		// 6. 重测后切回「自动」也立即清空
		state.speedMode = "fast";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		await speedBox.waitFor();
		await page.getByTestId("hs-llm-picker").click();
		await menu.waitFor();
		await menu.getByTestId("hs-llm-auto").click();
		await menu.waitFor({ state: "detached" });
		assert.equal(await page.getByTestId("hs-test-speed").count(), 0);
		assert.equal(await page.getByTestId("hs-test-steps").count(), 0);

		// 6.5 测试进行中切换模型：按钮立即解锁，旧请求结束后不回写旧测速与旧提示
		state.holdTest = true;
		state.speedMode = "slow";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		const testingBtn = page.getByRole("button", { name: "测试中…", exact: true });
		await testingBtn.waitFor();
		assert.equal(await testingBtn.isDisabled(), true);

		await page.getByTestId("hs-llm-picker").click();
		await menu.waitFor();
		await menu.getByTestId("hs-llm-picker-group-mock").click();
		await menu.locator('[data-testid="hs-llm-picker-option"][data-model="mock/fast-mini"]').click();
		await menu.waitFor({ state: "detached" });

		const unlockedBtn = page.getByRole("button", { name: "测试", exact: true });
		await unlockedBtn.waitFor();
		assert.equal(await unlockedBtn.isDisabled(), false);
		assert.equal(await page.getByTestId("hs-msg").count(), 0);

		state.holdTest = false;
		while (state.releaseTests.length) state.releaseTests.shift()?.();
		await page.waitForTimeout(80);
		assert.equal(await page.getByTestId("hs-test-speed").count(), 0);
		assert.equal(await page.getByTestId("hs-test-steps").count(), 0);
		assert.equal(await page.getByTestId("hs-msg").count(), 0);

		// 7. speed 为 null 时隐藏 hs-test-speed 但正常显示 hs-test-steps
		state.speedMode = "null";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		await page.getByTestId("hs-test-steps").waitFor();
		assert.equal(await page.getByTestId("hs-test-speed").count(), 0);

		// 8. 390px 暗色窄屏无水平溢出
		state.speedMode = "slow";
		await page.getByRole("button", { name: "测试", exact: true }).click();
		await speedBox.waitFor();
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		const overflow = await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth");
		assert.equal(overflow, false, "390px 暗色窄屏下不应发生水平溢出");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
