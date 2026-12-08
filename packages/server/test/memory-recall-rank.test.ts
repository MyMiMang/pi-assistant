import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_CONTEXT_RELEVANCE, TURN_HALF_LIFE_DAYS, isTurnExperience, turnDecayFactor, rankContextRelated } from "../src/memory/recall-rank.ts";
import { selectContextMemory } from "../src/memory/context-select.ts";
import { evaluateMemoryModelSpeed } from "../src/routes/memory.ts";

const DAY = 86_400_000;
const now = Date.parse("2026-01-31T00:00:00.000Z");
const iso = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
type Item = Parameters<typeof rankContextRelated>[0][number];
const item = (o: Partial<Item> & { id: string; text: string }): Item => ({
	bank: "agent_x", scope: "agent", kind: "fact", status: "verified", createdAt: iso(1), ...o,
} as Item);
const turn = (o: Partial<Item> & { id: string; text: string }) => item({ kind: "experience", meta: { source: "turn", scoreSource: "hindsight" }, origin: { source: "turn" } as Item["origin"], ...o });
const hs = (o: Partial<Item> & { id: string; text: string }) => item({ meta: { scoreSource: "hindsight" }, ...o });

test("常量与流水账判定", () => {
	assert.equal(MIN_CONTEXT_RELEVANCE, 0.2);
	assert.equal(TURN_HALF_LIFE_DAYS, 14);
	assert.equal(isTurnExperience(turn({ id: "t", text: "对话" })), true);
	assert.equal(isTurnExperience(item({ id: "f", text: "事实" })), false);
	assert.equal(isTurnExperience(item({ id: "r", text: "规则", meta: { kind: "rule" } })), false);
	assert.equal(turnDecayFactor("不是时间", now), 1);
	assert.equal(turnDecayFactor(iso(14), now), 0.5);
});

test("Hindsight 低相关条目被过滤，上下文不再硬凑「可能相关的较早记忆」", () => {
	const related = [hs({ id: "hs_low", text: "低相关闲聊", score: 0.12 }), hs({ id: "hs_low2", text: "更不相关", score: 0.05 })];
	assert.deepEqual(rankContextRelated(related, { now }), []);
	const visible = [item({ id: "core1", bank: "user", scope: "user", text: "用户偏好简洁", category: "profile" })];
	const out = selectContextMemory({ visible, related, insights: [], budget: 2200, parent: false, helper: false, taskId: null, now });
	assert.doesNotMatch(out, /可能相关的较早记忆/);
	assert.match(out, /用户偏好简洁/);
});

test("同分时长期事实稳压 30 天前旧流水账，近 1 天的新回合保留", () => {
	const fresh = hs({ id: "hs_fresh", text: "昨天的对话", score: 0.5, createdAt: iso(1), meta: { source: "turn", scoreSource: "hindsight" } });
	const old = turn({ id: "hs_old", text: "一个月前的对话", score: 0.5, createdAt: iso(30) });
	const fact = item({ id: "fact1", text: "用户不吃辣", createdAt: iso(30), meta: { kind: "fact" } });
	const project = item({ id: "proj1", text: "项目结论：用 SQLite", category: "project", createdAt: iso(20) });
	const ranked = rankContextRelated([old, fresh, fact, project], { now });
	const idx = (id: string) => ranked.findIndex(i => i.id === id);
	// 长期事实与项目结论权重恒为 1.0，不被折旧；30 天前的旧流水账衰减后低于门槛，直接丢弃
	assert.ok(ranked.some(i => i.id === "fact1"));
	assert.ok(ranked.some(i => i.id === "proj1"));
	assert.ok(ranked.some(i => i.id === "hs_fresh"));
	assert.ok(!ranked.some(i => i.id === "hs_old"));
});

test("30~60 天前低分旧流水账经衰减被丢弃，高相关新回合不受影响", () => {
	const stale = turn({ id: "hs_stale", text: "两个月前的琐事", score: 0.22, createdAt: iso(45) });
	const fresh = turn({ id: "hs_new", text: "刚刚聊到的偏好", score: 0.6, createdAt: iso(0) });
	const ranked = rankContextRelated([stale, fresh], { now });
	assert.deepEqual(ranked.map(i => i.id), ["hs_new"]);
	// 长期事实永不衰减：同一个 45 天前条目因为不是流水账而保留
	const fact = item({ id: "fact_old", text: "很久以前定下的规则", score: 0.22, createdAt: iso(45), category: "rule" });
	assert.equal(rankContextRelated([fact], { now }).length, 1);
});

test("基础记忆与未标 scoreSource 的输入兼容既有行为", () => {
	const basic = item({ id: "b1", text: "账本字面命中", score: 0.1, meta: { scoreSource: "ledger" } });
	const unscored = item({ id: "b2", text: "没标来源也没分" });
	const zero = item({ id: "b3", text: "零分", score: 0 });
	const ranked = rankContextRelated([basic, unscored, zero], { now });
	assert.deepEqual(ranked.map(i => i.id), ["b2", "b1"]);
	const draft = item({ id: "d1", text: "草稿", status: "draft" });
	assert.equal(rankContextRelated([draft], { now }).length, 0);
});

test("测速评估三档阈值与失败返回 null", () => {
	const steps = (tool: number, json: number) => [
		{ name: "多轮工具调用", ok: true, ms: tool, detail: "" },
		{ name: "JSON 输出", ok: true, ms: json, detail: "" },
	];
	assert.deepEqual(evaluateMemoryModelSpeed(steps(4000, 3000)), { avgModelMs: 2500, level: "fast", hint: "响应很快，适合记忆提取与反思" });
	assert.equal(evaluateMemoryModelSpeed(steps(8000, 8000))?.level, "moderate");
	assert.equal(evaluateMemoryModelSpeed(steps(20000, 18000))?.level, "slow");
	assert.equal(evaluateMemoryModelSpeed(steps(4000, 3000))?.avgModelMs, 2500);
	assert.equal(evaluateMemoryModelSpeed([{ name: "多轮工具调用", ok: false, ms: 1000, detail: "boom" }]), null);
	assert.equal(evaluateMemoryModelSpeed([{ name: "JSON 输出", ok: true, ms: 100, detail: "", skipped: true }]), null);
	assert.equal(evaluateMemoryModelSpeed([]), null);
	assert.equal(evaluateMemoryModelSpeed([{ name: "JSON 输出", ok: true, ms: 6000, detail: "" }])?.avgModelMs, 6000);
});
