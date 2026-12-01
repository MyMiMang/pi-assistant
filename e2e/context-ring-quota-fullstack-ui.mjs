// Real HTTP/WS server + offline fake Codex; never intercept /api/quota responses.
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";
import { artifactDir } from "./fixtures/artifacts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = artifactDir("context-ring-quota-fullstack");
const run = makeTempRun("pia-quota-fullstack-");
const wire = join(run.runDir, "wire.jsonl");
const command = join(run.runDir, "fake-codex.cjs");
writeFileSync(command, `#!/usr/bin/env node
const {execve}=require('node:process');
execve(${JSON.stringify(process.execPath)},[${JSON.stringify(process.execPath)},${JSON.stringify(join(root, "packages/server/test/fixtures/fake-codex.mjs"))},...process.argv.slice(2)],{...process.env,FAKE_CODEX_LOG:${JSON.stringify(wire)},FAKE_CODEX_SCENARIO:'ack'});
`, { mode: 0o755 });
const port = await new Promise(resolve => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const base = `http://127.0.0.1:${port}`;
const wait = async (fn, label) => {
	const end = Date.now() + 30_000;
	while (Date.now() < end) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
	throw new Error(`等待超时：${label}`);
};
const json = async (path, method = "GET", body) => {
	const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	assert.ok(response.ok, `${method} ${path}: ${response.status}`);
	return response.json();
};
let server, browser;
const errors = [], requests = [], external = [];
try {
	server = startTempServer({ root, port, run, extra: { PIA_CODEX_COMMAND: command, PIA_CLAUDE_COMMAND: "", PIA_AGY_COMMAND: "", PIA_OPENCODE_COMMAND: "" } });
	await wait(async () => { try { return (await fetch(base + "/api/system")).ok; } catch { return false; } }, "真实临时服务");
	await json("/api/settings", "PUT", { onboarded: true, modelSetupDone: true, skillSuggestEnabled: false });
	await wait(async () => (await json("/api/models")).some(model => model.provider === "codex"), "假 Codex 注册");
	const models = await json("/api/models");
	const model = models.find(item => item.provider === "codex");
	const mockModel = models.find(item => item.provider === "mock");
	assert.ok(mockModel);
	const codex = await json("/api/agents", "POST", { name: "额度 Codex", model: { provider: "codex", id: model.id } });
	const mock = await json("/api/agents", "POST", { name: "额度 Mock", model: { provider: "mock", id: mockModel.id } });
	browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
	// Only deny external destinations; local HTTP/WS, including quota, goes through unchanged.
	await context.route(url => /^https?:/.test(url.protocol) && url.origin !== base, route => { external.push(route.request().url()); return route.abort(); });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	page.on("pageerror", error => errors.push(error.message));
	page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/quota")) requests.push({ method: request.method(), url: request.url(), body: request.postDataJSON() }); });
	await page.goto(`${base}/?agent=${codex.id}`);
	await page.getByTestId("context-ring").waitFor();
	await page.waitForLoadState("networkidle");
	assert.equal(requests.length, 0, "未点开圆圈不请求额度");
	const received = page.waitForResponse(response => new URL(response.url()).pathname === "/api/quota");
	await page.getByTestId("context-ring").click();
	const response = await received;
	assert.equal(response.status(), 200);
	const snapshot = await response.json();
	assert.equal(snapshot.provider, "codex"); assert.equal(snapshot.mode, "active"); assert.equal(snapshot.status, "ok");
	assert.equal(new URL(response.url()).searchParams.get("model"), model.id);
	assert.deepEqual(snapshot.windows.map(window => window.remainingFraction), [.75, .4]);
	const section = page.getByTestId("context-pop").locator('[data-testid="context-quota-section"]:not([data-status="loading"])');
	await section.waitFor();
	assert.match(await section.innerText(), /5 小时额度/);
	assert.match(await section.innerText(), /周额度/);
	assert.match(await section.innerText(), /Plus/i);
	const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/quota/refresh" && response.request().method() === "POST");
	await section.getByTestId("context-quota-refresh").click();
	const refreshedResponse = await refreshed;
	assert.equal(refreshedResponse.status(), 200);
	assert.equal((await refreshedResponse.json()).cached, true);
	await section.getByTestId("context-quota-notice").waitFor();
	assert.match(await section.getByTestId("context-quota-notice").innerText(), /刚刚刷新过/);
	assert.equal(requests.filter(request => request.method === "POST").length, 1);
	assert.equal(requests.find(request => request.method === "POST").body.provider, "codex");
	const rpc = readFileSync(wire, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(item => item.method === "account/rateLimits/read");
	assert.equal(rpc.length, 1, "真实 RPC 查询一次，刷新冷却不重复请求");
	assert.deepEqual(rpc[0].params, { excludeResetCreditDetails: true });
	await page.goto(`${base}/?agent=${mock.id}`);
	await page.getByTestId("context-ring").waitFor();
	const unsupportedResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/quota" && new URL(response.url()).searchParams.get("provider") === "mock");
	await page.getByTestId("context-ring").click();
	const unsupported = await (await unsupportedResponse).json();
	assert.equal(unsupported.mode, "unsupported");
	await page.getByTestId("context-pop").getByTestId("context-compact").waitFor();
	await page.waitForLoadState("networkidle");
	assert.equal(await page.getByTestId("context-quota-section").count(), 0);
	assert.deepEqual(errors, []); assert.deepEqual(external, []);
	writeFileSync(join(out, "evidence.json"), JSON.stringify({ requests, snapshot, unsupported, rpc, pageerrors: errors, external }, null, 2));
	console.log("PASS：真实 HTTP/WS + 假 Codex RPC；按需 GET、双窗口/Plus、POST 冷却、Mock unsupported 隐藏、零 pageerror/外网请求。");
} finally {
	if (server) writeFileSync(join(out, "server.log"), server.logs());
	await browser?.close(); await server?.stop(); cleanupTempRun(run);
}
