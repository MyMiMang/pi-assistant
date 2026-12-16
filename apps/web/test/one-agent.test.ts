/**
 * 下一代 Pi Assistant（v4 终稿定版：唯一终身主会话 + 按事隔离）确定性状态机回归单测（零网络/零存储）。
 * 覆盖：工程黑话清零、唯一终身会话（昨天+今天+翻篇+只聊这一次）、连发方案 A/B 防串台与一步直答、
 * 便宜纠错出口（这是另一件事/补进上一件事/只要稿子）、临时/永久换改法、交回控制权绝不解暂停锁、
 * 最近交付续改与下次照这版、防误同意与单次绑定、进度真实合并计数与撤回、去虚留实的关于我。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reduceOneAgent } from "../src/one-agent/engine.ts";
import { createInitialState } from "../src/one-agent/scenario.ts";
import type { OneAgentAction, OneAgentState } from "../src/one-agent/types.ts";
import { SETTINGS_SEARCH_META } from "../src/settings-search.ts";

const run = (s: OneAgentState, ...actions: OneAgentAction[]) => actions.reduce(reduceOneAgent, s);
const send = (s: OneAgentState, text: string, preserveDraft = false) => reduceOneAgent(s, { type: "SEND_MESSAGE", text, preserveDraft });
const lastMsg = (s: OneAgentState) => s.messages.at(-1)!;

const BANNED_JARGON =
	/worktree|rev\.\d|L[1-4]|决策判例库|可逆代拍|高代价 5 秒请示|串行集成|验收门禁|常驻专长|临时增援|执行泳道|项目空间|巡视现场|空降暂停|三层护栏|候选一|候选二|火焰图|离屏缓存链路|离线模拟|交互原型|GPU 回归机|像素回归机|独占资源排队|\bdiff\b/i;

function collectAllVisibleText(s: OneAgentState): string {
	const parts: string[] = [];
	for (const m of s.messages) {
		parts.push(m.text, m.introSecondLine ?? "", m.directBadge ?? "", m.targetLabel ?? "", m.routingCorrection?.resolvedLabel ?? "");
	}
	for (const task of Object.values(s.tasks)) {
		parts.push(task.title, task.shortTitle, task.latestChange, task.conclusion, task.nextStep, task.pauseNote ?? "", task.parallelNote ?? "");
		for (const a of task.agents) parts.push(a.name, a.role, a.currentStep, a.autoReleaseNote ?? "");
		for (const st of task.steps) parts.push(st.label, st.detail, st.resultTag ?? "");
		if (task.screen) {
			parts.push(task.screen.title, task.screen.location, task.screen.lastControlNote ?? "");
			for (const v of task.screen.views) parts.push(v.label, v.caption, ...v.lines);
		}
		if (task.draftPreview) {
			parts.push(task.draftPreview.title, task.draftPreview.updatedNote, task.draftPreview.fullText, ...task.draftPreview.outline);
		}
		if (task.evidence) {
			parts.push(task.evidence.title, task.evidence.readonlyBadge, task.evidence.caption, ...task.evidence.safetyNotes);
			for (const f of task.evidence.findings) parts.push(f.label, f.detail);
		}
	}
	for (const d of s.deliverables) parts.push(d.title, d.category, d.summary, d.reuseScopeNote, ...d.contentLines);
	for (const p of Object.values(s.projects)) parts.push(p.projectName, p.summary, ...p.rules, ...p.pitfalls);
	for (const h of s.about.habits) parts.push(h.title, h.detail, h.source);
	for (const au of s.about.autonomy) parts.push(au.title, au.desc);
	parts.push(s.improvement.whyText, s.improvement.beforeSample, s.improvement.afterSample, s.improvement.minimalSample);
	return parts.join("\n");
}

test("唯一终身会话首屏（昨天+今天+最近交付）与全流程零工程黑话自检", () => {
	const s0 = createInitialState();
	assert.equal(s0.messages[0].kind, "date_divider");
	assert.equal(s0.messages[0].text, "昨天");
	assert.ok(s0.messages.some((m) => m.kind === "date_divider" && m.text === "今天"));
	assert.deepEqual(s0.taskOrder, ["task-canvas", "task-remote"]);
	assert.equal(s0.tasks["task-canvas"].sceneKind, "live_page");
	assert.equal(s0.tasks["task-remote"].sceneKind, "evidence");
	assert.ok(s0.deliverables.length >= 2);
	assert.doesNotMatch(collectAllVisibleText(s0), BANNED_JARGON, "初始界面文本不得含工程黑话");

	let s = send(s0, "再起草一份周五发布会提纲");
	s = send(s, "画布再加个批量导出");
	s = send(s, "只停画布，其他继续");
	s = send(s, "以后少报中间进度");
	s = send(s, "润色：这个导出现在快多了，大家直接用吧");
	s = send(s, "200 的 15% 是多少");
	s = reduceOneAgent(s, { type: "CHANGE_APPROACH", choiceId: "qc-canvas", scope: "always" });
	s = reduceOneAgent(s, { type: "TURN_PAGE" });
	assert.doesNotMatch(collectAllVisibleText(s), BANNED_JARGON, "完整交互后文案不得出现任何工程黑话");
});

test("「翻篇」清短期指代不丢历史不中断后台 + 「只聊这一次」严禁污染「关于我」", () => {
	let s = createInitialState();
	s = run(s, { type: "SET_DRAFT", text: "没写完的话" }, { type: "SET_SUPPLEMENT", taskId: "task-canvas" });
	const beforeCount = s.messages.length;
	s = reduceOneAgent(s, { type: "TURN_PAGE" });

	assert.equal(s.messages.length, beforeCount + 1);
	assert.equal(lastMsg(s).kind, "turn_page");
	assert.equal(s.supplementTaskId, null);
	assert.equal(s.continueDeliverableId, null);
	assert.equal(s.lastActiveTaskId, null);
	assert.equal(s.draft, "没写完的话");
	assert.equal(s.tasks["task-canvas"].status, "running");
	assert.equal(s.tasks["task-remote"].status, "waiting_decision");

	// 开启「只聊这一次」后，无论说进度规则还是点「以后都这样」，都绝不写入「关于我」
	const initHabits = s.about.habits.length;
	s = reduceOneAgent(s, { type: "SET_EPHEMERAL_MODE", enabled: true });
	s = send(s, "以后少报中间进度");
	assert.equal(s.improvement.active, false);
	assert.match(lastMsg(s).text, /只聊这一次/);

	s = reduceOneAgent(s, { type: "CHANGE_APPROACH", choiceId: "qc-canvas", scope: "always", eventId: "chg-ephem" });
	assert.equal(s.about.habits.length, initHabits);
	assert.equal(s.about.unreadHabitId, null);
	assert.equal(s.quickChoices["qc-canvas"].changed?.scope, "once");
});

test("「换个改法」严格区分只改这一次（默认）与以后都这样（写入关于我）且幂等", () => {
	// 只改这一次：不写入关于我、不亮绿点
	const s0 = createInitialState();
	const once = reduceOneAgent(s0, { type: "CHANGE_APPROACH", choiceId: "qc-canvas", scope: "once", eventId: "chg-once" });
	assert.equal(once.quickChoices["qc-canvas"].changed?.scope, "once");
	assert.equal(once.about.habits.length, s0.about.habits.length);
	assert.equal(once.about.unreadHabitId, null);
	assert.equal(once.lastNotice, null);

	// 以后都这样：写入关于我置顶带 fresh 与绿点，且幂等
	const always = reduceOneAgent(s0, { type: "CHANGE_APPROACH", choiceId: "qc-canvas", scope: "always", eventId: "chg-always" });
	assert.equal(always.quickChoices["qc-canvas"].changed?.scope, "always");
	assert.equal(always.about.habits.length, s0.about.habits.length + 1);
	assert.equal(always.about.habits[0].fresh, true);
	assert.equal(always.about.unreadHabitId, always.about.habits[0].id);
	const dup = reduceOneAgent(always, { type: "CHANGE_APPROACH", choiceId: "qc-canvas", scope: "always", eventId: "chg-always" });
	assert.equal(dup.about.habits.length, s0.about.habits.length + 1);
});

test("连发方案 A/B 互不串台 + 一步直答零立项 + 便宜的纠错出口全部真实生效", () => {
	// 一步直答：算术 & 润色绝不立项
	const s0 = createInitialState();
	const mathRes = send(s0, "200 的 15% 是多少");
	assert.equal(mathRes.taskOrder.length, s0.taskOrder.length);
	assert.equal(lastMsg(mathRes).directBadge, "一步直答");
	assert.match(lastMsg(mathRes).text, /30/);

	const polishRes = send(mathRes, "润色：这个导出现在快多了，大家直接用吧");
	assert.equal(polishRes.taskOrder.length, s0.taskOrder.length);
	assert.equal(lastMsg(polishRes).directBadge, "一步直答");

	// 连发方案 A 与方案 B，各自独立建单、绝不互相覆盖
	let s = send(s0, "再起草一份周五发布会提纲");
	assert.ok(s.tasks["task-launch-outline"]);
	assert.equal(s.tasks["task-launch-outline"].sceneKind, "draft");
	assert.equal(s.tasks["task-launch-outline"].screen, undefined);
	assert.ok(s.tasks["task-launch-outline"].draftPreview);

	s = send(s, "帮我起草一份客户答谢信");
	const taskBId = s.taskOrder.at(-1)!;
	assert.notEqual(taskBId, "task-launch-outline");
	assert.equal(s.tasks[taskBId].sceneKind, "draft");
	const rcNew = lastMsg(s).routingCorrection!;
	assert.equal(rcNew.kind, "created_new");
	assert.equal(rcNew.previousTaskId, "task-launch-outline");

	// 纠错 1：「补进上一件事」撤销多余新单并合并进发布会提纲
	const merged = reduceOneAgent(s, { type: "APPLY_ROUTING_CORRECTION", correctionId: rcNew.id, fix: "merge_prev" });
	assert.equal(merged.tasks[taskBId], undefined);
	assert.ok(merged.tasks["task-launch-outline"].constraints.includes("帮我起草一份客户答谢信"));

	// 纠错 2：「只要稿子」撤销后台立项直接给出清爽文字稿
	const draftOnly = reduceOneAgent(s, { type: "APPLY_ROUTING_CORRECTION", correctionId: rcNew.id, fix: "draft_only" });
	assert.equal(draftOnly.tasks[taskBId], undefined);
	assert.equal(lastMsg(draftOnly).directBadge, "已改成纯文字稿");
	assert.match(lastMsg(draftOnly).text, /客户答谢信/);

	// 纠错 3：被归入已有事项后点「这是另一件事」，还原原事项并拆成独立新事
	const origConstraintsLen = s0.tasks["task-canvas"].constraints.length;
	const sup = send(s0, "给画布导出补一句：顺便起草下周评审议程");
	assert.equal(sup.tasks["task-canvas"].constraints.length, origConstraintsLen + 1);
	const rcMerged = lastMsg(sup).routingCorrection!;
	assert.equal(rcMerged.kind, "merged_into");
	const separated = reduceOneAgent(sup, { type: "APPLY_ROUTING_CORRECTION", correctionId: rcMerged.id, fix: "separate_task" });
	assert.equal(separated.tasks["task-canvas"].constraints.length, origConstraintsLen);
	assert.equal(separated.taskOrder.length, s0.taskOrder.length + 1);
});

test("硬规则：暂停态交回画面控制权绝不解除暂停锁；draft/evidence 无接手切换；单次绑定与防误同意", () => {
	// live_page 暂停态接手再交回，严禁解除暂停锁定
	let s = reduceOneAgent(createInitialState(), { type: "TOGGLE_PAUSE_TASK", taskId: "task-canvas", pause: true, fromScene: true });
	assert.equal(s.tasks["task-canvas"].status, "paused");
	assert.equal(s.tasks["task-canvas"].pauseLocked, true);
	s = reduceOneAgent(s, { type: "SET_SCREEN_MODE", taskId: "task-canvas", mode: "takeover" });
	assert.equal(s.tasks["task-canvas"].screen?.controlMode, "takeover");
	s = reduceOneAgent(s, { type: "SET_SCREEN_MODE", taskId: "task-canvas", mode: "watch" });
	assert.equal(s.tasks["task-canvas"].screen?.controlMode, "watch");
	assert.equal(s.tasks["task-canvas"].status, "paused", "交回控制权绝不可解除已暂停状态");
	assert.equal(s.tasks["task-canvas"].pauseLocked, true, "交回控制权绝不可解除暂停锁定");
	assert.match(s.tasks["task-canvas"].screen?.lastControlNote ?? "", /保持暂停|仍处于暂停锁定/);

	// evidence 与 draft 不可切 takeover；draft 支持切换大纲/全文
	const noTakeoverEv = reduceOneAgent(createInitialState(), { type: "SET_SCREEN_MODE", taskId: "task-remote", mode: "takeover" });
	assert.equal(noTakeoverEv.tasks["task-remote"].screen, undefined);
	let dState = send(createInitialState(), "再起草一份周五发布会提纲");
	dState = reduceOneAgent(dState, { type: "SET_DRAFT_VIEW_MODE", taskId: "task-launch-outline", viewMode: "full" });
	assert.equal(dState.tasks["task-launch-outline"].draftPreview?.viewMode, "full");

	// 查记录严防否定/疑问/引用/含糊误同意；暂停后旧按钮锁死；单次同意后产物入最近交付
	for (const phrase of ["不允许只读查看日志", "不可以看日志吗？", "暂时不要看记录", "什么叫「可以，只看一下」"]) {
		const check = send(createInitialState(), phrase);
		assert.equal(check.tasks["task-remote"].status, "waiting_decision");
	}
	const pausedRemote = send(createInitialState(), "远程桌面先暂停");
	const lateClick = reduceOneAgent(pausedRemote, {
		type: "RESOLVE_DECISION",
		taskId: "task-remote",
		decisionId: "dec-remote-log",
		optionId: "allow-readonly",
	});
	assert.equal(lateClick.tasks["task-remote"].status, "paused");

	const agreed = send(createInitialState(), "可以，只看一下");
	assert.equal(agreed.tasks["task-remote"].status, "done");
	assert.match(agreed.deliverables[0].title, /远程桌面断线排查结论/);
});

test("分句暂停「只停画布，其他继续」、进度合并真实计数与撤回、最近交付续改与下次照这版", () => {
	// 只停画布，其他继续：保留远程待点头与并行发布会提纲
	let s = send(createInitialState(), "再起草一份周五发布会提纲");
	s = send(s, "只停画布，其他继续");
	assert.equal(s.tasks["task-canvas"].status, "paused");
	assert.equal(s.tasks["task-remote"].status, "waiting_decision");
	assert.equal(s.tasks["task-launch-outline"].status, "running");

	// 开启「以后少报中间进度」后，推进阶段 0 真实合并且 mergedProgressCount 递增 +1
	let imp = send(createInitialState(), "以后少报中间进度");
	assert.equal(imp.improvement.active, true);
	assert.equal(imp.improvement.mergedProgressCount, 0);
	imp = send(imp, "再起草一份周五发布会提纲");
	const msgBefore = imp.messages.length;
	imp = reduceOneAgent(imp, { type: "ADVANCE_TASK", taskId: "task-launch-outline", eventId: "l:0" });
	assert.equal(imp.messages.length, msgBefore);
	assert.equal(imp.improvement.mergedProgressCount, 1);
	imp = reduceOneAgent(imp, { type: "ADVANCE_TASK", taskId: "task-launch-outline", eventId: "l:1" });
	assert.equal(imp.tasks["task-launch-outline"].status, "done");
	assert.match(imp.deliverables[0].title, /周五发布会提纲/);

	// 撤回进度合并
	imp = reduceOneAgent(imp, { type: "REVERT_IMPROVEMENT" });
	assert.equal(imp.improvement.active, false);

	// 最近交付：续改保留原成品 + 下次照这版切换
	const base = createInitialState();
	const initDelivLen = base.deliverables.length;
	let rev = reduceOneAgent(base, { type: "CONTINUE_DELIVERABLE", deliverableId: "deliv-weekly" });
	rev = send(rev, "把下周重点补上手机端复核");
	assert.equal(rev.deliverables.length, initDelivLen + 1);
	assert.ok(rev.deliverables.some((d) => d.id === "deliv-weekly"), "原成品必须原样保留不覆盖");
	assert.match(rev.deliverables[0].title, /修改版/);

	rev = reduceOneAgent(rev, { type: "TOGGLE_DELIVERABLE_TEMPLATE", deliverableId: "deliv-weekly" });
	assert.equal(rev.deliverables.find((d) => d.id === "deliv-weekly")?.reuseAsTemplate, true);
	rev = reduceOneAgent(rev, { type: "TOGGLE_DELIVERABLE_TEMPLATE", deliverableId: "deliv-weekly" });
	assert.equal(rev.deliverables.find((d) => d.id === "deliv-weekly")?.reuseAsTemplate, false);

	// 设置 5 组 18 项保持完整
	assert.equal(SETTINGS_SEARCH_META.length, 18);
	assert.equal(new Set(SETTINGS_SEARCH_META.map((m) => m.group)).size, 5);
});
