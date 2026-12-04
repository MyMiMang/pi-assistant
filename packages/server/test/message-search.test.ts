import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { searchMessages, type SearchScope } from "../src/message-search.ts";

const direct: SearchScope = { kind: "conversation", id: "chat1", agentId: "a" };
const add = db.prepare("INSERT INTO messages(id,agent_id,conversation_id,room_id,task_id,subagent_id,role,content,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?, ?, ?)");
const seed = (id: string, body: string, { chat = "chat1", room = null as string | null, agent = "a", role = "assistant", time = 10, task = null as string | null, sub = null as string | null } = {}) => add.run(id, agent, chat, room, task, sub, role, body, '{"thinking":"隐藏思想","attachments":[{"name":"隐藏附件"}]}', time, time);

test("搜索按会话或群分域，思考、工具、系统、任务和附件不进结果", () => {
	seed("good", "<think>隐藏思想</think> 正文中文 **Release** [说明](https://hidden-url.invalid)");
	seed("other", "正文中文", { chat: "chat2" });
	seed("room1", "正文中文", { room: "room1" });
	seed("room2", "正文中文", { room: "room2" });
	seed("bad-owner", "正文中文", { agent: "b" });
	for (const role of ["tool", "system", "card"]) seed(role, "正文中文", { role });
	seed("task", "正文中文", { task: "t" });
	seed("subagent", "正文中文", { sub: "s" });
	const ids = (scope: SearchScope, q: string) => searchMessages(scope, q)?.items.map((m) => m.id);
	assert.deepEqual(ids(direct, "正文中文"), ["good"]);
	assert.deepEqual(ids(direct, "rElEaSe"), ["good"]);
	for (const term of ["隐藏思想", "隐藏附件", "hidden-url", "无匹配"]) assert.deepEqual(ids(direct, term), []);
	assert.deepEqual(ids({ ...direct, id: "chat2" }, "正文中文"), ["other"]);
	assert.deepEqual(ids({ kind: "room", id: "room1" }, "正文中文"), ["room1"]);
	assert.deepEqual(ids({ kind: "room", id: "room2" }, "正文中文"), ["room2"]);
});

test("全历史、相同毫秒时稳定分页，并测量 30000 条会话", (t) => {
	const scope: SearchScope = { ...direct, id: "long" };
	db.exec("BEGIN");
	for (let i = 0; i < 30_000; i++) seed(`long-${i}`, i < 65 ? "历史命中 Needle" : `普通合成正文 ${i} ${"用于模拟较长历史正文。".repeat(18)}`, { chat: "long", time: i < 65 ? 1 : i, role: "user" });
	db.exec("COMMIT");
	const start = performance.now();
	const first = searchMessages(scope, "needle")!;
	const firstMs = performance.now() - start;
	const absentStart = performance.now();
	assert.deepEqual(searchMessages(scope, "绝无此词")?.items, []);
	t.diagnostic(`30000 条：旧历史首批 ${firstMs.toFixed(1)}ms；无命中 ${(performance.now() - absentStart).toFixed(1)}ms（SQLite/本进程）`);
	assert.equal(first.items.length, 30);
	assert.ok(first.nextCursor);
	assert.equal(searchMessages(direct, "needle", first.nextCursor), null);
	assert.equal(searchMessages(scope, "另一搜索", first.nextCursor), null);
	const second = searchMessages(scope, "needle", first.nextCursor)!;
	const third = searchMessages(scope, "needle", second.nextCursor!)!;
	assert.deepEqual([...first.items, ...second.items, ...third.items].map((m) => m.id), Array.from({ length: 65 }, (_, i) => `long-${64 - i}`));
	assert.equal(third.nextCursor, null);
});

test("多词 AND 组合搜索：空白归一化、词序无关、部分命中不返回、紧凑摘要与思考附件隔离", () => {
	const scope: SearchScope = { ...direct, id: "multi" };
	seed("both-compact", `${"前导背景文字".repeat(12)}服务端出现内存占用飙升并在十秒后崩溃告警${"后续排查日志".repeat(12)}`, { chat: "multi", time: 10 });
	seed("both-far", `${"开篇介绍".repeat(10)}内存监控报警${"中间相隔很长的无关日志记录内容".repeat(10)}最终服务崩溃退出`, { chat: "multi", time: 20 });
	seed("only-mem", "只有内存波动没有其他问题", { chat: "multi", time: 30 });
	seed("only-crash", "进程突然崩溃但没有提到资源", { chat: "multi", time: 40 });
	seed("think-leak", "<think>内部排查崩溃原因</think>这里正文只提到内存增长", { chat: "multi", time: 50 });
	seed("url-leak", "正文提到内存 [日志说明](https://crash.invalid/崩溃)", { chat: "multi", time: 60 });
	const ids = (q: string) => searchMessages(scope, q)?.items.map((m) => m.id);
	assert.deepEqual(ids("内存 崩溃"), ["both-far", "both-compact"]);
	assert.deepEqual(ids("崩溃 内存"), ["both-far", "both-compact"]);
	assert.deepEqual(ids("  内存\u3000\t  崩溃  内存 "), ["both-far", "both-compact"]);
	assert.deepEqual(ids("内存 隐藏思想"), []);
	assert.deepEqual(ids("内存 隐藏附件"), []);
	assert.deepEqual(ids("内存 crash.invalid"), []);
	assert.equal(searchMessages(scope, "  \u3000\t "), null);
	assert.equal(searchMessages(scope, "a".repeat(201)), null);
	const compactHit = searchMessages(scope, "内存 崩溃")!.items.find((m) => m.id === "both-compact")!;
	assert.ok(compactHit.snippet.includes("内存") && compactHit.snippet.includes("崩溃"), `紧凑摘要应同时覆盖多词：${compactHit.snippet}`);
	const farHit = searchMessages(scope, "内存 崩溃")!.items.find((m) => m.id === "both-far")!;
	assert.ok(farHit.snippet.includes("内存"), `长跨度摘要应围绕最早命中词：${farHit.snippet}`);
});

test("多词组合搜索分页游标签名与空白归一化校验", () => {
	const scope: SearchScope = { ...direct, id: "multi-page" };
	db.exec("BEGIN");
	for (let i = 0; i < 35; i++) seed(`mp-${i}`, `节点 ${i} 发生 Memory 泄露导致 Crash`, { chat: "multi-page", time: 100 + i, role: "user" });
	db.exec("COMMIT");
	const page1 = searchMessages(scope, "memory   crash")!;
	assert.equal(page1.items.length, 30);
	assert.ok(page1.nextCursor);
	assert.equal(searchMessages(direct, "memory crash", page1.nextCursor), null);
	assert.equal(searchMessages(scope, "memory oom", page1.nextCursor), null);
	assert.equal(searchMessages(scope, "memory", page1.nextCursor), null);
	const page2 = searchMessages(scope, "MEMORY\u3000crash", page1.nextCursor)!;
	assert.equal(page2.items.length, 5);
	assert.equal(page2.nextCursor, null);
	assert.deepEqual([...page1.items, ...page2.items].map((m) => m.id), Array.from({ length: 35 }, (_, i) => `mp-${34 - i}`));
});
