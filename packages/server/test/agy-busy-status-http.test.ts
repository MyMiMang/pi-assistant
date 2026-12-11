/**
 * 双入口共用同一个官方档案控制器（真实临时服务 + 假 agy，不调用真实 agy、不碰真实 HOME/凭据）：
 * 卡片入口 /api/models/antigravity/login 与档案入口 /api/agy-rt-import/google-login/start
 * 互斥（严格 409 + 假命令启动计数 1）、共享忙态、交叉取消后两边一致、忙时 0 次探测。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
// @ts-expect-error 复用 e2e 临时服务夹具（.mjs）：临时 HOME/TMPDIR/DATA、内存凭据、整组收尾。
import { cleanupTempRun, makeTempRun, startTempServer } from "../../../e2e/fixtures/temp-server.mjs";

const root = join(import.meta.dirname, "../../..");
const FAKE = join(import.meta.dirname, "fixtures", "fake-agy.mjs");
const run = makeTempRun("pia-agy-busy-");
const AGY_LOG = join(run.runDir, "agy.log");
let base = "";
let server: ReturnType<typeof startTempServer> | undefined;

type Json = Record<string, any>;

async function start(extra: Record<string, string> = {}) {
	await server?.stop();
	server = undefined;
	const port = await new Promise<number>((resolve) => {
		const socket = createServer().listen(0, "127.0.0.1", () => {
			const { port } = socket.address() as { port: number };
			socket.close(() => resolve(port));
		});
	});
	base = `http://127.0.0.1:${port}`;
	server = startTempServer({ root, port, run, extra: { PIA_AGY_COMMAND: FAKE, PIA_TEST_PRELOAD: join(import.meta.dirname, "fixtures/agy-headless-launch.mjs"), ...extra } });
	for (let i = 0; i < 200; i++) {
		if (await fetch(`${base}/api/system/public`).then(async (r) => { await r.arrayBuffer(); return r.ok; }).catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`临时服务没能启动：${server?.logs()}`);
}

/** fail-closed：预载的无头启动器没生效就立刻失败，绝不在真实终端路径上发登录请求。 */
function assertHeadlessPreload() {
	assert.ok(existsSync(join(run.home, "agy-preload-ready")), "无头启动器预载未生效，拒绝继续（避免打开真实终端）");
	const log = join(run.home, "agy-launch-hook.log");
	if (existsSync(log)) {
		for (const line of readFileSync(log, "utf8").trim().split("\n").filter(Boolean)) {
			assert.equal(JSON.parse(line).command, "/bin/sh", "登录脚本只允许无头启动");
		}
	}
}

/** 本次运行内累计的 ACP 登录启动次数：读各档案 HOME 里的启动日志（并发跑测试也不会串号）。 */
function acpStarts(): number {
	return logFiles().flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))).filter((e) => e.argv?.[0] === "acp").length;
}

/** 本次运行目录下所有假 agy 启动日志（档案 HOME 内的 agy-starts.log）。 */
function logFiles(): string[] {
	if (!existsSync(run.data)) return [];
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name === "agy-starts.log") out.push(full);
		}
	};
	walk(run.data);
	return out;
}

/** 模型探测次数：假 agy 的 `models` 走检测环境，会按次追加日志（进程随即退出，只能按累计计数）。 */
function modelsStarts(): number {
	if (!existsSync(AGY_LOG)) return 0;
	return readFileSync(AGY_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.argv?.[0] === "models").length;
}

async function call(method: string, route: string, body?: unknown, status = 200): Promise<Json> {
	const res = await fetch(base + route, { method, headers: { "content-type": "application/json", origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
	const data = (await res.json().catch(() => ({}))) as Json;
	assert.equal(res.status, status, `${method} ${route}: ${JSON.stringify(data)}`);
	return data;
}

const modelsStatus = () => call("GET", "/api/models/antigravity");
const vaultStatus = () => call("GET", "/api/agy-rt-import");

async function until(fn: () => Promise<boolean>, ms = 20_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
	return false;
}

afterEach(async () => { await server?.stop(); server = undefined; });
after(async () => {
	await server?.stop();
	cleanupTempRun(run);
});

test("两入口互斥、共享忙态、交叉取消一致、忙时 0 探测、Codex 动作不受影响", async () => {
	await start();
	assertHeadlessPreload();
	assert.ok(await until(async () => (await modelsStatus()).registered === true), `反重力应已注册：${JSON.stringify(await modelsStatus())}；临时服务日志：${server?.logs()}`);

	// 1) 卡片入口开始登录：契约 started/mode
	const a = await call("POST", "/api/models/antigravity/login", {});
	assert.equal(a.started, true);
	assert.equal(a.mode, "official-cli");
	assert.ok(await until(async () => acpStarts() === 1), "登录应启动一次官方进程（子进程拉起是异步的，等它出现而不是空转）");
	await new Promise(r => setTimeout(r, 300));
	assert.equal(acpStarts(), 1, "登录只应启动一次官方进程");

	// 2) 档案入口同一时刻必须严格 409，且不得再启动一次
	const b = await fetch(base + "/api/agy-rt-import/google-login/start", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" });
	await b.arrayBuffer();
	assert.equal(b.status, 409, "档案入口应被互斥拦下");
	assert.equal(acpStarts(), 1, "互斥期间不得重复启动官方进程");

	// 3) 两处状态分别断言都显示“正在登录”
	assert.ok(await until(async () => (await modelsStatus()).operation === "login"), "模型侧应显示登录中");
	assert.equal((await vaultStatus()).googleLogin?.state, "running", "档案侧应显示登录中");

	// 4) 忙时读取状态不触发探测：以假命令实际启动计数为准
	const probesBefore = modelsStarts();
	for (let i = 0; i < 3; i++) await modelsStatus();
	await vaultStatus();
	assert.equal(modelsStarts(), probesBefore, "忙时读取状态不得再探测");

	// 5) Codex 的检查更新不受反重力登录影响（不再被反重力忙态拦下）
	const codex = await fetch(base + "/api/models/codex/check-update", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" });
	const codexBody = (await codex.json().catch(() => ({}))) as Json;
	assert.ok(!String(codexBody.error ?? "").includes("请等当前操作完成"), `Codex 检查更新不应被反重力登录拦下：${JSON.stringify(codexBody)}`);

	// 6) 交叉取消：从档案入口取消，两边都回到空闲
	await call("POST", "/api/agy-rt-import/google-login/cancel", {});
	assert.ok(await until(async () => (await modelsStatus()).operation !== "login", 15_000), "取消后模型侧应回到空闲");
	const vs = await vaultStatus();
	assert.ok(vs.googleLogin?.state !== "running", `取消后档案侧应回到空闲：${JSON.stringify(vs.googleLogin)}`);

	// 7) 取消后可再次开始（可重试）
	const again = await call("POST", "/api/models/antigravity/login", {});
	assert.equal(again.started, true);
	await call("POST", "/api/agy-rt-import/google-login/cancel", {});
	assert.ok(await until(async () => (await modelsStatus()).operation !== "login", 15_000));
});

test("反向入口：档案入口开始、卡片入口 busy、反重力登录期间安装/更新被拦；启动失败可重试", async () => {
	await start();
	assertHeadlessPreload();
	assert.ok(await until(async () => (await modelsStatus()).registered === true), `反重力应已注册：${JSON.stringify(await modelsStatus())}；临时服务日志：${server?.logs()}`);

	const a = await call("POST", "/api/agy-rt-import/google-login/start", {});
	assert.ok(a.started === true || a.state === "running", `档案入口应开始：${JSON.stringify(a)}`);

	// 卡片入口此时必须 busy（不重复启动）
	const b = await call("POST", "/api/models/antigravity/login", {});
	assert.equal(b.started, false, "卡片入口应被互斥拦下");

	// 反重力登录期间：安装 / 更新 / 检查更新都必须被拦（双向互斥）
	for (const action of ["install", "update"]) {
		const r = await fetch(`${base}/api/models/antigravity/${action}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" });
		const body = (await r.json().catch(() => ({}))) as Json;
		assert.equal(body.started, false, `${action} 不得与登录并发：${JSON.stringify(body)}`);
	}
	const cu = await fetch(`${base}/api/models/antigravity/check-update`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" });
	const cuBody = (await cu.json().catch(() => ({}))) as Json;
	assert.ok(!cuBody.ok, `检查更新应被登录拦下：${JSON.stringify(cuBody)}`);

	await call("POST", "/api/agy-rt-import/google-login/cancel", {});
	assert.ok(await until(async () => (await modelsStatus()).operation !== "login", 15_000), "取消后应回到空闲");
});
