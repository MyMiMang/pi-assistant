import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryExtension, type MemoryHost } from "../../ext-memory/src/index.ts";

const tick = () => new Promise<void>(r => setImmediate(r));
function fixture() {
	const calls: { user: string; assistant: string }[] = [];
	const handlers: Record<string, (e: any) => unknown> = {};
	const host: MemoryHost = { remember: async () => ({ id: "x" }), recall: async () => [], forget: async () => true,
		retainTurn: async t => { calls.push(t); } };
	memoryExtension(host)({ on: (n: string, f: (e: any) => unknown) => { handlers[n] = f; }, registerTool: () => {} } as never);
	return { calls, handlers };
}
const reply = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

test("溢出整理重试：agent_end 不写入，终态恰好保留原用户与最终答复", async () => {
	const { calls, handlers: h } = fixture();
	h.before_agent_start({ messageType: "user", prompt: "保留用户原话" });
	h.agent_end({ messages: [reply("失败内容", "error")] });
	await tick(); assert.equal(calls.length, 0);
	h.before_agent_start({ messageType: "continuation", prompt: "重试内部提示" });
	h.agent_end({ messages: [reply("最终成功答复")] });
	assert.equal(calls.length, 0);
	h.agent_settled({ aborted: false });
	h.agent_settled({ aborted: false });
	await tick();
	assert.deepEqual(calls, [{ user: "保留用户原话", assistant: "最终成功答复" }]);
});
test("取消、关闭、查询记忆与下一轮状态隔离", async () => {
	for (const mode of ["abort", "shutdown", "lookup", "error", "no-user"]) {
		const { calls, handlers: h } = fixture();
		h.before_agent_start({ messageType: mode === "no-user" ? "custom" : "user", prompt: "本轮用户" });
		h.agent_end({ messages: [...(mode === "lookup" ? [{ role: "assistant", content: [{ type: "toolCall", name: "memory_recall" }] }] : []), reply("不要留存的答复", mode === "error" ? "error" : "stop")] });
		if (mode === "shutdown") h.session_shutdown({});
		h.agent_settled({ aborted: mode === "abort" });
		await tick(); assert.equal(calls.length, 0, mode);
		h.before_agent_start({ messageType: "user", prompt: "下一轮" });
		h.agent_settled({ aborted: false });
		await tick(); assert.equal(calls.length, 0, "新用户轮清除旧 messages");
	}
});
