/** Fake agy → real Codex login encoder/local SSE → fake Codex CLI, same conversation. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startMockCodex } from "../packages/server/test/fixtures/mock-codex-responses.ts";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { stableShot } from "./fixtures/stable-shot.mjs";
import { closeModelPanel, openModelMenu } from "./model-menu-flow.mjs";
import { resumableCompactionScenario } from "./resumable-compaction-flow.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = makeTempRun("pia-current-model-compact-");
const out = artifactDir(process.argv.includes("--oversized") ? "oversized-compaction" : "current-model-compaction");
const resume = process.argv.some(a => a.startsWith("--resume") || a === "--oversized") ? resumableCompactionScenario({ oversized: process.argv.includes("--oversized") }) : null;
const legacyFiles = Array.from({ length: 1200 }, (_, i) => `/synthetic/file-index-${i}/${"long-path-".repeat(8)}.ts`);
let sessionFile, beforeFileIndex;
const wireFile = join(run.runDir, "codex-wire.jsonl");
const scenarioFile = join(run.runDir, "codex-scenario");
const command = join(run.runDir, "fake-codex.cjs");
writeFileSync(scenarioFile, "ack");
writeFileSync(command, `#!/usr/bin/env node
const {execve}=require('node:process');
execve(${JSON.stringify(process.execPath)},[${JSON.stringify(process.execPath)},${JSON.stringify(join(root, "packages/server/test/fixtures/fake-codex.mjs"))},...process.argv.slice(2)],{...process.env,FAKE_CODEX_SCENARIO_FILE:${JSON.stringify(scenarioFile)},FAKE_CODEX_LOG:${JSON.stringify(wireFile)}});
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
let browser, server, codex, page;
try {
	codex = await startMockCodex(body => {
		const input = JSON.stringify(body.input);
		if (input.includes("<conversation>") || input.includes("<summary-to-shorten>")) {
			assert.equal(body.max_output_tokens, 2048, "Pi 1.7.0 Codex 摘要编码携带指定输出上限");
			assert.ok(!body.tools?.length);
			assert.doesNotMatch(input, /file-index-\d+/, "文件清单不能再次消耗摘要请求");
			if (resume) return resume.summary(input);
			return "已整理：项目代号青竹；保留停止部署的要求；a.ts 已修改，接下来验收。";
		}
		assert.equal(typeof body.max_output_tokens, "number");
		assert.ok(body.max_output_tokens >= 16 && body.max_output_tokens <= 32_000, "普通续聊输出上限在模型范围内");
		assert.match(input, /项目代号青竹/);
		assert.match(input, /继续验收/);
		return "继续验收 a.ts，项目代号青竹，保持停止部署。";
	});
	const start = () => startTempServer({ root, port, run, extra: {
		PIA_AGY_COMMAND: join(root, "packages/server/test/fixtures/fake-agy.mjs"),
		PIA_CLAUDE_COMMAND: "", PIA_CODEX_COMMAND: command, PIA_OPENCODE_COMMAND: "", PIA_TEST_CODEX_URL: codex.url,
	} });
	server = start();
	await wait(async () => { try { return (await fetch(base + "/api/system")).ok; } catch { return false; } }, "启动临时服务");
	await j("/api/settings", "PUT", { onboarded: true, skillSuggestEnabled: false });
	await wait(async () => (await j("/api/models")).some(m => m.provider === "openai-codex" && m.contextWindow === 150_000), "注册本地 Codex 登录协议");
	await wait(async () => (await j("/api/models")).some(m => m.provider === "antigravity"), "注册假反重力");
	const login = { id: "openai-codex" };
	const agent = await j("/api/agents", "POST", { name: "当前模型整理验证", model: { provider: "antigravity", id: "claude-sonnet-5-5" } });
	const cid = agent.conversation_id;
	const agentNow = async () => (await j("/api/agents")).find(a => a.id === agent.id);
	for (let i = 0; i < (resume ? 8 : 4); i++) {
		await j(`/api/agents/${agent.id}/messages`, "POST", { text: `第${i}段：项目代号青竹；停止部署；a.ts 已修改。` + Array.from({ length: 1800 }, (_, k) => `段落${i}-${k}中文细节。`).join(""), conversationId: cid });
		await wait(async () => (await agentNow()).status === "idle", `假反重力第${i}轮完成`);
	}
	if (!resume) {
		// Only this run's stopped temporary session is seeded; no production data or credentials.
		await server.stop();
		const dir = join(run.data, "agents", agent.id, "sessions");
		sessionFile = join(dir, readdirSync(dir).find(name => name.endsWith(".jsonl")));
		const manager = SessionManager.open(sessionFile);
		const first = manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
		assert.ok(first);
		manager.appendCompaction("项目代号青竹；停止部署；a.ts 已修改；继续验收。\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n" + legacyFiles.map(p => `读取：${p}`).join("\n"), first.id, 100000, { readFiles: legacyFiles });
		manager.appendCustomEntry("synthetic-file-index-fixture", {});
		beforeFileIndex = readFileSync(sessionFile);
		server = start();
		await wait(async () => { try { return (await j("/api/models")).some(m => m.provider === "openai-codex"); } catch { return false; } }, "重开含旧文件清单的临时对话");
	}
	browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "zh-CN" });
	page.setDefaultTimeout(25_000);
	const errors = []; page.on("pageerror", e => errors.push(e.message));
	await page.goto(`${base}/?agent=${agent.id}`);
	const menu = await openModelMenu(page);
	await page.getByTestId("model-search").fill("gpt-6-astra");
	await menu.locator(`[data-testid=model-option][data-model="${login.id}/gpt-6-astra"]`).first().click();
	await wait(async () => (await agentNow()).model.provider === login.id, "保存切换后的当前模型");
	await closeModelPanel(page);
	await page.getByTestId("context-ring").click();
	await page.getByTestId("context-compact").click();
	const dialog = page.getByTestId("compact-dialog");
	await stableShot(page, dialog, join(out, "before-compact.png"));
	await page.getByTestId("compact-instructions").fill("保留代号、停止指令和待办");
	await page.getByTestId("compact-focus").click();
	assert.equal(await page.getByTestId("compact-question").count(), 0, "整理自动开始，不再等待提问卡");
	if (resume) {
		await resume.verify({ page, dialog, j, cid, out, wait, before: process.argv.includes("--resume-before"), restart: async () => {
			await server.stop(); server = start();
			await wait(async () => { try { return (await j("/api/models")).some(m => m.provider === "openai-codex"); } catch { return false; } }, "重启临时服务");
		} });
		assert.deepEqual(errors, []);
	} else {
		await dialog.waitFor({ state: "hidden" });
		await page.getByTestId("context-ring").click();
		const summaries = codex.seen.filter(r => JSON.stringify(r.input).includes("<conversation>"));
		assert.ok(summaries.length >= 2);
		assert.ok(summaries.every(r => r.model === "gpt-6-astra"));
		assert.match(JSON.stringify(summaries.at(-1).input), /已整理：项目代号青竹/);
		await server.stop();
		const persisted = readFileSync(sessionFile);
		assert.ok(persisted.subarray(0, beforeFileIndex.length).equals(beforeFileIndex), "整理不能重写原始档案");
		const reopened = SessionManager.open(sessionFile);
		const compacted = reopened.getBranch().findLast(e => e.type === "compaction");
		assert.deepEqual(compacted.details.readFiles, legacyFiles);
		assert.ok(compacted.summary.length < 2048);
		assert.match(compacted.summary, /history_read.*latest-compaction/);
		server = start();
		await wait(async () => { try { return (await j("/api/models")).some(m => m.provider === "openai-codex"); } catch { return false; } }, "重开整理后的临时对话");
		const box = page.locator('[data-testid="main-conversation"] textarea:not(.pa-card textarea)');
		await box.fill("继续验收"); await box.press("Enter");
		await page.getByTestId("main-conversation").getByText("继续验收 a.ts，项目代号青竹，保持停止部署。", { exact: true }).waitFor();
		assert.equal((await agentNow()).conversation_id, cid);
		await stableShot(page, page.locator('[data-testid="main-conversation"]'), join(out, "after-continue.png"));
		// Chinese history + default tools: handoff bytes exceed the window while tokens fit.
		await j(`/api/agents/${agent.id}/messages`, "POST", { text: "继续验收：本机交接标记" + "中".repeat(20_000), conversationId: cid });
		await wait(async () => (await agentNow()).status === "idle", "登录渠道补充中文历史");
		const handoff = await j(`/api/agents/${agent.id}/messages?conversation=${cid}&limit=6`);
		writeFileSync(join(out, 'handoff-source.json'), JSON.stringify(handoff.map(m => ({role:m.role,status:m.status,chars:m.content?.length,head:m.content?.slice(0,120),meta:m.meta})),null,2));
		assert.ok(!handoff.some(m => m.role === 'user' && m.content?.includes('本机交接标记') && m.meta?.delivery === 'failed'), '登录中文交接输入必须成功发送，不能以 delivery:failed 继续执行后续交接断言');
		const cliMenu = await openModelMenu(page);
		await page.getByTestId("model-search").fill("gpt-6.1-sol");
		await cliMenu.locator('[data-testid=model-option][data-model="codex/gpt-6.1-sol"]').first().click();
		await wait(async () => (await agentNow()).model.provider === "codex", "切换本机 Codex");
		await closeModelPanel(page);
		await box.fill("本机 Codex 继续验收" + "中".repeat(70_000)); await box.press("Enter");
		await page.getByTestId("main-conversation").getByText("本机 Codex 已接手，继续验收。", { exact: true }).waitFor();
		await wait(async () => (await agentNow()).status === "idle", "本机 Codex 完成");
		const wire = readFileSync(wireFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
		const threadStart = wire.findLast(row => row.method === "thread/start").params;
		const turn = wire.findLast(row => row.method === "turn/start").params;
		const cliModel = (await j("/api/models")).find(m => m.provider === "codex" && m.id === "gpt-6.1-sol");
		assert.ok(Buffer.byteLength(JSON.stringify({ ...threadStart, ...turn })) > cliModel.contextWindow, "覆盖旧字节/token误拦");
		assert.match(JSON.stringify(turn.input), /项目代号青竹/);
		assert.match(JSON.stringify(turn.input), /本机交接标记/);
		assert.match(JSON.stringify(turn.input), /本机 Codex 继续验收/);
		const tools = new Set(threadStart.dynamicTools.map(({ name }) => name));
		assert.ok(["activate_tools", "bash", "read"].every(name => tools.has(name)) && ![...tools].some(name => name.startsWith("browser_")), `首轮工具应保留核心工具和按需入口，不暴露延迟浏览器工具：${[...tools].join(", ")}`);
		assert.equal((await agentNow()).conversation_id, cid);
		await stableShot(page, page.locator('[data-testid="main-conversation"]'), join(out, "after-cli-handoff.png"));
		assert.deepEqual(errors, []);
		writeFileSync(join(out, "result.json"), JSON.stringify({ summaryRequests: summaries.length, sameConversation: true, protocols: ["openai-codex-responses", "codex-app-server"], cliTools: threadStart.dynamicTools.length, fileIndexRecords: legacyFiles.length, reopened: true, realAccounts: false }, null, 2));
		console.log(`PASS：反重力 → Codex 登录协议 → 本机 Codex，${summaries.length} 段整理、${threadStart.dynamicTools.length} 个工具，${legacyFiles.length} 条文件索引重开保留、原对话续聊。截图：${out}`);
	}
	const messages = await j(`/api/agents/${agent.id}/messages?conversation=${cid}&limit=500`);
	assert.ok(messages.every(m => m.meta?.kind !== "question"), "整个整理过程不生成提问卡");
} catch (error) {
	console.error(server?.logs().slice(-4000));
	if (page) await page.screenshot({ path: join(out, "failure.png") }).catch(() => {});
	throw error;
} finally {
	await browser?.close(); await server?.stop(); codex?.close(); cleanupTempRun(run);
	resume?.release();
}
