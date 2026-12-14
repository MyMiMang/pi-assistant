/**
 * Codex（本机）渠道的启动注册与检测接口（真实服务进程 + 假 codex，绝不调用真实 codex）：
 * - Mock 模式没设 PIA_CODEX_COMMAND 时默认不注册；
 * - 指向的 codex 还不存在：检测为没装、不注册；装好后「重新检测」就地注册，模型列表来自 model/list（隐藏的不要）；
 * - 未登录：如实返回 loggedIn=false，不注册；登录后重新检测才注册；
 * - 全局 AGENTS.md 存在时返回 globalAgentsMd=true（只检查文件在不在）。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { codexAccountHome } from "../src/codex-accounts/cli-sync.ts";

type Json = Record<string, any>;
const serverDir = join(import.meta.dirname, "..");
const FAKE = join(import.meta.dirname, "fixtures", "fake-codex.mjs");
const procs: ReturnType<typeof spawn>[] = [];

async function start(extra: Record<string, string | undefined>) {
	const dataDir = mkdtempSync(join(tmpdir(), "pia-cx-http-"));
	const port = 31000 + Math.floor(Math.random() * 3000);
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

const codexModels = async (api: (p: string) => Promise<Json>) => ((await api("/api/models")) as unknown as Json[]).filter((m) => m.provider === "codex").map((m) => m.id).sort();

test("Mock 模式没设 PIA_CODEX_COMMAND：默认不注册", async () => {
	const { api } = await start({ PIA_CODEX_COMMAND: undefined });
	const info = await api("/api/models/codex");
	assert.equal(info.registered, false);
	assert.deepEqual(await codexModels(api), []);
});

test("还没装 → 装好后重新检测就地注册；模型来自 model/list，思考档位按模型", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-cx-bin-"));
	const cmd = join(dir, "codex");
	const home = mkdtempSync(join(tmpdir(), "pia-cx-home-"));
	const { api } = await start({ PIA_CODEX_COMMAND: cmd, CODEX_HOME: home });
	let info = await api("/api/models/codex");
	assert.equal(info.installed, false);
	assert.equal(info.registered, false);
	assert.equal(info.globalAgentsMd, undefined);

	copyFileSync(FAKE, cmd);
	chmodSync(cmd, 0o755);
	writeFileSync(join(home, "AGENTS.md"), "不会被读取的内容");
	info = await api("/api/models/codex/recheck", { method: "POST" });
	assert.equal(info.installed, true);
	assert.equal(info.loggedIn, true);
	assert.match(String(info.version), /^\d+\.\d+\.\d+/);
	assert.equal(info.registered, true);
	assert.equal(info.globalAgentsMd, undefined);
	assert.deepEqual(await codexModels(api), ["gpt-6-luna", "gpt-6.1-sol"]);
	const list = ((await api("/api/models")) as unknown as Json[]).filter((m) => m.provider === "codex");
	assert.ok(list.find((m) => m.id === "gpt-6.1-sol")!.thinking.includes("max"));
	assert.ok(!list.find((m) => m.id === "gpt-6-luna")!.thinking.includes("max"), "luna 不支持 max");
	assert.ok(list.every((m) => m.fast.capability === "requestable-unverified"), "GET /api/models：本机 Codex 可请求 Fast，不冒充已确认支持");
	assert.ok(list.every((m) => typeof m.fast.reason === "string" && m.fast.reason.includes("不一定支持")), "保留服务可能不支持或降级的提示");
});

test("未登录：如实返回、不注册", async () => {
	const home = mkdtempSync(join(tmpdir(), "pia-cx-home2-"));
	writeFileSync(join(home, "logged-out"), "");
	const { api, dataDir } = await start({ PIA_CODEX_COMMAND: FAKE, CODEX_HOME: home });
	const privateHome = join(dataDir, "cli-agents", "codex", "home");
	mkdirSync(privateHome, { recursive: true });
	writeFileSync(join(privateHome, "logged-out"), "");
	const info = await api("/api/models/codex/recheck", { method: "POST" });
	assert.equal(info.installed, true);
	assert.equal(info.loggedIn, false);
	assert.equal(info.registered, false);
	assert.deepEqual(await codexModels(api), []);
});

test("启动时 codex 已装好且已登录就直接注册", async () => {
	const { api } = await start({ PIA_CODEX_COMMAND: FAKE });
	const info = await api("/api/models/codex");
	assert.equal(info.registered, true);
	assert.deepEqual(await codexModels(api), ["gpt-6-luna", "gpt-6.1-sol"]);
});

test("顶部登录：先设文件存储；首登兼容仅写标记；已有账号隔离回灌，失败或取消不污染当前账号", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pia-cx-login-"));
	const cmd = join(dir, "codex.mjs");
	const modeFile = join(dir, "mode");
	// 只替换 login / login status；模型目录等仍走现有假 CLI。登录子进程只允许写测试目录。
	writeFileSync(cmd, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [verb, sub] = process.argv.slice(2);
if (verb !== "login") await import(${JSON.stringify(pathToFileURL(FAKE).href)});
else {
	const home = process.env.CODEX_HOME;
	if (!home?.startsWith(${JSON.stringify(join(tmpdir(), "pia-cx-http-"))}) || process.env.HOME !== home ||
		process.env.USERPROFILE !== home || process.env.XDG_CONFIG_HOME !== join(home, ".config")) process.exit(41);
	const auth = join(home, "auth.json");
	const marker = join(home, "marker");
	if (sub === "status") {
		const ok = existsSync(marker) || (existsSync(auth) && JSON.parse(readFileSync(auth)).tokens?.id_token);
		console.log(ok ? "Logged in using ChatGPT" : "Not logged in");
		process.exit(ok ? 0 : 1);
	}
	if (!readFileSync(join(home, "config.toml"), "utf8").startsWith('cli_auth_credentials_store = "file"')) process.exit(42);
	const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8");
	if (mode.startsWith("marker")) writeFileSync(marker, "");
	else writeFileSync(auth, JSON.stringify({ tokens: { account_id: mode, access_token: "access-" + mode,
		refresh_token: "refresh-" + mode, id_token: mode === "partial" ? undefined : "id-" + mode } }));
	writeFileSync(join(${JSON.stringify(dir)}, mode + ".home"), home);
	if (mode === "fail") process.exit(43);
	if (mode === "cancel") setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
	const { api, dataDir } = await start({ PIA_CODEX_COMMAND: cmd });
	const root = join(dataDir, "cli-agents", "codex"), home = join(root, "home");
	const card = "/api/models/codex", accounts = "/api/codex-accounts";
	assert.equal((await api(card)).loggedIn, false);
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "keyring"\n[custom]\nkeep = true\n');

	async function login(mode: string) {
		const file = join(dir, mode + ".home");
		writeFileSync(modeFile, mode);
		assert.equal((await api(card + "/login", { method: "POST" })).started, true);
		const end = Date.now() + 15_000;
		if (mode === "cancel") {
			while (!existsSync(file) && Date.now() < end) await wait(20);
			assert.ok(existsSync(file));
			assert.equal((await api(card + "/cancel", { method: "POST" })).ok, true);
		}
		let info = await api(card);
		while (info.operation && Date.now() < end) { await wait(30); info = await api(card); }
		assert.equal(info.operation, undefined);
		if (mode === "fail") assert.match(info.error, /退出码 43/);
		else assert.equal(info.error, undefined);
		const used = readFileSync(file, "utf8");
		if (mode.startsWith("marker") || mode === "first") assert.equal(used, home);
		else {
			assert.ok(used.startsWith(join(root, "login-staging-")));
			assert.equal(existsSync(used), false);
		}
		assert.equal(readdirSync(root).some(name => name.startsWith("login-staging-")), false);
		assert.equal(info.loggedIn, true);
		assert.equal(info.registered, true);
		return api(accounts);
	}
	assert.deepEqual((await login("marker")).accounts, []);
	assert.equal(readFileSync(join(home, "config.toml"), "utf8"), 'cli_auth_credentials_store = "file"\n[custom]\nkeep = true\n');
	// 曾经删掉的首登账号还留有文件时，退出码 0 但只写标记也不能把它恢复。
	writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "deleted", access_token: "old", id_token: "old-id" } }));
	assert.deepEqual((await login("marker-only")).accounts, []);
	const first = await login("first");
	assert.equal(first.accounts.length, 1);
	assert.equal(first.accounts[0].source, "oauth");
	assert.equal(first.accounts[0].hasIdToken, true);
	const firstAuth = join(codexAccountHome(dataDir, first.activeId), "auth.json");
	const original = readFileSync(firstAuth, "utf8");
	assert.equal(JSON.parse(original).tokens.id_token, "id-first");
	const second = await login("second");
	assert.equal(second.accounts.length, 2);
	assert.equal(second.accounts.find((a: Json) => a.active).accountId, "second");
	assert.notEqual(second.activeId, first.activeId);
	assert.equal(second.cliLoggedIn, true);
	const secondAuth = join(codexAccountHome(dataDir, second.activeId), "auth.json");
	const selected = readFileSync(secondAuth, "utf8");
	assert.equal(JSON.parse(selected).tokens.id_token, "id-second");
	for (const mode of ["partial", "fail", "cancel"]) {
		const result = await login(mode);
		assert.equal(result.activeId, second.activeId);
		assert.deepEqual(result.accounts, second.accounts);
		assert.equal(readFileSync(firstAuth, "utf8"), original);
		assert.equal(readFileSync(secondAuth, "utf8"), selected);
	}
});
