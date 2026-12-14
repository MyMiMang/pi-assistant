/**
 * 本机编程工具「上下文窗口」设置区（CliModelLimitsSection）纯逻辑单测 + 无头 Chromium 交互回归：
 * - 来源文案、Claude 200K vs 1M 预设过滤、各模式 PUT 请求体（确认 Claude 不传 contextWindow）与 OpenCode DELETE 转义
 * - antigravity / gemini-cli（readonly）：0 个编辑/保存/重置按钮
 * - codex（window_and_compact）：修改上下文与自动压缩阈值 -> PUT 校验 -> 恢复官方自动 DELETE
 * - claude-code（auto_compact_window）：仅调自动压缩阈值、PUT 不含 contextWindow、400 错误展示且不清空输入
 * - opencode-cli（model_limit）：含 `/` 模型 ID（opencode-go/deepseek-v4.1-flash）保存与 DELETE 转义正确
 * - 390px 暗/亮模式零横向溢出
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import * as React from "react";
import { register } from "tsx/esm/api";

register();

const stubStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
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

const mod = await import("../src/components/CliModelLimitsSection.tsx");
const { buildFrontendTestBundle, findChromeExecutable } = await import("./browser-test-harness.ts");

type Resp = import("../src/components/CliModelLimitsSection.tsx").CliProviderLimitsResponse;
type Row = import("../src/components/CliModelLimitsSection.tsx").CliModelLimitView;

test("纯函数：来源文案、Claude 200K vs 1M 预设过滤、各模式 PUT 请求体与 OpenCode DELETE 转义", () => {
	assert.equal(mod.cliContextSourceLabel("official"), "官方");
	assert.equal(mod.cliContextSourceLabel("learned"), "自动校准");
	assert.equal(mod.cliContextSourceLabel("known"), "内置参数");
	assert.equal(mod.cliContextSourceLabel("default"), "默认估算");
	assert.equal(mod.cliContextSourceLabel("user"), "手动调整");

	assert.deepEqual(mod.claudeCompactPresets(200_000), [["100K", 100_000], ["150K", 150_000], ["180K", 180_000]]);
	assert.deepEqual(mod.claudeCompactPresets(1_000_000), [["150K", 150_000], ["400K", 400_000], ["800K", 800_000], ["1M", 1_000_000]]);
	assert.deepEqual(mod.claudeCompactPresets(150_000), [["100K", 100_000], ["150K", 150_000]]);
	assert.deepEqual(mod.claudeCompactPresets(80_000), []);

	// readonly 不构造 PUT
	assert.equal(mod.buildCliLimitPutBody("readonly", { modelId: "m1", contextWindow: 200_000 }), null);

	// codex: window_and_compact
	assert.deepEqual(
		mod.buildCliLimitPutBody("window_and_compact", { modelId: "gpt-5.4", contextWindow: 400_000, autoCompactLimit: 320_000 }),
		{ modelId: "gpt-5.4", contextWindow: 400_000, autoCompactLimit: 320_000 },
	);
	assert.deepEqual(
		mod.buildCliLimitPutBody("window_and_compact", { modelId: "gpt-5.4", contextWindow: 400_000, autoCompactLimit: null }),
		{ modelId: "gpt-5.4", contextWindow: 400_000, autoCompactLimit: null },
	);

	// claude-code: auto_compact_window 绝不发送 contextWindow
	const claudeBody = mod.buildCliLimitPutBody("auto_compact_window", { modelId: "claude-sonnet-4-6", contextWindow: 1_000_000, autoCompactLimit: 180_000 });
	assert.deepEqual(claudeBody, { modelId: "claude-sonnet-4-6", autoCompactLimit: 180_000 });
	assert.equal("contextWindow" in (claudeBody ?? {}), false);

	// opencode-cli: model_limit + DELETE 转义含 `/` 的模型 ID
	const ocBody = mod.buildCliLimitPutBody("model_limit", { modelId: "opencode-go/deepseek-v4.1-flash", contextWindow: 200_000, maxTokens: 16_384, autoCompactLimit: 120_000 });
	assert.deepEqual(ocBody, { modelId: "opencode-go/deepseek-v4.1-flash", contextWindow: 200_000, maxTokens: 16_384 });
	assert.equal("autoCompactLimit" in (ocBody ?? {}), false);
	assert.equal(
		mod.cliLimitDeleteUrl("opencode-cli", "opencode-go/deepseek-v4.1-flash"),
		"/api/models/opencode-cli/limits?modelId=opencode-go%2Fdeepseek-v4.1-flash",
	);

	// 核对 CliAgentCard.tsx 接入契约与行数红线
	const cardSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	assert.match(cardSrc, /info\?\.registered && <CliModelLimitsSection kind=\{kind\} onChanged=\{onChanged\} \/>/);
	assert.ok(cardSrc.split("\n").length <= 592, "CliAgentCard.tsx 必须 <= 592 行");
	const secLines = readFileSync(new URL("../src/components/CliModelLimitsSection.tsx", import.meta.url), "utf8").split("\n").length;
	assert.ok(secLines <= 350, `CliModelLimitsSection.tsx ${secLines} 行超过 350 行目标`);
});

test("无头 Chromium 交互：readonly / codex / claude-code / opencode-cli 全模式与 390px 暗亮模式零溢出", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) { t.skip("未检测到本地 Chrome 可执行文件"); return; }

	const { jsCode, cssCode } = await buildFrontendTestBundle(
		`
			import * as React from "react";
			import { createRoot } from "react-dom/client";
			import { CliModelLimitsSection } from "./components/CliModelLimitsSection.tsx";
			const changedLog = [];
			window.__changedLog = changedLog;
			function Host() {
				const [kind, setKind] = React.useState("antigravity");
				window.__setKind = setKind;
				return React.createElement("div", { className: "p-3" },
					React.createElement(CliModelLimitsSection, { kind, onChanged: () => changedLog.push(kind) }),
				);
			}
			createRoot(document.getElementById("app")).render(React.createElement(Host));
		`,
		["components/CliModelLimitsSection.tsx", "components/CustomProvider.tsx", "components/ui.tsx"],
	);

	const makeRow = (over: Partial<Row>): Row => ({
		id: over.id ?? "m1",
		name: over.name ?? "Model 1",
		contextWindow: over.contextWindow ?? 200_000,
		maxTokens: over.maxTokens ?? 16_384,
		contextWindowSource: over.contextWindowSource ?? "official",
		autoContextWindow: over.autoContextWindow ?? over.contextWindow ?? 200_000,
		autoContextWindowSource: over.autoContextWindowSource ?? "official",
		autoCompactLimit: over.autoCompactLimit ?? null,
		officialAutoCompactLimit: over.officialAutoCompactLimit ?? null,
		hasUserOverride: over.hasUserOverride ?? false,
		editable: over.editable ?? false,
		mode: over.mode ?? "readonly",
	});

	const db: Record<string, Resp> = {
		antigravity: {
			provider: "antigravity", editable: false, mode: "readonly",
			models: [makeRow({ id: "gemini-3-pro", name: "Gemini 3 Pro", contextWindow: 1_000_000, contextWindowSource: "learned", autoContextWindowSource: "learned", editable: false, mode: "readonly" })],
		},
		"gemini-cli": {
			provider: "gemini-cli", editable: false, mode: "readonly",
			models: [makeRow({ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_048_576, contextWindowSource: "official", editable: false, mode: "readonly" })],
		},
		codex: {
			provider: "codex", editable: true, mode: "window_and_compact", minWindow: 32_000, maxWindow: 2_000_000, minCompact: 16_000,
			models: [makeRow({ id: "gpt-5.4", name: "GPT-5.4", contextWindow: 258_400, autoContextWindow: 258_400, autoCompactLimit: 232_560, officialAutoCompactLimit: 232_560, editable: true, mode: "window_and_compact" })],
		},
		"claude-code": {
			provider: "claude-code", editable: true, mode: "auto_compact_window", minWindow: 100_000, maxWindow: 1_000_000, minCompact: 100_000,
			models: [
				makeRow({ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000, autoContextWindow: 200_000, editable: true, mode: "auto_compact_window" }),
				makeRow({ id: "claude-opus-4-6[1m]", name: "Claude Opus 4.6 [1M]", contextWindow: 1_000_000, autoContextWindow: 1_000_000, editable: true, mode: "auto_compact_window" }),
			],
		},
		"opencode-cli": {
			provider: "opencode-cli", editable: true, mode: "model_limit", minWindow: 8_000, maxWindow: 4_000_000,
			models: [makeRow({ id: "opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextWindow: 128_000, autoContextWindow: 128_000, maxTokens: 8_192, editable: true, mode: "model_limit" })],
		},
	};

	const putLog: Array<{ provider: string; body: any }> = [];
	const delLog: Array<{ provider: string; rawUrl: string; modelId: string | null }> = [];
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
		const m = url.pathname.match(/^\/api\/models\/([^/]+)\/limits$/);
		if (m) {
			const provider = decodeURIComponent(m[1]);
			const cur = db[provider];
			if (!cur) { res.writeHead(404); res.end(JSON.stringify({ error: "not_found" })); return; }
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(cur));
				return;
			}
			if (req.method === "PUT") {
				const body = await readJson(req);
				putLog.push({ provider, body });
				const row = cur.models.find((x) => x.id === body.modelId);
				if (!row) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "模型不存在" })); return; }
				if (provider === "claude-code") {
					if (body.contextWindow !== undefined) {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: "Claude Code 仅支持调整自动压缩阈值" }));
						return;
					}
					if (typeof body.autoCompactLimit !== "number" || body.autoCompactLimit < 100_000 || body.autoCompactLimit > row.contextWindow) {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: "自动压缩阈值须为不小于 100000 且不超过当前上下文窗口的整数" }));
						return;
					}
					row.autoCompactLimit = body.autoCompactLimit;
					row.hasUserOverride = true;
				} else if (provider === "codex") {
					if (typeof body.contextWindow === "number") { row.contextWindow = body.contextWindow; row.contextWindowSource = "user"; }
					row.autoCompactLimit = typeof body.autoCompactLimit === "number" ? body.autoCompactLimit : Math.floor(row.contextWindow * 0.9);
					row.hasUserOverride = true;
				} else if (provider === "opencode-cli") {
					if (typeof body.contextWindow === "number") { row.contextWindow = body.contextWindow; row.contextWindowSource = "user"; }
					if (typeof body.maxTokens === "number") row.maxTokens = body.maxTokens;
					row.hasUserOverride = true;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(cur));
				return;
			}
			if (req.method === "DELETE") {
				const modelId = url.searchParams.get("modelId");
				delLog.push({ provider, rawUrl: req.url ?? "", modelId });
				const row = cur.models.find((x) => x.id === modelId);
				if (row) {
					row.contextWindow = row.autoContextWindow;
					row.contextWindowSource = row.autoContextWindowSource;
					row.autoCompactLimit = row.officialAutoCompactLimit;
					row.hasUserOverride = false;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(cur));
				return;
			}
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

		// 1. antigravity & gemini-cli（readonly）：0 个编辑/保存/重置按钮
		for (const [k, badge] of [["antigravity", "自动校准"], ["gemini-cli", "官方"]] as const) {
			await page.evaluate((v) => (window as any).__setKind(v), k);
			await page.getByTestId(`${k}-limits-fold-toggle`).waitFor();
			assert.match(await page.getByTestId(`${k}-limits-fold-toggle`).innerText(), /官方自动获取，不支持修改/);
			await page.getByTestId(`${k}-limits-fold-toggle`).click();
			await page.getByTestId("cli-limits-readonly").waitFor();
			assert.match(await page.getByTestId("cli-limits-readonly").innerText(), new RegExp(badge));
			assert.equal(await page.getByTestId("cli-limit-edit").count(), 0);
			assert.equal(await page.getByTestId("cli-limit-save").count(), 0);
			assert.equal(await page.getByTestId("cli-limit-reset").count(), 0);
		}

		// 2. codex（window_and_compact）：修改上下文和自动压缩阈值 -> PUT 校验 -> 恢复官方自动 DELETE
		await page.evaluate(() => (window as any).__setKind("codex"));
		await page.getByTestId("codex-limits-fold-toggle").click();
		await page.getByTestId("cli-limit-edit").click();
		await page.getByTestId("cli-limit-ctx-input").fill("400k");
		await page.getByTestId("cli-limit-compact-input").fill("320k");
		await page.getByTestId("cli-limit-save").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="codex-limits-fold-toggle"]')?.textContent?.includes("已调整 1 项"));
		assert.deepEqual(putLog[0], { provider: "codex", body: { modelId: "gpt-5.4", contextWindow: 400_000, autoCompactLimit: 320_000 } });

		await page.getByTestId("cli-limit-edit").click();
		await page.getByTestId("cli-limit-reset").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="codex-limits-fold-toggle"]')?.textContent?.includes("已调整"));
		assert.equal(delLog[0].modelId, "gpt-5.4");

		// 3. claude-code（auto_compact_window）：400 错误展示且不清空输入 -> 合法阈值保存，PUT 不含 contextWindow
		await page.evaluate(() => (window as any).__setKind("claude-code"));
		await page.getByTestId("claude-code-limits-fold-toggle").click();
		const sonnetRow = page.locator('[data-model-id="claude-sonnet-4-6"]');
		await sonnetRow.getByTestId("cli-limit-edit").click();
		assert.equal(await page.getByTestId("cli-limit-ctx-input").count(), 0, "Claude 编辑面板不得出现上下文窗口输入");
		await page.getByTestId("cli-limit-compact-input").fill("50k");
		await page.getByTestId("cli-limit-save").click();
		await page.getByTestId("cli-limit-error").waitFor();
		assert.match(await page.getByTestId("cli-limit-error").innerText(), /不小于 100000/);
		assert.equal(await page.getByTestId("cli-limit-compact-input").inputValue(), "50K", "400 失败不得清空用户输入");

		await page.getByTestId("cli-limit-compact-input").fill("180k");
		await page.getByTestId("cli-limit-save").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="claude-code-limits-fold-toggle"]')?.textContent?.includes("已调整 1 项"));
		const claudePut = putLog.filter((x) => x.provider === "claude-code").at(-1)!;
		assert.deepEqual(claudePut.body, { modelId: "claude-sonnet-4-6", autoCompactLimit: 180_000 });
		assert.equal("contextWindow" in claudePut.body, false);

		// 4. opencode-cli（model_limit）：含 `/` 模型 ID 保存与 DELETE URL 正确转义 + 390px 暗/亮模式零溢出
		await page.evaluate(() => (window as any).__setKind("opencode-cli"));
		await page.getByTestId("opencode-cli-limits-fold-toggle").click();
		await page.getByTestId("cli-limit-edit").click();
		await page.getByTestId("cli-limit-ctx-input").fill("200k");
		await page.getByTestId("cli-limit-max-input").fill("16k");
		await page.getByTestId("cli-limit-save").click();
		await page.waitForFunction(() => document.querySelector('[data-testid="opencode-cli-limits-fold-toggle"]')?.textContent?.includes("已调整 1 项"));
		assert.deepEqual(putLog.at(-1), { provider: "opencode-cli", body: { modelId: "opencode-go/deepseek-v4.1-flash", contextWindow: 200_000, maxTokens: 16_000 } });

		await page.getByTestId("cli-limit-edit").click();
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate("document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);
		await page.evaluate("document.documentElement.classList.remove('dark'); document.documentElement.dataset.mode = 'light';");
		assert.equal(await page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false);

		await page.getByTestId("cli-limit-reset").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="opencode-cli-limits-fold-toggle"]')?.textContent?.includes("已调整"));
		const ocDel = delLog.at(-1)!;
		assert.match(ocDel.rawUrl, /modelId=opencode-go%2Fdeepseek-v4\.1-flash/);
		assert.equal(ocDel.modelId, "opencode-go/deepseek-v4.1-flash");
		assert.deepEqual(pageErrors, []);
	} finally {
		await browser.close();
		server.close();
	}
});
