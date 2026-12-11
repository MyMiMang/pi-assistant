/**
 * Antigravity（本机）渠道的启动注册与检测接口（真实服务进程 + 假 agy，绝不调用真实 agy）：
 * - Mock 模式没设 PIA_AGY_COMMAND 时默认不注册；
 * - 指向的 agy 还不存在：检测为没装、不注册；装好后「重新检测」就地注册，模型按家族去重；
 * - 未登录（agy models 失败）：如实返回 loggedIn=false，不注册。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

type Json = Record<string, any>;
const serverDir = join(import.meta.dirname, "..");
const FAKE = join(import.meta.dirname, "fixtures", "fake-agy.mjs");
const CAPABILITY = join(import.meta.dirname, "fixtures", "fake-agy-capability.mjs");
const procs: ReturnType<typeof spawn>[] = [];

async function start(extra: Record<string, string | undefined>) {
	const dataDir = mkdtempSync(join(tmpdir(), "pia-agy-http-"));
	const port = 34000 + Math.floor(Math.random() * 3000);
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
	const api = async (path: string, init?: RequestInit): Promise<Json> => (await fetch(`${base}${path}`, { headers: { "content-type": "application/json" }, ...init })).json() as Promise<Json>;
	return { api, dataDir };
}
after(() => {
	for (const p of procs) p.kill("SIGKILL");
});

const agyModels = async (api: (p: string) => Promise<Json>) => ((await api("/api/models")) as unknown as Json[]).filter((m) => m.provider === "antigravity");

test("Mock 模式没设 PIA_AGY_COMMAND：默认不注册（不因为开发机装了真的 agy 就改变模型列表）", async () => {
	const { api } = await start({ PIA_AGY_COMMAND: undefined });
	assert.equal((await api("/api/models/antigravity")).registered, false);
	assert.deepEqual(await agyModels(api), []);
});

test("还没装 → 装好后重新检测就地注册；模型按家族去重，思考档位按家族", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-bin-"));
	const cmd = join(dir, "agy");
	const { api } = await start({ PIA_AGY_COMMAND: cmd });
	let info = await api("/api/models/antigravity");
	assert.equal(info.installed, false);
	assert.equal(info.registered, false);

	copyFileSync(FAKE, cmd);
	chmodSync(cmd, 0o755);
	info = await api("/api/models/antigravity/recheck", { method: "POST" });
	assert.equal(info.installed, true);
	assert.equal(info.loggedIn, true);
	assert.equal(info.version, "1.4.7");
	assert.equal(info.registered, true);
	const list = await agyModels(api);
	assert.deepEqual(list.map((m) => m.id).sort(), ["claude-sonnet-5-5", "gemini-4-argon", "gpt-oss-120b"]);
	assert.ok(list.find((m) => m.id === "claude-sonnet-5-5")!.thinking.includes("high"));
	assert.deepEqual(list.find((m) => m.id === "gpt-oss-120b")!.thinking, ["medium"]);
	assert.ok(list.every((m) => m.fast.capability === "unsupported"));
});

test("未登录（agy models 失败）：如实返回、不注册", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-out-"));
	const cmd = join(dir, "agy");
	copyFileSync(FAKE, cmd);
	chmodSync(cmd, 0o755);
	writeFileSync(join(dir, "agy-logged-out"), ""); // 服务进程的环境白名单挡掉自定义变量，假 agy 认脚本旁边的这个文件
	const { api } = await start({ PIA_AGY_COMMAND: cmd });
	const info = await api("/api/models/antigravity");
	assert.equal(info.installed, true);
	assert.equal(info.loggedIn, false);
	assert.equal(info.registered, false);
	assert.match(String(info.error), /sign in/);
	assert.deepEqual(await agyModels(api), []);
});

test("渠道未注册时新建和修改都保留本机模型选择，API 模型的原有校验不变", async () => {
	const { api } = await start({ PIA_AGY_COMMAND: "" });
	const model = { provider: "antigravity", id: "gemini-4-argon" };
	const a = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "离线渠道测试", model }) });
	assert.deepEqual(a.model, model);
	assert.equal(a.model_provider, model.provider);
	const changed = { provider: "gemini-cli", id: "pending-gemini" };
	const updated = await api(`/api/agents/${a.id}`, { method: "PATCH", body: JSON.stringify({ model: changed }) });
	assert.deepEqual(updated.model, changed);
	const bad = await api(`/api/agents/${a.id}`, { method: "PATCH", body: JSON.stringify({ model: { provider: "unknown-api", id: "missing" } }) });
	assert.equal(bad.error, "模型不存在");
});

test("一次重新检测最多 1 次 agy models，随后状态查询与再检测命中缓存 0 次再探", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-count-"));
	const countFile = join(dir, "models.calls");
	const real = join(dir, "fake-agy.mjs");
	copyFileSync(FAKE, real);
	const cmd = join(dir, "agy");
	// 计数包装：每次 `agy models` 先记一行，再原样交给假 agy（环境白名单会挡掉自定义变量，所以路径写死在脚本里）
	writeFileSync(cmd, `#!/bin/sh\nif [ "$1" = "models" ]; then echo models >> ${JSON.stringify(countFile)}; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(real)} "$@"\n`);
	chmodSync(cmd, 0o755);
	const calls = () => { try { return readFileSync(countFile, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
	const { api } = await start({ PIA_AGY_COMMAND: cmd });
	const info = await api("/api/models/antigravity");
	assert.equal(info.registered, true);
	const startup = calls();
	// 启动时注册探测与首次状态查询可能各跑一次（同一时刻的并发探测），这里只兜住「不超过 3 次」的上界。
	assert.ok(startup >= 1 && startup <= 3, `启动阶段 agy models 次数异常：${startup}`);

	// 一次 check(models, true)：注册 + 刷新共用同一份 families，合计最多 1 次
	const before = calls();
	const rechecked = await api("/api/models/antigravity/recheck", { method: "POST" });
	assert.equal(rechecked.registered, true);
	const once = calls() - before;
	assert.ok(once <= 1, `一次重新检测最多 1 次 agy models，实际 ${once}`);

	// 30s 状态缓存内连续状态查询：0 次再探
	const afterCheck = calls();
	for (let i = 0; i < 3; i++) assert.equal((await api("/api/models/antigravity")).registered, true);
	assert.equal(calls() - afterCheck, 0);
	// 再次手动重新检测（会主动清掉 15s families 缓存）：仍只允许 1 次
	const beforeSecond = calls();
	await api("/api/models/antigravity/recheck", { method: "POST" });
	assert.ok(calls() - beforeSecond <= 1);
});

test("正式入口：官方 CLI 具备 ACP 时启动即注册，模型按家族去重", async () => {
	const { api } = await start({ PIA_AGY_COMMAND: FAKE });
	const info = await api("/api/models/antigravity");
	assert.equal(info.registered, true);
	assert.equal((await agyModels(api)).length, 3);
});

test("正式入口：官方 CLI 缺 ACP 时不注册、给出 acp_required 与非敏感升级提示、不回落旧 CLI 通道", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-noacp-"));
	const marker = `${dir}/legacy-calls.txt`;
	const { api } = await start({ PIA_AGY_COMMAND: CAPABILITY, FAKE_AGY_MODE: "no-acp", FAKE_AGY_MARKER: marker });
	const info = await api("/api/models/antigravity");
	assert.equal(info.registered, false);
	assert.equal(info.reason, "acp_required");
	assert.match(String(info.reasonMessage), /升级/);
	// 旧 CLI 通道一次都没被调用（--help 之外没有记录）
	assert.equal(existsSync(marker), false);
});

