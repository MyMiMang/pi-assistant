import { TEST_DATA_DIR } from "./setup.ts";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import { Hono } from "hono";
import type { Env } from "../src/routes/common.ts";
import { db } from "../src/db.ts";
import { HOST_MCP_PREFIX, MCP_PREFIX } from "@pi-assistant/ext-computer";
import { browserPathsDenied } from "../src/guard.ts";
import { validateMcp } from "../src/mcp.ts";
import { requests } from "../src/requests.ts";
import { DAEMON_BINARY_NAME } from "../src/host-control-reap.ts";
import * as hc from "../src/host-control.ts";
import { DaemonQueue, instancePermissions, readyPid, unknownPermissions, verifyDriverVersion, waitForDaemon, type DriverQuery } from "../src/host-control-daemon.ts";

process.env.PIA_HOST_CONTROL_DRY_RUN = "1";

test("暂停布尔校验、审批同步撤销且不串电脑、重开保持暂停，显式恢复才启动", async () => {
	const { mountHostControlRoutes } = await import("../src/routes/host-control.ts");
	const app = new Hono<Env>();
	app.use("*", async (c, next) => { c.set("caller", { local: true } as never); await next(); });
	mountHostControlRoutes(app);
	const post = (body: string) => app.request("/api/host-control/pause", { method: "POST", body, headers: { "content-type": "application/json" } });
	const agent = "cua-test";
	db.prepare("INSERT INTO agents(id, name, avatar, color, created_at) VALUES(?,?,?,?,?)").run(agent, agent, "T", "#000", Date.now());
	hc.setHostEnv({ workspaceOf: () => TEST_DATA_DIR, agentIds: () => [agent] });
	hc.saveHostSettings({ enabled: true, agents: [agent], defaultTier: "trusted", paused: false });
	hc.saveHostSettings({ approvedHash: hc.manifestHash(hc.hostPlan()) });
	await hc.startDaemon();
	assert.ok(hc.authorizedHostConnection(agent, "open"));
	assert.ok(!hc.authorizedHostConnection(agent, "bounded"));
	const proxy = hc.hostMcpCommand(agent);
	assert.ok(proxy.args.includes("--set=CUA_DRIVER_EMBEDDED=1"));
	assert.equal(proxy.env.CUA_DRIVER_EMBEDDED, "1");
	assert.equal(hc.driverEnv().CUA_DRIVER_EMBEDDED, undefined);
	assert.ok(!hc.serveArgs("open").includes("--embedded"));
	const initial = hc.hostAuthEpoch();
	for (const body of ["", "null", "{}", "[]", ...[null, 0, 1, "false", [], {}].map((paused) => JSON.stringify({ paused }))]) {
		assert.equal((await post(body)).status, 400, body);
	}
	assert.equal(hc.hostAuthEpoch(), initial);
	const ask = (prefix: string) => requests.approval(agent, null, prefix + "click", {}, "测试", "medium");
	const active = (prefix: string) => db.prepare("SELECT id FROM requests WHERE tool_name = ? AND status='pending'").get(prefix + "click") as { id: string } | undefined;
	const pending = ask(HOST_MCP_PREFIX), sandbox = ask(MCP_PREFIX);
	const old = active(HOST_MCP_PREFIX)!.id;
	assert.equal((await post('{"paused":true}')).status, 200);
	assert.equal((await pending).approved, false);
	assert.equal(active(HOST_MCP_PREFIX), undefined);
	assert.equal(requests.resolve(old, { approved: true }, "test").ok, false);
	assert.ok(hc.hostAuthEpoch() > initial);
	assert.equal(hc.hostPaused(), true);
	assert.equal(hc.authorizedHostConnection(agent, "open"), false);
	requests.resolve(active(MCP_PREFIX)!.id, { approved: true }, "test");
	assert.equal((await sandbox).approved, true);
	await hc.startDaemon();
	assert.equal(hc.hostStatus().daemon.state, "paused");
	// 子进程也必须预加载隔离 setup；随后仅把它切回父进程的临时库。
	const code = [
		'process.env.PIA_DATA_DIR=process.env.TEST_FIXTURE;',
		'const hc=await import("./src/host-control.ts");',
		'console.log("persisted",hc.hostPaused());',
	].join("\n");
	const out = execFileSync(process.execPath, ["--import", "tsx", "--import", "./test/setup.ts", "--input-type=module", "-e", code], {
		cwd: join(import.meta.dirname, ".."), env: { ...process.env, TEST_FIXTURE: TEST_DATA_DIR }, timeout: 20_000, encoding: "utf8",
	});
	assert.match(out, /persisted true/);
	assert.equal((await post('{"paused":false}')).status, 200);
	assert.equal(hc.hostPaused(), false);
	assert.equal(hc.hostStatus().daemon.state, "running");
	for (const patch of [{ tiers: { [agent]: "observe" as const } }, { agents: [] }, { enabled: false }]) {
		const before = hc.hostAuthEpoch(), p = ask(HOST_MCP_PREFIX);
		hc.saveHostSettings(patch);
		assert.equal((await p).approved, false);
		assert.ok(hc.hostAuthEpoch() > before);
	}
	await hc.stopDaemon();
});

test("启停、再启动、暂停共用串行队列；旧启动的迟到结果不能覆盖暂停或停止", async () => {
	const changes: string[] = [], calls: string[] = [];
	const started = new AbortController(), gate = new AbortController();
	const entered = once(started.signal, "abort"), release = once(gate.signal, "abort");
	let paused = false, live = 0;
	const q = new DaemonQueue({
		paused: () => paused, state: (s) => changes.push(s),
		stop: async () => { assert.equal(live, 0); calls.push("stop"); return { failed: [] }; },
		launch: async (plan, signal) => {
			live++; calls.push(plan); started.abort(); await release; live--;
			if (plan === "first") assert.ok(signal.aborted);
			return "ok";
		},
		revoke: async () => { assert.equal(live, 0); calls.push("revoke"); },
	});
	const first = q.start("first"); await entered;
	const stop = q.stop(), stale = q.start("second");
	paused = true;
	const pause = q.pause();
	assert.equal(changes.at(-1), "paused");
	gate.abort();
	await Promise.all([first, stop, stale, pause]);
	assert.deepEqual(calls, ["stop", "first", "stop", "revoke"]);
	assert.ok(!changes.includes("running"));
	paused = false;
	await q.start("third");
	assert.equal(changes.at(-1), "running");
	await q.stop();
	assert.equal(changes.at(-1), "off");
});

test("启动的回收尚未完成就收到停止：共用同一次回收，不排两轮退出超时", async () => {
	const entered = new AbortController(), released = new AbortController();
	const start = once(entered.signal, "abort");
	let stops = 0;
	const q = new DaemonQueue({
		stop: async () => {
			stops++; entered.abort();
			if (!released.signal.aborted) await once(released.signal, "abort");
			return { failed: [] };
		},
		state() {}, paused: () => false, revoke: async () => {}, launch: async () => assert.fail("已停止不应启动"),
	});
	const first = q.start("one");
	await start;
	const halt = q.stop(true);
	released.abort();
	await Promise.all([first, halt]);
	assert.equal(stops, 1);
});

test("不能确认残留已回收时拒绝启动第二实例；队列不被失败污染", async () => {
	let launched = 0, attempt = 0;
	const q = new DaemonQueue({
		stop: async () => [{ failed: [123] }, { failed: [], scanFailed: true }, { failed: [] }][attempt++],
		state() {}, paused: () => false, revoke: async () => {}, launch: async () => { launched++; return "ok"; },
	});
	await assert.rejects(q.start("a"), /阻止重复启动/);
	await assert.rejects(q.start("b"), /阻止重复启动/);
	assert.equal(launched, 0);
	await q.start("c");
	assert.equal(launched, 1);
});

const socket = "/fixture/Pi Test/cua-open.sock";
const status = ["Cua Driver daemon is running", "  socket: " + socket, "  pid: 701", "  tool calls: open", "  permission mode: unrestricted (cli)"].join("\n");

test("固定二进制版本、端点、运行状态、PID、模式、清单同时核验；就绪等待按实际剩余时间", async () => {
	await verifyDriverVersion(async () => DAEMON_BINARY_NAME + " 0.76.3\n", "0.76.3");
	await assert.rejects(verifyDriverVersion(async () => DAEMON_BINARY_NAME + " 0.70.7", "0.76.3"), /版本/);
	assert.equal(readyPid(status, socket, "open"), 701);
	for (const bad of ["", "ok", status.replace("running", "not running"), status.replace("calls: open", "calls: waiting"),
		status.replace("701", "unknown"), status.replace("unrestricted", "bounded"), status.replace(socket, socket + ".bak"), status + "\n  pid: 700"])
		assert.equal(readyPid(bad, socket, "open"), null);
	const bounded = status.replace("unrestricted", "bounded");
	assert.equal(readyPid(bounded, socket, "bounded"), null);
	assert.equal(readyPid(bounded + "\n  capability manifest: configured=true, approved_at_startup=true, valid=true", socket, "bounded"), 701);
	const ctrl = new AbortController();
	let calls = 0;
	await assert.rejects(waitForDaemon(async (args, timeout) => {
		calls++; assert.deepEqual(args, ["status", "--socket", socket]);
		assert.ok(timeout <= 55); return "ok";
	}, "open", socket, ctrl.signal, Date.now() + 55), /15 秒/);
	assert.ok(calls >= 1 && calls <= 2);
	const hung: DriverQuery = () => new Promise(() => {});
	await assert.rejects(waitForDaemon(hung, "open", socket, ctrl.signal, Date.now() + 30), /15 秒/);
	ctrl.abort();
	await assert.rejects(waitForDaemon(async () => status, "open", socket, ctrl.signal), /aborted/i);
});

test("macOS 权限仅认目标实例的只读探针；其他端点、未知来源、重启换 PID 时返回未知", async () => {
	const record = { accessibility: true, screen_recording: false, source: { attribution: "driver-daemon" } };
	const calls: string[][] = [];
	const probe: DriverQuery = async (args) => {
		calls.push(args);
		return args.includes("status") ? status : JSON.stringify({ structuredContent: record });
	};
	assert.deepEqual(await instancePermissions(probe, "open", socket, 701), { accessibility: "granted", screenRecording: "denied", instance: "open" });
	assert.equal(calls.length, 3);
	for (const args of calls) assert.ok(args.includes(socket) && !args.includes("permissions"));
	assert.deepEqual(calls[1].slice(0, 4), ["--socket", socket, "call", "check_permissions"]);
	assert.deepEqual(JSON.parse(calls[1][4]), { prompt: false, probe_direct_capture: false });
	assert.deepEqual(await instancePermissions(probe, "open", socket + ".bak", 701), unknownPermissions());
	record.source.attribution = "unknown";
	assert.deepEqual(await instancePermissions(probe, "open", socket, 701), unknownPermissions());
	record.source.attribution = "driver-daemon";
	let n = 0;
	assert.deepEqual(await instancePermissions(async (args) => ++n === 3 ? status.replace("701", "702") : probe(args, 20), "open", socket, 701), unknownPermissions());
});

test("第三方 MCP 不能占用内建电脑前缀或直接调用驱动；浏览器不能借目录链接越出工作区", () => {
	for (const name of ["hostpc", "computer", "hostpc__foo", "computer--nested"]) {
		assert.throws(() => validateMcp(name, { type: "stdio", command: "fixture" }), /电脑/);
	}
	assert.throws(() => validateMcp("my-driver", { type: "stdio", command: DAEMON_BINARY_NAME, args: ["mcp"] }), /电脑/);
	const ws = join(TEST_DATA_DIR, "browser-ws");
	mkdirSync(ws); symlinkSync(TEST_DATA_DIR, join(ws, "outside"), "junction");
	assert.equal(browserPathsDenied([join(ws, "ok")], ws, false), false);
	assert.equal(browserPathsDenied([join(ws, "outside", "out")], ws, false), true);
});
