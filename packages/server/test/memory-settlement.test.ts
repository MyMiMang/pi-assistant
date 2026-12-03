import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { memory } from "../src/memory/index.ts";
import { compactionMemory, retainSettlement } from "../src/memory/settlement.ts";
import { compactionEffects } from "../src/agent-runtime/compaction-effects.ts";
import { boundedCompaction } from "../src/pi-adapter/compaction-fallback.ts";

const summary = `## 当前目标与范围
不沉淀进行中猜测
## 用户约束与明确停止项
- 不许自动联网与修改生产目录。
## 已完成与已核验结论
- 已离线核验结构化数据流与所有断言。
## 进行中与未完成事项
不沉淀未知实现结论`;
const tick = () => new Promise<void>(r => setImmediate(r));
test("正式整理纯提取只取两节，空/无/过短跳过", () => {
	const text = compactionMemory(summary);
	assert.match(text, /不许自动联网/); assert.match(text, /已离线核验/);
	assert.doesNotMatch(text, /猜测|未知/);
	assert.equal(compactionMemory("## 已完成与已核验结论\n无\n- 完成"), "");
});
test("结构化沉淀主会话 agent verified，帮手/task 草稿隔离，同文本并发/重复幂等与密码拦截", async () => {
	const text = compactionMemory(summary), agentId = "settlement-main";
	const main = { agentId, conversationId: "conv", actor: "main" as const };
	await Promise.all([retainSettlement(main, "entry1", text), retainSettlement(main, "entry1", text)]);
	await retainSettlement(main, "entry2", text);
	await retainSettlement(main, "entry1", "同一个正式整理条目不能被改写重放");
	const rows = await memory.list(agentId);
	assert.equal(rows.length, 1); assert.equal(rows[0].scope, "agent"); assert.equal(rows[0].status, "verified");
	assert.equal(rows[0].category, "project"); assert.equal(rows[0].origin?.evidenceRef, "entry1");
	for (const actor of ["subagent", "background", "group"] as const) {
		const ctx = { ...main, actor, taskId: actor };
		await retainSettlement(ctx, "entry-helper", text);
		await retainSettlement(ctx, "entry-helper", text);
	}
	const all = await memory.list(agentId);
	assert.equal(all.length, 4);
	assert.ok(all.filter(r => r.status === "draft").every(r => r.scope === "task" && r.category === "project"));
	const visible = await memory.list(agentId, "conv", undefined, { parent: false, taskId: "subagent" });
	assert.equal(visible.filter(r => r.status === "draft").length, 1);
	assert.equal(db.prepare("SELECT count(*) AS n FROM memory_items WHERE bank = 'user' AND text = ?").get(text)!.n, 0);
	await assert.rejects(retainSettlement(main, "secret", "password: hunter2secret"), /密码或密钥/);
	assert.equal((await memory.list(agentId)).length, 4);
});
test("帮手先沉淀的同文本不得被主会话写入隐式晋升", async () => {
	const common = { agentId: "helper-first", conversationId: "conv" };
	const text = "同一份整理中的核验结论应当按来源各自保留";
	await retainSettlement({ ...common, actor: "subagent", taskId: "one" }, "h", text);
	await retainSettlement({ ...common, actor: "main" }, "m", text);
	const rows = await memory.list(common.agentId);
	assert.equal(rows.length, 2);
	assert.deepEqual(rows.map(r => r.status).sort(), ["draft", "verified"]);
	assert.equal(rows.find(r => r.status === "draft")?.origin?.taskId, "one");
});

test("只有正式 session_compact 通知沉淀，失败不写，无摘要调用；主/群 actor 从宿主注入", async () => {
	for (const actor of ["main", "group"] as const) {
		const agent = "settlement-hook-" + actor;
		const hooks: Record<string, (e: any, ctx: any) => unknown> = {};
		boundedCompaction(compactionEffects(agent, "conv", actor === "group" ? "room" : null, undefined, actor))({
			on: (n: string, f: any) => { hooks[n] = f; },
		} as never);
		const ctx = { model: undefined, sessionManager: { getSessionId: () => "s" } };
		hooks.session_compact_failed({ aborted: true, errorMessage: "停止" }, ctx);
		await tick(); assert.equal((await memory.list(agent)).length, 0);
		hooks.session_compact({ compactionEntry: { id: "正式条目", summary } }, ctx);
		hooks.session_compact({ compactionEntry: { id: "正式条目", summary } }, ctx);
		await tick(); await tick();
		const rows = await memory.list(agent);
		assert.equal(rows.length, 1); assert.equal(rows[0].origin?.actor, actor);
		assert.equal(rows[0].status, actor === "main" ? "verified" : "draft");
	}
});
