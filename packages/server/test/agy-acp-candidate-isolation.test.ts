/**
 * 候选入口的启动票与隔离边界（纯本地，不启官方程序）：
 * - 账号档案在启动前冻结，启动中切号不会换 HOME / 环境；
 * - 没有冻结快照时拒绝启动；
 * - 测试注入不许覆盖隔离变量；
 * - 启动失败后快照被清理，下一次启动不残留；
 * - 调用前闸门按「进程启动时的档案」判定，切号后旧进程被拦。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agyAcpLaunchKit, agyAcpToolGate, profileFor } from "../src/cli-agents/agy-acp-candidate.ts";

const tmp = () => `/tmp/pia-agy-cand-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

test("启动票：冻结档案后切号，本次启动仍用原档案的隔离目录与环境", async () => {
	let scope: string | null = "acct-a";
	const dataDir = tmp();
	const kit = agyAcpLaunchKit({
		dataDir,
		accountScope: () => scope,
		launchEnv: async ({ scope: frozen }) => ({ PIA_FROZEN_SCOPE: String(frozen) }),
		args: () => [],
	});
	await kit.launchEnv({ key: "chat-1" });
	scope = "acct-b"; // 门禁等待期间切号
	kit.profile.prepare!({ dataDir, runDir: `${dataDir}/run`, workDir: `${dataDir}/work` } as never);
	const env = kit.profile.env!({ baseEnv: {}, command: "true", dataDir, runDir: `${dataDir}/run` } as never);
	assert.equal(env.HOME, profileFor(dataDir, "acct-a").home, "环境必须来自冻结的 A 档案");
	assert.notEqual(env.HOME, profileFor(dataDir, "acct-b").home, "不能是切号后的 B 档案");
	assert.doesNotMatch(String(env.HOME), /acct-b/);
});

test("没有冻结快照时拒绝启动（不拿当前账号凑一个）", () => {
	const dataDir = tmp();
	const kit = agyAcpLaunchKit({ dataDir, accountScope: () => "acct-a", launchEnv: async () => null, args: () => [] });
	assert.throws(() => kit.profile.prepare!({ dataDir, runDir: `${dataDir}/r`, workDir: `${dataDir}/w` } as never), /缺少启动快照/);
});

test("测试注入不许覆盖隔离变量", async () => {
	const dataDir = tmp();
	const kit = agyAcpLaunchKit({
		dataDir,
		accountScope: () => "acct-a",
		launchEnv: async () => null,
		extraEnv: () => ({ HOME: "/tmp/evil", XDG_DATA_HOME: "/tmp/evil2", OK_VAR: "1" }),
		args: () => [],
	});
	await kit.launchEnv({ key: "chat-1" });
	kit.profile.prepare!({ dataDir, runDir: `${dataDir}/r`, workDir: `${dataDir}/w` } as never);
	assert.throws(
		() => kit.profile.env!({ baseEnv: {}, command: "true", dataDir, runDir: `${dataDir}/r` } as never),
		/HOME/,
		"覆盖 HOME 必须被拒绝",
	);
});

test("启动失败后快照被清理，下一次启动不残留旧档案", async () => {
	const dataDir = tmp();
	let scope: string | null = "acct-a";
	let fail = true;
	const kit = agyAcpLaunchKit({
		dataDir,
		accountScope: () => scope,
		launchEnv: async ({ scope: frozen }) => {
			if (fail) throw new Error("门禁拒绝");
			return { PIA_FROZEN_SCOPE: String(frozen) };
		},
		args: () => [],
	});
	await assert.rejects(kit.launchEnv({ key: "chat-1" }), /门禁拒绝/);
	scope = "acct-b";
	fail = false;
	await kit.launchEnv({ key: "chat-1" });
	kit.profile.prepare!({ dataDir, runDir: `${dataDir}/r`, workDir: `${dataDir}/w` } as never);
	const env = kit.profile.env!({ baseEnv: {}, command: "true", dataDir, runDir: `${dataDir}/r` } as never);
	assert.equal(env.HOME, profileFor(dataDir, "acct-b").home, "第二次启动必须用新的冻结档案，不能是失败的 A");
	assert.notEqual(env.HOME, profileFor(dataDir, "acct-a").home);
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
