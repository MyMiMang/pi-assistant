import { TEST_DATA_DIR } from "./setup.ts";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { computerExtension, HOST_MCP_PREFIX, MCP_PREFIX, HIDDEN_TOOLS, INPUT_TOOLS, structuredNote, type ComputerHost } from "@pi-assistant/ext-computer";
import { ALLOWED_TOOLS } from "../src/host-control.ts";
import { screenTransaction } from "../src/desktop/computers.ts";
import { observationIndex } from "../../ext-computer/src/sensitive.ts";
import { READ_ONLY } from "../../ext-computer/src/batch-steps.ts";

type Policy = "all" | "observe" | "sensitive" | "none";
type Hook = (event: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
function setup(target: ComputerHost["target"] = "host", policy: Policy = "all") {
	const state = { paused: false, epoch: 1, authorized: true, policy };
	const hooks: Record<string, Hook> = {};
	const asks: Parameters<ComputerHost["request"]>[0][] = [];
	const log: Parameters<NonNullable<ComputerHost["log"]>>[0][] = [];
	const configs: { timeout: number; toolExposure: Record<string, string> }[] = [];
	const host: ComputerHost = {
		target, mcp: { command: "fixture", args: [] }, workspace: "/workspace",
		isPaused: () => state.paused, isAuthorized: () => state.authorized, authEpoch: () => state.epoch,
		approvals: () => state.policy, log: (e) => log.push(e),
		request: async (r) => { asks.push(r); return { approved: true, scope: "task" }; },
	};
	computerExtension(host)({
		registerMcpServer: (_: unknown, c: never) => configs.push(c), registerTool: () => {},
		on: (k: string, fn: Hook) => { hooks[k] = fn; },
	} as never);
	const prefix = target === "host" ? HOST_MCP_PREFIX : MCP_PREFIX;
	let seq = 0;
	function call(tool: string, input: Record<string, unknown> = {}, ns = prefix) {
		return hooks.tool_call({ toolCallId: "call-" + ++seq, toolName: ns + tool, input });
	}
	async function see(sc: unknown, text = "", tool = "get_window_state") {
		await call(tool);
		await hooks.tool_result({ toolName: prefix + tool, toolCallId: "call-" + seq, isError: false,
			content: [{ type: "text", text }], structuredContent: { structuredContent: sc } });
	}
	return { state, hooks, asks, host, log, config: configs[0], call, see };
}

test("两个扩展只拦自己的工具；超时按 SDK 的秒单位配置", async () => {
	const a = setup(), b = setup("sandbox");
	assert.equal(a.config.timeout, 60);
	assert.equal(b.config.timeout, 60);
	a.state.paused = b.state.paused = true;
	assert.equal(await b.call("click", {}, HOST_MCP_PREFIX), undefined);
	assert.equal(await a.call("click", {}, MCP_PREFIX), undefined);
	for (const name of ["computer_screenshot", "request_handoff", "computer_screen"]) {
		assert.equal(await a.call(name, {}, ""), undefined);
		assert.equal((await b.call(name, {}, ""))?.block, true);
	}
	assert.equal((await a.call("list_windows"))?.block, true);
	assert.equal((await b.call("click"))?.block, true);
	assert.equal(a.log.length, 1);
	assert.equal(b.log.length, 4);
});

test("普通/受保护审批及分屏等待途中，暂停、撤权、降档、代次改变一律拦截并落操作记录", async () => {
	for (const phase of ["approval", "protected", "before"]) {
		for (const change of ["pause", "close", "downgrade", "revoke-resume", "next-turn"]) {
			const h = setup();
			const gate = new AbortController(), waiting = new AbortController();
			const entered = once(waiting.signal, "abort");
			const wait = () => { waiting.abort(); return once(gate.signal, "abort"); };
			if (phase === "before") h.host.before = async () => { await wait(); return null; };
			else h.host.request = async () => { await wait(); return { approved: true, scope: "task" }; };
			const result = h.call("click", { label: phase === "protected" ? "抹掉" : "设置" });
			await entered;
			if (change === "pause") h.state.paused = true;
			if (change === "close") h.state.authorized = false;
			if (change === "downgrade") h.state.policy = "observe";
			if (change === "revoke-resume") h.state.epoch++;
			if (change === "next-turn") await h.hooks.agent_start({});
			gate.abort();
			assert.equal((await result)?.block, true, phase + " " + change);
			assert.deepEqual(h.log.map((e) => e.phase), ["blocked"]);
			assert.equal(h.asks.length, 0);
		}
	}
});

test("本任务免审绑定当前档位、任务和授权代次；批量永不以工具名免审", async () => {
	const h = setup();
	await h.call("click"); await h.call("click");
	assert.equal(h.asks.length, 1);
	h.state.epoch++; await h.call("click");
	h.state.policy = "observe"; assert.equal((await h.call("click"))?.block, true);
	h.state.policy = "all"; await h.call("click");
	await h.hooks.agent_start({}); await h.call("click");
	assert.equal(h.asks.length, 4);
	for (const label of ["下一页", "付款", "删除"]) await h.call("run_steps", { steps: [{ click: { label } }] });
	assert.deepEqual(h.asks.slice(4).map((a) => a.allowTask), [false, false, false]);
});

test("仅结构化元素也能识别发送、付款和硬保护；不同窗口或缺少标签默认询问", async () => {
	const h = setup("host", "sensitive");
	await h.see({ pid: 22, window_id: "101", snapshot_id: "s1", elements: [
		{ index: 1, role: "AXButton", label: "发送" }, { index: 10, role: "AXButton", name: "下一页" },
		{ element_token: "s1:2", role: "button", title: "抹掉" }, { element_token: "s1:3", role: "button" },
	] });
	await h.call("click", { element_token: "s1:10", target: { pid: 22, window_id: "101" } });
	assert.equal(h.asks.length, 0);
	await h.call("click", { element_token: "s1:1", label: "表情" });
	await h.call("double_click", { element_token: "s1:10", target: { pid: 22, window_id: "102" } });
	await h.call("right_click", { element_token: "s1:3" });
	await h.call("click", { element_token: "s1:2" });
	assert.equal(h.asks.length, 4);
	assert.match(h.asks[3].summary, /受保护的操作.*抹掉/);
	await h.see({ tab_id: "a", refs: [{ ref: "p5:1", name: "付款" }, { ref: "p5:2", name: "展开" }] }, "", "get_browser_state");
	await h.call("browser_click", { ref: "p5:1" });
	await h.call("browser_click", { ref: "p5:2" });
	await h.call("browser_pointer", { ref: "p5:3" });
	assert.equal(h.asks.length, 6);
	await h.see({}, '[e8] AXButton "表情"\n[e9] AXButton "删除"');
	await h.call("click", { element_token: "e8" });
	await h.call("click", { element_token: "e9" });
	assert.equal(h.asks.length, 7);
	const idx = observationIndex("a".repeat(60_000), { elements: Array.from({ length: 5000 }, (_, i) => ({ index: i, name: "A".repeat(60) })) });
	assert.ok(idx.length <= 50_000);
});

test("副屏切换异常明确阻断；同机串行、异机互不等待，错误后锁能释放", async () => {
	const h = setup("sandbox", "none");
	h.host.before = async () => { throw new Error("副屏指派失败"); };
	const blocked = await h.call("click");
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /停手.*副屏指派失败/);
	assert.match(h.log[0].detail ?? "", /副屏指派失败/);
	const seq: string[] = [], gate = new AbortController();
	const a = screenTransaction("shared", async () => { seq.push("a"); await once(gate.signal, "abort"); throw new Error("assign failed"); });
	const b = screenTransaction("shared", async () => seq.push("b"));
	await screenTransaction("other", async () => seq.push("other"));
	assert.deepEqual(seq, ["a", "other"]);
	gate.abort();
	await assert.rejects(a, /assign failed/); await b;
	assert.deepEqual(seq, ["a", "other", "b"]);
});

test("真实分配入口接入假引擎：两助理不抢端口，assign 失败前后都不发布映射", async (t) => {
	const d = await import("../src/desktop.ts");
	const { desktopSettings, updateDesktopSettings } = await import("../src/desktop/settings.ts");
	const { backend } = await import("../src/desktop/backend.ts");
	const prev = desktopSettings();
	updateDesktopSettings({ enabled: true, backend: "docker" });
	const stub = join(TEST_DATA_DIR, "fake-engine.cjs");
	writeFileSync(stub, [
		'const args = process.argv.slice(2);',
		'if (args[0] === "inspect") console.log("true {}");',
		'else if (args[0] === "image") process.exit(0);',
		'else if (args[2] !== "pia-screen") process.exit(5);',
		'else if (args[3] === "add") console.log(Number(args[5])-5810);',
		'else if (args[3] === "assign" && args[4] === "bad") process.exit(7);',
	].join("\n"));
	const engine = backend();
	assert.equal(engine.id, "docker");
	t.mock.method(engine, "detect", async () => ({ ok: true }));
	t.mock.method(engine, "cli", () => [process.execPath, stub]);
	d.resetAvailability();
	t.after(() => { updateDesktopSettings(prev); d.resetAvailability(); });
	const [a, b] = await Promise.all([d.ensureOwnScreen("a"), d.ensureOwnScreen("b")]);
	assert.deepEqual([a.port, b.port], [5910, 5911]);
	assert.equal(d.screenOf("a"), a.key);
	assert.equal(d.screenOf("b"), b.key);
	assert.equal((await d.ensureOwnScreen("a")).port, 5910);
	const version = d.desktopPause.computerEpoch("a");
	await d.releaseScreen("a");
	assert.ok(d.desktopPause.computerEpoch("a") > version);
	await assert.rejects(d.viewToken("a", a.key), /屏幕已失效/);
	await d.releaseScreen("b");
	const bad = d.ensureOwnScreen("bad");
	assert.equal(d.screenOf("bad"), "main");
	await assert.rejects(bad);
	assert.equal(d.screenOf("bad"), "main");
});

test("0.76.3 未审核能力、输入锁、脚本、会话和显示控制：直接及批量调用均拦", async () => {
	const h = setup("host", "none");
	for (const tool of ["lock_input", "unlock_input", "run_script", "agent_display", "escalate_session", "check_for_update", "parse_visual_regions"]) {
		assert.ok(HIDDEN_TOOLS.includes(tool));
		assert.equal(h.config.toolExposure[tool], "hidden");
		assert.ok(!INPUT_TOOLS.includes(tool) && !ALLOWED_TOOLS.includes(tool) && !READ_ONLY.test(tool));
		assert.equal((await h.call(tool))?.block, true);
		assert.equal((await h.call("run_steps", { steps: [{ tool, args: {} }] }))?.block, true);
	}
	assert.equal((await h.call("get_unreviewed_feature"))?.block, true);
	assert.equal((await h.call("check_permissions", { prompt: true }))?.block, true);
	assert.equal((await h.call("click", { locked_input: true }))?.block, true);
	assert.equal((await h.call("run_steps", { steps: [{ click: { target: { locked_input: true } } }] }))?.block, true);
	assert.equal(h.asks.length, 0);
});

test("超长快照优先保留精确窗口、屏幕、原始尺寸、缩放与裁剪依据", () => {
	const geometry = { pid: 42, window_id: "9007199254740993", display_id: 8, scale: 2, scale_factor: 2, dpr: 2,
		bounds: { x: -1440 }, frame: { y: 144 }, crop: { x: 50 }, clip: { y: 123 }, screenshot_size: [1500, 1200],
		image_size: { width: 1500 }, pixel_to_css_scale_x: 0.5, pixel_to_css_scale_y: 0.5 };
	const note = structuredNote({ refs: Array(300).fill("x".repeat(1000)), ...geometry }, "", 850)!;
	assert.ok(note.length <= 850);
	for (const [key, v] of Object.entries(geometry)) assert.ok(note.includes(JSON.stringify(key) + ":" + JSON.stringify(v)), key);
});
