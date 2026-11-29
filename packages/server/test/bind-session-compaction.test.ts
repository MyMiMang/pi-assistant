import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindSession } from "../src/agent-runtime/bind-session.ts";
import { db, now } from "../src/db.ts";
import { compactionEffects, compactionProgressMessage } from "../src/agent-runtime/compaction-effects.ts";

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
	const progress = { status: "running" as const, total: 5, completed: 0, resumed: 0, model: "测试模型", operationId: "one" };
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
	effects.progress!({ ...progress, completed: 5, resumed: 2, operationId: "two", status: "done" });
	assert.equal(compactionProgressMessage(agentId, cid, "two")!.status, "done");
});
