import "./setup.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { filterRetainTurn } from "../src/memory/turn-filter.ts";

test("回合过滤：系统通知与后台回执一律不入库", () => {
	for (const user of [
		"（系统通知：跨助理自动回执）执行助理：小王",
		"（后台命令结束）job_ab12 已结束（退出码 0）",
		"（主动推进）继续下一步",
		"（用户确认了项目「某某」）",
		"（帮手事件）子任务完成",
	]) {
		const r = filterRetainTurn({ user, assistant: "收到，我继续处理。" });
		assert.equal(r.retain, false, user);
		assert.equal(r.reason, "system_event", user);
	}
});

test("回合过滤：单字寒暄/纯确认不入库，但带实质信息的短句必须留下", () => {
	for (const user of ["修", "好", "好的", "可以", "继续", "嗯", "哦", "行", "收到", "了解", "明白", "谢谢", "感谢", "ok", "OK", "okay", "yes", "no", "sure", "go", "1", "继续吧", "就这么干"]) {
		const r = filterRetainTurn({ user, assistant: "好的。" });
		assert.equal(r.retain, false, user);
		assert.equal(r.reason, "trivial_ack", user);
	}
	for (const user of ["周末去苏州", "不用豆包"]) {
		const r = filterRetainTurn({ user, assistant: "记住了。" });
		assert.equal(r.retain, true, `${user} 带实质信息，不能误杀`);
	}
	const long = filterRetainTurn({ user: "继续", assistant: "已经把三份报告都导出到桌面了，文件名按日期排序。" + "补充说明".repeat(30) });
	assert.equal(long.retain, true, "回复里有明确结果时，短确认也该留下");
});

test("回合过滤：剔除系统注入块与召回回声，避免写回循环", () => {
	const assistant = [
		"<state_delta>{\"x\":1}</state_delta>",
		"<memory>记忆片段</memory>",
		"<turn_context>上下文</turn_context>",
		"我在记忆里找到了这些：",
		"- [hs_abcd] (user/fact, 2026-10-26) 我的猫叫豆豆",
		"你的猫叫豆豆。",
	].join("\n");
	const r = filterRetainTurn({ user: "我的猫叫什么？", assistant });
	assert.equal(r.retain, true);
	assert.ok(!/state_delta|<memory>|turn_context|hs_abcd/.test(r.assistant), r.assistant);
	assert.match(r.assistant, /你的猫叫豆豆/);
});

test("回合过滤：单轮截断到 1500 / 2000 字，避免超长整理失败", () => {
	const r = filterRetainTurn({ user: "一".repeat(5000), assistant: "二".repeat(6000) });
	assert.equal(r.retain, true);
	assert.equal(r.user.length, 1500);
	assert.equal(r.assistant.length, 2000);
});
