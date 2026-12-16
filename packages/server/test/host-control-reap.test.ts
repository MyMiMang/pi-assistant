import { TEST_DATA_DIR, isTempDataDir } from "./setup.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, win32 } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { CUA_DRIVER_ENV } from "@pi-assistant/ext-computer";
import { config } from "../src/config.ts";
import { DAEMON_BINARY_NAME, DAEMON_SUBCOMMAND, findStaleDaemonPids, parsePsOutput, reapStaleDaemons, type ReapDeps } from "../src/host-control-reap.ts";

// 全文件硬护栏：即使测试漏注入依赖，也绝不扫描宿主或发送真实信号。
const execGuard = mock.method(childProcess, "execFile", () => { throw new Error("测试禁止真实进程查询"); });
const signalGuard = mock.method(process, "kill", () => { throw new Error("测试禁止真实进程信号"); });
syncBuiltinESMExports();
const hc = await import("../src/host-control.ts");
after(() => { execGuard.mock.restore(); signalGuard.mock.restore(); syncBuiltinESMExports(); });
assert.equal(config.dataDir, TEST_DATA_DIR);
assert.ok(isTempDataDir(config.dataDir));
const paths = hc.cuaPaths(), sockets = [hc.socketPath("bounded"), hc.socketPath("open")];
const currentVersion = basename(paths.dir).slice(DAEMON_BINARY_NAME.length + 1);
const oldExe = paths.exe.replace(`${DAEMON_BINARY_NAME}-${currentVersion}`, `${DAEMON_BINARY_NAME}-0.38.0`);
const spacedExe = paths.exe.replace(config.dataDir, join(config.dataDir, "with spaces"));
const otherSocket = join("/tmp/other-data-dir", "hc", "open.ipc");
const argv = (socket = sockets[1]) => hc.serveArgs("open").map((arg) => arg === sockets[1] ? socket : arg);
const line = (exe = paths.exe, args = argv()) => [exe, ...args].join(" ");
const row = (pid: number, args = line()) => ({ pid, args });
const err = (code: string) => Object.assign(new Error("synthetic error"), { code });
function fake(overrides: Partial<ReapDeps> = {}) {
	const calls: Array<[number, string]> = [], sleeps: number[] = [];
	const deps: ReapDeps = {
		listProcesses: () => [row(701)], signal: (pid, sig) => { calls.push([pid, sig]); },
		isAlive: () => false, sleep: async (ms) => { sleeps.push(ms); }, selfPid: 999,
		...overrides,
	};
	return { deps, calls, sleeps };
}
function setDryRun(t: TestContext, value: string | undefined) {
	const before = process.env.PIA_HOST_CONTROL_DRY_RUN;
	if (value === undefined) delete process.env.PIA_HOST_CONTROL_DRY_RUN; else process.env.PIA_HOST_CONTROL_DRY_RUN = value;
	t.after(() => { if (before === undefined) delete process.env.PIA_HOST_CONTROL_DRY_RUN; else process.env.PIA_HOST_CONTROL_DRY_RUN = before; });
}

test("parsePsOutput：空白、CRLF、空输出、无效 PID 与不完整行", () => {
	const stdout = ` PID ARGS\n 701 ${line()}\r\n\t702\t${line(oldExe)}\nnot-a-pid x\n703\n-2 x\n2.5 x\n9007199254740992 x\n`;
	assert.deepEqual(parsePsOutput(stdout), [row(701), row(702, line(oldExe))]);
	assert.deepEqual(parsePsOutput(" \n\t\n"), []);
});

test("findStaleDaemonPids：当前及旧版本、带空格可执行路径、引号与等号端点", () => {
	const candidates = [
		line(), line(oldExe), line(spacedExe), line(`"${spacedExe}"`),
		line(paths.exe, argv(`"${sockets[1]}"`)),
		line(paths.exe, [DAEMON_SUBCOMMAND, `--socket=${sockets[1]}`]),
		line(paths.exe, [DAEMON_SUBCOMMAND, `--socket="${sockets[1]}"`, "--extra"]),
		line(paths.exe, hc.serveArgs("bounded")),
		line(DAEMON_BINARY_NAME.toUpperCase()), line(`${DAEMON_BINARY_NAME.toUpperCase()}.EXE`),
	];
	for (const [index, args] of candidates.entries()) assert.deepEqual(findStaleDaemonPids([row(701, args)], sockets), [701], `case ${index}`);
	const spaceSocket = join(config.dataDir, "with spaces", "open.ipc");
	assert.deepEqual(findStaleDaemonPids([row(701, line(spacedExe, argv(spaceSocket)))], [spaceSocket]), [701]);
	assert.deepEqual(findStaleDaemonPids([row(701, line(spacedExe, argv(`"${spaceSocket}"`)))], [spaceSocket]), [701]);
});

test("findStaleDaemonPids：去重升序，排除 self、PID 0/1 与非整数", () => {
	assert.deepEqual(findStaleDaemonPids([row(703), row(702), row(703), row(701), row(0), row(1), row(-1), row(2.5), row(NaN), row(Infinity)], sockets, { selfPid: 702 }), [701, 703]);
	assert.deepEqual(findStaleDaemonPids([row(process.pid)], sockets), []);
});

test("findStaleDaemonPids：隔离其他目录、客户端、包装命令和端点伪装", () => {
	const client = hc.hostMcpCommand("reap-fixture");
	const separator = client.args.indexOf("--");
	assert.ok(separator >= 0);
	const cases = [
		line(paths.exe, argv(otherSocket)), line(paths.exe, argv(`${sockets[1]}.bak`)),
		line(paths.exe, argv(`"${sockets[1]}".bak`)), line(paths.exe, argv(`${sockets[1]}extra`)),
		line(`${paths.exe}.bak`), line(join(config.dataDir, `other-${DAEMON_BINARY_NAME}`)),
		[client.command, ...client.args].join(" "), client.args.slice(separator + 1).join(" "),
		`bash -lc "${line()}"`, `grep ${line()}`, `ps ${line()}`, `sh -c '${line()}'`,
		`/bin/zsh -c '${line()}'`, `/usr/bin/node -e '${line()}'`, `/usr/bin/env ${line()}`,
		line(paths.exe, [DAEMON_SUBCOMMAND, "--socket-name", sockets[1]]),
		line(paths.exe, [...argv(), "--socket", otherSocket]),
		line(paths.exe, [DAEMON_SUBCOMMAND, "--note", `"text --socket ${sockets[1]}"`]),
		line(paths.exe, argv(`"${sockets[1]}`)), line(paths.exe, [DAEMON_SUBCOMMAND]),
		line(paths.exe, [`${DAEMON_SUBCOMMAND}-other`, "--socket", sockets[1]]),
		line(paths.exe, [...argv(), "-e", "anything"]),
	];
	for (const [index, args] of cases.entries()) assert.deepEqual(findStaleDaemonPids([row(701, args)], sockets), [], `case ${index}`);
	assert.deepEqual(findStaleDaemonPids([row(701)], []), []);
});

test("findStaleDaemonPids：Windows exe 大小写、命名管道带引号/不带引号", () => {
	const exe = win32.join("C:\\Program Files", "Test", `${DAEMON_BINARY_NAME.toUpperCase()}.EXE`);
	const pipe = win32.join("\\\\.\\pipe", "pia-cua-open-12345678");
	for (const program of [exe, `"${exe}"`]) for (const endpoint of [pipe, `"${pipe}"`]) {
		for (const parts of [["--socket", endpoint], [`--socket=${endpoint}`]]) {
			const args = [program, DAEMON_SUBCOMMAND, ...parts].join(" ");
			assert.deepEqual(findStaleDaemonPids([row(701, args)], [pipe], { platform: "win32" }), [701]);
		}
	}
	assert.deepEqual(findStaleDaemonPids([row(701, [exe, DAEMON_SUBCOMMAND, "--socket", `${pipe}.bak`].join(" "))], [pipe], { platform: "win32" }), []);
});

test("findStaleDaemonPids：自定义名称/子命令精确匹配且不作为正则执行", () => {
	const program = "fixture-worker", sub = "listen+local";
	assert.deepEqual(findStaleDaemonPids([row(701, [program, sub, "--socket", sockets[1]].join(" "))], sockets, { binaryName: program, subcommand: sub }), [701]);
});

test("reapStaleDaemons：SIGTERM 即退，不等待也不升级信号", async () => {
	const f = fake();
	assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [701], failed: [] });
	assert.deepEqual(f.calls, [[701, "SIGTERM"]]); assert.deepEqual(f.sleeps, []);
});

test("reapStaleDaemons：默认 1500ms 窗口每 100ms 检查，再升 SIGKILL", async () => {
	let checks = 0;
	const f = fake({ isAlive: () => ++checks <= 16 });
	assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [701], failed: [] });
	assert.deepEqual(f.calls, [[701, "SIGTERM"], [701, "SIGKILL"]]);
	assert.deepEqual(f.sleeps, Array(16).fill(100));
});

test("reapStaleDaemons：窗口中退出不升级；尾段等待不超过 graceMs", async () => {
	let checks = 0;
	const exits = fake({ isAlive: () => ++checks < 3 });
	assert.deepEqual(await reapStaleDaemons(sockets, exits.deps), { reaped: [701], failed: [] });
	assert.deepEqual(exits.sleeps, [100, 100]); assert.deepEqual(exits.calls, [[701, "SIGTERM"]]);
	let alive = 0;
	const timeout = fake({ isAlive: () => ++alive <= 4, graceMs: 250 });
	assert.deepEqual(await reapStaleDaemons(sockets, timeout.deps), { reaped: [701], failed: [] });
	assert.deepEqual(timeout.sleeps, [100, 100, 50, 100]);
});

test("reapStaleDaemons：TERM、存活查询、KILL 的 ESRCH 均归入 reaped", async () => {
	for (const phase of ["term", "alive", "kill"]) {
		const f = fake({ graceMs: 0, signal: (_pid, sig) => { if (phase === "term" || (phase === "kill" && sig === "SIGKILL")) throw err("ESRCH"); }, isAlive: () => { if (phase === "alive") throw err("ESRCH"); return true; } });
		assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [701], failed: [] });
	}
});

test("reapStaleDaemons：EPERM/其他错误记 failed 并告警，仍继续其他 PID", async (t) => {
	const warnings = t.mock.method(console, "warn", () => {});
	for (const code of ["EPERM", "EIO"]) {
		const f = fake({ listProcesses: () => [row(702), row(701)], signal: (pid) => { if (pid === 701) throw err(code); } });
		assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [702], failed: [701] });
	}
	const aliveError = fake({ isAlive: () => { throw err("EPERM"); } });
	assert.deepEqual(await reapStaleDaemons(sockets, aliveError.deps), { reaped: [], failed: [701] });
	assert.equal(warnings.mock.callCount(), 3);
});

test("reapStaleDaemons：查询失败显式标记，空目标不调用查询", async (t) => {
	const warnings = t.mock.method(console, "warn", () => {});
	let calls = 0;
	const f = fake({ listProcesses: () => { calls++; throw err("EACCES"); } });
	assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [], failed: [], scanFailed: true });
	assert.equal(warnings.mock.callCount(), 1); assert.equal(calls, 1);
	assert.deepEqual(await reapStaleDaemons([], f.deps), { reaped: [], failed: [] }); assert.equal(calls, 1);
});

test("回收：KILL 后仍存活不报成功；二次扫描发现 PID 换主不再升级", async (t) => {
	t.mock.method(console, "warn", () => {});
	for (const changed of [true, false]) {
		let scans = 0;
		const f = fake({ graceMs: 0, isAlive: () => true, listProcesses: () => [row(701, changed && scans++ ? line(paths.exe, argv(otherSocket)) : line())] });
		assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [], failed: [701] });
		assert.equal(f.calls.length, changed ? 1 : 2);
	}
});

test("升级信号前复扫失败也显式标记，不盲发 SIGKILL", async (t) => {
	t.mock.method(console, "warn", () => {});
	let scans = 0;
	const f = fake({ graceMs: 0, isAlive: () => true, listProcesses: () => {
		if (scans++) throw err("EPERM");
		return [row(701, line())];
	} });
	assert.deepEqual(await reapStaleDaemons(sockets, f.deps), { reaped: [], failed: [701], scanFailed: true });
	assert.deepEqual(f.calls, [[701, "SIGTERM"]]);
});

test("reapStaleDaemons：DRY_RUN 跳过默认系统 IO，自定义依赖仍可测", async (t) => {
	setDryRun(t, "1");
	const before = [execGuard.mock.callCount(), signalGuard.mock.callCount()];
	assert.deepEqual(await reapStaleDaemons(sockets), { reaped: [], failed: [] });
	assert.deepEqual([execGuard.mock.callCount(), signalGuard.mock.callCount()], before);
	assert.deepEqual(await reapStaleDaemons(sockets, fake().deps), { reaped: [701], failed: [] });
});

test("stopDaemon：未安装当前版本仍查询并回收旧进程，系统 IO 全部替身", async (t) => {
	assert.equal(hc.cuaInstalled(), false);
	const seen: Array<[number, string | number | undefined]> = [];
	const listing = [row(701, line(oldExe)), row(702, line(paths.exe, argv(otherSocket)))];
	const query = t.mock.method(childProcess, "execFile", ((...args: unknown[]) => {
		const [file, flags, opts, callback] = args;
		assert.equal(file, process.platform === "win32" ? "powershell.exe" : "ps");
		assert.equal((opts as { timeout: number }).timeout, 1200);
		assert.equal((opts as { maxBuffer: number }).maxBuffer, 4 * 1024 * 1024);
		if (process.platform !== "win32") assert.deepEqual(flags, ["-axo", "pid=,args="]);
		const stdout = process.platform === "win32" ? JSON.stringify(listing.map(({ pid, args: command }) => ({ ProcessId: pid, CommandLine: command }))) : listing.map(({ pid, args: command }) => `${pid} ${command}`).join("\n");
		(callback as (error: null, stdout: string, stderr: string) => void)(null, stdout, "");
		return {} as childProcess.ChildProcess;
	}) as typeof childProcess.execFile);
	t.mock.method(process, "kill", (pid: number, sig?: string | number) => { seen.push([pid, sig]); if (sig === 0) throw err("ESRCH"); return true; });
	setDryRun(t, undefined);
	await hc.stopDaemon(true);
	assert.equal(query.mock.callCount(), 1);
	assert.deepEqual(seen, [[701, "SIGTERM"], [701, 0]]);
});

test("Windows 默认采集器：只读查询及单对象 JSON 解析，系统 IO 全部替身", async (t) => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	t.after(() => Object.defineProperty(process, "platform", platform));
	setDryRun(t, undefined);
	const pipe = win32.join("\\\\.\\pipe", "pia-cua-open-12345678");
	const command = [win32.join("C:\\Program Files", `${DAEMON_BINARY_NAME}.exe`), DAEMON_SUBCOMMAND, "--socket", pipe].join(" ");
	t.mock.method(childProcess, "execFile", ((...args: unknown[]) => {
		const [file, flags, , callback] = args;
		assert.equal(file, "powershell.exe");
		assert.deepEqual((flags as string[]).slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
		assert.match((flags as string[])[3], /^Get-CimInstance Win32_Process/);
		(callback as (error: null, stdout: string, stderr: string) => void)(null, JSON.stringify({ ProcessId: 701, CommandLine: command }), "");
		return {} as childProcess.ChildProcess;
	}) as typeof childProcess.execFile);
	const signals: Array<[number, string | number | undefined]> = [];
	t.mock.method(process, "kill", (pid: number, sig?: string | number) => { signals.push([pid, sig]); if (sig === 0) throw err("ESRCH"); return true; });
	assert.deepEqual(await reapStaleDaemons([pipe]), { reaped: [701], failed: [] });
	assert.deepEqual(signals, [[701, "SIGTERM"], [701, 0]]);
});

test("macOpenDaemonArgs：只透传 HOME 和全部四个固定安全开关", () => {
	assert.equal(Object.keys(CUA_DRIVER_ENV).length, 4);
	const appPath = paths.app ?? paths.dir;
	const penv = { HOME: join(config.dataDir, "fixture home"), ...CUA_DRIVER_ENV, SOME_SECRET: "synthetic-private-value", UNRELATED: "not-in-argv" };
	const snapshot = { ...penv };
	for (const kind of ["bounded", "open"] as const) {
		const args = hc.macOpenDaemonArgs(appPath, penv, kind);
		const envArgs = Object.entries({ HOME: penv.HOME, ...CUA_DRIVER_ENV }).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
		assert.deepEqual(args, ["-n", "-g", "-a", appPath, ...envArgs, "--args", ...hc.serveArgs(kind)]);
		assert.equal(args.includes(`SOME_SECRET=${penv.SOME_SECRET}`), false);
		assert.equal(args.includes(penv.UNRELATED), false);
	}
	assert.deepEqual(penv, snapshot);
	const fixed = Object.entries(CUA_DRIVER_ENV).flatMap(([k, v]) => ["--env", k + "=" + v]);
	assert.deepEqual(hc.macOpenDaemonArgs(appPath, {}, "open"), ["-n", "-g", "-a", appPath, ...fixed, "--args", ...hc.serveArgs("open")]);
	assert.deepEqual(hc.macGrantArgs(appPath, { ...penv, CUA_DRIVER_DISABLE_RUN_SCRIPT: "0" }),
		["-n", "-a", appPath, "--env", "HOME=" + penv.HOME, ...fixed, "--args", "permissions", "grant"]);
	assert.deepEqual(hc.macOpenDaemonArgs(appPath, { HOME: "", ...Object.fromEntries(Object.keys(CUA_DRIVER_ENV).map((key) => [key, ""])) }, "open"), hc.macOpenDaemonArgs(appPath, {}, "open"));
});
