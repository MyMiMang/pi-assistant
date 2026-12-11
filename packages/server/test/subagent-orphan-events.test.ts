import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { createConversation } from "../src/conversations.ts";
import { deliverSubagentEvents, setSubagentDriver } from "../src/subagents.ts";

test("已删助理、会话或帮手的残留事件一次收尾，不唤醒也不报警", async t => {
	const warn = t.mock.method(console, "warn", () => {});
	const error = t.mock.method(console, "error", () => {});
	const notify = t.mock.fn(async () => {});
	setSubagentDriver({ run: async () => { throw Error("unexpected"); }, notify });
	const time = Date.now();
	db.prepare("INSERT INTO agents(id,name,avatar,color,persona,created_at) VALUES('fixture-owner','fixture','','','',?)").run(time);
	const conversation = createConversation("fixture-owner");
	const sub = db.prepare("INSERT INTO subagents(id,agent_id,conversation_id,task,model_provider,model_id,model_reason,status,last_activity_at,created_at,finished_at) VALUES(?,?,?,'test','mock','echo','','failed',?,?,?)");
	sub.run("missing-agent", "deleted-agent", conversation.id, time, time, time);
	sub.run("missing-conversation", "fixture-owner", "deleted-conversation", time, time, time);
	for (const id of ["missing-agent", "missing-conversation", "missing-subagent"])
		db.prepare("INSERT INTO subagent_events(id,subagent_id,kind,reason,created_at,generation) VALUES(?,?,'failed','test',?,?)").run(id, id, time, time);
	await deliverSubagentEvents();
	assert.equal(db.prepare("SELECT count(*) AS n FROM subagent_events WHERE delivered_at IS NOT NULL").get()?.n, 3);
	await deliverSubagentEvents();
	assert.equal(notify.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
});
