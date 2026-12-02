import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extensionsFor } from "../src/agent-runtime/extensions.ts";
import { db } from "../src/db.ts";
import { cancelWait, getWait, listWaits, registerWait, waitView } from "../src/task-waits.ts";

test("等待工具默认只看当前等待，历史分页有界、原文可完整回查且按助理隔离", async () => {
	const agent = "wait-list-owner", foreign = "wait-list-other";
	const ids: string[] = [];
	for (let i = 0; i < 105; i++) {
		const w = registerWait(agent, null, { reason: `${i}：` + "历史任务说明，不得重新执行。".repeat(200), dueAt: Date.now() + 60_000 });
		cancelWait(w.id); ids.push(w.id);
	}
	const current = registerWait(agent, null, { reason: "等待当前构建", dueAt: Date.now() + 60_000 });
	db.prepare("UPDATE task_waits SET created_at = 1 WHERE id = ?").run(current.id);
	const other = registerWait(foreign, null, { reason: "另一个助理的记录", dueAt: Date.now() + 60_000 });
	const definitions = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	const ext = (await extensionsFor(agent, null, null, { allowSpawn: true })).find(e => e.name === "pia-delivery")!;
	await ext.factory({ registerTool: (t: any) => { definitions.set(t.name, t); } } as unknown as ExtensionAPI);
	const invoke = async (input: Record<string, unknown>) => JSON.parse((await definitions.get("task_wait_list")!.execute("call", input)).content[0].text);
	assert.equal(listWaits(agent).length, 100, "既有 UI/调度默认契约保留");
	const active = await invoke({});
	assert.deepEqual(active.items.map((x: any) => x.id), [current.id], "先筛选等待状态，不被一百条旧记录遮住");
	assert.equal(active.nextOffset, null);
	const seen: string[] = [];
	let offset = 0;
	for (;;) {
		const page = await invoke({ status: "all", offset, limit: 20 });
		assert.ok(JSON.stringify(page).length < 15_000);
		assert.ok(page.items.every((x: any) => x.reason.length < 150 && !Object.hasOwn(x, "outcome")));
		seen.push(...page.items.map((x: any) => x.id));
		if (page.nextOffset === null) break;
		offset = page.nextOffset;
	}
	assert.equal(new Set(seen).size, 106);
	assert.deepEqual(new Set(seen), new Set([...ids, current.id]));
	db.prepare("UPDATE task_waits SET outcome = ? WHERE id = ?").run("完整结果🙂".repeat(2500), ids[0]);
	let original = ""; offset = 0;
	for (;;) {
		const page = await invoke({ id: ids[0], offset, limit: 777 });
		assert.ok(page.record.length <= 777); original += page.record;
		if (page.nextOffset === null) break;
		offset = page.nextOffset;
	}
	assert.deepEqual(JSON.parse(original), waitView(getWait(ids[0])!), "完整说明和结果一字不丢，旧记录也能回查");
	await assert.rejects(invoke({ id: other.id }), /不属于|不存在/);
	await assert.rejects(invoke({ limit: 100 }), /范围无效/);
	await assert.rejects(invoke({ offset: -1 }), /范围无效/);
	assert.equal(getWait(current.id)?.status, "waiting", "读取不触发刷新/取消或唤醒");
	assert.equal(getWait(ids[0])?.status, "cancelled");
});
