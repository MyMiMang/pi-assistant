import assert from "node:assert/strict";
import { test } from "node:test";
import "../src/subagents.ts";
import "../src/task-waits.ts";
import { db } from "../src/db.ts";
import { chatProjectContext } from "../src/chat-projects/rules.ts";
import { normalizePlan } from "../src/rooms/plan.ts";
import { estimateUnifiedTokens } from "../src/pi-adapter/budget-meter.ts";
import { projectCliTurnState } from "../src/pi-adapter/cli-models/context-input.ts";
import { projectWorkState } from "../src/work-state/projector.ts";

const cid = "work-state-fixture";
const date = Date.UTC(2026, 1, 1);

test("单聊四个进行中项目仅展开最新一个，其余按更新倒序折叠，整体不超过 1200 tokens", () => {
	db.prepare("INSERT INTO conversations (id, agent_id, created_at, updated_at) VALUES (?, 'fixture', ?, ?)").run(cid, date, date);
	const insert = db.prepare("INSERT INTO chat_projects (id, conversation_id, agent_id, title, status, plan, created_at, updated_at) VALUES (?, ?, 'fixture', ?, 'active', ?, ?, ?)");
	for (let i = 0; i < 4; i++) insert.run(`p${i}`, cid, `项目 ${i}`, JSON.stringify(normalizePlan({ goal: `独有目标 ${i}。` + "长计划细节".repeat(1000) })), date + 4 - i, date + i);
	const snapshot = chatProjectContext(cid);
	assert.ok(estimateUnifiedTokens(snapshot) <= 1200);
	assert.equal(snapshot.match(/进行中的项目：/g)?.length, 1);
	assert.match(snapshot, /独有目标 3/);
	assert.doesNotMatch(snapshot, /独有目标 [012]/);
	assert.deepEqual([...snapshot.matchAll(/^- \[(p\d)\].*更新于 2026-02-01）$/gm)].map(m => m[1]), ["p3", "p2", "p1", "p0"]);
});

test("优先展开进行中的项目；运行句柄只取当前会话；热线程只收变化块", () => {
	db.prepare("INSERT INTO subagents (id, agent_id, conversation_id, task, model_provider, model_id, model_reason, status, last_activity_at, created_at) VALUES (?, 'fixture', ?, '', '', '', '', ?, ?, ?)").run("helper-live", cid, "running", date, date);
	db.prepare("INSERT INTO task_waits (id, agent_id, conversation_id, target_kind, reason, status, check_interval_ms, created_at, updated_at) VALUES (?, 'fixture', ?, 'due', '', 'waiting', 60000, ?, ?)").run("wait-live", cid, date, date);
	const job = db.prepare("INSERT INTO bg_jobs (id, agent_id, conversation_id, command, status, started_at) VALUES (?, 'fixture', ?, '不应注入的命令', ?, ?)");
	job.run("job-live", cid, "running", date);
	job.run("job-other", "other-conversation", "running", date);
	job.run("job-done", cid, "done", date);
	const snapshot = () => projectWorkState({ conversationId: cid, projects: [
		{ id: "proposed", title: "新提案", status: "proposed", updated_at: date + 1 },
		{ id: "active", title: "旧项目", status: "active", updated_at: date },
	], progress: () => ({ done: 1, total: 2 }), detail: p => `详情：${p.id}` });
	const first = snapshot();
	assert.match(first, /详情：active/);
	assert.doesNotMatch(first, /详情：proposed/);
	const handles = first.match(/<runtime_handles>\n([\s\S]*?)\n<\/runtime_handles>/)?.[1];
	assert.deepEqual(handles?.split("\n"), ["- 帮手 1 项：helper-live", "- 等待 1 项：wait-live", "- 后台作业 1 项：job-live"]);
	const frame = (s: string) => `<turn_context>\n${s}\n</turn_context>`;
	const send = (s: string, resume?: Parameters<typeof projectCliTurnState>[2]) => projectCliTurnState([{ type: "text", text: frame(s) }, { type: "text", text: "继续" }], frame(s), resume);
	const fresh = send(first);
	assert.equal(fresh.input[0].text, frame(first));
	assert.deepEqual(send(snapshot(), { baseline: fresh.hashes }).input, [{ type: "text", text: "继续" }]);
	db.prepare("UPDATE bg_jobs SET status = 'done' WHERE id = 'job-live'").run();
	const delta = send(snapshot(), { baseline: fresh.hashes }).input[0].text;
	assert.match(String(delta), /<state_delta>[\s\S]*<runtime_handles>/);
	assert.doesNotMatch(String(delta), /active_projects|job-live/);
});
