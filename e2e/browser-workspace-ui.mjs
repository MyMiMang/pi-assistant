import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from "./fixtures/temp-server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)), run = makeTempRun("pia-browser-workspace-");
const out = join(root, "artifacts/right-workspace/browser"); mkdirSync(out, { recursive: true });
const freePort = () => new Promise(resolve => { const server = createServer().listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const server = startTempServer({ root, port, run, extra: { PIA_BROWSER_TEST_DIR: run.runDir, NODE_OPTIONS: `--import tsx --import ${new URL("./fixtures/browser-workspace.mjs", import.meta.url).href}` } });
const site = createServer((req, res) => { setTimeout(() => { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "set-cookie": "sid=temporary; Path=/" }); res.end(`<title>同页整合测试</title><style>body{font:24px sans-serif;background:#f3f8fc;color:#173550;padding:30px}input{font:24px sans-serif;width:350px;position:absolute;left:100px;top:140px}button{font:22px sans-serif}</style><h1>${req.url === "/next" ? "导航后的新页面" : "真实网页，同一页面"}</h1><label>姓名 <input id="name" aria-label="姓名"></label><p><a href="/popup" target="_blank">新窗口</a></p><form method="post"><button type="submit">提交表单</button></form><div id="animation" style="position:fixed;right:10px;top:10px;width:20px;height:20px"></div><script>window.marker ||= Math.random();let n=0;setInterval(()=>{document.querySelector("#animation").style.background=++n%2?"red":"blue";},80);document.body.style.minHeight="2400px";</script>`); }, 200); });
await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
const siteUrl = `http://127.0.0.1:${site.address().port}`;
const wait = async (read, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const result = await read().catch(() => false); if (result) return result; await new Promise(resolve => setTimeout(resolve, 80)); } throw new Error("等待条件超时"); };
const json = async (path, method = "GET", body, headers = {}) => { const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const result = await response.json(); if (!response.ok) throw new Error(JSON.stringify(result)); return result; };
const call = async (agentId, tool, input = {}) => {
	const resultPath = join(run.runDir, "browser-result.json"); if (existsSync(resultPath)) unlinkSync(resultPath);
	writeFileSync(join(run.runDir, "browser-command.json"), JSON.stringify({ agentId, tool, input }));
	await wait(async () => existsSync(resultPath), 35000);
	const result = JSON.parse(readFileSync(resultPath, "utf8")); if (result.error) throw new Error(result.error);
	return result.result.content.map(c => c.text ?? "").join("\n");
};
let browser, appPage;
try {
	await wait(async () => (await fetch(base + "/api/system")).ok, 30000);
	await json("/api/settings", "PUT", { onboarded: true });
	const agent = await json("/api/agents", "POST", { name: "浏览器阶段三", model: { provider: "mock", id: "echo" } });
	browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
	appPage = page;
	let stateReads = 0;
	page.on("request", request => { if (request.url().includes("/browser/state")) stateReads++; });
	await page.addInitScript(() => {
		const perf = window.__browserPerf = { resets: 0, frames: 0, binaryFrames: 0, wheel: [], overlaps: 0, disabled: 0, measuring: false, closes: 0, drawn: null, wsErrors: [], lastFrame: null, decoded: [] };
		const decode = window.createImageBitmap;
		if (decode) window.createImageBitmap = async (...args) => {
			const expected = perf.lastFrame;
			const bitmap = await decode(...args);
			perf.decoded = [...perf.decoded.slice(-7), { width: bitmap.width, height: bitmap.height, expected }];
			return bitmap;
		};
		for (const key of ["width", "height"]) {
			const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, key);
			Object.defineProperty(HTMLCanvasElement.prototype, key, { ...descriptor, set(value) {
				if (this.dataset.testid === "browser-canvas") perf.resets++;
				descriptor.set.call(this, value);
			} });
		}
		const NativeSocket = window.WebSocket;
		window.WebSocket = class extends NativeSocket {
			constructor(...args) {
				super(...args); this.pendingIds = new Set();
				this.addEventListener("close", () => { if (String(this.url).includes("/browser/ws")) perf.closes++; });
				const decoder = new TextDecoder();
				this.addEventListener("message", event => {
					if (!String(this.url).includes("/browser/ws")) return;
					let m;
					if (event.data instanceof ArrayBuffer) {
						if (event.data.byteLength < 4) return;
						const len = new DataView(event.data).getUint32(0, false);
						if (len <= 0 || 4 + len > event.data.byteLength) return;
						m = JSON.parse(decoder.decode(new Uint8Array(event.data, 4, len)));
						perf.binaryFrames++;
					} else if (typeof event.data === "string") {
						m = JSON.parse(event.data);
					} else return;
					if (m.type === "frame") { perf.frames++; perf.lastFrame = { seq: m.seq, generation: m.generation, width: m.width, height: m.height }; }
					if (m.type === "drawn") perf.drawn = m;
					if (m.type === "error" || (m.type === "result" && m.error)) perf.wsErrors.push(m.error);
					if (m.type === "result") this.pendingIds.delete(m.requestId);
				});
			}
			send(data) {
				if (String(this.url).includes("/browser/ws")) {
					const m = JSON.parse(data);
					if (m.requestId) {
						if (this.pendingIds.size) perf.overlaps++;
						this.pendingIds.add(m.requestId);
					}
					if (m.type === "input" && m.kind === "wheel") perf.wheel.push(m.deltaY);
				}
				return super.send(data);
			}
		};
		new MutationObserver(records => {
			if (!perf.measuring) return;
			for (const r of records) if (r.target.dataset?.testid === "browser-canvas" && r.attributeName === "aria-disabled" && r.target.getAttribute("aria-disabled") === "true") perf.disabled++;
		}).observe(document, { subtree: true, attributes: true, attributeFilter: ["aria-disabled"] });
	});
	page.setDefaultTimeout(12000);
	const errors = []; page.on("pageerror", e => errors.push(e.message));
	await page.goto(`${base}/?agent=${agent.id}`); await wait(async () => /:conversation:.+/.test(await page.getByTestId("right-workspace").getAttribute("data-scope"))); await page.getByTestId("workspace-reopen").click(); await page.getByTestId("workspace-browser-open").click(); await page.getByTestId("workspace-browser-empty").waitFor();
	await page.screenshot({ path: join(out, "browser-empty.png") });
	const nav = await call(agent.id, "browser_navigate", { url: siteUrl });
	assert.match(nav, /页面：同页整合测试/);
	const ref = nav.split("\n").find(l => l.includes('textbox "姓名"')).match(/ref=(\w+)/)[1];
	assert.match(await call(agent.id, "browser_type", { ref, text: "工具写入同一页" }), /工具写入同一页/);
	await page.getByTestId("browser-takeover").waitFor();
	await wait(async () => (await page.getByTestId("browser-control-status").innerText()).includes("已连接"));
	await page.getByTestId("browser-takeover").click();
	await page.getByTestId("browser-give-back").waitFor();
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	const canvas = page.getByTestId("browser-canvas");
	const box = await canvas.boundingBox();
	await canvas.click({ position: { x: 220 / 1280 * box.width, y: 156 / 860 * box.height } });
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	// 使用明确网页坐标点击后，以同一工具结构读取核对焦点输入。
	await page.getByLabel("输入到网页当前光标处").fill("用户接管");
	await page.getByRole("button", { name: "输入", exact: true }).click();
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	const userSnap = await call(agent.id, "browser_snapshot", { screenshot: false });
	assert.match(userSnap, /用户接管/, "UI 与工具读回同一个输入框");
	assert.match(await call(agent.id, "browser_type", { ref, text: "禁止覆盖" }), /控制权/);
	// 动画持续推帧：画面不清屏、工具栏不中断；WS 在线不再每 1.5 秒 HTTP 拉取。
	const before = await page.evaluate(() => { window.__browserPerf.measuring = true; return { ...window.__browserPerf }; });
	const readsBefore = stateReads;
	await page.waitForTimeout(3300);
	const after = await page.evaluate(() => ({ ...window.__browserPerf }));
	assert.ok(after.frames - before.frames >= 5, "必须实际收到连续动画帧，不能用静止页蒙混通过");
	assert.ok(after.binaryFrames - before.binaryFrames >= 5, "应当走二进制帧通道收到连续动画帧");
	assert.equal(after.resets, before.resets, "同尺寸帧不得重设 canvas 尺寸");
	assert.equal(after.disabled, 0, "连续推帧不能闪烁禁用工具栏/画布");
	assert.equal(stateReads, readsBefore, "WS 在线 3.3 秒内不应高频轮询");
	await canvas.evaluate(element => {
		for (let i = 0; i < 5; i++) element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 }));
	});
	await wait(async () => (await page.evaluate(() => window.__browserPerf.wheel.length)) === 1);
	assert.deepEqual(await page.evaluate(() => window.__browserPerf.wheel), [600]);
	await page.waitForTimeout(300);
	assert.equal(await page.getByLabel("网页地址").isEnabled(), true, "滚轮不锁工具栏");
	assert.equal(await page.evaluate(() => window.__browserPerf.disabled), 0);
	await canvas.evaluate(element => element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -600 })));
	await wait(async () => (await page.evaluate(() => window.__browserPerf.wheel.length)) === 2);
	await page.waitForTimeout(300);
	assert.equal(await page.evaluate(() => window.__browserPerf.overlaps), 0, "普通输入与滚轮不得并发占用 WS pending");
	await page.evaluate(() => { window.__browserPerf.measuring = false; });
	writeFileSync(join(out, "speed-metrics.json"), JSON.stringify({ animationFrames: after.frames - before.frames, canvasResets: after.resets - before.resets, disabled: after.disabled, stateRequests: stateReads - readsBefore, wheel: await page.evaluate(() => window.__browserPerf.wheel), overlaps: await page.evaluate(() => window.__browserPerf.overlaps) }, null, 2));
	console.log("PASS 动画连续帧不清屏/不断操、5次滚轮合并600、WS在线停止1.5秒轮询");
	await page.screenshot({ path: join(out, "browser-user-light.png") });
	await page.getByTestId("workspace-expand").click(); await page.getByTestId("workspace-restore").click();
	await page.getByTestId("workspace-collapse").click(); await page.getByTestId("workspace-reopen").click();
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	assert.match(await call(agent.id, "browser_snapshot", { screenshot: false }), /用户接管/);
	await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: join(out, "browser-user-390.png") });
	assert.equal(await page.getByTestId("right-workspace").getAttribute("data-mode"), "mobile");
	await page.getByTestId("browser-give-back").click(); await page.getByTestId("browser-takeover").waitFor();
	assert.match(await call(agent.id, "browser_type", { ref, text: "交还后工具恢复" }), /交还后工具恢复/);
	const submitRef = (await call(agent.id, "browser_snapshot", { screenshot: false })).split("\n").find(l => l.includes('button "提交表单"')).match(/ref=(\w+)/)[1];
	const submission = call(agent.id, "browser_click", { ref: submitRef });
	const requestId = await wait(async () => (await json(`/api/agents/${agent.id}/messages`)).find(m => m.meta?.kind === "approval" && m.meta?.status === "pending")?.meta.requestId);
	await page.getByTestId("browser-takeover").click(); await page.getByTestId("browser-give-back").waitFor();
	await json(`/api/requests/${requestId}`, "POST", { approved: true });
	assert.match(await submission, /控制权/, "真正requests批准后不能绕过接管租约");
	await page.getByTestId("browser-give-back").click(); await page.getByTestId("browser-takeover").waitFor();
	// 查看关闭不关闭 Page，重新打开还可见同样内容。
	await page.getByTestId("workspace-close-tab").click();
	assert.match(await call(agent.id, "browser_snapshot", { screenshot: false }), /交还后工具恢复/);
	await page.getByTestId("workspace-reopen").click(); await page.getByTestId("workspace-browser-open").click(); await page.getByTestId("browser-takeover").waitFor();
	const state = await json(`/api/agents/${agent.id}/browser/state`);
	// 两个真实查看连接：旧控制代际不能交还或影响后来一轮接管。
	const viewers = [];
	const connectViewer = async () => {
		const { ticket } = await json(`/api/agents/${agent.id}/browser/ticket`, "POST", { pageId: state.current }, { origin: base });
		const ws = new WebSocket(`${base.replace("http", "ws")}/browser/ws?ticket=${ticket}`, { origin: base }); viewers.push(ws);
		await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
		let serial = 0;
		return (type, record) => new Promise((resolve, reject) => {
			const requestId = `control-${++serial}`, timer = setTimeout(() => { ws.off("message", receive); reject(new Error("WS控制响应超时")); }, 10000);
			const receive = raw => { const m = JSON.parse(String(raw)); if (m.type === "result" && m.requestId === requestId) { clearTimeout(timer); ws.off("message", receive); resolve(m); } };
			ws.on("message", receive); ws.send(JSON.stringify({ ...record, type, requestId }));
		});
	};
	try {
		const first = await connectViewer(), second = await connectViewer();
		const current = async () => (await json(`/api/agents/${agent.id}/browser/state`)).pages.find(p => p.pageId === state.current);
		assert.equal((await first("takeover", await current())).error, undefined);
		const oldUser = await current();
		assert.equal((await first("give-back", oldUser)).error, undefined);
		const oldAgent = await current();
		assert.equal((await second("takeover", oldAgent)).error, undefined);
		const newUser = await current();
		for (const type of ["give-back", "takeover", "recover"]) {
			assert.ok((await first(type, oldUser)).error, `旧generation ${type}必须拒绝`);
			const still = await current(); assert.equal(still.control, "user"); assert.equal(still.controlGeneration, newUser.controlGeneration);
		}
		assert.equal((await second("give-back", newUser)).error, undefined);
		assert.equal((await current()).control, "agent");
		assert.ok((await first("takeover", oldAgent)).error, "旧agent代际不能重新夺取控制");
		assert.equal((await current()).control, "agent");
		console.log("PASS 真实WS双viewer：旧give-back/takeover/recover拒绝，当前user不变，当前交还成功");
	} finally { for (const ws of viewers) ws.close(); }
	const cross = await fetch(`${base}/api/agents/${agent.id}/browser/state`, { headers: { origin: "https://evil.invalid" } }); assert.equal(cross.status, 403);
	const { ticket } = await json(`/api/agents/${agent.id}/browser/ticket`, "POST", { pageId: state.current }, { origin: base });
	const rejected = origin => new Promise(resolve => { const ws = new WebSocket(`${base.replace("http", "ws")}/browser/ws?ticket=${ticket}`, { origin }); ws.on("open", () => { ws.close(); resolve(false); }); ws.on("error", () => resolve(true)); });
	assert.equal(await rejected("https://evil.invalid"), true, "跨源握手拒绝"); assert.equal(await rejected(base), true, "一次票据拒绝重放");
	await json(`/api/agents/${agent.id}/desktop/pause`, "POST", { paused: true });
	assert.match(await call(agent.id, "browser_navigate", { url: siteUrl }), /已暂停/);
	await wait(async () => (await page.getByTestId("browser-control-status").innerText()).includes("已暂停"));
	await json(`/api/agents/${agent.id}/desktop/pause`, "POST", { paused: false });
	// 200ms 响应延迟保留旧页动画：导航在途仍须及时 ACK，不能扣留旧代际帧。
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.getByTestId("browser-takeover").click();
	await wait(async () => page.getByLabel("网页地址").isEnabled());
	const reloadBefore = await page.evaluate(() => ({ ...window.__browserPerf }));
	const assertNewPage = async (previous) => {
		await wait(async () => page.evaluate(generation => window.__browserPerf.drawn?.generation > generation, previous.drawn.generation));
		await wait(async () => page.getByLabel("网页地址").isEnabled());
		assert.match(await page.getByTestId("browser-control-status").innerText(), /已连接.*由你操作/);
		const current = await page.evaluate(() => ({ ...window.__browserPerf }));
		assert.equal(current.closes, previous.closes, "刷新/导航不能断开或重连 WS");
		assert.deepEqual(current.wsErrors, previous.wsErrors, "刷新/导航不能出现服务端错误");
		assert.equal(current.drawn.pageId, previous.drawn.pageId, "仍是同一业务 Page");
		assert.equal(await page.getByTestId("workspace-browser-content").getByText(/查看连接已断开|画面确认超时|旧画面已失效/).count(), 0);
		assert.ok(await canvas.evaluate(el => el.getContext("2d").getImageData(0, 0, 1, 1).data[3] > 0), "新页画布应有实际像素");
		return current;
	};
	await page.getByLabel("刷新网页", { exact: true }).click();
	const reloaded = await assertNewPage(reloadBefore);
	await page.getByLabel("网页地址").fill(`${siteUrl}/next`);
	await page.getByLabel("网页地址").press("Enter");
	await assertNewPage(reloaded);
	assert.match(await call(agent.id, "browser_snapshot", { screenshot: false }), /导航后的新页面/);
	const nextBox = await canvas.boundingBox();
	await canvas.click({ position: { x: 220 / 1280 * nextBox.width, y: 156 / 860 * nextBox.height } });
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	await page.getByLabel("输入到网页当前光标处").fill("重载导航后继续操作");
	await page.getByRole("button", { name: "输入", exact: true }).click();
	await wait(async () => page.getByLabel("输入到网页当前光标处").isEnabled());
	assert.match(await call(agent.id, "browser_snapshot", { screenshot: false }), /重载导航后继续操作/);
	await page.screenshot({ path: join(out, "browser-after-navigation.png") });
	console.log("PASS 动画页200ms延迟刷新/导航：同WS不断连、无错误、新代际确认及继续输入");
	assert.deepEqual(errors, []);
	console.log("PASS 临时服务真实工作区：工具/UI同页、接管/交还、收起/关闭/390保状态、跨源/ticket重放、全局暂停");
} catch (e) { writeFileSync(join(out, "server-failure.log"), server.logs()); if (appPage) { writeFileSync(join(out, "failure-metrics.json"), JSON.stringify(await appPage.evaluate(() => window.__browserPerf), null, 2)); await appPage.screenshot({ path: join(out, "failure.png") }); writeFileSync(join(out, "failure-text.txt"), await appPage.locator("body").innerText()); } throw e; }
finally { await browser?.close(); await server.stop(); await new Promise(resolve => site.close(resolve)); cleanupTempRun(run); }
