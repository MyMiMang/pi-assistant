import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionNotices } from "../src/channels/compaction-notices.ts";

test("外部渠道：15 秒只发一次整理提示，最终错误只发一次", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const notify = compactionNotices();
	const messages: string[] = [];
	const send = (text: string) => messages.push(text);
	notify("fast", "streaming", undefined, send);
	notify("fast", "done", undefined, send);
	notify("paused", "streaming", undefined, send);
	notify("paused", "interrupted", "stopped", send);
	notify("slow", "streaming", undefined, send);
	t.mock.timers.tick(14_999);
	assert.deepEqual(messages, []);
	notify("slow", "streaming", undefined, send);
	t.mock.timers.tick(1);
	assert.deepEqual(messages, ["正在整理上下文，请稍候。"]);
	notify("slow", "streaming", undefined, send);
	t.mock.timers.tick(15_000);
	notify("slow", "error", "模型额度不足", send);
	notify("slow", "error", "模型额度不足", send);
	assert.deepEqual(messages, ["正在整理上下文，请稍候。", "⚠️ 整理上下文失败：模型额度不足"]);
});
