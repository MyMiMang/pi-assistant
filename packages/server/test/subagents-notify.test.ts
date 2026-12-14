import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { W, conv, tick, status, events, spawn, setSettings, cleanup, started, inputs, manualDriver, db, s, sup } from "./subagents-harness.ts";

// ---------------------------------------------------------------- 终态唤醒跨机制去重（notify 与 task_wait）
/** 直接写一条 task_wait（避免依赖 task-waits 的注册/触发时序），用来控制终态去重的各种状态。 */
function makeWait(id: string, subagentId: string, status: string, delivery: string | null, conversationId: string | null = conv) {
	db.prepare(
		"INSERT OR REPLACE INTO task_waits(id, agent_id, conversation_id, target_kind, target_ref, reason, status, check_interval_ms, next_check_at, due_at, delivery_status, delivery_attempts, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	).run(id, "sub-test", conversationId, "subagent", subagentId, "等它完成", status, 60_000, null, null, delivery, 0, Date.now(), Date.now());
}
const clearWaits = () => { db.prepare("DELETE FROM task_waits").run(); db.prepare("DELETE FROM subagent_wake_claims").run(); };

/** 返回一个「有等待登记」的已终态子代理（bus 事件已让等待 fired，等待还没投递）。 */
function terminalWithWait(notify: () => Promise<void>) {
	clearWaits();
	let notified = 0;
	manualDriver(async () => { notified++; await notify(); });
	const r = spawn();
	return { r, notified: () => notified };
}

test("终态去重：有等待时 notify 让位（等待还没送达 → 事件不标记已投递），等待送达后只收尾", async () => {
	setSettings(10);
	const { r, notified } = terminalWithWait(async () => {});
	await tick();
	makeWait("tw-dedup-1", r.id, "waiting", null);
	s.finishSubagent(r.id, "done", "", "结果");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified(), 0, "等待负责唤醒时 notify 不重复唤醒");
	const before = events(r.id)[0] as { delivered_at: number | null };
	assert.equal(before.delivered_at, null, "等待还没送达：事件不标记已投递，留待等待路径收尾");
	assert.equal((db.prepare("SELECT status FROM task_waits WHERE id='tw-dedup-1'").get() as { status: string }).status, "fired", "bus 事件已把等待置为 fired");
	// 模拟等待投递成功（task_waits.markDelivered 做的事）
	db.prepare("UPDATE task_waits SET delivery_status='delivered', delivered_at=? WHERE id='tw-dedup-1'").run(Date.now());
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified(), 0, "等待已送达：notify 仍不唤醒，避免双回合");
	assert.ok((events(r.id)[0] as { delivered_at: number | null }).delivered_at, "事件被收尾标记已投递");
	assert.ok(s.getSubagent(r.id)!.notified_at, "notified_at 已更新");
	await cleanup();
});

test("终态去重：等待已送达（fired+delivered）时 notify 直接收尾，不再唤醒", async () => {
	setSettings(10);
	const { r, notified } = terminalWithWait(async () => {});
	await tick();
	makeWait("tw-dedup-2", r.id, "fired", "delivered");
	s.finishSubagent(r.id, "done", "", "结果");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified(), 0);
	assert.ok((events(r.id)[0] as { delivered_at: number | null }).delivered_at, "事件直接收尾");
	await cleanup();
});

test("终态去重：等待被取消 / 投递彻底失败 → notify 补位，终态不丢", async () => {
	setSettings(10);
	const { r, notified } = terminalWithWait(async () => {});
	await tick();
	makeWait("tw-dedup-3", r.id, "cancelled", null);
	s.finishSubagent(r.id, "failed", "模型报错");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified(), 1, "等待已取消：notify 补位，终态不丢");
	assert.ok((events(r.id)[0] as { delivered_at: number | null }).delivered_at);
	// 投递彻底失败的等待也不再拥有唤醒
	setSettings(10);
	const { r: r2, notified: n2 } = terminalWithWait(async () => {});
	await tick();
	makeWait("tw-dedup-4", r2.id, "fired", "failed");
	s.finishSubagent(r2.id, "done", "", "结果");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(n2(), 1, "等待投递失败：notify 补位，不丢");
	await cleanup();
});

test("终态去重按对话隔离：别的对话登记的同目标等待不算 owner，notify 照常补位（不吞通知）", async () => {
	setSettings(10);
	const { r, notified } = terminalWithWait(async () => {});
	await tick();
	// 同一个子代理、同一助理，但等待登记在另一个对话（或没有对话）：不能拥有本对话终态的唤醒
	makeWait("tw-dedup-other", r.id, "waiting", null, "other-conv");
	makeWait("tw-dedup-null", r.id, "fired", "delivered", null);
	assert.equal(W.subagentWakeOwner(r.id, "sub-test", conv), "none", "本对话没有等待 → 不是 owner");
	assert.equal(W.subagentWakeOwner(r.id, "sub-test", "other-conv"), "pending", "别的对话的等待只对它自己那个对话负责");
	s.finishSubagent(r.id, "done", "", "结果");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified(), 1, "别的对话（或无对话）的等待不能吞掉本对话的 notify");
	assert.ok((events(r.id)[0] as { delivered_at: number | null }).delivered_at, "notify 投递后事件标记已投递");
	// 同一个对话的等待才算 owner：waiting 让位
	clearWaits();
	const { r: r2, notified: n2 } = terminalWithWait(async () => {});
	await tick();
	makeWait("tw-dedup-same", r2.id, "waiting", null);
	assert.equal(W.subagentWakeOwner(r2.id, "sub-test", conv), "pending", "同对话的等待是 owner");
	s.finishSubagent(r2.id, "done", "", "结果");
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(n2(), 0, "同对话的等待负责唤醒时 notify 让位");
	// 收尾（等待送达）后事件标已投递，不留给后面的用例
	db.prepare("UPDATE task_waits SET delivery_status='delivered', delivered_at=? WHERE id='tw-dedup-same'").run(Date.now());
	await s.deliverSubagentEvents();
	await tick();
	assert.ok((events(r2.id)[0] as { delivered_at: number | null }).delivered_at, "等待送达后 notify 只收尾");
	await cleanup();
});

// ---------------------------------------------------------------- notify 与 task_wait 并发：持久单 owner claim
test("终态去重（notify 先到）：晚注册的等待不再唤醒，目的转入下一轮注入", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0, waked = 0;
	const notes: string[] = [];
	manualDriver(async () => { notified++; });
	W.setWaitWaker(() => { waked++; });
	W.setWaitNoteInjector((_a, _c, t) => { notes.push(t); });
	try {
		const r = spawn();
		await tick();
		s.finishSubagent(r.id, "done", "", "结果");
		await s.deliverSubagentEvents();
		await tick();
		assert.equal(notified, 1, "没有等待时 notify 唤醒一次");
		assert.equal(waked, 0);
		// 晚注册：模型在 notify 唤醒后的这一轮才登记等待
		const w = W.registerWait("sub-test", conv, { subagentId: r.id, reason: "等它完成后把结果汇总给用户" });
		await W.tickWaits(Date.now() + 6 * 60_000); // 新登记的子代理等待兜底检查在 5 分钟后
		await tick();
		assert.equal(waked, 0, "已由 notify 送达：等待不再唤醒（不双回合）");
		assert.equal(W.getWait(w.id)!.delivery_status, "delivered", "等待被标记已送达，终态不丢");
		assert.equal(W.getWait(w.id)!.wake_key, W.wakeClaimKey(r.id, "sub-test", conv, s.getSubagent(r.id)!.finished_at!), "让位时也绑定这一代 claim，不吞后续代际");
		assert.ok(notes.some((t) => t.includes("等它完成后把结果汇总给用户")), "等待目的转入下一轮注入");
	} finally {
		W.setWaitWaker(null);
		W.setWaitNoteInjector(null);
	}
	await cleanup();
});

test("终态去重（等待先到）：等待真实投递一次，notify 让位并只收尾", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0, waked = 0;
	manualDriver(async () => { notified++; });
	W.setWaitWaker(() => { waked++; });
	try {
		const r = spawn();
		await tick();
		const w = W.registerWait("sub-test", conv, { subagentId: r.id, reason: "等它" });
		s.finishSubagent(r.id, "done", "", "结果");
		await tick();
		assert.equal(waked, 1, "等待负责唤醒一次");
		assert.equal(notified, 0, "notify 让位");
		const row = W.getWait(w.id)!;
		assert.equal(row.delivery_status, "delivered");
		assert.equal(row.wake_key, W.wakeClaimKey(r.id, "sub-test", conv, s.getSubagent(r.id)!.finished_at!), "claim 绑定这一代终态");
		// 等待已送达：后续 deliverSubagentEvents 只收尾，不再唤醒
		await s.deliverSubagentEvents();
		await tick();
		assert.equal(notified, 0);
		assert.ok((events(r.id)[0] as { delivered_at: number | null }).delivered_at, "事件收尾标记已投递");
	} finally {
		W.setWaitWaker(null);
	}
	await cleanup();
});

test("终态去重（notify 投递中）：等待让位不唤醒；notify 完成后目的转入下一轮", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0, waked = 0;
	let releaseNotify!: () => void;
	const notes: string[] = [];
	manualDriver(() => new Promise<void>((res) => { notified++; releaseNotify = res; }));
	W.setWaitWaker(() => { waked++; });
	W.setWaitNoteInjector((_a, _c, t) => { notes.push(t); });
	try {
		const r = spawn();
		await tick();
		s.finishSubagent(r.id, "done", "", "结果"); // notify 开始投递，promise 挂起（持有 claim）
		const w = W.registerWait("sub-test", conv, { subagentId: r.id, reason: "等它" });
		await W.tickWaits(Date.now() + 6 * 60_000);
		await tick();
		assert.equal(waked, 0, "notify 持有 claim：等待让位，不并发双唤醒");
		assert.equal(W.getWait(w.id)!.status, "waiting", "让位时等待仍在等待，等 claim 落地");
		releaseNotify();
		await tick();
		await tick();
		await W.tickWaits(Date.now() + 12 * 60_000);
		await tick();
		assert.equal(notified, 1, "notify 只唤醒一次");
		assert.equal(waked, 0, "notify 已送达：等待不再唤醒");
		assert.equal(W.getWait(w.id)!.delivery_status, "delivered");
		assert.ok(notes.length >= 1, "等待目的转入下一轮注入");
	} finally {
		W.setWaitWaker(null);
		W.setWaitNoteInjector(null);
	}
	await cleanup();
});

test("终态去重（等待投递彻底失败）：释放 claim，notify 补位不丢终态", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0;
	manualDriver(async () => { notified++; });
	W.setWaitWaker(() => { throw new Error("nudge 未送达"); });
	try {
		const r = spawn();
		await tick();
		const w = W.registerWait("sub-test", conv, { subagentId: r.id, reason: "等它" });
		s.finishSubagent(r.id, "done", "", "结果");
		await tick();
		assert.equal(notified, 0, "等待持有 claim：notify 让位");
		for (let i = 1; i < W.MAX_DELIVERY_ATTEMPTS; i++) {
			db.prepare("UPDATE task_waits SET next_delivery_at = 0 WHERE id = ?").run(w.id);
			await W.dispatchWake(w.id);
		}
		assert.equal(W.getWait(w.id)!.delivery_status, "failed", "投递彻底失败");
		await s.deliverSubagentEvents();
		await tick();
		assert.equal(notified, 1, "claim 已释放：notify 补位，终态不丢");
	} finally {
		W.setWaitWaker(null);
	}
	await cleanup();
});

test("终态去重按代际：续聊后新一代终态不被上一代已送达等待吞掉", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0;
	manualDriver(async () => { notified++; });
	W.setWaitWaker(() => {});
	try {
		const r = spawn();
		await tick();
		W.registerWait("sub-test", conv, { subagentId: r.id, reason: "等它" });
		s.finishSubagent(r.id, "done", "", "第一轮");
		await tick();
		assert.equal(notified, 0, "第一代由等待唤醒");
		// 续聊：子代理再次运行并结束（新的一代终态）
		db.prepare("UPDATE subagents SET status = 'running', finished_at = NULL, notified_at = NULL WHERE id = ?").run(r.id);
		s.finishSubagent(r.id, "done", "", "第二轮");
		await s.deliverSubagentEvents();
		await tick();
		assert.equal(notified, 1, "新一代终态重新通知，不被上一代已送达等待吞掉");
	} finally {
		W.setWaitWaker(null);
	}
	await cleanup();
});

test("notify 文案：摘要截断到 300 字并给出按 id 查全文的入口；未截断时不误导", () => {
	const row = { id: "sa-notify", agent_id: "sub-test", conversation_id: conv, task: "整理报价表" } as never;
	const ev = { id: "ev-notify", subagent_id: "sa-notify", kind: "done", reason: "", created_at: 0, delivered_at: null, generation: 1 } as never;
	const short = sup.subagentNotifyText({ ...(row as object), result_summary: "短结果" } as never, ev, "无");
	assert.match(short, /短结果/);
	assert.doesNotMatch(short, /已截断/);
	assert.match(short, /subagent_list\{subagent_id:"sa-notify"\}/, "未截断也给全文查询入口");
	const long = "长".repeat(400);
	const clipped = sup.subagentNotifyText({ ...(row as object), result_summary: long } as never, ev, "");
	assert.match(clipped, /上面摘要已截断到 300 字/);
	assert.ok(clipped.includes("长".repeat(300)), "保留前 300 字");
	assert.ok(!clipped.includes("长".repeat(301)), "超出部分被截断");
	assert.match(clipped, /subagent_list\{subagent_id:"sa-notify"\}/);
});

test("notify 监督语义：失败/超时继续原授权任务，完成先核验，只有明确停止才不自动恢复", () => {
	const row = { id: "sa-supervision", task: "完成报告", result_summary: null } as never;
	const textFor = (kind: string) => sup.subagentNotifyText(row, { id: `ev-${kind}`, kind, reason: "本轮结束" } as never, "无");
	for (const kind of ["failed", "timeout", "lost"]) {
		const t = textFor(kind);
		assert.match(t, /不是用户叫停/);
		assert.match(t, /subagent_list/);
		assert.match(t, /subagent_resume 原任务/);
		assert.match(t, /核验.*副作用/);
		assert.match(t, /无需等用户再次催促/);
		assert.match(t, /无限重试/);
		assert.doesNotMatch(t, /停止后只汇报状态，不继续原任务/);
	}
	assert.match(textFor("done"), /帮手自报完成不等于整体目标/);
	assert.match(textFor("done"), /剩余步骤.*继续推进/);
	assert.match(textFor("stalled"), /不是在慢慢跑的长命令[\s\S]*subagent_restart[\s\S]*不要问用户要不要继续等或停止/);
	const stopped = textFor("stopped");
	assert.match(stopped, /不自动恢复这项已停止的工作/);
	assert.match(stopped, /只有后续明确继续授权才可恢复/);
	assert.doesNotMatch(stopped, /无需等用户再次催促|subagent_resume 原任务/);
});

test("resumed 只更新卡片：不触发模型回合，事件直接标记已投递", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0;
	manualDriver(async () => { notified++; });
	const r = spawn();
	await tick();
	s.subagentActivity(r.id, 0);
	await s.checkSubagents(Date.now() + 181_000); // → stalled（会唤醒，有价值告警）
	assert.equal(notified, 1, "stalled 保留告警");
	s.subagentActivity(r.id); // → resumed（只更新卡片）
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified, 1, "resumed 不再单独唤醒");
	const resumed = events(r.id).find((e) => (e as { kind: string }).kind === "resumed") as { delivered_at: number | null };
	assert.ok(resumed.delivered_at, "resumed 事件直接标记已投递，不再重试");
	await cleanup();
});

// ---------------------------------------------------------------- 用原 id 从断点继续（DESIGN §21.9）
test("用原 id 继续：不新开子代理、复用会话、带核验提示、attempt 递增、重复调用只生效一次", async () => {
	setSettings(10);
	manualDriver();
	const r = spawn();
	await tick();
	db.prepare("UPDATE subagents SET session_file = 'sess-x' WHERE id = ?").run(r.id);
	s.finishSubagent(r.id, "failed", "ECONNRESET socket hang up（模拟断网）");
	assert.equal(status(r.id), "failed");
	const resumed = s.resumeSubagent(r.id);
	assert.equal(resumed.id, r.id, "仍是同一个子代理 id");
	await tick();
	assert.equal(status(r.id), "running");
	assert.equal(started.filter((x) => x === r.id).length, 2, "原 id 被再次运行，但没有新 id");
	assert.equal(s.listSubagents("sub-test", conv).filter((x) => x.id === r.id).length, 1, "没有新建子代理行");
	const input = inputs.at(-1)!;
	assert.match(input.text, /上一轮执行因为/);
	assert.match(input.text, /核实|不要重做|不要重复/);
	assert.equal(s.getSubagent(r.id)!.attempt, 1);
	assert.throws(() => s.resumeSubagent(r.id), /运行或排队|状态已变化/);
	await cleanup();
});

test("没有落库会话不能假装续跑：拒绝原 id 继续（要求先核验再重派）", async () => {
	setSettings(10);
	manualDriver();
	const r = spawn();
	await tick();
	s.finishSubagent(r.id, "lost", "服务重启，且这个子代理还没落库会话，无法确认已执行到哪一步；请核验工作区后重新派活");
	assert.throws(() => s.resumeSubagent(r.id), /没有落库会话/);
	assert.equal(started.filter((x) => x === r.id).length, 1);
	await cleanup();
});

test("自动续跑只接受连接类/临时故障：用户停止、未知错误一律拒绝自动，手动可续", async () => {
	setSettings(10);
	manualDriver();
	const stopped = spawn();
	await tick();
	db.prepare("UPDATE subagents SET session_file = 'sess-stop' WHERE id = ?").run(stopped.id);
	s.finishSubagent(stopped.id, "stopped", "用户或主会话停止了任务");
	assert.throws(() => s.resumeSubagent(stopped.id, { mode: "auto" }), /不能自动继续/);
	assert.equal(status(stopped.id), "stopped", "自动续跑被拒后状态不变");
	assert.equal(s.resumeSubagent(stopped.id).id, stopped.id, "手动可显式继续");
	await cleanup();
});

test("恢复摘要给主模型看：canResume / resumeReason / retryable / attempt", async () => {
	setSettings(10);
	manualDriver();
	const r = spawn();
	await tick();
	db.prepare("UPDATE subagents SET session_file = 'sess-sum' WHERE id = ?").run(r.id);
	s.finishSubagent(r.id, "failed", "503 Service Unavailable");
	const info = s.withResumeInfo(s.getSubagent(r.id)!);
	assert.equal(info.retryable, true, "服务临时不可用可自动重试");
	assert.equal(info.canResume, true);
	assert.match(info.resumeReason, /临时|自动续跑|网络/);
	assert.equal(info.attempt, 0);
	// 会话文件读不到（这里是假路径，真实场景是被清理 / 路径失效）：必须暴露 needsVerify，
	// UI 才能显示「先核验」+ 工具名，不能无感点「继续」。
	assert.equal(info.needsVerify, true, "读不到会话文件必须提示先核验，不能静默允许继续");
	await cleanup();
});

test("满额时继续也排队：不超并发，释放后自动用原 id 续跑", async () => {
	setSettings(1);
	manualDriver();
	const busy = spawn(); // 占满唯一名额
	await tick();
	const done = spawn(); // 满额 → queued
	assert.equal(status(done.id), "queued");
	await s.stopSubagent(done.id);
	db.prepare("UPDATE subagents SET session_file = 'sess-q', attempt = 0 WHERE id = ?").run(done.id);
	const resumed = s.resumeSubagent(done.id);
	assert.equal(resumed.id, done.id);
	assert.equal(status(done.id), "queued", "满额时进排队，不超并发");
	assert.equal(s.getSubagent(done.id)!.resume, 2);
	// 释放名额 → 自动开始，仍是原 id
	s.finishSubagent(busy.id, "done", "", "ok");
	await tick();
	assert.equal(status(done.id), "running");
	assert.equal(started.filter((x) => x === done.id).length, 1);
	assert.match(inputs.at(-1)!.text, /上一轮执行因为/);
	await cleanup();
});

test("晚到的旧代际终态不覆盖新 attempt：子代理已续跑后旧失败事件只收尾不唤醒", async () => {
	setSettings(10);
	clearWaits();
	let notified = 0;
	manualDriver(async () => { notified++; });
	const r = spawn();
	await tick();
	db.prepare("UPDATE subagents SET session_file = 'sess-old' WHERE id = ?").run(r.id);
	// 直接把上一代置成失败终态（未投递事件），当前不在跑
	const gen = Date.now();
	db.prepare("UPDATE subagents SET status = 'failed', finished_at = ?, error_reason = 'ECONNRESET 断网' WHERE id = ?").run(gen, r.id);
	db.prepare("INSERT INTO subagent_events(id, subagent_id, kind, reason, created_at, generation) VALUES(?,?,?,?,?,?)").run("se-old", r.id, "failed", "ECONNRESET 断网", gen - 1000, gen);
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified, 1, "正常终态仍唤醒一次");
	// 从断点续跑 → 进入新一轮（live）
	s.resumeSubagent(r.id);
	await tick();
	assert.equal(status(r.id), "running");
	// 再塞一条上一代未投递的旧终态：子代理已在跑新一轮，旧事件不应再唤醒
	db.prepare("INSERT INTO subagent_events(id, subagent_id, kind, reason, created_at, generation) VALUES(?,?,?,?,?,?)").run("se-old2", r.id, "failed", "旧代际失败", gen + 1, gen);
	await s.deliverSubagentEvents();
	await tick();
	assert.equal(notified, 1, "旧代际不再唤醒，避免覆盖新 attempt");
	assert.ok((events(r.id).find((e) => (e as { id: string }).id === "se-old2") as { delivered_at: number | null }).delivered_at, "旧事件只收尾");
	await cleanup();
});
