import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { db } from "../src/db.ts";
import { basicMemory, escapeLike } from "../src/memory/basic.ts";
import { memory, registerMemoryProvider } from "../src/memory/index.ts";
import { migrateMemoryCategories } from "../src/memory/category-schema.ts";
import { inferMemoryCategory } from "../src/memory/category.ts";
import type { MemoryProvider } from "../src/memory/types.ts";

test("旧库分类幂等增列与保守推断，原文及来源不变，索引可用", () => {
	const old = new DatabaseSync(":memory:");
	try {
		old.exec("CREATE TABLE memory_items(id TEXT PRIMARY KEY, bank TEXT, text TEXT, kind TEXT, created_at TEXT, meta_json TEXT)");
		const add = old.prepare("INSERT INTO memory_items VALUES(?, 'user', ?, ?, '2020', ?)");
		add.run("a", "用户叫灯灯", "fact", '{"origin":{"actor":"user"}}');
		add.run("b", "架构项目已验证", "fact", "{}");
		add.run("c", "临时约定", "note", "{}");
		migrateMemoryCategories(old); migrateMemoryCategories(old);
		const rows = old.prepare("SELECT id, category, text, meta_json FROM memory_items ORDER BY id").all() as { category: string; meta_json: string }[];
		assert.deepEqual(rows.map(r => r.category), ["profile", "project", "note"]);
		assert.equal(JSON.parse(rows[0].meta_json).origin.actor, "user");
		assert.equal(old.prepare("SELECT count(*) AS n FROM memory_items").get()!.n, 3);
		assert.match(JSON.stringify(old.prepare("EXPLAIN QUERY PLAN SELECT * FROM memory_items WHERE bank = 'user' AND category = 'profile' ORDER BY created_at DESC LIMIT 4").all()), /memory_items_bank_cat/);
		assert.equal(inferMemoryCategory({ kind: "fact", scope: "user", text: "用户要求禁止暴露凭据" }), "rule");
		assert.equal(inferMemoryCategory({ category: "project", meta: { core: true } }), "project");
	} finally { old.close(); }
});
test("分类同时写列和 meta：remember / update / import，定向读取排除过期便签", async () => {
	const bank = "agent-category-crud";
	const { ids } = await basicMemory.remember(bank, { content: "条目", meta: { category: "rule", kind: "fact" } });
	await basicMemory.update!(bank, ids![0], { meta: { category: "project" } });
	await basicMemory.import!(bank, { format: "pi-assistant-memory/1", bank, items: [{ id: "import", text: "用户叫导入者", kind: "fact", category: "profile", createdAt: "2020" }] });
	await basicMemory.remember(bank, { content: "过期便签", meta: { kind: "note", expiresAt: 1 } });
	const rows = db.prepare("SELECT category, meta_json FROM memory_items WHERE bank = ?").all(bank) as { category: string; meta_json: string }[];
	assert.ok(rows.every(r => r.category === JSON.parse(r.meta_json).category));
	assert.equal((await basicMemory.listContext!(bank, { categories: ["profile"], limit: 3 }))[0].text, "用户叫导入者");
	assert.deepEqual(await basicMemory.listContext!(bank, { categories: ["note"], limit: 3 }), []);
});
test("10 个最新项目不挤出 3 个较早核心；context 只走定向接口", async t => {
	db.prepare("DELETE FROM memory_items WHERE bank = 'user'").run();
	const id = "category-context";
	for (const [i, category] of (["profile", "rule", "profile"] as const).entries()) {
		const r = await memory.remember(id, null, { content: `核心用户信息第${i}条`, scope: "user", category });
		db.prepare("UPDATE memory_items SET created_at = '2020-01-01' WHERE id = ?").run(r.id);
	}
	for (let i = 0; i < 10; i++) await memory.remember(id, null, { content: `项目调试结论第${i}条`, scope: "agent", category: "project" });
	const list = t.mock.method(basicMemory, "list", async () => { throw new Error("不得全表 list"); });
	const query = t.mock.method(basicMemory as MemoryProvider & { listContext: NonNullable<MemoryProvider["listContext"]> }, "listContext");
	const context = await memory.context(id, null, "");
	for (let i = 0; i < 3; i++) assert.ok(context.includes(`核心用户信息第${i}条`));
	assert.equal(list.mock.callCount(), 0); assert.equal(query.mock.callCount(), 7);
	assert.ok(context.indexOf("核心用户信息") < context.indexOf("项目调试"));
});
test("任务和对话过滤先于 LIMIT，其他任务/对话的十条新记录不挤出本人的旧记录", async () => {
	const agent = "category-scope-limit", conv = "mine";
	const draft = await memory.remember(agent, conv, { content: "任务甲的独立草稿", actor: "subagent", taskId: "A", scope: "task" });
	const note = await memory.remember(agent, conv, { content: "本对话的独立便签", kind: "note", scope: "conversation" });
	const shared = await memory.remember(agent, null, { content: "助理通用便签", kind: "note", scope: "agent" });
	for (const id of [draft.id, note.id, shared.id]) db.prepare("UPDATE memory_items SET created_at = '2020-01-01' WHERE id = ?").run(id);
	// Legacy draft with the task only in origin must use the same COALESCE path.
	db.prepare("UPDATE memory_items SET meta_json = json_remove(meta_json, '$.taskId') WHERE id = ?").run(draft.id);
	for (let i = 0; i < 10; i++) {
		await memory.remember(agent, "other", { content: `他人草稿${i}`, actor: "subagent", taskId: `other-${i}`, scope: "task" });
		await memory.remember(agent, "other", { content: `他对话便签${i}`, kind: "note", scope: "conversation" });
	}
	const helper = await memory.context(agent, conv, "", undefined, { taskId: "A", parent: false });
	assert.match(helper, /任务甲的独立草稿/);
	assert.doesNotMatch(helper, /他人草稿|他对话便签/);
	const parent = await memory.context(agent, conv, "");
	assert.match(parent, /本对话的独立便签/);
	assert.match(parent, /助理通用便签/);
	assert.doesNotMatch(parent, /他对话便签/);
	const rows = await basicMemory.listContext!("agent_" + agent, { statuses: ["draft"], taskId: "A", limit: 8 });
	assert.deepEqual(rows.map(r => r.id), [draft.id]);
});

test("语义召回保留零字面重合结果、短查询与草稿隔离，Mock list 优雅回退", async () => {
	let recalled = 0, listed = 0;
	const provider: MemoryProvider = { ...basicMemory, id: "semantic-test", capabilities: { ...basicMemory.capabilities, semanticRecall: true },
		listContext: undefined, list: async (_bank, opts) => { listed++; assert.equal(opts?.limit, 48); return { items: [] }; },
		recall: async () => { recalled++; return [
			{ id: "semantic", text: "常驻 VS Code 与 Neovim", kind: "experience", createdAt: "2020", meta: { origin: { status: "verified" } } },
			{ id: "draft", text: "不可信的语义草稿", createdAt: "2020", meta: { origin: { status: "draft" } } },
		]; } };
	registerMemoryProvider(provider);
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,memory_provider) VALUES('semantic-agent','测试','x','x',0,?)").run(provider.id);
	for (const q of ["平时写代码喜欢什么工具", "如何"]) {
		const context = await memory.context("semantic-agent", null, q);
		assert.match(context, /常驻 VS Code 与 Neovim/);
		assert.doesNotMatch(context, /不可信/);
	}
	assert.equal(recalled, 4); assert.equal(listed, 4);
	await memory.context("semantic-agent", null, "a"); assert.equal(recalled, 4);
});

test("basicMemory LIKE 查询转义通配符 % / _ / \\，不误匹配无关记忆", async () => {
	const bank = "like-escape-test";
	assert.equal(escapeLike("50%_a\\b"), "50\\%\\_a\\\\b");
	await basicMemory.remember(bank, { content: "普通无关记忆条目甲" });
	await basicMemory.remember(bank, { content: "预算保留 50% 余量" });
	await basicMemory.remember(bank, { content: "配置键 foo_bar 已启用" });
	await basicMemory.remember(bank, { content: "路径 C:\\logs\\app.log" });
	const pct = await basicMemory.list!(bank, { q: "%" });
	assert.deepEqual(pct.items.map((i) => i.text), ["预算保留 50% 余量"]);
	const under = await basicMemory.list!(bank, { q: "_" });
	assert.deepEqual(under.items.map((i) => i.text), ["配置键 foo_bar 已启用"]);
	const slash = await basicMemory.list!(bank, { q: "\\logs\\" });
	assert.deepEqual(slash.items.map((i) => i.text), ["路径 C:\\logs\\app.log"]);
	assert.deepEqual(await basicMemory.recall(bank, "%"), []);
	assert.deepEqual(await basicMemory.recall(bank, "___"), []);
	const recalled = await basicMemory.recall(bank, "50%");
	assert.deepEqual(recalled.map((i) => i.text), ["预算保留 50% 余量"]);
});
