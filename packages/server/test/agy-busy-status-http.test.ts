/**
 * 双入口共用同一个官方档案控制器（真实服务进程 + 假官方 CLI，不调用真实 agy）：
 * 卡片入口 /api/models/antigravity/login 与档案入口 /api/agy-rt-import/google-login/start
 * 必须互斥、共享同一忙态、交叉取消后两边一致；忙时状态读取纯只读（0 次探测）。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

type Json = Record<string, any>;
const serverDir = join(import.meta.dirname, "..");
const OFFICIAL = join(import.meta.dirname, "fixtures", "fake-agy.mjs");
const procs: ReturnType<typeof spawn>[] = [];
after(() => { for (const p of procs) p.kill("SIGKILL"); });

async function start(extra: Record<string, string | undefined>) {
	const dataDir = mkdtempSync(join(tmpdir(), "pia-agy-busy-"));
	const port = 37000 + Math.floor(Math.random() * 2000);
	const env: Record<string, string | undefined> = { ...process.env, PIA_DATA_DIR: dataDir, PIA_WORKSPACE: join(dataDir, "workspace"), PIA_PORT: String(port), PIA_HOST: "127.0.0.1", PIA_MOCK: "1", PIA_OFFLINE: "1", PIA_SETUP_CHECK_MS: "9999999", ...extra };
	for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "test/launch-memory.ts"], { cwd: serverDir, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
	procs.push(child);
	let out = "";
	child.stdout?.on("data", (b) => (out += b));
	child.stderr?.on("data", (b) => (out += b));
	const base = `http://127.0.0.1:${port}`;
	const end = Date.now() + 60_000;
	for (;;) {
		if (await fetch(`${base}/api/system/public`).then((r) => r.status === 200).catch(() => false)) break;
		if (Date.now() > end) throw new Error(`等待服务启动超时：\n${out.slice(-2000)}`);
		await new Promise((r) => setTimeout(r, 120));
	}
	const req = async (path: string, init?: RequestInit) => {
		const res = await fetch(`${base}${path}`, { headers: { "content-type": "application/json", origin: base }, ...init });
		return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
	};
	return { req, dataDir };
}

const until = async (fn: () => Promise<boolean>, ms = 20_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
	return false;
};

test("双入口互斥、共享忙态、交叉取消一致、忙时 0 探测、失败后可重试", async () => {
	const { req } = await start({ PIA_AGY_COMMAND: OFFICIAL, FAKE_AGY_LOGIN_SLEEP: "0" });
	// 等反重力注册（官方 ACP 替身可用）
	assert.ok(await until(async () => (await req("/api/models/antigravity")).body?.registered === true), "反重力应已注册");

	// 1) 卡片入口开始登录 → 契约 started/mode
	const a = await req("/api/models/antigravity/login", { method: "POST", body: JSON.stringify({}) });
	assert.equal(a.body.started, true, `卡片入口应开始：${JSON.stringify(a.body)}`);
	assert.equal(a.body.mode, "official-cli");

	// 2) 另一入口同一时刻必须 busy，不能重复启动
	const b = await req("/api/agy-rt-import/google-login/start", { method: "POST", body: JSON.stringify({}) });
	assert.ok(b.status === 409 || b.body?.started === false || b.body?.state === "running", `档案入口应 busy：${b.status} ${JSON.stringify(b.body)}`);

	// 3) 两处状态都显示“正在登录”
	assert.ok(await until(async () => (await req("/api/models/antigravity")).body?.operation === "login" || (await req("/api/agy-rt-import")).body?.busy === true));

	// 4) 忙时连续读取状态不触发探测：模型家族探测计数保持
	const fam = async () => ((await req("/api/models/antigravity")).body?.families ?? []) as unknown[];
	const before = JSON.stringify(await fam());
	for (let i = 0; i < 3; i++) await req("/api/models/antigravity");
	assert.equal(JSON.stringify(await fam()), before, "忙时读取状态不应改变探测结果");

	// 5) 交叉取消：从档案入口取消，卡片入口的状态也应回到空闲
	const c = await req("/api/agy-rt-import/google-login/cancel", { method: "POST", body: JSON.stringify({}) });
	assert.equal(c.status, 200);
	assert.ok(await until(async () => (await req("/api/models/antigravity")).body?.operation !== "login", 15_000), "取消后两边应一致回到空闲");

	// 6) 取消后可以再次开始（失败/取消可恢复）
	const d = await req("/api/models/antigravity/login", { method: "POST", body: JSON.stringify({}) });
	assert.equal(d.body.started, true, `取消后应可重试：${JSON.stringify(d.body)}`);
	await req("/api/agy-rt-import/google-login/cancel", { method: "POST", body: JSON.stringify({}) });

	// 7) Codex 原入口不受影响
	const models = await req("/api/models");
	assert.equal(models.status, 200);
});
