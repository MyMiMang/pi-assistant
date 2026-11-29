/** Fake agy → real Codex login encoder backed by local SSE → same conversation continues. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startMockCodex } from "../packages/server/test/fixtures/mock-codex-responses.ts";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { stableShot } from "./fixtures/stable-shot.mjs";
import { closeModelPanel, openModelMenu } from "./model-menu-flow.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = makeTempRun("pia-current-model-compact-");
const out = artifactDir("current-model-compaction");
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
		assert.equal(body.max_output_tokens, undefined);
		const input = JSON.stringify(body.input);
		if (input.includes("<conversation>")) {
			assert.ok(!body.tools?.length);
			return "已整理：项目代号青竹；保留停止部署的要求；a.ts 已修改，接下来验收。";
		}
		assert.match(input, /项目代号青竹/);
		assert.match(input, /继续验收/);
		return "继续验收 a.ts，项目代号青竹，保持停止部署。";
	});
	server = startTempServer({ root, port, run, extra: {
		PIA_AGY_COMMAND: join(root, "packages/server/test/fixtures/fake-agy.mjs"),
		PIA_CLAUDE_COMMAND: "", PIA_CODEX_COMMAND: "", PIA_OPENCODE_COMMAND: "", PIA_TEST_CODEX_URL: codex.url,
	} });
	await wait(async () => { try { return (await fetch(base + "/api/system")).ok; } catch { return false; } }, "启动临时服务");
	await j("/api/settings", "PUT", { onboarded: true, skillSuggestEnabled: false });
	await wait(async () => (await j("/api/models")).some(m => m.provider === "openai-codex" && m.contextWindow === 150_000), "注册本地 Codex 登录协议");
	await wait(async () => (await j("/api/models")).some(m => m.provider === "antigravity"), "注册假反重力");
	const login = { id: "openai-codex" };
	const agent = await j("/api/agents", "POST", { name: "当前模型整理验证", model: { provider: "antigravity", id: "claude-sonnet-5-5" } });
	const cid = agent.conversation_id;
	const agentNow = async () => (await j("/api/agents")).find(a => a.id === agent.id);
	for (let i = 0; i < 4; i++) {
		await j(`/api/agents/${agent.id}/messages`, "POST", { text: `第${i}段：项目代号青竹；停止部署；a.ts 已修改。` + "中".repeat(18_000), conversationId: cid });
		await wait(async () => (await agentNow()).status === "idle", `假反重力第${i}轮完成`);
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
	const question = page.getByTestId("compact-question");
	await question.waitFor();
	assert.doesNotMatch(await question.innerText(), /请选择.*模型|选定后还需/);
	assert.match(await question.innerText(), /当前模型/);
	await stableShot(page, dialog, join(out, "current-model-batches.png"));
	await question.getByRole("button", { name: "继续整理", exact: true }).click();
	await dialog.waitFor({ state: "hidden" });
	await page.getByTestId("context-ring").click();
	const summaries = codex.seen.filter(r => JSON.stringify(r.input).includes("<conversation>"));
	assert.ok(summaries.length >= 2);
	assert.ok(summaries.every(r => r.model === "gpt-6-astra"));
	assert.match(JSON.stringify(summaries[1].input), /已整理：项目代号青竹/);
	const box = page.locator('[data-testid="main-conversation"] textarea:not(.pa-card textarea)');
	await box.fill("继续验收"); await box.press("Enter");
	await page.getByTestId("main-conversation").getByText("继续验收 a.ts，项目代号青竹，保持停止部署。", { exact: true }).waitFor();
	assert.equal((await agentNow()).conversation_id, cid);
	await stableShot(page, page.locator('[data-testid="main-conversation"]'), join(out, "after-continue.png"));
	assert.deepEqual(errors, []);
	writeFileSync(join(out, "result.json"), JSON.stringify({ summaryRequests: summaries.length, sameConversation: true, protocol: "openai-codex-responses", realAccounts: false }, null, 2));
	console.log(`PASS：反重力 → Codex 登录协议，${summaries.length} 段整理并在原对话续聊。截图：${out}`);
} catch (error) {
	console.error(server?.logs().slice(-4000));
	if (page) await page.screenshot({ path: join(out, "failure.png") }).catch(() => {});
	throw error;
} finally {
	await browser?.close(); await server?.stop(); codex?.close(); cleanupTempRun(run);
}
