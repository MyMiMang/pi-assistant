/** 用真实调度表和假派发器验证预约的实际语义；不启动模型或请求网络。 */
import "./setup.ts";
import "../src/subagents.ts";
import { proactiveExtension } from "@pi-assistant/ext-proactive";
import { test } from "node:test";
import assert from "node:assert/strict";
import { db, getSetting, now } from "../src/db.ts";
import * as P from "../src/proactive.ts";
import * as R from "../src/routines.ts";

const night = Date.parse("2026-10-12T23:00:00+08:00");
const morning = Date.parse("2026-10-13T08:00:00+08:00");
const agent = (id: string, level = "normal", cfg = {}) => {
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,proactivity,proactive_cfg) VALUES(?,?, 'P','#000',?,?,?)")
		.run(id, id, now(), level, JSON.stringify(cfg));
	return id;
};

test("跟进关闭即拒绝且无入库；跨夜免打扰如实说明可触发时间和替代方式", async () => {
	const id = agent("schedule", "off");
	let execute!: () => Promise<{ content: { text: string }[] }>;
	proactiveExtension({
		fmt: P.fmt, parseWhen: () => night, list: () => [], cancel: () => false,
		schedule: v => P.scheduleFollowup(id, null, v.dueAt, v.note),
	})({ registerTool(tool: { name: string; execute: (...args: unknown[]) => ReturnType<typeof execute> }) {
		if (tool.name === "followup_schedule") execute = () => tool.execute("fixture", { when: "23:00", note: "夜间查看" });
	} } as never);
	assert.throws(() => P.scheduleFollowup(id, null, night, "不要假约"), /主动性已关闭/);
	assert.match((await execute()).content[0].text, /没能约上.*主动性已关闭.*task_wait/);
	assert.equal(P.listFollowups(id).length, 0);
	P.saveProactive(id, { level: "normal" });
	const result = (await execute()).content[0].text;
	assert.match(result, /免打扰.*22:00.*08:00.*顺延/);
	assert.ok(result.includes(P.fmt(morning)));
	assert.match(result, /派帮手.*task_wait.*不受免打扰/);
	assert.equal(P.listFollowups(id)[0].dueAt, night, "保留原始预约时间，遵守最新设置");
	const day = P.scheduleFollowup(id, null, morning, "白天");
	assert.equal(day.deferredUntil, undefined);
	for (const f of P.listFollowups(id)) P.cancelFollowup(id, f.id);
});

test("跟进/每日简报派发失败不消耗预约或当天名额；短暂退避后恢复，只派一次", () => {
	const a = agent("follow"), b = agent("brief", "normal", { dailyBrief: "08:00" });
	const key = "proactive.brief." + b;
	const f = P.scheduleFollowup(a, null, night, "查看构建");
	assert.equal(f.deferredUntil, morning);
	let calls = 0;
	P.setProactiveSpawner(() => { calls++; throw new Error("暂时无模型"); });
	assert.deepEqual(P.tickProactive(night), []);
	assert.deepEqual(P.tickProactive(morning), []);
	assert.equal(P.listFollowups(a)[0].id, f.id);
	assert.equal(getSetting(key, null), null);
	assert.deepEqual(P.tickProactive(morning + 60_000), []);
	assert.equal(calls, 2);
	P.setProactiveSpawner(id => ({ id: "started-" + id }));
	assert.deepEqual(P.tickProactive(morning + 300_000).sort(), ["brief:brief", "follow:followup"]);
	assert.deepEqual(P.listFollowups(a), []);
	assert.equal(getSetting(key, null), P.dayKey(morning));
	db.prepare("UPDATE proactive_runs SET status = 'done' WHERE status = 'running'").run();
	assert.deepEqual(P.tickProactive(morning + 360_000), []);
});

test("启动清理两类孤儿 running，保留 queued/running/stalled；第一轮定时补跑不会被旧占位拦住", t => {
	t.after(() => { P.stopProactive(); R.stopScheduler(); R.setRoutineSpawner(null); });
	const a = agent("orphan");
	const routine = R.createRoutine(a, { name: "测试", prompt: "本地检查", trigger: "cron", cron: "0 12 * * *", quiet: null }, "user");
	db.prepare("UPDATE routines SET next_run_at=? WHERE id=?").run(now() - 600_000, routine.id);
	const states = ["queued", "running", "stalled", "done", "lost", "missing", "unassigned"];
	for (const state of states) {
		const task = state === "unassigned" ? null : "task-" + state;
		if (task && state !== "missing") db.prepare(`INSERT INTO subagents
			(id,agent_id,conversation_id,task,context,model_provider,model_id,model_reason,status,last_activity_at,created_at)
			VALUES(?,?,'c','test','','mock','echo','',?,?,?)`).run(task, a, state, now(), now());
		db.prepare("INSERT INTO proactive_runs(id,agent_id,reason,task_id,status,started_at) VALUES(?,?,'followup',?,'running',?)")
			.run(state, a, task, now());
		db.prepare("INSERT INTO routine_runs(id,routine_id,trigger,task_id,status,started_at) VALUES(?,?,'schedule',?,'running',?)")
			.run(state, state === "missing" ? routine.id : "other", task, now());
	}
	let launches = 0;
	R.setRoutineSpawner(() => ({ id: "new-" + ++launches }));
	P.startProactive();
	R.startScheduler();
	assert.equal(launches, 1);
	for (const table of ["proactive_runs", "routine_runs"]) for (const state of states) {
		const row = db.prepare(`SELECT status,finished_at FROM ${table} WHERE id = ?`).get(state)!;
		const live = ["queued", "running", "stalled"].includes(state);
		assert.equal(row.status, live ? "running" : "failed", table + "/" + state);
		assert.equal(!!row.finished_at, !live);
	}
	assert.match(R.listRuns(routine.id).find(x => x.id === "missing")!.error!, /重启/);
	assert.equal(R.listRuns(routine.id).some(x => x.status === "skipped"), false);
});
