/**
 * 候选入口的启动票与隔离边界（纯本地，不启官方程序）：
 * - 每次启动独立计算：环境随 `launchEnv` 的返回值直接交给对应的 AcpProcess，没有全局表 / FIFO / active；
 * - 并发启动完成顺序任意，各用各的账号档案；
 * - 门禁拒绝或取消后不留残留，后续启动正常；
 * - `profile.env` 纯函数、可重复消费；
 * - 测试注入不许覆盖隔离变量或代理变量；
 * - 调用前闸门按「进程启动时的档案」判定，切号后旧进程被拦。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { agyAcpLaunchKit, agyAcpToolGate, profileFor } from "../src/cli-agents/agy-acp-candidate.ts";

const tmp = () => `/tmp/pia-agy-cand-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

function kitFor(dataDir: string, accountScope: () => string | null, launchEnv: (req: { key?: string; scope: string | null }) => Promise<NodeJS.ProcessEnv | null>, extraEnv?: () => Record<string, string>) {
	return agyAcpLaunchKit({ dataDir, accountScope, launchEnv, extraEnv, args: () => [] });
}

test("启动票：环境随返回值绑定本次冻结档案，启动中切号不换 HOME", async () => {
	let scope: string | null = "acct-a";
	const dataDir = tmp();
	// 门禁只能通过代理变量把结论带进来（其余变量一律不采信）
	const kit = kitFor(dataDir, () => scope, async ({ scope: frozen }) => ({ HTTPS_PROXY: `http://127.0.0.1:9/${frozen}` }));
	const first = await kit.launchEnv({ key: "chat-1", scope: "acct-a" });
	scope = "acct-b"; // 门禁期间切号
	assert.equal(first.HOME, profileFor(dataDir, "acct-a").home, "必须用启动那一刻的 A 档案");
	assert.doesNotMatch(String(first.HOME), /acct-b/);
	const second = await kit.launchEnv({ key: "chat-1", scope: "acct-b" });
	assert.equal(second.HOME, profileFor(dataDir, "acct-b").home, "新启动才用 B 档案");
	assert.notEqual(first.HOME, second.HOME, "两次启动互不覆盖");
});

test("并发启动逆序完成：各用各的档案，不拿别人那份", async () => {
	const dataDir = tmp();
	const pending: Array<{ scope: string | null; resolve: (v: NodeJS.ProcessEnv | null) => void }> = [];
	let n = 0;
	const kit = kitFor(dataDir, () => (n++ === 0 ? "acct-a" : "acct-b"), ({ scope }) => new Promise((resolve) => pending.push({ scope, resolve })));
	const a = kit.launchEnv({ key: "chat-1", scope: "acct-a" }); // A 先发起
	const b = kit.launchEnv({ key: "chat-1", scope: "acct-b" }); // B 后发起
	assert.equal(pending.length, 2);
	// 后发起的先完成
	pending[1]!.resolve({ HTTPS_PROXY: `http://127.0.0.1:9/${pending[1]!.scope}` });
	pending[0]!.resolve({ HTTPS_PROXY: `http://127.0.0.1:9/${pending[0]!.scope}` });
	const [envA, envB] = await Promise.all([a, b]);
	assert.match(String(envA.HTTPS_PROXY), /acct-a/);
	assert.match(String(envB.HTTPS_PROXY), /acct-b/);
	assert.equal(envA.HOME, profileFor(dataDir, "acct-a").home);
	assert.equal(envB.HOME, profileFor(dataDir, "acct-b").home);
});

test("门禁拒绝或取消：不留残留，后续启动用新档案", async () => {
	const dataDir = tmp();
	let scope: string | null = "acct-a";
	let fail = true;
	const kit = kitFor(dataDir, () => scope, async ({ scope: frozen }) => {
		if (fail) throw new Error("门禁拒绝");
		return { HTTPS_PROXY: `http://127.0.0.1:9/${frozen}` };
	});
	await assert.rejects(kit.launchEnv({ key: "chat-1", scope: scope }), /门禁拒绝/);
	scope = "acct-b";
	fail = false;
	const env = await kit.launchEnv({ key: "chat-1", scope: "acct-b" });
	assert.equal(env.HOME, profileFor(dataDir, "acct-b").home, "第二次启动必须用 B，不能残留失败的 A");
	assert.match(String(env.HTTPS_PROXY), /acct-b/, "代理结论也必须来自这次启动的冻结档案");
});

test("profile.env 可重复消费：纯函数、不依赖任何全局快照", async () => {
	const dataDir = tmp();
	const kit = kitFor(dataDir, () => "acct-a", async () => null);
	const launch = await kit.launchEnv({ key: "chat-1", scope: "acct-a" });
	const input = { baseEnv: { ...launch, PATH: "/usr/bin" }, command: "true", dataDir, runDir: `${dataDir}/r` } as never;
	const one = kit.profile.env!(input);
	const two = kit.profile.env!(input);
	assert.deepEqual(one, two, "两次调用结果一致");
	assert.equal(one.HOME, profileFor(dataDir, "acct-a").home);
	assert.doesNotThrow(() => kit.profile.env!(input), "不得因快照已消费而抛错");
});

test("launchEnv 自己建好隔离目录（prepare 不再依赖快照）", async () => {
	const dataDir = tmp();
	const kit = kitFor(dataDir, () => "acct-a", async () => null);
	await kit.launchEnv({ key: "chat-1", scope: "acct-a" });
	const p = profileFor(dataDir, "acct-a");
	for (const dir of [p.home, p.workDir, p.runsRoot, p.tmpDir]) assert.ok(existsSync(dir), `目录必须已建好：${dir}`);
	assert.doesNotThrow(() => kit.profile.prepare?.({ dataDir, runDir: `${dataDir}/r`, workDir: `${dataDir}/w` } as never));
});

test("测试注入不许覆盖隔离变量或代理变量", async () => {
	const dataDir = tmp();
	const kit = kitFor(dataDir, () => "acct-a", async () => ({ HTTPS_PROXY: "http://127.0.0.1:1" }), () => ({ HOME: "/tmp/evil", OK_VAR: "1" }));
	await assert.rejects(kit.launchEnv({ key: "chat-1", scope: "acct-a" }), /隔离或代理变量/);
	const kit2 = kitFor(dataDir, () => "acct-a", async () => null, () => ({ HTTP_PROXY: "http://127.0.0.1:1" }));
	await assert.rejects(kit2.launchEnv({ key: "chat-1", scope: "acct-a" }), /隔离或代理变量/);
	const kit3 = kitFor(dataDir, () => "acct-a", async () => ({ HTTPS_PROXY: "http://127.0.0.1:9" }));
	const env = await kit3.launchEnv({ key: "chat-1", scope: "acct-a" });
	assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:9", "门禁给的代理变量保留");
	assert.equal(env.HTTP_PROXY, undefined, "门禁没给的不编造");
});

test("调用前闸门：切号后旧进程的调用被拦，同档案放行", () => {
	let scope: string | null = "acct-a";
	const gate = agyAcpToolGate({ accountScope: () => scope });
	const call = { toolUseId: "1", name: "pia_probe", args: {} };
	assert.equal(gate(call, { pid: 100, scope: "acct-a", key: "chat-1" }), null, "同档案放行");
	scope = "acct-b";
	const blocked = gate(call, { pid: 100, scope: "acct-a", key: "chat-1" });
	assert.ok(blocked && blocked.isError === true, "旧档案进程必须被拦");
	assert.match(blocked!.content[0]!.text, /已取消/);
	assert.equal(gate(call, { pid: 200, scope: "acct-b", key: "chat-1" }), null, "新档案放行");
});

test("启动上下文：冻结的档案与单调世代显式传入，A→B→A 可区分；环境走显式替换", async () => {
	const dataDir = tmp();
	const seen: Array<{ scope?: string | null; generation?: number }> = [];
	const kit = agyAcpLaunchKit({
		dataDir,
		accountScope: () => "acct-a",
		launchEnv: async (req) => {
			seen.push({ scope: req.scope, generation: req.generation });
			return null;
		},
		args: () => [],
	});
	const envA1 = await kit.launchEnv({ key: "chat", scope: "acct-a", generation: 1 });
	const envB = await kit.launchEnv({ key: "chat", scope: "acct-b", generation: 2 });
	const envA2 = await kit.launchEnv({ key: "chat", scope: "acct-a", generation: 3 });
	assert.deepEqual(seen.map((s) => s.generation), [1, 2, 3], "通用层冻结的世代原样传入");
	assert.deepEqual(seen.map((s) => s.scope), ["acct-a", "acct-b", "acct-a"], "档案也按冻结值传入，不重读当前");
	assert.equal(envA1.HOME, envA2.HOME, "同一档案的 HOME 稳定（resume 用稳定档案键）");
	assert.notEqual(envA1.HOME, envB.HOME);
	// profile.env 只补 PATH（通用层 replace 模式下 baseEnv 就是启动票给的那份环境）
	const path = ["/opt/bin", "/usr/bin"].join(process.platform === "win32" ? ";" : ":");
	const out = kit.profile.env({ baseEnv: { PATH: path }, cwd: dataDir, home: envA1.HOME ?? "", workDir: dataDir } as never);
	assert.match(String(out.PATH), /\/opt\/bin/, "PATH 原条目保留");
	assert.ok(String(out.PATH).includes(process.platform === "win32" ? ";" : ":"), "PATH 用平台分隔符");
});

test("启动票必须拿到冻结档案：缺 scope 直接拒绝，不回读当前账号", async () => {
	let reads = 0;
	const kit = agyAcpLaunchKit({ dataDir: tmp(), accountScope: () => { reads++; return "acct-a"; }, launchEnv: async () => ({}), args: () => [] });
	await assert.rejects(kit.launchEnv({ key: "chat-1" }), /冻结的账号档案/);
	assert.equal(reads, 0, "缺 scope 时不得回读当前账号");
});

test("调用前闸门按档案 + 世代判定：A→B→A 回到同一档案时旧 A 进程不得被重新放行", () => {
	let scope: string | null = "acct-a";
	let gen = 1;
	const gate = agyAcpToolGate({ accountScope: () => scope, scopeGeneration: () => gen });
	const oldA = { pid: 100, scope: "acct-a", key: "chat", generation: 1 };
	assert.equal(gate({ toolUseId: "t", name: "pia_probe", args: {} }, oldA), null, "同档案同世代放行");
	scope = "acct-b"; gen = 2;
	assert.ok(gate({ toolUseId: "t", name: "pia_probe", args: {} }, oldA), "切到 B 后旧 A 被拦");
	scope = "acct-a"; gen = 3; // A → B → A：档案回到 A，但世代已变
	const blocked = gate({ toolUseId: "t", name: "pia_probe", args: {} }, oldA);
	assert.ok(blocked, "A→B→A 期间旧 A 的进程不得被重新放行");
	assert.match(String(blocked!.content[0]!.text), /已取消/);
	assert.equal(gate({ toolUseId: "t", name: "pia_probe", args: {} }, { ...oldA, generation: 3 }), null, "新一代 A 进程正常放行");
});

test("replace 模式缺完整环境时拒绝启动，不落回宿主 baseEnv", async () => {
	const { requireLaunchEnv } = await import("../src/pi-adapter/cli-models/acp.ts");
	assert.throws(() => requireLaunchEnv("replace", null, "反重力 ACP"), /缺少本次启动的环境/, "拿不到启动票环境时拒绝启动");
	assert.throws(() => requireLaunchEnv("replace", undefined, "反重力 ACP"), /缺少本次启动的环境/);
	assert.doesNotThrow(() => requireLaunchEnv("replace", { HOME: "/tmp/x" }, "反重力 ACP"));
	assert.doesNotThrow(() => requireLaunchEnv("merge", null, "其它渠道"), "其它渠道默认语义不变");
});
