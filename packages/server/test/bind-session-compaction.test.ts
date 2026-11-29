import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindSession } from "../src/agent-runtime/bind-session.ts";
import { db, now } from "../src/db.ts";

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

// 摘要主目标与备用均在一个 SDK hook 内完成。真实事件次数由 cli-context-ownership.test.ts 断言。
