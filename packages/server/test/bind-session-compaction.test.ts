import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindSession } from "../src/agent-runtime/bind-session.ts";
import { db, now } from "../src/db.ts";
import { compactionEffects, compactionProgressMessage } from "../src/agent-runtime/compaction-effects.ts";
import { boundedCompaction, compactSession, CompactionCardError } from "../src/pi-adapter/compaction-fallback.ts";

test("整理结束：无须整理不插红字，其他失败和成功照旧", () => {
	const agentId = "bind-compact";
	db.prepare("INSERT INTO agents(id, name, avatar, color, created_at) VALUES(?,?,?,?,?)").run(agentId, "整理测试", "A", "#111", now());
	let emit!: (event: unknown) => void;
	const session = { subscribe: (fn: typeof emit) => { emit = fn; return () => {}; } };
	const unbind = bindSession(session as never, agentId, null, null, () => {});
	const rows = () => db.prepare("SELECT content, status FROM messages WHERE agent_id = ? ORDER BY rowid").all(agentId) as { content: string; status: string }[];
	for (const errorMessage of ["Compaction failed: Nothing to compact (session too small)", "Compaction failed: Already compacted"]) {
		emit({ type: "compaction_end", reason: "manual", aborted: false, errorMessage });
	}
	assert.equal(rows().length, 0);
	emit({ type: "compaction_end", reason: "manual", aborted: false, errorMessage: "Summarization failed: 400" });
	assert.equal(rows().length, 1);
	assert.equal(rows()[0].status, "error");
	assert.match(rows()[0].content, /整理上下文失败/);
	emit({ type: "compaction_end", reason: "manual", aborted: true, errorMessage: "aborted" });
	assert.equal(rows().length, 1);
	emit({ type: "compaction_end", reason: "manual", aborted: false, result: { tokensBefore: 150000, summary: "摘要" } });
	assert.equal(rows().length, 2);
	assert.match(rows()[1].content, /已整理上下文/);
	unbind();
});

test("逐段进度更新同一卡片，手动操作查询不串会话/操作，暂停后下次另起一张", () => {
	const agentId = "compact-progress", cid = "compact-progress-conv";
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agentId, agentId, "A", "#111", now());
	db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,?,?,?)").run(cid, agentId, "fixture", now(), now());
	const effects = compactionEffects(agentId, cid, null);
	const progress = { status: "running" as const, total: 5, completed: 0, resumed: 0, model: "测试模型", operationId: "one", needsReduction: false };
	effects.progress!(progress);
	const first = compactionProgressMessage(agentId, cid, "one")!;
	assert.equal(first.status, "streaming");
	effects.progress!({ ...progress, completed: 2 });
	assert.equal(compactionProgressMessage(agentId, cid, "one")!.id, first.id);
	assert.equal(compactionProgressMessage(agentId, cid, "one")!.meta.completed, 2);
	assert.equal(compactionProgressMessage(agentId, "other", "one"), null);
	assert.equal(compactionProgressMessage(agentId, cid, "other"), null);
	effects.progress!({ ...progress, completed: 2, status: "interrupted" });
	assert.equal(compactionProgressMessage(agentId, cid, "one")!.status, "interrupted");
	effects.progress!({ ...progress, completed: 2, resumed: 2, operationId: "two" });
	assert.notEqual(compactionProgressMessage(agentId, cid, "two")!.id, first.id);
	effects.progress!({ ...progress, completed: 5, resumed: 2, operationId: "two", status: "done", summary: "x".repeat(4001) });
	assert.equal(compactionProgressMessage(agentId, cid, "two")!.status, "done");
	assert.equal(String(compactionProgressMessage(agentId, cid, "two")!.meta.summary).length, 4000);
	effects.progress!({ ...progress, status: "error", errorReason: "迟到的失败" });
	assert.equal(compactionProgressMessage(agentId, cid, "one")!.status, "interrupted");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ?").get(agentId)?.n, 2);
});

test("托管失败只留一张卡，保留触发来源和端点错误，下一次原生事件照常记录", async () => {
	const agentId = "compact-managed", cid = "compact-managed-conv";
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agentId, agentId, "A", "#111", now());
	db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,?,?,?)").run(cid, agentId, "fixture", now(), now());
	const hooks = new Map<string, (...args: unknown[]) => unknown>();
	boundedCompaction(compactionEffects(agentId, cid, null))({ on: (event: string, fn: (...args: unknown[]) => unknown) => hooks.set(event, fn) } as never);
	let emit!: (event: unknown) => void;
	const session = {
		sessionId: cid,
		sessionManager: { getSessionId: () => cid },
		subscribe: (fn: typeof emit) => { emit = fn; return () => {}; },
		compact: async (customInstructions: string) => {
			emit({ type: "compaction_start", reason: "manual" });
			await hooks.get("session_before_compact")!({ reason: "manual", preparation: { tokensBefore: 12345 }, signal: new AbortController().signal, customInstructions }, { sessionManager: session.sessionManager, abort() {} });
			emit({ type: "compaction_end", reason: "manual", aborted: false, errorMessage: "SDK fallback error" });
			throw new Error("SDK fallback error");
		},
	};
	const unbind = bindSession(session as never, agentId, cid, null, () => {});
	try {
		await assert.rejects(compactSession(session as never, "重点", "overflow-op", { trigger: "overflow" }), CompactionCardError);
		const card = compactionProgressMessage(agentId, cid, "overflow-op")!;
		assert.equal(card.status, "error");
		assert.equal(card.meta.trigger, "overflow");
		assert.equal(card.meta.focus, "重点");
		assert.equal(card.meta.tokensBefore, 12345);
		assert.match(String(card.meta.errorReason), /没有可用/);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ?").get(agentId)?.n, 1);
		emit({ type: "compaction_start", reason: "threshold" });
		emit({ type: "compaction_end", reason: "threshold", aborted: false, result: { summary: "原生摘要", tokensBefore: 20000 } });
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ? AND role = 'system'").get(agentId)?.n, 1);
	} finally { unbind(); }
});
