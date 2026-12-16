/**
 * 下一代 Pi Assistant（v4 终稿定版）离线单文件真浏览器验收与 5 张高清截图回归：
 * - 验证主产物 artifacts/one-agent/Pi-下一代个人主脑交互原型.html 零外链、零存储、零原生 <select>、零溢出、零工程黑话
 * - 实测唯一终身会话（无多对话）、翻篇/只聊这一次、连发方案 A/B 防串台、便宜纠错、精确并行推断、最近交付与下次照这版、
 *   三类诚实现场（live_page 交回不解停 / draft 无假接手 / evidence 无假接手）、去虚留实的关于我、origin: null 沙箱
 * - 输出 5 张最新高清截图：v4-chat-1440-light / v4-work-1440-light / v4-scene-1440-dark / v4-about-1440-light / v4-mobile-390-light
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { SETTINGS_SEARCH_META } from "../src/settings-search.ts";
import { findChromeExecutable, ROOT_DIR } from "./browser-test-harness.ts";

const OUT_DIR = join(ROOT_DIR, "artifacts", "one-agent");
const HTML_FILE = join(OUT_DIR, "Pi-下一代个人主脑交互原型.html");
const BANNED_UI_JARGON =
	/worktree|rev\.\d|L[1-4]|决策判例库|可逆代拍|高代价 5 秒请示|串行集成|验收门禁|常驻专长|临时增援|执行泳道|项目空间|巡视现场|空降暂停|三层护栏|候选一|候选二|火焰图|离屏缓存链路|离线模拟|交互原型|GPU 回归机|像素回归机|独占资源排队/i;

async function checkClean(page: import("playwright-core").Page, label: string, checkJargon = true) {
	const box = await page.evaluate(() => ({
		dx: document.documentElement.scrollWidth - innerWidth,
		dy: document.documentElement.scrollHeight - innerHeight,
		selects: document.querySelectorAll("select").length,
		text: document.body.innerText,
	}));
	assert.ok(box.dx <= 1 && box.dy <= 1, `${label} overflow: dx=${box.dx}, dy=${box.dy}`);
	assert.equal(box.selects, 0, `${label} must not render native <select>`);
	if (checkJargon) {
		assert.doesNotMatch(box.text, BANNED_UI_JARGON, `${label} 页面可见文案不得含工程黑话`);
	}
}

test("v4 终稿离线单文件：唯一终身会话、最近交付、三类现场、去虚留实关于我、origin:null 沙箱与 5 张高清截图", async () => {
	assert.ok(existsSync(HTML_FILE), `离线单文件不存在：${HTML_FILE}`);
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	assert.ok(executablePath, "未找到可用 Chrome");

	const tmpHome = mkdtempSync(join(tmpdir(), "pia-one-agent-v4-e2e-"));
	const url = pathToFileURL(HTML_FILE).href;
	let browser: import("playwright-core").Browser | undefined;

	try {
		browser = await chromium.launch({
			executablePath,
			headless: true,
			env: { ...process.env, HOME: tmpHome, XDG_CONFIG_HOME: join(tmpHome, "cfg"), XDG_CACHE_HOME: join(tmpHome, "cache") },
		});

		const external: string[] = [];
		const failures: string[] = [];
		const dialogs: string[] = [];

		// 1. 桌面 1440×900 完整交互与 4 张桌面高清截图
		const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", serviceWorkers: "block", offline: true });
		await ctx.route("**/*", (r) => (r.request().url() === url ? r.continue() : (external.push(r.request().url()), r.abort())));
		const page = await ctx.newPage();
		page.setDefaultTimeout(9000);
		page.on("pageerror", (e) => failures.push(e.message));
		page.on("console", (m) => {
			if (m.type() === "error") failures.push(m.text());
		});
		page.on("dialog", async (d) => {
			dialogs.push(d.type());
			await d.dismiss();
		});

		await page.goto(url);
		const input = page.locator("textarea:visible").first();
		await input.waitFor();

		// 1a. 唯一终身会话首屏校验：无多对话按钮/列表，有昨天+今天日期分割线与翻篇/只聊这一次
		assert.equal(await page.getByTestId("oa-new-topic").count(), 0);
		assert.equal(await page.getByText("最近聊过").count(), 0);
		await page.getByTestId("oa-divider-div-yesterday").waitFor();
		await page.getByTestId("oa-divider-div-today").waitFor();
		await page.getByTestId("oa-turn-page").waitFor();
		await page.getByTestId("oa-ephemeral-toggle").waitFor();
		await checkClean(page, "v4-chat-1440-light");
		await page.screenshot({ path: join(OUT_DIR, "v4-chat-1440-light.png") });

		// 1b. 一步直答（润色 + 草稿保护）绝不立项
		await input.fill("留着这句草稿");
		await page.getByTestId("oa-sample-direct-polish").click();
		await page.getByTestId("oa-sample-guard").waitFor();
		await page.getByTestId("oa-sample-run-keep-draft").click();
		await page.getByTestId("oa-direct-badge").first().waitFor();
		assert.equal(await input.inputValue(), "留着这句草稿");
		await input.fill("");

		// 1c. 翻篇 + 只聊这一次开关验证
		await page.getByTestId("oa-turn-page").click();
		await page.getByTestId("oa-turn-page-divider").waitFor();
		await page.getByTestId("oa-ephemeral-toggle").click();
		await page.getByTestId("oa-ephemeral-bar").waitFor();
		await page.getByTestId("oa-ephemeral-close").click();
		await page.getByTestId("oa-ephemeral-bar").waitFor({ state: "hidden" });

		// 1d. 连发方案 A（周五发布会提纲，draft）+ 方案 B（画布批量导出，live_page 并行）互不串台 + 便宜纠错存在
		await page.getByTestId("oa-sample-draft-launch").click();
		await page.getByTestId("oa-inline-task-task-launch-outline").first().waitFor();
		await input.fill("画布再加个批量导出");
		await input.press("Enter");
		await page.getByTestId("oa-inline-task-task-canvas-batch").first().waitFor();
		assert.ok((await page.locator('[data-testid^="oa-fix-bar-"]').count()) >= 2);

		// 1e. 打开「正在做的事」全页：核验真实并行统计（2 件并行中）+ 暂停其一后不再误报并行 + 下方「最近交付」成品找回 → 截 v4-work-1440-light.png
		await page.getByTestId("oa-nav-work").click();
		await page.getByTestId("oa-work-list").waitFor();
		await page.getByTestId("oa-parallel-badge-canvas").waitFor();
		await page.getByTestId("oa-deliverables-section").waitFor();
		await page.getByTestId("oa-deliv-reuse-deliv-weekly").click();
		await page.getByTestId("oa-deliv-tpl-badge-deliv-weekly").waitFor();
		await checkClean(page, "v4-work-1440-light");
		await page.screenshot({ path: join(OUT_DIR, "v4-work-1440-light.png") });

		// 验证暂停画布批量导出后，canvas 组立即不再显示「2 件并行中」
		await page.getByTestId("oa-work-pause-task-canvas-batch").click();
		assert.equal(await page.getByTestId("oa-parallel-badge-canvas").count(), 0, "暂停后不得再误报并行中");
		await page.getByTestId("oa-work-resume-task-canvas-batch").click();
		await page.getByTestId("oa-parallel-badge-canvas").waitFor();

		// 1f. 返回聊天，逐类核验 3 种诚实现场（evidence 无假接手 / draft 无假接手且可切全文 / live_page 深色并排 + 暂停态交回不解停）
		await page.getByTestId("oa-nav-chat").click();
		await page.getByTestId("oa-inline-task-task-remote").first().click();
		await page.getByTestId("oa-scene-kind-evidence").waitFor();
		await page.getByTestId("oa-readonly-badge").waitFor();
		assert.equal(await page.getByTestId("oa-screen-takeover").count(), 0, "evidence 现场绝不得显示假接手按钮");

		await page.getByTestId("oa-inline-task-task-launch-outline").first().click();
		await page.getByTestId("oa-scene-kind-draft").waitFor();
		assert.equal(await page.getByTestId("oa-screen-takeover").count(), 0, "draft 现场绝不得显示假接手按钮");
		await page.getByTestId("oa-draft-mode-full").click();
		await page.getByTestId("oa-draft-full-text").waitFor();

		// 切到深色并排查看 live_page 实时画面（含并行帮手胶囊）→ 截 v4-scene-1440-dark.png
		await page.getByTestId("oa-inline-task-task-canvas").first().click();
		await page.getByTestId("oa-scene-kind-live").waitFor();
		await page.getByTestId("oa-screen-takeover").click();
		await page.getByTestId("oa-takeover-tip").waitFor();
		await page.getByTestId("oa-quick-theme").click();
		assert.equal(await page.locator(".oa-shell").getAttribute("data-mode"), "dark");
		await checkClean(page, "v4-scene-1440-dark");
		await page.screenshot({ path: join(OUT_DIR, "v4-scene-1440-dark.png") });

		// 硬规则验证：暂停状态下交回画面控制权，绝不解除暂停锁定
		await page.getByTestId("oa-scene-pause").click();
		await page.getByTestId("oa-scene-pause-banner").waitFor();
		await page.getByTestId("oa-screen-handback").click();
		await page.getByTestId("oa-scene-pause-banner").waitFor();
		await page.getByTestId("oa-handback-note").waitFor();

		// 切回浅色 + Esc 逐层退回
		await page.getByTestId("oa-quick-theme").click();
		await page.keyboard.press("Escape");
		await page.getByTestId("oa-work-list").waitFor();
		await page.keyboard.press("Escape");
		await page.getByTestId("oa-work-list").waitFor({ state: "hidden" });

		// 1g. 开启「以后少报中间进度」+ 点行内「换个改法 › 以后都这样」→ 跳去「关于我」核验去虚留实（无固定优化占位区）→ 截 v4-about-1440-light.png
		await page.getByTestId("oa-sample-improve").click();
		await page.getByTestId("oa-open-about-opt").first().waitFor();
		await page.getByTestId("oa-change-approach-qc-canvas").click();
		await page.getByTestId("oa-change-scope-always-qc-canvas").click();
		await page.getByTestId("oa-change-alt-qc-canvas").click();
		await page.getByTestId("oa-toast-action").click();
		await page.getByTestId("oa-about-view").waitFor();
		await page.getByTestId("oa-fresh-habit-tag").waitFor();
		await page.getByTestId("oa-about-reused-templates").waitFor();
		assert.equal(await page.getByText("最近 Pi 自己优化了什么").count(), 0, "必须彻底移除固定占位的自优化栏目");
		assert.equal(await page.getByText("软件小优化建议").count(), 0, "必须彻底移除无依据的软件优化建议假卡片");
		await checkClean(page, "v4-about-1440-light");
		await page.screenshot({ path: join(OUT_DIR, "v4-about-1440-light.png") });

		// 1h. Esc 回聊天 + 全屏 18 项设置与旧助理兼容入口 + 返回保留草稿
		await page.keyboard.press("Escape");
		await page.getByTestId("oa-thread").waitFor();
		await input.fill("设置返回后保留的草稿");
		await page.getByTestId("oa-open-settings").click();
		await page.getByTestId("oa-settings-page").waitFor();
		assert.equal(await page.locator(".oa-settings-item").count(), SETTINGS_SEARCH_META.length);
		await page.getByTestId("oa-settings-nav-legacy").click();
		await page.getByTestId("oa-settings-legacy-body").waitFor();
		await page.keyboard.press("Escape");
		await page.getByTestId("oa-settings-page").waitFor({ state: "hidden" });
		assert.equal(await input.inputValue(), "设置返回后保留的草稿");
		await ctx.close();

		// 2. 390×844 手机竖屏截图 v4-mobile-390-light.png + 抽屉 Esc 退回
		const p390 = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true, serviceWorkers: "block", offline: true });
		await p390.route("**/*", (r) => (r.request().url() === url ? r.continue() : (external.push(r.request().url()), r.abort())));
		const page390 = await p390.newPage();
		page390.on("pageerror", (e) => failures.push(e.message));
		await page390.goto(url);
		await page390.locator("textarea:visible").first().waitFor();
		await checkClean(page390, "v4-mobile-390-light");
		await page390.screenshot({ path: join(OUT_DIR, "v4-mobile-390-light.png") });
		await page390.getByTestId("oa-menu-btn").click();
		await page390.getByTestId("oa-drawer").waitFor();
		assert.equal(await page390.getByTestId("oa-new-topic").count(), 0);
		await page390.keyboard.press("Escape");
		await page390.getByTestId("oa-drawer").waitFor({ state: "hidden" });
		await p390.close();

		// 3. 真实 origin: null sandboxed iframe 隔离验证
		const htmlContent = readFileSync(HTML_FILE, "utf8");
		const hostServer = createServer((req, res) => {
			if (req.url === "/frame.html") {
				res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "sandbox allow-scripts" });
				res.end(htmlContent);
				return;
			}
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="f" sandbox="allow-scripts" src="/frame.html" style="width:100%;height:100%;border:0"></iframe></body></html>`);
		});
		const hostPort = await new Promise<number>((resolve, reject) => {
			hostServer.listen(0, "127.0.0.1", () => {
				const addr = hostServer.address();
				if (addr && typeof addr !== "string") resolve(addr.port);
				else reject(new Error("failed to bind loopback port"));
			});
		});
		try {
			const sCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", serviceWorkers: "block" });
			const hostBase = `http://127.0.0.1:${hostPort}`;
			await sCtx.route("**/*", (r) => (r.request().url().startsWith(hostBase) ? r.continue() : (external.push(r.request().url()), r.abort())));
			const sPage = await sCtx.newPage();
			sPage.on("pageerror", (e) => failures.push(`sandbox:${e.message}`));
			await sPage.goto(`${hostBase}/`);
			const fr = sPage.frameLocator("#f");
			const frInput = fr.locator("textarea:visible").first();
			await frInput.waitFor();
			const info = await fr.locator("body").evaluate(() => {
				let hasStorage = false;
				let canReadParent = false;
				try {
					hasStorage = !!window.localStorage;
				} catch {
					hasStorage = false;
				}
				try {
					canReadParent = !!window.parent.document.body;
				} catch {
					canReadParent = false;
				}
				return { origin: window.origin, hasStorage, canReadParent, dx: document.documentElement.scrollWidth - innerWidth };
			});
			assert.equal(info.origin, "null");
			assert.equal(info.hasStorage, false);
			assert.equal(info.canReadParent, false);
			assert.ok(info.dx <= 1);
			await frInput.fill("200 的 15% 是多少");
			await frInput.press("Enter");
			await fr.getByTestId("oa-direct-badge").first().waitFor();
			await sCtx.close();
		} finally {
			await new Promise<void>((r) => hostServer.close(() => r()));
		}

		assert.deepEqual({ external, failures, dialogs }, { external: [], failures: [], dialogs: [] });
	} finally {
		await browser?.close();
		rmSync(tmpHome, { recursive: true, force: true });
	}
});
