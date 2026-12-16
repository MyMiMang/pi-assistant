/**
 * 里程碑 A+B+C+D 全栈真数据联调测试：
 * 1. 纯逻辑单测：availableFixes 兼容推算、时间线合并、自然日标签、软件改进候选状态机/验证摘要/回滚原因与复盘依据
 * 2. 真实临时 Mock Server（隔离 temp-server.mjs，严禁碰生产数据）+ 正式构建产物 + 无头 Chrome 端到端全链路实测：
 *    默认经典零破坏 → 设置切新版 → 算术秒答与润色不立项 → 双方案 A/B 独立单停翻篇交付 → 习惯增改删
 *    → 主入口真实分块上传与带附件交付 → 接着改这版保留原版 → 真实自主复盘采纳与退回
 *    → 软件改进候选 403 安全核拦截与合规提案展示 → 真实全屏设置 → 4 张高清实拍 → 切回经典无损保留
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { computeAvailableFixes, formatDayHeading, type LiveWorkItem, type TimelineMessage } from "../src/one-agent-live/api.ts";
import {
	describeSelfPatchState,
	formatVerificationSummary,
	readableEvidence,
	readableRollbackReason,
} from "../src/one-agent-live/evolution-helpers.ts";
import { mergeTimelineMessages } from "../src/one-agent-live/live-store.ts";
import { findChromeExecutable, ROOT_DIR } from "./browser-test-harness.ts";

const ARTIFACT_DIR = join(ROOT_DIR, "artifacts", "one-agent");
const JARGON_RE = /worktree|rev\.\d|clientId|scope_kind|L[1-4]|决策判例库|可逆代拍|高代价 5 秒请示|串行集成|离线模拟|packages\/server\/|secrets\.ts/;

test("纯逻辑：computeAvailableFixes、mergeTimelineMessages 与 formatDayHeading", () => {
	const taskA = { id: "wA", status: "blocked", revision: 1 } as LiveWorkItem;
	const taskB = { id: "wB", status: "active", revision: 1 } as LiveWorkItem;
	const taskPaused = { id: "wP", status: "paused", revision: 2 } as LiveWorkItem;
	const tasksById = { wA: taskA, wB: taskB, wP: taskPaused };

	const msgA: TimelineMessage = {
		id: "m1", seq: 1, role: "user", content: "方案 A", createdAt: 1000, day: "2026-12-16",
		meta: { segmentId: "s1" }, command: { id: "c1", kind: "new", workId: "wA", fix: null, revision: 1 },
	};
	const msgB: TimelineMessage = {
		id: "m2", seq: 2, role: "user", content: "方案 B", createdAt: 2000, day: "2026-12-16",
		meta: { segmentId: "s1" }, command: { id: "c2", kind: "new", workId: "wB", fix: null, revision: 1 },
	};
	const divider: TimelineMessage = {
		id: "m3", seq: 3, role: "system", content: "翻篇", createdAt: 3000, day: "2026-12-16", meta: { kind: "turn_page" },
	};
	const msgC: TimelineMessage = {
		id: "m4", seq: 4, role: "user", content: "补充要求", createdAt: 4000, day: "2026-12-16",
		meta: { segmentId: "s2" }, command: { id: "c3", kind: "supplement", workId: "wB", fix: null, revision: 1 },
	};
	const msgExplicit: TimelineMessage = {
		id: "m5", seq: 5, role: "user", content: "显式返回", createdAt: 5000, day: "2026-12-16",
		command: { id: "c4", kind: "new", workId: "wA", fix: null, revision: 1, availableFixes: ["draft_only"] },
	};
	const msgPaused: TimelineMessage = {
		id: "m6", seq: 6, role: "user", content: "已停", createdAt: 6000, day: "2026-12-16",
		command: { id: "c5", kind: "new", workId: "wP", fix: null, revision: 2 },
	};
	const list = [msgA, msgB, divider, msgC, msgExplicit, msgPaused];

	assert.deepEqual(computeAvailableFixes(msgA, list, tasksById), []);
	assert.deepEqual(computeAvailableFixes(msgB, [msgA, msgB], tasksById), ["merge_prev", "draft_only"]);
	assert.deepEqual(computeAvailableFixes(msgC, list, tasksById), ["separate_task", "draft_only"]);
	assert.deepEqual(computeAvailableFixes(msgExplicit, list, tasksById), ["draft_only"]);
	assert.deepEqual(computeAvailableFixes(msgPaused, list, tasksById), []);

	const afterTurn: TimelineMessage = {
		id: "m7", seq: 7, role: "user", content: "翻篇后新事", createdAt: 7000, day: "2026-12-16",
		meta: { segmentId: "s2" }, command: { id: "c6", kind: "new", workId: "wB", fix: null, revision: 1 },
	};
	assert.deepEqual(computeAvailableFixes(afterTurn, [msgA, divider, afterTurn], tasksById), ["draft_only"]);

	const merged = mergeTimelineMessages([msgB, msgA], [msgA, divider]);
	assert.deepEqual(merged.map((m) => m.id), ["m1", "m2", "m3"]);

	const now = new Date(2026, 11, 16, 12, 0, 0);
	assert.equal(formatDayHeading("2026-12-16", now), "今天");
	assert.equal(formatDayHeading("2026-12-15", now), "昨天");
	assert.equal(formatDayHeading("2026-11-08", now), "11月8日");
	assert.equal(formatDayHeading("2025-05-01", now), "2025年5月1日");
});

test("纯逻辑：软件改进候选状态机、验证摘要、回滚原因与复盘依据优先级", () => {
	assert.deepEqual(describeSelfPatchState({ status: "proposed" }), { label: "待验证", cls: "oa-status-muted", actions: ["verify"] });
	assert.deepEqual(describeSelfPatchState({ status: "verified" }), { label: "验证通过，待你确认", cls: "oa-status-warn", actions: ["apply"] });
	assert.deepEqual(describeSelfPatchState({ status: "rejected" }), { label: "验证未通过", cls: "oa-status-danger", actions: [] });
	assert.deepEqual(describeSelfPatchState({ status: "applied_staged", healthCheckStatus: "pending_health_check" }), {
		label: "已暂存，待健康自检",
		cls: "oa-status-warn",
		actions: ["mark_healthy", "rollback"],
	});
	assert.deepEqual(describeSelfPatchState({ status: "applied_staged", healthCheckStatus: "healthy" }), {
		label: "已通过自检",
		cls: "oa-status-done",
		actions: ["rollback"],
	});
	assert.deepEqual(describeSelfPatchState({ status: "applied", healthCheckStatus: "healthy" }), {
		label: "已通过自检",
		cls: "oa-status-done",
		actions: ["rollback"],
	});
	assert.deepEqual(describeSelfPatchState({ status: "rolled_back", healthCheckStatus: "failed_auto_rolled_back" }), {
		label: "自检未通过，已自动回滚",
		cls: "oa-status-danger",
		actions: [],
	});
	assert.deepEqual(describeSelfPatchState({ status: "rolled_back", healthCheckStatus: "rolled_back" }), {
		label: "已手动回滚",
		cls: "oa-status-muted",
		actions: [],
	});

	const okSummary = formatVerificationSummary({
		verificationReport: {
			ok: true, exitCode: 0, baseHead: "a".repeat(40), patchSha256: "b".repeat(64), verifiedAt: 1000,
			steps: [
				{ name: "静态检查", exitCode: 0, log: "" },
				{ name: "隔离目标单测", exitCode: 0, log: "pass 118\nfail 0" },
			],
		},
	});
	assert.match(okSummary, /2\/2 项检查通过/);
	assert.match(okSummary, /fail 0/);

	const failSummary = formatVerificationSummary({
		verificationReport: {
			ok: false, exitCode: 1, baseHead: "a".repeat(40), patchSha256: "b".repeat(64), verifiedAt: 1000,
			steps: [
				{ name: "git worktree add", exitCode: 0, log: "" },
				{ name: "git apply --check", exitCode: 1, log: "line1\npatch does not apply" },
			],
		},
	});
	assert.match(failSummary, /失败步骤：补丁应用检查/);
	assert.match(failSummary, /patch does not apply/);
	assert.doesNotMatch(failSummary, /worktree/);
	assert.equal(formatVerificationSummary({ verifyLog: "fallback log line" }), "fallback log line");

	assert.equal(readableRollbackReason({ lastRollbackReason: "启动自检超时", rollbackReason: "旧原因" }), "启动自检超时");
	assert.equal(readableRollbackReason({ lastRollbackReason: null, rollbackReason: "用户撤回" }), "用户撤回");
	assert.equal(readableRollbackReason({}), "");

	assert.equal(
		readableEvidence({ evidenceSummary: "两次同类用户补充或纠正提出相同要求。", evidence: "旧字段", evidenceRef: "w1/c1/e1" }),
		"两次同类用户补充或纠正提出相同要求。",
	);
	assert.equal(readableEvidence({ evidence: ["证据一", "证据二"] }), "证据一；证据二");
	assert.equal(readableEvidence({ evidenceRef: "w1/c1/e1" }), "已关联近期真实对话与执行依据。");
});

test("真实临时服务 + 真浏览器全栈 A+B+C+D 闭环与 4 张实拍截图", { timeout: 150_000 }, async (t) => {
	const chromePath = findChromeExecutable(chromium.executablePath());
	assert.ok(chromePath, "需要本机 Chrome 才能运行真浏览器联调测试");
	assert.ok(existsSync(join(ROOT_DIR, "apps/web/dist/index.html")), "请先运行 npm run build -w @pi-assistant/web");

	const { makeTempRun, startTempServer, browserEnv, cleanupTempRun } = await import("../../../e2e/fixtures/temp-server.mjs");
	const run = makeTempRun("pia-one-agent-live-");
	const startupFile = join(run.runDir, "startup.json");
	const srv = startTempServer({
		root: ROOT_DIR,
		port: 0,
		run,
		extra: { PIA_TEST_STARTUP_FILE: startupFile },
	});
	let browser: import("playwright-core").Browser | undefined;

	t.after(async () => {
		await browser?.close().catch(() => {});
		await srv.stop().catch(() => {});
		cleanupTempRun(run);
	});

	const deadline = Date.now() + 30_000;
	let port = 0;
	while (Date.now() < deadline) {
		if (existsSync(startupFile)) {
			try {
				const meta = JSON.parse(readFileSync(startupFile, "utf8")) as { port?: number };
				if (meta.port) {
					port = meta.port;
					break;
				}
			} catch {
				/* 文件正在原子写入 */
			}
		}
		await delay(100);
	}
	assert.ok(port > 0, `临时服务未能启动：${srv.logs()}`);
	const baseUrl = `http://127.0.0.1:${port}`;

	const apiJson = async (path: string, init?: RequestInit) => {
		const res = await fetch(`${baseUrl}${path}`, init);
		return { status: res.status, data: await res.json() };
	};
	const postJson = (path: string, body: unknown, method = "POST") =>
		apiJson(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const waitUntil = async <T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000, label = "等待条件超时"): Promise<T> => {
		const end = Date.now() + timeoutMs;
		while (Date.now() < end) {
			const res = await fn();
			if (res) return res;
			await delay(100);
		}
		throw new Error(label);
	};

	assert.equal((await postJson("/api/agents", { name: "经典助理" })).status, 200);
	assert.equal((await postJson("/api/settings", { onboarded: true }, "PUT")).status, 200);

	mkdirSync(ARTIFACT_DIR, { recursive: true });
	browser = await chromium.launch({ executablePath: chromePath, headless: true, env: browserEnv(run) });
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
	const page = await context.newPage();
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	const httpErrors: string[] = [];
	page.on("pageerror", (e) => pageErrors.push(e.message));
	page.on("response", (res) => {
		if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
	});
	page.on("console", (m) => {
		if (m.type() === "error") consoleErrors.push(m.text());
	});

	// 1. 初始关闭态：经典多助理零破坏
	await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
	await page.getByTestId("main-conversation").waitFor({ state: "visible", timeout: 20_000 });
	assert.equal(await page.getByTestId("oa-live-shell").count(), 0, "默认关闭态不能渲染新版唯一主会话壳");

	// 2. 通过「设置 › 聊天与输入」开启新版并断言极简左栏
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.locator(".pa-settings-page").waitFor({ state: "visible", timeout: 10_000 });
	await page.locator('.pa-settings-page [data-tab="chat"]').click();
	await page.getByTestId("one-agent-mode-toggle").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("one-agent-mode-live").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="one-agent-mode-live"]')?.getAttribute("aria-checked") === "true");
	await page.keyboard.press("Escape");
	await page.getByTestId("oa-live-shell").waitFor({ state: "visible", timeout: 15_000 });

	const sidebarText = await page.getByTestId("oa-live-sidebar").innerText();
	assert.doesNotMatch(sidebarText, /新对话|最近聊过/);
	for (const label of [/聊天/, /正在做的事/, /关于我/, /设置/, /切回经典模式/]) assert.match(sidebarText, label);

	const sendText = async (txt: string) => {
		await page.getByTestId("oa-live-composer").fill(txt);
		await page.getByTestId("oa-live-send-btn").click();
	};

	// 3. 算术秒答 + 润色短答不立项
	await sendText("20 的 15% 是多少？");
	await page.waitForFunction(() => document.body.innerText.includes("20 的 15% 是多少？") && /\b3\b/.test(document.body.innerText), { timeout: 15_000 });
	await sendText("润色：这个导出现在快多了，大家直接用吧");
	await page.waitForFunction(() => document.body.innerText.includes("这个导出现在快多了，大家直接用吧"), { timeout: 15_000 });
	const workAfterShort = (await apiJson("/api/one-agent/work")).data;
	assert.equal(workAfterShort.tasks.length, 0);
	assert.equal(workAfterShort.deliverables.length, 0);

	// 4. 双方案 A/B 独立建单与单次确认卡 + 截图 1
	await page.getByTestId("oa-live-nav-about").click();
	await page.getByTestId("oa-live-autonomy-draft-ask").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="oa-live-autonomy-draft-ask"]')?.getAttribute("aria-checked") === "true");
	await page.getByTestId("oa-live-nav-chat").click();

	await sendText("方案 A：起草一份周五发布会提纲");
	await page.waitForFunction(() => document.querySelectorAll('[data-testid^="oa-live-decision-"]').length >= 1, { timeout: 15_000 });
	await sendText("方案 B：起草一份客户答谢信");
	await page.waitForFunction(() => document.querySelectorAll('[data-testid^="oa-live-decision-"]').length >= 2, { timeout: 15_000 });

	const workBoth = (await apiJson("/api/one-agent/work")).data;
	assert.equal(workBoth.tasks.length, 2);
	const taskA = workBoth.tasks.find((x: { title: string }) => x.title.includes("方案 A"));
	const taskB = workBoth.tasks.find((x: { title: string }) => x.title.includes("方案 B"));
	assert.ok(taskA && taskB && taskA.id !== taskB.id);
	await page.screenshot({ path: join(ARTIFACT_DIR, "live-chat-1440-light.png") });

	// 5. 单停 A 不停 B → 翻篇 → B 确认交付，A 仍保持暂停
	await page.getByTestId("oa-live-pulse-pill").click();
	await page.getByTestId("oa-live-work-panel").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId(`oa-live-pause-${taskA.id}`).click();
	await page.getByTestId(`oa-live-resume-${taskA.id}`).waitFor({ state: "visible", timeout: 10_000 });
	const workAfterPauseA = (await apiJson("/api/one-agent/work")).data;
	assert.equal(workAfterPauseA.tasks.find((x: { id: string }) => x.id === taskA.id)?.status, "paused");
	assert.equal(workAfterPauseA.tasks.find((x: { id: string }) => x.id === taskB.id)?.status, "blocked");

	await page.getByTestId("oa-live-turn-page-btn").click();
	await page.getByTestId("oa-live-turn-divider").first().waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId(`oa-live-decide-confirm-${taskB.pendingDecision.decisionId}`).click();
	await page.waitForFunction(() => document.querySelectorAll('[data-testid^="oa-live-deliv-"]').length >= 1, { timeout: 15_000 });
	const workAfterDeliverB = (await apiJson("/api/one-agent/work")).data;
	assert.equal(workAfterDeliverB.tasks.find((x: { id: string }) => x.id === taskA.id)?.status, "paused");
	assert.equal(workAfterDeliverB.deliverables.length, 1);
	const delivB = workAfterDeliverB.deliverables[0];

	// 6. 「关于我」切回直接办 + 习惯增改删即时生效 + 无证据复盘返回 200 且零占位
	await page.getByTestId("oa-live-nav-about").click();
	await page.getByTestId("oa-live-autonomy-draft-auto").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="oa-live-autonomy-draft-auto"]')?.getAttribute("aria-checked") === "true");

	await page.getByTestId("oa-live-add-habit-btn").click();
	await page.getByTestId("oa-live-new-habit-input").fill("对外文案尽量简短");
	await page.getByTestId("oa-live-new-habit-save").click();
	await page.waitForFunction(() => document.body.innerText.includes("对外文案尽量简短"), { timeout: 10_000 });
	const customHabit = (await apiJson("/api/one-agent/about")).data.habits.find((h: { text: string }) => h.text === "对外文案尽量简短");
	assert.ok(customHabit);

	await page.getByTestId(`oa-live-habit-edit-${customHabit.id}`).click();
	await page.getByTestId("oa-live-edit-habit-input").fill("回复优先给三点结论");
	await page.getByTestId("oa-live-edit-habit-save").click();
	await page.waitForFunction(() => document.body.innerText.includes("回复优先给三点结论"), { timeout: 10_000 });
	await page.getByTestId(`oa-live-habit-del-${customHabit.id}`).click();
	await page.waitForFunction(() => !document.body.innerText.includes("回复优先给三点结论"), { timeout: 10_000 });

	await page.getByTestId("oa-live-review-evolutions").click();
	await page.getByTestId("oa-live-toast").waitFor({ state: "visible", timeout: 10_000 });
	assert.equal(await page.locator('[data-testid^="oa-live-evo-"]').count(), 0, "无真实证据绝不造占位复盘卡");
	assert.equal(await page.getByTestId("oa-live-self-patches").count(), 0, "无软件改进候选绝不占位");

	// 7. 主入口真实分块上传 + 带附件发消息交付，验证成品正文含上传材料内容
	await page.getByTestId("oa-live-nav-chat").click();
	const attachToken = "OA-UPLOAD-9527";
	const uploadFile = join(run.runDir, "project-brief.txt");
	writeFileSync(uploadFile, `星海计划材料摘要：请保留核对标记 ${attachToken} 并整理成交付稿。`, "utf8");
	await page.getByTestId("oa-live-file-input").setInputFiles(uploadFile);
	await page.getByTestId("oa-live-attachments").waitFor({ state: "visible", timeout: 10_000 });
	assert.match(await page.getByTestId("oa-live-attachments").innerText(), /project-brief\.txt/);
	await sendText("请整理这份材料");
	const attachDeliv = await waitUntil(async () => {
		const list = (await apiJson("/api/one-agent/deliverables")).data.deliverables as { id: string; title: string }[];
		return list.find((d) => d.title.includes("请整理这份材料"));
	}, 20_000, "带附件发送未能按时立项并交付成品");
	const attachDetail = (await apiJson(`/api/one-agent/deliverables/${attachDeliv.id}`)).data as { body?: string };
	assert.match(attachDetail.body ?? "", new RegExp(attachToken), "附件成品正文必须真实包含上传材料内容");

	// 8. 正在做的事全页：展开 B 成品 → 接着改这版保留原版 → 深色模式 + 设为样板 + 截图 2
	await page.getByTestId("oa-live-nav-work").click();
	await page.getByTestId(`oa-live-deliv-toggle-${delivB.id}`).click();
	await page.getByTestId(`oa-live-deliv-body-${delivB.id}`).waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId(`oa-live-deliv-continue-${delivB.id}`).click();
	await page.getByTestId("oa-live-revise-bar").waitFor({ state: "visible", timeout: 10_000 });
	await sendText("补充一段结尾感谢语");
	await waitUntil(async () => {
		const list = (await apiJson("/api/one-agent/deliverables")).data.deliverables as { id: string }[];
		return list.length >= 3;
	}, 20_000, "续改成品未按时交付");

	await page.getByTestId("oa-live-nav-work").click();
	await page.waitForFunction(() => document.querySelectorAll('[data-testid^="oa-live-deliv-toggle-"]').length >= 3, { timeout: 10_000 });
	await page.getByTestId("oa-live-theme-toggle").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="oa-live-shell"]')?.getAttribute("data-mode") === "dark");
	await page.getByTestId(`oa-live-deliv-reuse-${delivB.id}`).click();
	await page.getByTestId(`oa-live-deliv-tpl-${delivB.id}`).waitFor({ state: "visible", timeout: 10_000 });
	await page.screenshot({ path: join(ARTIFACT_DIR, "live-work-1440-dark.png") });
	await page.getByTestId("oa-live-theme-toggle").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="oa-live-shell"]')?.getAttribute("data-mode") === "light");

	// 9. 真实自主复盘全闭环（采纳 → 截图 3 → 退回）+ 软件改进候选真实 HTTP 契约联调（403 拦截 + 合规提案展示）
	assert.equal((await postJson("/api/one-agent/autonomy/draft", { level: "ask" }, "PATCH")).status, 200);
	for (const sampleTitle of ["复盘样本一：起草项目周报", "复盘样本二：起草上线清单"]) {
		const created = await postJson("/api/one-agent/messages", { clientId: `evo-src-${Date.now()}-${Math.random()}`, mode: "new", text: sampleTitle });
		assert.equal(created.status, 200);
		const noted = await postJson(`/api/one-agent/work/${created.data.workItem.id}/note`, { text: "短句优先", expectedRevision: created.data.workItem.revision });
		assert.equal(noted.status, 200);
	}
	assert.equal((await postJson("/api/one-agent/autonomy/draft", { level: "auto" }, "PATCH")).status, 200);

	// 9a. 隔离软件改进候选：触碰安全核路径必返 403 immutable_core_protected
	const blockedPatch = await postJson("/api/one-agent/self-patches/propose", {
		title: "越界测试",
		problem: "尝试改动密钥模块",
		diagnosis: "应被安全核直接拦截",
		targetFiles: ["packages/server/src/secrets.ts"],
		patchDiff: "diff --git a/packages/server/src/secrets.ts b/packages/server/src/secrets.ts\n--- a/packages/server/src/secrets.ts\n+++ b/packages/server/src/secrets.ts\n@@ -1 +1 @@\n-a\n+b\n",
	});
	assert.equal(blockedPatch.status, 403);
	assert.equal(blockedPatch.data.code, "immutable_core_protected");

	// 9b. 提交 1 条合规文本补丁（仅入临时数据库，不修改工作仓）
	const validPatch = await postJson("/api/one-agent/self-patches/propose", {
		title: "优化长文成品段落排版",
		problem: "长篇成品在窄屏下的段落说明略紧凑",
		diagnosis: "适当放宽说明文字的段前距并补充样式检查",
		targetFiles: ["feature-note.txt"],
		patchDiff: "diff --git a/feature-note.txt b/feature-note.txt\n--- a/feature-note.txt\n+++ b/feature-note.txt\n@@ -1 +1 @@\n-old\n+new\n",
	});
	assert.equal(validPatch.status, 200);
	assert.equal(validPatch.data.status, "proposed");
	const patchId = validPatch.data.id as string;

	await page.getByTestId("oa-live-nav-about").click();
	await page.getByTestId("oa-live-about").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("oa-live-review-evolutions").click();

	const habitEvo = await waitUntil(async () => {
		const list = (await apiJson("/api/one-agent/evolutions")).data.evolutions as { id: string; kind?: string; evidenceSummary?: string }[];
		return list.find((e) => e.kind === "habit_rule");
	}, 10_000, "连续两次同类补充未生成真实复盘候选");

	const evoCard = page.getByTestId(`oa-live-evo-${habitEvo.id}`);
	await evoCard.waitFor({ state: "visible", timeout: 10_000 });
	assert.match(await evoCard.innerText(), /两次/, "复盘卡片必须展示真实后端依据文案");

	// 采纳复盘候选并断言状态变「已采纳生效」且习惯真实落库
	await page.getByTestId(`oa-live-evo-apply-${habitEvo.id}`).click();
	await page.waitForFunction(
		(eid: string) => document.querySelector(`[data-testid="oa-live-evo-status-${eid}"]`)?.textContent?.includes("已采纳生效"),
		habitEvo.id,
		{ timeout: 10_000 },
	);
	const aboutAfterApply = (await apiJson("/api/one-agent/about")).data as { habits: { text: string }[] };
	assert.ok(aboutAfterApply.habits.some((h) => h.text === "优先用短句表达。"), "采纳复盘后习惯必须真实落库");

	// 校验软件改进候选卡片、默认收起的安全核折叠明细与验证按钮，且可见界面零工程路径黑话
	await page.getByTestId("oa-live-self-patches").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId(`oa-live-patch-verify-${patchId}`).waitFor({ state: "visible", timeout: 10_000 });
	const detailsOpen = await page.getByTestId("oa-live-core-rules-details").evaluate((el) => (el as HTMLDetailsElement).open);
	assert.equal(detailsOpen, false, "安全核保护明细必须默认收起");
	const aboutText = await page.getByTestId("oa-live-about").innerText();
	assert.doesNotMatch(aboutText, JARGON_RE, "关于我可见界面不能露出工程路径或工程黑话");

	// 滚动到底部使复盘候选区与软件改进候选区（含保护说明与验证按钮）完整同屏，截取第 4 张高清实拍图
	await page.locator('[data-testid="oa-live-about"] .oa-page-scroll').evaluate((el) => {
		el.scrollTop = el.scrollHeight;
	});
	await delay(150);
	await page.screenshot({ path: join(ARTIFACT_DIR, "live-about-evolution-1440-light.png") });

	// 点击「退回原样」，断言状态变「已退回」且习惯干净撤销
	await page.getByTestId(`oa-live-evo-revert-${habitEvo.id}`).click();
	await page.waitForFunction(
		(eid: string) => document.querySelector(`[data-testid="oa-live-evo-status-${eid}"]`)?.textContent?.includes("已退回"),
		habitEvo.id,
		{ timeout: 10_000 },
	);
	const aboutAfterRevert = (await apiJson("/api/one-agent/about")).data as { habits: { text: string }[] };
	assert.ok(!aboutAfterRevert.habits.some((h) => h.text === "优先用短句表达。"), "退回复盘后对应习惯必须干净撤销");

	// 10. 拉起生产全屏双栏「设置」并正常 Esc 关闭
	await page.getByTestId("oa-live-open-settings").click();
	await page.locator(".pa-settings-page").waitFor({ state: "visible", timeout: 10_000 });
	assert.ok((await page.locator(".pa-settings-page").innerText()).includes("模型与渠道"));
	await page.keyboard.press("Escape");
	await page.locator(".pa-settings-page").waitFor({ state: "detached", timeout: 10_000 });

	// 11. 切回聊天核对无黑话，390×844 手机竖屏零溢出 + 截图 4 → 切回经典模式无损保留
	await page.getByTestId("oa-live-nav-chat").click();
	await page.getByTestId("oa-live-chat").waitFor({ state: "visible", timeout: 10_000 });
	assert.doesNotMatch(await page.getByTestId("oa-live-shell").innerText(), JARGON_RE, "新版主会话可见界面不能出现工程黑话");

	await page.setViewportSize({ width: 390, height: 844 });
	await delay(150);
	const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
	assert.ok(mobileOverflow <= 1, `手机竖屏不能横向溢出（实际溢出 ${mobileOverflow}px）`);
	await page.screenshot({ path: join(ARTIFACT_DIR, "live-mobile-390-light.png") });

	await page.getByTestId("oa-live-menu-btn").click();
	await page.getByTestId("oa-live-drawer").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("oa-live-switch-classic").click();
	await page.getByTestId("main-conversation").waitFor({ state: "visible", timeout: 15_000 });
	assert.equal(await page.getByTestId("oa-live-shell").count(), 0);

	const afterClose = (await apiJson("/api/one-agent/work")).data;
	assert.equal(afterClose.tasks.find((x: { id: string }) => x.id === taskA.id)?.status, "paused");
	assert.equal(afterClose.deliverables.length, 3);

	// 零容忍最终断言（已移除任何 404 豁免）
	assert.deepEqual(pageErrors, [], `页面不能出现未捕获异常：${pageErrors.join("; ")}`);
	assert.deepEqual(httpErrors, [], `页面不能出现任何 HTTP 错误：${httpErrors.join("; ")}`);
	assert.deepEqual(consoleErrors, [], `控制台不能出现任何错误：${consoleErrors.join("; ")}`);
});
