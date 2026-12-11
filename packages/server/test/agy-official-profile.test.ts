import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { agyProfileId, prepareAgyAcpProfile } from "../src/cli-agents/agy-acp-profile.ts";
import { profileFor } from "../src/cli-agents/agy-acp-candidate.ts";
import { listOfficialProfiles, officialProfileDirs, probeOfficialLogin, saveOfficialProfile } from "../src/cli-agents/agy-official-profile.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-agy-official-acp.mjs", import.meta.url));
const dir = () => mkdtempSync(join(tmpdir(), "agy-official-"));
const env = (home: string, mode: string) => ({ PATH: process.env.PATH ?? "", HOME: home, FAKE_AGY_MODE: mode, TMPDIR: home });
const probe = (dataDir: string, id: string, mode: string, signal?: AbortSignal) => {
	const p = officialProfileDirs(dataDir, id);
	return probeOfficialLogin({ command: process.execPath, args: [FAKE], env: env(p.home, mode), cwd: p.workDir, signal, timeoutMs: 8000 });
};

test("档案目录：官方登录、探测与聊天候选使用同一处", () => {
	const dataDir = dir();
	const id = "p_test";
	const official = officialProfileDirs(dataDir, id);
	const chat = profileFor(dataDir, id);
	assert.equal(official.home, chat.home);
	assert.equal(official.workDir, chat.workDir);
	assert.equal(official.profileId, agyProfileId(id));
	assert.equal(official.profileId, prepareAgyAcpProfile(dataDir, id).profileId);
});

test("只有 session/new 返回有效 sessionId 才算登录；其余一律失败并分类", async () => {
	const dataDir = dir();
	assert.deepEqual(await probe(dataDir, "p_ok", "ok"), { loggedIn: true });
	assert.deepEqual(await probe(dataDir, "p_auth", "auth"), { loggedIn: false, reason: "auth_required" });
	assert.deepEqual(await probe(dataDir, "p_ent", "entitlement"), { loggedIn: false, reason: "entitlement_restricted" });
	assert.deepEqual(await probe(dataDir, "p_empty", "empty"), { loggedIn: false, reason: "handshake_failed" });
	assert.deepEqual(await probe(dataDir, "p_nosid", "no_session"), { loggedIn: false, reason: "handshake_failed" });
	assert.deepEqual(await probe(dataDir, "p_wrongid", "wrong_id"), { loggedIn: false, reason: "handshake_failed" });
	assert.deepEqual(await probe(dataDir, "p_fail", "handshake_fail"), { loggedIn: false, reason: "handshake_failed" });
});

test("预先取消：直接返回 cancelled，不启动也不判成功", async () => {
	const dataDir = dir();
	const ac = new AbortController();
	ac.abort();
	assert.deepEqual(await probe(dataDir, "p_abort", "ok", ac.signal), { loggedIn: false, reason: "cancelled" });
});

test("Pi 不读取、不复制官方凭据；元数据只含非敏感字段", async () => {
	const dataDir = dir();
	const id = "p_meta";
	const dirs = officialProfileDirs(dataDir, id);
	const before = await probe(dataDir, id, "ok");
	assert.equal(before.loggedIn, true);
	// 模拟官方登录写入自己的凭据文件
	const tokenPath = join(dirs.home, ".config", "antigravity", "token.json");
	const { mkdirSync, writeFileSync } = await import("node:fs");
	mkdirSync(join(dirs.home, ".config", "antigravity"), { recursive: true });
	writeFileSync(tokenPath, JSON.stringify({ refresh_token: "FAKE-OFFICIAL-SECRET" }), { mode: 0o600 });
	const stamp = statSync(tokenPath).mtimeMs;
	const now = Date.now();
	saveOfficialProfile(dataDir, { profileId: id, label: "账号 1 · 1月1日", state: "ready", createdAt: now, lastUsedAt: now });
	const stored = readFileSync(join(dataDir, "cli-agents", "antigravity", "official-profiles.json"), "utf8");
	assert.ok(!/refresh_token|FAKE-OFFICIAL-SECRET|access_token|material/i.test(stored), "元数据不能包含任何令牌字段");
	assert.equal(statSync(tokenPath).mtimeMs, stamp, "Pi 不得改写官方凭据文件");
	assert.deepEqual(listOfficialProfiles(dataDir).map(p => p.profileId), [id]);
});

test("官方切号后台校验：代理拒绝零探测，只有认证拒绝标失效", async () => {
	const { createAgyAccountVault } = await import("../src/cli-agents/agy-account-vault.ts");
	for (const mode of ["blocked", "auth", "network", "entitlement"]) {
		const dataDir = dir(), id = "p_" + mode;
		saveOfficialProfile(dataDir, { profileId: id, label: id, state: "ready", createdAt: 1, lastUsedAt: 1 });
		let gates = 0, probes = 0, released = false;
		const vault = createAgyAccountVault({ storage: () => null, dataDir: () => dataDir, command: () => process.execPath,
			egress: async input => {
				assert.equal(input.subject, id);
				assert.equal(input.purpose, "cli");
				if (++gates === 2 && mode === "blocked") { released = true; throw Error("proxy blocked"); }
				return { enabled: true, env: { HTTPS_PROXY: "http://127.0.0.1:9" }, release: () => { if (gates === 2) released = true; } };
			},
			probeCli: async () => { probes++; throw Error(mode === "auth" ? "Authentication required" : mode === "network" ? "ECONNREFUSED" : "location is not supported"); },
		});
		await vault.mutate("switch-google", { subject: id }, new AbortController().signal);
		for (let i = 0; i < 100 && !released; i++) await new Promise(resolve => setTimeout(resolve, 10));
		await new Promise(resolve => setTimeout(resolve, 10));
		assert.equal(gates, 2);
		assert.equal(probes, mode === "blocked" ? 0 : 1);
		assert.equal(listOfficialProfiles(dataDir)[0]?.state, mode === "auth" ? "invalid" : "ready");
	}
});

test("改官方档案备注只更新标签，拒绝非法标签与不存在的档案", async () => {
	const { renameOfficialProfile } = await import("../src/cli-agents/agy-official-store.ts");
	const { rmSync } = await import("node:fs");
	const dataDir = dir();
	const profile = { profileId: "p_rename", label: "账号 1", state: "ready" as const, createdAt: 1, lastUsedAt: 2, email: "fixture@example.test" };
	try {
		saveOfficialProfile(dataDir, profile);
		for (const label of [" ", "a".repeat(65), "bad\nname", "bad\x7f"]) assert.throws(() => renameOfficialProfile(dataDir, profile.profileId, label), /invalid_input/);
		assert.equal(renameOfficialProfile(dataDir, "old-rt", "新备注"), undefined);
		const updated = { ...profile, label: "新备注" };
		assert.deepEqual(renameOfficialProfile(dataDir, profile.profileId, "  新备注  "), updated);
		assert.deepEqual(listOfficialProfiles(dataDir), [updated]);
	} finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("官方备注 HTTP：只更新当前档案元数据，不占账号门禁或停止进程", async () => {
	const { Hono } = await import("hono");
	const { mountAgyRtImport } = await import("../src/routes/agy-rt-import.ts");
	const { createAgyAccountVault } = await import("../src/cli-agents/agy-account-vault.ts");
	const { agyAccountGate } = await import("../src/cli-agents/agy-account-gate.ts");
	const { activeAgyRtAccount, setActiveAgyRtAccount } = await import("../src/cli-agents/agy-account-journal.ts");
	const { rmSync } = await import("node:fs");
	const dataDir = dir(), subject = "p_active_rename", previous = activeAgyRtAccount();
	const vault = createAgyAccountVault({ dataDir: () => dataDir, command: () => null, storage: () => { throw Error("不读旧库"); },
		onActiveAccountChanged: async () => { throw Error("不停进程"); } });
	const app = new Hono<import("../src/routes/common.ts").Env>();
	app.use("*", (c, next) => { c.set("caller", { local: !c.req.header("x-remote"), deviceId: null, ip: "127.0.0.1" }); return next(); });
	mountAgyRtImport(app, undefined, vault);
	const post = (id: string, label: string, headers = {}) => app.request("http://localhost/api/agy-rt-import/rename", {
		method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", ...headers }, body: JSON.stringify({ subject: id, label }),
	});
	const release = await agyAccountGate.manage();
	assert.ok(release);
	try {
		saveOfficialProfile(dataDir, { profileId: subject, label: "旧备注", state: "ready", lastUsedAt: 2, createdAt: 1 });
		setActiveAgyRtAccount({ subject, email: "旧备注" });
		assert.equal((await post(subject, "备注", { "x-remote": "1" })).status, 403);
		assert.equal((await post(subject, "备注", { origin: "http://other" })).status, 403);
		assert.deepEqual(await (await post(subject, "  ")).json(), { error: "invalid_input" });
		assert.deepEqual(await (await post("old-rt", "备注")).json(), { error: "invalid_account" });
		assert.deepEqual(await (await post(subject, " 新备注 ")).json(), { ok: true, subject, label: "新备注", email: "新备注" });
		assert.equal(activeAgyRtAccount()?.email, "新备注");
		assert.deepEqual(await vault.quotaTargets(), { keys: [subject], activeKey: subject });
	} finally { release(); setActiveAgyRtAccount(previous); rmSync(dataDir, { recursive: true, force: true }); }
});
