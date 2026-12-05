/** Real page/server/SDK + fake AGY; only synthetic data in this run's directory. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { seedArchivedToolHistory, seedCutBoundaryHistory } from "../packages/server/test/fixtures/compaction-archived-history.ts";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { stableShot } from "./fixtures/stable-shot.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = makeTempRun("pia-archived-compaction-");
const cutBoundary = process.argv.includes("--cut-boundary");
const out = artifactDir(cutBoundary ? "compaction-cut-boundary" : "compaction-archived-tail");
const scenario = join(run.runDir, "scenario"), trace = join(run.runDir, "trace.jsonl"), command = join(run.runDir, "fake-agy.cjs");
writeFileSync(scenario, "text");
writeFileSync(command, `#!/usr/bin/env node
const {execve}=require('node:process');
execve(${JSON.stringify(process.execPath)},[${JSON.stringify(process.execPath)},${JSON.stringify(join(root, "packages/server/test/fixtures/fake-agy.mjs"))},...process.argv.slice(2)],{...process.env,FAKE_AGY_SCENARIO_FILE:${JSON.stringify(scenario)},FAKE_AGY_TRACE:${JSON.stringify(trace)}});
`, { mode: 0o755 });
const port = await new Promise(resolve => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const base = `http://127.0.0.1:${port}`;
const j = async (path, method = "GET", body) => {
	const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	assert.ok(r.ok, `${method} ${path}: ${r.status} ${r.ok ? "" : await r.text()}`); return r.json();
};
const wait = async (fn, label) => {
	const end = Date.now() + 45_000;
	while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
	throw new Error(`等待超时：${label}`);
};
const start = () => startTempServer({ root, port, run, extra: { PIA_AGY_COMMAND: command, PIA_CLAUDE_COMMAND: "", PIA_CODEX_COMMAND: "", PIA_OPENCODE_COMMAND: "" } });
const ready = () => wait(async () => { try { return (await j("/api/models")).some(m => m.provider === "antigravity"); } catch { return false; } }, "临时服务注册假反重力");
let server, browser;
try {
	server = start(); await ready();
	await j("/api/settings", "PUT", { onboarded: true, skillSuggestEnabled: false });
	const agent = await j("/api/agents", "POST", { name: "归档后整理验证", model: { provider: "antigravity", id: "gemini-4-argon" } });
	const cid = agent.conversation_id;
	const idle = () => wait(async () => (await j("/api/agents")).find(a => a.id === agent.id).status === "idle", "本轮完成");
	await Promise.all(["建立合成会话", "并发补充要求"].map(text =>
		j(`/api/agents/${agent.id}/messages`, "POST", { text, conversationId: cid })));
	await idle();
	await server.stop();
	const dir = join(run.data, "agents", agent.id, "sessions");
	const sessions = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
	assert.equal(sessions.length, 1, "冷启动并发消息只能创建一份会话");
	const file = join(dir, sessions[0]);
	const history = SessionManager.open(file).getBranch();
	for (const marker of ["建立合成会话", "并发补充要求"]) assert.equal(history.filter(e => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(marker)).length, 1);
	(cutBoundary ? seedCutBoundaryHistory : seedArchivedToolHistory)(SessionManager.open(file));
	const previousCompactions = SessionManager.open(file).getBranch().filter(e => e.type === "compaction").length;
	const original = readFileSync(file);
	writeFileSync(scenario, cutBoundary ? "summary-or-text" : "summary"); server = start(); await ready();
	browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "zh-CN" });
	page.setDefaultTimeout(30_000);
	const errors = []; page.on("pageerror", e => errors.push(e.message));
	await page.goto(`${base}/?agent=${agent.id}`);
	if (cutBoundary) {
		await stableShot(page, page.getByTestId("main-conversation"), join(out, "before-compact.png"));
		const input = page.locator('[data-testid="main-conversation"] textarea:not(.pa-card textarea)');
		await input.fill("现在好了继续"); await input.press("Enter");
	} else {
		await page.getByTestId("context-ring").click(); await page.getByTestId("context-compact").click();
		const dialog = page.getByTestId("compact-dialog");
		await stableShot(page, dialog, join(out, "before-compact.png"));
		await page.getByTestId("compact-instructions").fill("保留停止部署和待验收事项");
		await page.getByTestId("compact-focus").click();
		await dialog.waitFor({ state: "hidden" });
		await page.getByTestId("context-ring").click();
	}
	const card = page.getByTestId("main-conversation").getByTestId("compaction-progress").last();
	await wait(async () => (await card.innerText()).includes("上下文已整理"), "整理完成进度卡");
	assert.doesNotMatch(await card.innerText(), /0 \/ 0/);
	await idle();
	await stableShot(page, cutBoundary ? page.getByTestId("main-conversation") : card, join(out, "after-compact.png"));
	await server.stop();
	assert.ok(readFileSync(file).subarray(0, original.length).equals(original), "整理只追加，原历史不删改");
	const manager = SessionManager.open(file);
	assert.equal(manager.getBranch().filter(e => e.type === "compaction").length, previousCompactions + 1);
	assert.match(manager.buildSessionProjection().messages.find(m => m.role === "compactionSummary").summary, /停止部署/);
	const turns = () => readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse).filter(e => e.event === "turn");
	const summaries = turns().filter(e => e.text.includes("<conversation>"));
	assert.ok(summaries.length > 0);
	assert.ok(turns().every(e => e.text.length <= 60_000), "实际假 AGY 收到的每一帧均在字符限制内");
	writeFileSync(scenario, cutBoundary ? "summary-or-text" : "text"); server = start(); await ready();
	await page.reload();
	await page.getByText("已连接", { exact: true }).waitFor();
	const box = page.locator('[data-testid="main-conversation"] textarea:not(.pa-card textarea)');
	await box.fill("继续验收，仍然停止部署"); await box.press("Enter");
	await wait(async () => (await j(`/api/agents/${agent.id}/messages?conversation=${cid}&limit=8`)).some(m => m.role === "assistant" && m.status === "done" && m.content.includes("继续验收，仍然停止部署")), "重启后模型成功回复");
	await idle();
	assert.equal(turns().filter(e => e.text.includes("<conversation>")).length, summaries.length, "重启续聊不重复整理");
	assert.match(turns().at(-1).text, /停止部署/);
	const messages = await j(`/api/agents/${agent.id}/messages?conversation=${cid}&limit=8`);
	assert.ok(!messages.some(m => m.status === "error"), JSON.stringify(messages.filter(m => m.status === "error")));
	const reply = messages.find(m => m.role === "assistant" && m.content.includes("继续验收，仍然停止部署"));
	const bubble = page.locator(`[data-mid="${reply.id}"]`);
	await bubble.waitFor(); await bubble.scrollIntoViewIfNeeded();
	assert.match(await bubble.innerText(), /继续验收，仍然停止部署/);
	await stableShot(page, page.getByTestId("main-conversation"), join(out, "after-restart.png"));
	assert.deepEqual(errors, []);
	console.log(`PASS：${cutBoundary ? "空前缀边界自动整理" : "已归档长工具轮"}经 ${summaries.length} 次假模型请求完成整理，原文保留，重启续聊成功。`);
} catch (error) {
	const page = browser?.contexts()[0]?.pages()[0];
	if (page) {
		writeFileSync(join(out, "failure.txt"), await page.locator("body").innerText());
		await page.screenshot({ path: join(out, "failure.png") });
	}
	throw error;
} finally {
	writeFileSync(join(out, "server.log"), server?.logs() ?? "");
	await browser?.close(); await server?.stop(); cleanupTempRun(run);
}
