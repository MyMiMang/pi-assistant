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
