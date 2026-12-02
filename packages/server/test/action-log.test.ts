/** 操作记录：仅临时 SQLite / 目录与假截图；不启动电脑驱动。 */
import { isTempDataDir, TEST_DATA_DIR } from "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { ActionLogEntry } from "@pi-assistant/ext-computer";
import { actionHistoryText, actionShot, clearActions, listActions, pruneActions, recordAction, redactActionInput } from "../src/action-log.ts";
import { bus } from "../src/bus.ts";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";

const shots = join(config.dataDir, "action-shots");
const DAY = 86_400_000;
const png = Buffer.from("unit-test-fake-png");
const event = (phase: ActionLogEntry["phase"], callId: string, extra: Partial<ActionLogEntry> = {}): ActionLogEntry => ({
	phase, callId, target: "sandbox", tool: "click", input: { element_token: "snap_1:12" }, summary: "点击控件", ...extra,
});
const clean = () => {
	assert.equal(config.dataDir, TEST_DATA_DIR);
	assert.equal(isTempDataDir(config.dataDir), true, "清理只允许触及本次测试的临时目录");
	clearActions();
	rmSync(shots, { recursive: true, force: true });
};
beforeEach(clean);
afterEach(clean);

/** 直接准备历史记录，避免写入时的节流清理影响保留边界。 */
function seed(id: string, startedAt: number, shot = false) {
	db.prepare("INSERT INTO action_log(id, call_id, agent_id, target, tool, input, summary, outcome, shot, started_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
		.run(id, id, "retention", "sandbox", "click", "{}", id, "done", shot ? `${id}.png` : null, startedAt);
	if (shot) {
		mkdirSync(shots, { recursive: true });
		writeFileSync(join(shots, `${id}.png`), png);
	}
}
const count = () => (db.prepare("SELECT COUNT(*) AS n FROM action_log").get() as { n: number }).n;

test("redactActionInput：敏感字段大小写与变体在对象、数组各层均脱敏，不回显原值", () => {
	const keys = ["password", "PaSs", "api_key", "apiKey", "api-key", "APIKEY", "authorization", "AUTHORIZATION", "cookie", "set-cookie", "private_key", "private-key", "privatekey", "access_token", "TOKEN", "secret", "credential", "Credentials"];
	const fields = Object.fromEntries(keys.map((key, i) => [key, `synthetic-private-value-${i}`]));
	const input = { ...fields, nested: { ...fields }, rows: [fields, { deeper: fields }] };
	const original = structuredClone(input);
	const text = redactActionInput(input);
	const result = JSON.parse(text);
	for (const level of [result, result.nested, result.rows[0], result.rows[1].deeper]) {
		for (const key of keys) assert.equal(level[key], "••••", key);
	}
	for (const value of Object.values(fields)) assert.equal(text.includes(value), false, "原敏感值不能残留");
	assert.deepEqual(input, original, "纯函数不修改调用方的对象");
	assert.deepEqual(JSON.parse(redactActionInput({ password: null, apiKey: 123, credential: { name: "hidden" }, secret: ["hidden"] })), {
		password: "••••", apiKey: "••••", credential: "••••", secret: "••••",
	});
});

test("redactActionInput：仅精确豁免 element_token / elementToken，保留普通字段和 500 字边界", () => {
	const ordinary = { element_token: "snap_1:12", elementToken: "snap_2:34", ELEMENT_TOKEN: "snap_3:56", ELEMENTTOKEN: "snap_4:78", text: "普通输入", number: 7, enabled: true, empty: null };
	const long = "字".repeat(501);
	const result = JSON.parse(redactActionInput({ ...ordinary, nested: ordinary, rows: [ordinary, long], boundary: "x".repeat(500), long }));
	for (const [key, value] of Object.entries(ordinary)) assert.deepEqual(result[key], value);
	assert.deepEqual(result.nested, ordinary);
	assert.deepEqual(result.rows[0], ordinary);
	assert.equal(result.boundary, "x".repeat(500));
	assert.equal(result.long, `${"字".repeat(500)}…`);
	assert.equal(result.rows[1], result.long);
	for (const key of ["element_token_secret", "prefix_element_token", "elementTokens", "element-token", "element_token\n"]) {
		assert.equal(JSON.parse(redactActionInput({ [key]: "not-a-ui-handle" }))[key], "••••", "相似名称不放宽敏感字段过滤");
	}
});

test("recordAction：start 到 done / error、blocked 与缺失开始记录的完整生命周期", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const logged: string[] = [];
	const off = bus.on((e) => { if (e.type === "action.logged" && e.agentId === "actor") logged.push(String(e.id)); });
	try {
		for (const phase of ["done", "error"] as const) {
			const start = event("start", phase, { approval: "auto", input: { element_token: "snap_1:12", apiKey: "synthetic-private" } });
			const id = recordAction("actor", "task1", start)!;
			const running = listActions({ agentId: "actor" }).find((r) => r.id === id)!;
			assert.equal(running.outcome, "running");
			assert.equal(running.finished_at, null);
			assert.equal(running.started_at, clock);
			assert.equal(running.task_id, "task1");
			assert.deepEqual(running.input, { element_token: "snap_1:12", apiKey: "••••" });
			clock += 10;
			assert.equal(recordAction("actor", "task1", { ...start, phase, detail: `${phase}-detail` }), id);
			const finished = listActions({ agentId: "actor" }).find((r) => r.id === id)!;
			assert.equal(finished.outcome, phase);
			assert.equal(finished.finished_at, clock);
			assert.equal(finished.approval, "auto");
			assert.equal(finished.detail, `${phase}-detail`);
			assert.equal(logged.filter((x) => x === id).length, 2, "开始和结束分别通知，更新同一条记录");
		}
		const id = recordAction("actor", null, event("blocked", "denied", { target: "host", approval: "guarded", detail: "用户拒绝" }))!;
		const blocked = listActions({ agentId: "actor" }).find((r) => r.id === id)!;
		assert.equal(blocked.outcome, "blocked");
		assert.equal(blocked.started_at, blocked.finished_at);
		assert.equal(blocked.approval, "guarded");
		assert.equal(blocked.detail, "用户拒绝");
		assert.equal(blocked.target, "host");
		assert.equal(blocked.task_id, null);
		assert.equal(recordAction("actor", null, event("done", "missing")), null);
		assert.equal(count(), 3);
	} finally { off(); }
});

test("recordAction：同 callId 不跨助理更新", () => {
	const a = recordAction("a", null, event("start", "shared"))!;
	const b = recordAction("b", null, event("start", "shared"))!;
	assert.notEqual(a, b);
	assert.equal(recordAction("a", null, event("done", "shared")), a);
	assert.equal(listActions({ agentId: "a" })[0].outcome, "done");
	assert.equal(listActions({ agentId: "b" })[0].outcome, "running");
});

test("recordAction：只读工具、host 动作、start 和 blocked 均不截屏", () => {
	let captures = 0;
	const screenshot = async () => { captures++; return png; };
	for (const tool of ["get_window_state", "get_browser_state", "list_windows", "list_apps", "zoom", "start_session", "end_session"]) {
		recordAction("reader", null, event("start", tool, { tool }), screenshot);
		recordAction("reader", null, event("done", tool, { tool }), screenshot);
	}
	recordAction("reader", null, event("start", "host-click", { target: "host" }), screenshot);
	recordAction("reader", null, event("done", "host-click", { target: "host" }), screenshot);
	recordAction("reader", null, event("start", "still-running"), screenshot);
	recordAction("reader", null, event("blocked", "denied"), screenshot);
	assert.equal(captures, 0);
	assert.ok(listActions().every((r) => r.shot === null));
	assert.equal(existsSync(shots), false);
});

test("recordAction：sandbox 修改动作异步存图、读回并再次通知", { timeout: 2000 }, async () => {
	let resolveShot!: (value: Buffer) => void;
	const pending = new Promise<Buffer>((resolve) => { resolveShot = resolve; });
	let captures = 0;
	const screenshot = () => { captures++; return pending; };
	const id = recordAction("writer", null, event("start", "write"), screenshot)!;
	assert.equal(captures, 0);
	assert.equal(recordAction("writer", null, event("done", "write"), screenshot), id);
	assert.equal(captures, 1);
	assert.equal(listActions()[0].outcome, "done", "截图未完成不阻塞动作落库");
	assert.equal(actionShot(id), null);
	let off = () => {};
	const persisted = new Promise<void>((resolve) => {
		off = bus.on((e) => { if (e.type === "action.logged" && e.id === id && actionShot(id)) resolve(); });
	});
	try {
		resolveShot(png);
		await persisted;
		assert.equal(listActions()[0].shot, `${id}.png`);
		assert.deepEqual(actionShot(id), png);
		assert.deepEqual(readdirSync(shots), [`${id}.png`]);
	} finally { off(); }
});

test("recordAction：截图失败不影响动作结果，也不生成截图记录", async () => {
	const id = recordAction("writer", null, event("start", "bad-shot"))!;
	recordAction("writer", null, event("error", "bad-shot", { detail: "动作失败" }), async () => { throw new Error("假截图失败"); });
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(listActions()[0].outcome, "error");
	assert.equal(listActions()[0].detail, "动作失败");
	assert.equal(actionShot(id), null);
	assert.equal(existsSync(shots), false);
});

test("actionHistoryText：最新在前、状态、limit / target / all 和助理隔离", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock++);
	for (const [agent, callId, target, phase] of [
		["a", "first", "sandbox", "done"], ["a", "host", "host", "error"], ["b", "other", "sandbox", "blocked"],
	] as const) {
		const start = event(phase === "blocked" ? "blocked" : "start", callId, { target, input: { label: callId, element_token: "snap_1:12", password: "synthetic-private" }, approval: "auto" });
		recordAction(agent, null, start);
		if (phase !== "blocked") recordAction(agent, null, { ...start, phase, detail: "结果详情" });
	}
	recordAction("a", null, event("start", "latest", { input: { label: "latest" } }));
	const text = actionHistoryText("a");
	assert.equal(text.split("\n").length, 3);
	assert.match(text.split("\n")[0], /latest.*进行中/);
	assert.match(text, /本机 click .*host.*出错.*auto.*结果详情/);
	assert.match(text, /助理电脑 click .*first.*snap_1:12.*••••.*完成/);
	assert.doesNotMatch(text, /other|synthetic-private/);
	assert.equal(actionHistoryText("a", { limit: 1 }), text.split("\n")[0]);
	assert.match(actionHistoryText("a", { all: true }), /\[b\].*other.*被拦下/);
	assert.equal(actionHistoryText("a", { all: true }).split("\n").length, 4);
	assert.equal(actionHistoryText("a", { target: "host" }).split("\n").length, 1);
	assert.match(actionHistoryText("a", { target: "host" }), /本机/);
	assert.equal(actionHistoryText("nobody"), "还没有电脑操作记录。");
});

test("actionHistoryText：limit 最多 200 条，all 不改变上限", () => {
	const clock = Date.now();
	for (let i = 0; i < 205; i++) seed(`limit-${i}`, clock - i);
	assert.equal(actionHistoryText("retention", { limit: 999 }).split("\n").length, 200);
	assert.equal(actionHistoryText("other", { limit: 999, all: true }).split("\n").length, 200);
});

test("pruneActions：删除超过 30 天记录及截图，边界记录保留，可连续强制清理", (t) => {
	const clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	seed("expired", clock - 30 * DAY - 1, true);
	seed("boundary", clock - 30 * DAY);
	seed("recent", clock, true);
	pruneActions();
	assert.deepEqual(listActions().map((r) => r.id), ["recent", "boundary"]);
	assert.equal(existsSync(join(shots, "expired.png")), false);
	assert.deepEqual(actionShot("recent"), png);
	seed("expired-again", clock - 31 * DAY, true);
	pruneActions();
	assert.equal(count(), 2, "同一时刻再次调用也清理，不必等待 60 秒节流");
	assert.equal(existsSync(join(shots, "expired-again.png")), false);
});

test("pruneActions：超过 2000 条时裁掉最旧记录，并连带删除其截图", () => {
	const clock = Date.now();
	for (let i = 0; i < 2003; i++) seed(`row-${i}`, clock - i, i === 2002 || i === 1999);
	pruneActions();
	assert.equal(count(), 2000);
	for (let i = 2000; i < 2003; i++) assert.equal(db.prepare("SELECT id FROM action_log WHERE id = ?").get(`row-${i}`), undefined);
	assert.equal(existsSync(join(shots, "row-2002.png")), false);
	assert.deepEqual(actionShot("row-1999"), png, "第 2000 条仍保留");
});

test("pruneActions：截图仅保留最新 50 张，旧记录不删", () => {
	const clock = Date.now();
	for (let i = 0; i < 53; i++) seed(`shot-${i}`, clock - i, true);
	pruneActions();
	assert.equal(count(), 53);
	assert.equal(readdirSync(shots).length, 50);
	const rows = listActions();
	assert.ok(rows.slice(0, 50).every((r) => r.shot === `${r.id}.png`));
	assert.ok(rows.slice(50).every((r) => r.shot === null));
	assert.deepEqual(actionShot("shot-49"), png);
	for (let i = 50; i < 53; i++) assert.equal(existsSync(join(shots, `shot-${i}.png`)), false);
});

test("pruneActions：清理 action-shots 孤儿 png，但保留有效截图及记录", () => {
	seed("linked", Date.now(), true);
	writeFileSync(join(shots, "orphan.png"), png);
	pruneActions();
	assert.equal(count(), 1);
	assert.deepEqual(readdirSync(shots), ["linked.png"]);
	assert.deepEqual(actionShot("linked"), png);
	assert.equal(actionShot("unknown"), null);
});
