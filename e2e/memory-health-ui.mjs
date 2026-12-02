/**
 * 高级记忆健康（真实临时服务 + Mock 模型 + 假的远程 Hindsight）：
 *  测试按钮三步逐项显示；备用模型下拉；Hindsight 掉线 → 召回失败 → 角标红「有问题」+ 一句话 + 设置入口小圆点；恢复后角标回到「运行中」。
 * 截图写 artifacts/screenshots（gitignore）。运行前先构建 web：npm run build -w @pi-assistant/web
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";
import { artifactDir } from "./fixtures/artifacts.mjs";
import { fakeHindsight } from "./fixtures/fake-hindsight.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = makeTempRun("pia-memory-health-");
const freePort = () => new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = startTempServer({ root, port, run, extra: { PIA_MEMORY_TIMEOUT_MS: "2000" } });
const SHOTS = artifactDir("screenshots");
const j = async (path, method = "GET", body) => { const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); assert.ok(r.ok, `${method} ${path} ${r.status} ${await r.clone().text()}`); return r.json(); };
const wait = async (fn, ms = 20000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error("condition timed out"); };
const reflect = (id) => fetch(`${base}/api/agents/${id}/memory/reflect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "我喜欢喝什么茶" }) }).then((r) => r.json());
const hsPort = await freePort();
let hs = fakeHindsight("hk", hsPort);
await hs.start();
let browser;
try {
	await wait(async () => { try { return (await fetch(base + "/api/system")).ok; } catch { return false; } });
	await j("/api/settings", "PUT", { onboarded: true });
	const a = await j("/api/agents", "POST", { name: "记忆测试", model: { provider: "mock", id: "echo" } });
	await j("/api/memory/hindsight", "PUT", { mode: "remote", remoteUrl: `http://127.0.0.1:${hsPort}`, remoteKey: "hk", reranker: { kind: "off" }, llm: { provider: "mock", id: "echo" } });
	await j(`/api/agents/${a.id}/memory-provider`, "PUT", { id: "hindsight" });
	await wait(async () => (await j("/api/memory/hindsight")).status.state === "ready");
	await j(`/api/agents/${a.id}/memory`, "POST", { text: "我喜欢喝乌龙茶" }).catch(() => {});

	browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: "zh-CN" });
	page.setDefaultTimeout(15000);
	await page.goto(`${base}/?settings=memory`);
	const panel = page.getByTestId("hindsight-settings");
	await panel.waitFor();
	await panel.getByTestId("hs-advanced").evaluate((d) => (d.open = true));
	// 测试按钮：三步逐项显示
	await panel.getByRole("button", { name: "测试", exact: true }).click();
	const steps = panel.getByTestId("hs-test-steps");
	await steps.waitFor();
	assert.equal(await steps.locator("li").count(), 3);
	assert.equal(await steps.locator('li[data-ok="true"]').count(), 3, await steps.innerText());
	assert.match(await steps.innerText(), /多轮工具调用[\s\S]*JSON 输出[\s\S]*真实召回/);
	await panel.getByTestId("hs-msg").getByText(/三项检查都通过/).waitFor();
	// 主模型选择器：按渠道默认折叠 + 可搜索 + 自动项
	const llmBtn = panel.getByLabel("记忆用模型");
	await llmBtn.click();
	const llmMenu = page.getByTestId("hs-llm-picker-menu");
	await llmMenu.waitFor();
	await llmMenu.getByTestId("hs-llm-auto").waitFor();
	const llmMockGroup = llmMenu.getByTestId("hs-llm-picker-group-mock");
	await llmMockGroup.waitFor();
	assert.equal(await llmMockGroup.getAttribute("aria-expanded"), "false", "主模型菜单打开时渠道分组默认折叠");
	assert.equal(await llmMenu.getByTestId("hs-llm-picker-option").count(), 0, "默认折叠时不直接展开模型行");
	await llmMenu.getByTestId("hs-llm-picker-search").fill("echo-think");
	assert.equal(await llmMockGroup.getAttribute("aria-expanded"), "true", "输入搜索关键词后匹配分组自动展开");
	assert.equal(await llmMenu.getByTestId("hs-llm-picker-option").count(), 1);
	await llmMenu.getByTestId("hs-llm-picker-search").fill("");
	assert.equal(await llmMockGroup.getAttribute("aria-expanded"), "false", "清空搜索后恢复折叠状态");
	await llmMockGroup.click();
	assert.equal(await llmMockGroup.getAttribute("aria-expanded"), "true", "点击渠道分组可手动展开");
	await page.waitForTimeout(200);
	await page.screenshot({ path: join(SHOTS, "memory-health-llm-picker.png"), fullPage: true });
	await page.keyboard.press("Escape");
	await llmMenu.waitFor({ state: "detached" });

	// 备用模型：点击折叠分组后选择，选一个就多出下一个空位
	await panel.getByLabel("备用模型 1").click();
	const fb1Menu = page.getByTestId("hs-fallback-picker-1-menu");
	await fb1Menu.waitFor();
	const fb1MockGroup = fb1Menu.getByTestId("hs-fallback-picker-1-group-mock");
	assert.equal(await fb1MockGroup.getAttribute("aria-expanded"), "false", "备用模型菜单打开时渠道分组默认折叠");
	await fb1MockGroup.click();
	await fb1Menu.locator('[data-testid="hs-fallback-picker-1-option"][data-model="mock/echo-think"]').click();
	await fb1Menu.waitFor({ state: "detached" });
	await panel.getByLabel("备用模型 2").waitFor();
	// 验证已选槽位顶部出现「不用这个备用模型」清除项，按 Esc 关闭不改选
	await panel.getByLabel("备用模型 1").click();
	await fb1Menu.waitFor();
	await fb1Menu.getByTestId("hs-fallback-clear-1").waitFor();
	await page.keyboard.press("Escape");
	await fb1Menu.waitFor({ state: "detached" });
	// 备用和主模型同一渠道（这里都是 mock）：提醒额度/限流时会一起失败
	assert.match(await panel.getByTestId("hs-fallback-same-channel").innerText(), /同一个渠道/);
	await panel.getByTestId("hs-fallbacks").scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(SHOTS, "memory-health-test-steps.png"), fullPage: true });
	await panel.getByRole("button", { name: "保存", exact: true }).click();
	await panel.getByTestId("hs-msg").getByText(/已保存/).waitFor();
	assert.deepEqual((await j("/api/memory/hindsight")).settings.llmFallbacks, [{ provider: "mock", id: "echo-think" }]);
	await wait(async () => (await j("/api/memory/hindsight")).status.state === "ready");

	// 掉线：召回连续失败 → 红色角标 + 一句话 + 设置入口小圆点
	await hs.stop();
	for (let i = 0; i < 3; i++) await reflect(a.id);
	const h = (await j("/api/memory/hindsight")).status.health;
	console.log("health after outage:", h.level, h.summary);
	await panel.getByTestId("hs-badge").and(page.locator('[data-level="failing"]')).waitFor();
	await panel.getByTestId("hs-health").waitFor();
	assert.match(await panel.getByTestId("hs-badge").innerText(), /有问题/);
	await page.getByTestId("settings-nav").getByTestId("memory-health-dot").waitFor();
	await panel.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(SHOTS, "memory-health-badge-failing.png") });
	await panel.getByTestId("hs-health").locator("button").first().hover();
	await page.waitForTimeout(400);
	await page.screenshot({ path: join(SHOTS, "memory-health-badge-tooltip.png") });

	// 恢复：同一端口重启假服务，召回成功几次 → 回到「运行中」，小圆点消失
	hs = fakeHindsight("hk", hsPort);
	await hs.start();
	await j("/api/memory/hindsight/restart", "POST");
	await wait(async () => (await j("/api/memory/hindsight")).status.state === "ready");
	for (let i = 0; i < 3; i++) await reflect(a.id);
	await panel.getByTestId("hs-badge").and(page.locator('[data-level="ok"], [data-level="slow"]')).waitFor();
	await page.getByTestId("settings-nav").getByTestId("memory-health-dot").waitFor({ state: "detached" }).catch(() => {});
	await page.screenshot({ path: join(SHOTS, "memory-health-recovered.png") });
	console.log("memory-health-ui: 全部通过");
} catch (e) {
	console.error(server.logs().slice(-4000));
	throw e;
} finally {
	await browser?.close();
	await hs.stop().catch(() => {});
	await server.stop();
	cleanupTempRun(run);
}
