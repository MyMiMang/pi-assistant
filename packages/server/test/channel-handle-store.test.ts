import "./setup.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";
import { createConversation, deleteConversation, setConversationSession } from "../src/conversations.ts";
import { MAX_AGE_MS, openChannelHandleStore, ensureChannelHandlesSchema, readSessionIdFromFile } from "../src/pi-adapter/cli-models/handle-store.ts";
const entry = (id = "remote", updatedAt = Date.now()) => ({ claudeSessionId: id, lastSeen: "anchor", model: "model", updatedAt, summaryHash: "summary" });
function temp(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pia-handles-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
test("主库复用与显式库优先，close 不关闭共享数据库；隔离目录重开恢复", t => {
	const dir = temp(t), isolated = openChannelHandleStore({ dataDir: dir, channel: "codex" });
	const value = entry(); isolated.set("p", value); assert.equal(isolated.get("p"), value, "保留进程内 WeakMap 身份");
	isolated.close!(); isolated.close!();
	assert.deepEqual(isolated.get("p"), value, "旧渠道对象释放连接后仍可重开续用"); isolated.close!();
	const restored = openChannelHandleStore({ dataDir: dir, channel: "codex" });
	assert.deepEqual(restored.get("p"), value); assert.notEqual(restored.get("p"), value); restored.close!();
	const main = openChannelHandleStore({ dataDir: resolve(config.dataDir, "."), channel: "shared-test" });
	main.set("p", value); main.close!();
	assert.ok(db.prepare("SELECT 1 FROM channel_handles WHERE channel = 'shared-test'").get());
	assert.equal(existsSync(join(config.dataDir, "cli-models", "channel-handles.sqlite")), false);
	const custom = new DatabaseSync(":memory:");
	const s = openChannelHandleStore({ dataDir: join(dir, "unused"), channel: "explicit", db: custom });
	s.set("p", value); s.close!(); assert.ok(custom.prepare("SELECT 1 FROM channel_handles").get());
	assert.equal(existsSync(join(dir, "unused")), false); custom.close();
});
for (const [channel, filename] of [["claude-code", "claude-sessions.json"], ["codex", "codex-threads.json"], ["antigravity", "agy-conversations.json"], ["opencode", "opencode-sessions.json"], ["gemini-cli", "gemini-cli-sessions.json"]]) {
	test(channel + " 旧 JSON 一次迁移、非法项过滤、删除后重开不复活", t => {
		const dir = temp(t); mkdirSync(join(dir, "cli-models"));
		const legacyJson = join(dir, "cli-models", filename);
		writeFileSync(legacyJson, JSON.stringify({ good: entry(channel), expired: entry("old", Date.now() - MAX_AGE_MS), invalid: { lastSeen: 1 }, noModel: { claudeSessionId: "x", lastSeen: "x", updatedAt: Date.now() } }));
		const before = readFileSync(legacyJson, "utf8");
		const opts = { dataDir: dir, channel, legacyJson }, a = openChannelHandleStore(opts);
		assert.equal(a.get("good")?.claudeSessionId, channel);
		for (const key of ["expired", "invalid", "noModel"]) assert.equal(a.get(key), undefined);
		a.delete("good"); a.close!();
		const b = openChannelHandleStore(opts); assert.equal(b.get("good"), undefined); b.close!();
		assert.equal(readFileSync(legacyJson, "utf8"), before);
	});
}
test("损坏 JSON 标记完成不崩；迁移保留最新500条且不覆盖已有同渠道项", t => {
	const dir = temp(t), file = join(dir, "bad.json"); writeFileSync(file, "{");
	const bad = openChannelHandleStore({ dataDir: dir, channel: "bad", legacyJson: file }); bad.close!();
	writeFileSync(file, JSON.stringify({ revive: entry() }));
	const reopened = openChannelHandleStore({ dataDir: dir, channel: "bad", legacyJson: file });
	assert.equal(reopened.get("revive"), undefined); reopened.close!();
	const database = new DatabaseSync(":memory:"); ensureChannelHandlesSchema(database); ensureChannelHandlesSchema(database);
	database.prepare("INSERT INTO channel_handles(channel,session_key,remote_id,last_seen,model,summary_hash,updated_at) VALUES(?,?,?,?,?,?,?)").run("many", "k500", "existing", "a", "m", null, Date.now());
	writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 510 }, (_, i) => ["k" + i, entry("r" + i, Date.now() - 1000 + i)]))));
	const many = openChannelHandleStore({ dataDir: dir, channel: "many", legacyJson: file, db: database });
	assert.equal(many.get("k0"), undefined); assert.equal(many.get("k500")?.claudeSessionId, "existing");
	assert.equal(database.prepare("SELECT count(*) n FROM channel_handles WHERE channel='many'").get()!.n, 500);
	many.close!(); database.close();
});
test("跨渠道键隔离、超500淘汰、get/set过期、外部删除不使用陈旧缓存", t => {
	const dir = temp(t), database = new DatabaseSync(":memory:");
	const a = openChannelHandleStore({ dataDir: dir, channel: "a", db: database });
	const b = openChannelHandleStore({ dataDir: dir, channel: "b", db: database });
	b.set("same", entry("b")); a.set("same", entry("a")); assert.equal(a.get("same")?.claudeSessionId, "a"); assert.equal(b.get("same")?.claudeSessionId, "b");
	for (let i = 0; i < 502; i++) a.set("k" + i, entry("r" + i, Date.now() - 1000 + i));
	assert.equal(a.get("k0"), undefined); assert.ok(a.get("k501"));
	a.set("expired", entry("old", Date.now() - MAX_AGE_MS)); assert.equal(a.get("expired"), undefined);
	b.get("same"); database.prepare("UPDATE channel_handles SET updated_at = 0 WHERE channel = 'b'").run();
	assert.equal(b.get("same"), undefined);
	database.prepare("DELETE FROM channel_handles WHERE channel = 'a'").run(); assert.equal(a.get("k501"), undefined);
	a.close!(); b.close!(); database.close();
});
test("删除对话按 Pi header id 清全部渠道，坏/缺失/非session头安全，正文原样保留", t => {
	const dir = temp(t), file = join(dir, "s.jsonl"), content = JSON.stringify({ type: "session", id: "pi-header" }) + "\n原文保留";
	writeFileSync(file, content);
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES('handles-agent','x','x','x',0)").run();
	for (const channel of ["claude-code", "codex"]) {
		const store = openChannelHandleStore({ dataDir: config.dataDir, channel });
		store.set("pi-header", entry()); store.set("pi-header", entry("account-A"), "rt:A"); store.set("pi-header", entry("account-B"), "rt:B"); store.set("other", entry()); store.close!();
	}
	const c = createConversation("handles-agent"); setConversationSession(c.id, file); deleteConversation(c.id);
	assert.equal(db.prepare("SELECT count(*) n FROM channel_handles WHERE session_key = 'pi-header'").get()!.n, 0);
	assert.equal(db.prepare("SELECT count(*) n FROM channel_handles WHERE session_key = 'other'").get()!.n, 2);
	assert.equal(readFileSync(file, "utf8"), content);
	for (const bad of ["{", '{"type":"message","id":"other"}', "x".repeat(70000)]) {
		writeFileSync(file, bad); assert.equal(readSessionIdFromFile(file), null);
		const c = createConversation("handles-agent"); setConversationSession(c.id, file); assert.doesNotThrow(() => deleteConversation(c.id));
	}
	assert.equal(readSessionIdFromFile(null), null); assert.equal(readSessionIdFromFile(join(dir,"missing")), null);
});
