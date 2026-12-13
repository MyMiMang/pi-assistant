import "./setup.ts";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, describe, it } from "node:test";
import { AgyEgressError, agyAcpCallKey, classifyAgyAcpError, agyEgressBlocker, agyEgressEnvReady, createAgyAcpAdapter, type AgyEgressVerdict } from "../src/cli-agents/agy-acp-adapter.ts";
import { AGY_CREDENTIAL_ENV, AGY_ENV_ISOLATION, AgyIsolationError, agyAcpEnv, agyProfileId, prepareAgyAcpProfile } from "../src/cli-agents/agy-acp-profile.ts";
import { AGY_ACP_QUOTA, AgyBusyError, AgyGuardedBridge, AgySessionRegistry } from "../src/cli-agents/agy-acp-session.ts";
import type { BridgeCall } from "../src/cli-agents/tool-bridge.ts";

const dirs: string[] = [];
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-acp-"));
	dirs.push(dir);
	return dir;
}
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("失败归类", () => {
	it("只有官方明确的认证拒绝才算「需要登录」", () => {
		assert.equal(classifyAgyAcpError({ code: -32000, message: "MCP startup failed" }), "generic", "-32000 也用于 MCP 启动失败");
		assert.equal(classifyAgyAcpError({ code: -32000, message: "Authentication required" }), "auth");
		assert.equal(classifyAgyAcpError("403 Forbidden"), "network", "裸 403 是传输 / 形状问题");
		assert.equal(classifyAgyAcpError("response missing authMethod field"), "network", "带 authMethod 字样的是接口形状问题");
		assert.equal(classifyAgyAcpError("fetch failed: ENOTFOUND antigravity"), "network");
		assert.equal(classifyAgyAcpError(""), "generic");
	});
});

const noProxy: AgyEgressVerdict = { enabled: false };
const proxyOk: AgyEgressVerdict = { enabled: true, env: { HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1,localhost" } };

function adapter(over: { dataDir?: string; profileId?: string; egress?: AgyEgressVerdict | Error; command?: string | null } = {}) {
	const dataDir = over.dataDir ?? tmp();
	return createAgyAcpAdapter({
		dataDir,
		accountProfileId: () => over.profileId ?? "account-a",
		conversationId: () => "c_1",
		command: () => (over.command === undefined ? "/usr/local/bin/agy" : over.command),
		egress: async () => {
			if (over.egress instanceof Error) throw over.egress;
			return over.egress ?? noProxy;
		},
		subject: () => "agy-subject-a",
	});
}

describe("反重力 ACP 账号档案隔离", () => {
	it("同一档案 ID 复用目录，不同 ID 互不可见，且都是私有目录", () => {
		const dataDir = tmp();
		const a = prepareAgyAcpProfile(dataDir, "account-a");
		const again = prepareAgyAcpProfile(dataDir, "account-a");
		const b = prepareAgyAcpProfile(dataDir, "account-b");
		assert.equal(a.root, again.root);
		assert.notEqual(a.root, b.root);
		assert.ok(a.root.startsWith(join(dataDir, "agy-acp")));
		for (const dir of [a.root, a.home, a.workDir, a.runsRoot, a.tmpDir]) assert.ok(statSync(dir).isDirectory());
		assert.equal(statSync(a.root).mode & 0o777, 0o700);
	});

	it("预建的宽权限目录会被收紧到 0700，路径都按平台分隔符拼", () => {
		const dataDir = tmp();
		const root = join(dataDir, "agy-acp");
		mkdirSync(root, { recursive: true, mode: 0o755 });
		const p = prepareAgyAcpProfile(dataDir, "account-a");
		assert.equal(statSync(p.root).mode & 0o777, 0o700, "预建的 0755 目录要用之前先收紧");
		assert.ok(p.home.startsWith(p.root + sep), "HOME 在账号目录之下");
		assert.ok(p.runsRoot.startsWith(p.root + sep));
		assert.ok(!p.home.includes(`${sep}..${sep}`), "路径里没有 .. 穿越");
	});

	it("档案 ID 单向哈希，邮箱 / 主题不进目录名", () => {
		const id = agyProfileId("sun@example.com");
		assert.match(id, /^[0-9a-f]{16}$/);
		assert.ok(!id.includes("sun"));
		assert.equal(id, agyProfileId("sun@example.com"));
		assert.notEqual(id, agyProfileId("other@example.com"));
		assert.throws(() => agyProfileId("  "), AgyIsolationError);
	});

	it("隔离 HOME 里出现 Keychains（真实钥匙串链接）就拒绝启动", () => {
		const dataDir = tmp();
		const profile = prepareAgyAcpProfile(dataDir, "account-a");
		prepareAgyAcpProfile(dataDir, "account-a");
		mkdirSync(join(profile.home, "Library"), { recursive: true });
		symlinkSync("/Users/somebody/Library/Keychains", join(profile.home, "Library", "Keychains"));
		assert.throws(() => prepareAgyAcpProfile(dataDir, "account-a"), /Keychains/);
		assert.ok(lstatSync(join(profile.home, "Library", "Keychains")).isSymbolicLink());
	});
});

describe("反重力 ACP 子进程环境", () => {
	it("宿主凭证类变量一个都不继承，代理变量只从门禁给定的一份取", () => {
		const profile = prepareAgyAcpProfile(tmp(), "account-a");
		const baseEnv: Record<string, string> = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HTTPS_PROXY: "http://host-proxy:1", HTTP_PROXY: "http://host-proxy:1" };
		baseEnv.GIT_TERMINAL_PROMPT = "1";
		baseEnv.GCM_INTERACTIVE = "always";
		for (const key of AGY_CREDENTIAL_ENV) baseEnv[key] = `leak-${key}`;
		const env = agyAcpEnv({ profile, baseEnv, egressEnv: proxyOk.env });
		for (const key of AGY_CREDENTIAL_ENV) assert.equal(env[key], undefined, `${key} 不应继承`);
		assert.equal(env.HOME, profile.home);
		assert.equal(env.TMPDIR, profile.tmpDir);
		assert.equal(env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(env.GCM_INTERACTIVE, "never");
		assert.ok(env.XDG_DATA_HOME?.startsWith(profile.home));
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890", "代理只从门禁给的那份取，不用宿主环境");
		assert.equal(env.PIA_AGY_PROFILE_ID, profile.profileId);
	});

	it("没开门禁、没给代理环境时不带任何代理变量（保持未启用专属代理的既有语义）", () => {
		const profile = prepareAgyAcpProfile(tmp(), "account-a");
		const env = agyAcpEnv({ profile, baseEnv: { PATH: "/bin", HTTPS_PROXY: "http://host-proxy:1" } });
		assert.equal(env.HTTPS_PROXY, undefined);
		assert.equal(env.HTTP_PROXY, undefined);
		assert.match(AGY_ENV_ISOLATION.note, /不能证明|无法证明/);
	});
});

describe("代理门禁 fail-closed", () => {
	it("未启用专属代理：不拦", () => {
		assert.equal(agyEgressBlocker(noProxy), null);
		assert.equal(agyEgressEnvReady(noProxy.env), false);
	});

	it("已启用但缺绑定 / 节点失败：拦截，不降级直连", () => {
		assert.match(agyEgressBlocker({ enabled: true }) ?? "", /缺绑定|没有建立/);
		assert.equal(agyEgressBlocker({ enabled: true, env: { HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1" } }), null);
		assert.equal(agyEgressEnvReady({ HTTPS_PROXY: "http://127.0.0.1:1" }), false, "只有 https 没有 http 不算隔离出口建立");
		assert.match(agyEgressBlocker({ enabled: true, denied: "锁定 IP 漂移" }) ?? "", /锁定 IP 漂移/);
	});

	it("门禁拒绝时整轮不启动、不产生任何会话", async () => {
		const a = adapter({ egress: { enabled: true, denied: "节点不可用" } });
		await assert.rejects(() => a.startTurn(), (error: unknown) => error instanceof AgyEgressError && error.kind === "proxy");
		const probe = a.sessions.beginProcess("c_1", "account-a");
		assert.equal(a.sessions.isTurnCurrent(a.sessions.beginTurn(probe, "recovery")), true, "会话账本本身没被污染");
	});

	it("已启用但隔离出口没建立：按 isolation 拦截", async () => {
		const a = adapter({ egress: { enabled: true } });
		await assert.rejects(() => a.startTurn(), (error: unknown) => error instanceof AgyEgressError && error.kind === "isolation");
	});

	it("门禁通过时进程环境带上门禁代理；代理判定失败后 env() 同样拦住（fail-closed 不看调用顺序）", async () => {
		const dataDir = tmp();
		const a = adapter({ dataDir, egress: proxyOk });
		const start = await a.startTurn();
		const env = start.env();
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
		a.endTurn(start.token);
		const blocked = adapter({
			dataDir,
			egress: { enabled: true, denied: "代理体检失败" },
		});
		await assert.rejects(() => blocked.startTurn(), AgyEgressError);
		assert.throws(() => blocked.profile.env({ command: "/usr/local/bin/agy", dataDir, runDir: "r" }), AgyEgressError);
	});

	it("官方 agy 找不到时按隔离错误拦住，不退回别的可执行文件", async () => {
		const a = adapter({ command: null });
		await assert.rejects(() => a.startTurn(), AgyIsolationError);
	});
});

describe("账号切换、进程世代与重放不重复执行", () => {
	it("同一对话同一账号同一时间只允许一轮（busy 边界）", async () => {
		const a = adapter();
		const first = await a.startTurn();
		await assert.rejects(() => a.startTurn(), AgyBusyError);
		a.endTurn(first.token);
		const second = await a.startTurn();
		assert.equal(second.token.epoch, first.token.epoch, "正常结束不推进世代");
		a.endTurn(second.token);
	});

	it("切账号推进世代：旧世代不接受工具调用、迟到事件不归新账号", async () => {
		const a = adapter({ egress: noProxy });
		const oldTurn = await a.startTurn();
		assert.equal(a.sessions.isTurnCurrent(oldTurn.token), true);
		const switched = a.switchAccount();
		assert.equal(switched.epoch, oldTurn.token.epoch + 1);
		assert.equal(a.sessions.isTurnCurrent(oldTurn.token), false, "旧世代立刻作废");
		const newTurn = await a.startTurn();
		assert.equal(newTurn.token.epoch, switched.epoch);
		assert.equal(a.sessions.isTurnCurrent(oldTurn.token), false, "旧世代不会因为新轮开始又活过来");
		assert.equal(a.sessions.acceptUpdates(newTurn.token), true);
		assert.equal(a.sessions.acceptUpdates(oldTurn.token), false, "旧世代迟到的文本被丢弃");
		a.endTurn(newTurn.token);
	});

	it("A 拿到票后再切 B、B 也拿到票：旧 A 的票取环境被拒，B 正常拿到自己的环境", async () => {
		let profileId = "account-a";
		const dataDir = tmp();
		const a = createAgyAcpAdapter({
			dataDir,
			accountProfileId: () => profileId,
			conversationId: () => "c_1",
			command: () => "/usr/local/bin/agy",
			egress: async () => proxyOk,
			subject: () => "agy-subject-a",
		});
		const ticketA = await a.startTurn();
		a.switchAccount();
		profileId = "account-b";
		const ticketB = await a.startTurn();
		// 旧 A 的票在 B 已经拿到票之后才请求环境：必须拒绝，且不能拿到 B 的环境
		assert.throws(() => ticketA.env(), (error: unknown) => error instanceof AgyEgressError && error.kind === "isolation");
		const envB = ticketB.env();
		assert.equal(envB.PIA_AGY_PROFILE_ID, prepareAgyAcpProfile(dataDir, "account-b").profileId);
		assert.equal(a.pendingLaunches(), 0, "两张票都不残留");
		assert.throws(() => ticketB.env(), AgyEgressError, "一张票只能用一次");
		a.endTurn(ticketB.token);
	});

	it("并发重复启动：胜者可用、败者按 busy 清账，下一轮不被污染", async () => {
		const a = adapter();
		const results = await Promise.allSettled([a.startTurn(), a.startTurn()]);
		const won = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof a.startTurn>>> => r.status === "fulfilled");
		const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
		assert.equal(won.length, 1, "同一对话同一时刻只有一个胜者");
		assert.equal(lost.length, 1);
		assert.ok(lost[0].reason instanceof AgyBusyError);
		assert.equal(a.pendingLaunches(), 1, "败者不残留启动票");
		const env = won[0].value.env();
		assert.ok(env.HOME, "胜者的环境正常");
		a.endTurn(won[0].value.token);
		const next = await a.startTurn();
		assert.equal(next.token.epoch, won[0].value.token.epoch, "下一轮不受败者影响");
		a.endTurn(next.token);
	});

	it("门禁异常 / 已关闭都能清账，同一实例可以再试", async () => {
		const a = adapter({ egress: new Error("代理体检超时") });
		await assert.rejects(() => a.startTurn(), (error: unknown) => error instanceof AgyEgressError && error.kind === "proxy");
		assert.equal(a.pendingLaunches(), 0, "失败后没有残留启动票");
		const ok = adapter();
		const start = await ok.startTurn();
		assert.ok(start.env().HOME);
		ok.endTurn(start.token);
		const again = await ok.startTurn();
		assert.ok(again.env().HOME, "正常结束后能再启动下一轮");
		ok.endTurn(again.token);
		ok.close();
		await assert.rejects(() => ok.startTurn(), AgyEgressError);
		assert.equal(ok.pendingLaunches(), 0);
	});

	it("代理变量按票复制：门禁结果后来被改写也不影响已取的环境", async () => {
		const verdict: AgyEgressVerdict = { enabled: true, env: { HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "http://127.0.0.1:7890" } };
		const a = adapter({ egress: verdict });
		const start = await a.startTurn();
		const env = start.env();
		(verdict.env as Record<string, string>).HTTPS_PROXY = "http://127.0.0.1:1";
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
		a.endTurn(start.token);
	});

	it("恢复重放：同一世代内工具调用与用量只记一次，切账号后新账号按新账本记", () => {
		const sessions = new AgySessionRegistry();
		const turn = sessions.beginTurn(sessions.beginProcess("c_1", "account-a"), "prompt");
		assert.equal(sessions.claimToolCall(turn, "call-1"), true);
		assert.equal(sessions.claimToolCall(turn, "call-1"), false, "重放的同一个 toolCall 不再执行");
		assert.equal(sessions.recordUsage(turn), true);
		assert.equal(sessions.recordUsage(turn), false, "同一世代只记一次用量，不重复记账");
		const next = sessions.switchAccount("c_1");
		const other = sessions.beginTurn(sessions.beginProcess("c_1", "account-a"), "prompt");
		assert.equal(other.epoch, next.epoch);
		assert.equal(sessions.claimToolCall(other, "call-1"), true, "新世代重新开始记账");
		assert.equal(sessions.recordUsage(turn), false, "旧世代迟到的用量不再记账");
	});
});

describe("独立 MCP 调用的副作用闸门（不依赖 ACP 历史守卫）", () => {
	const tool = { name: "pia_test", description: "t", inputSchema: { type: "object" } };
	const call = (id: number, step: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "pia_test", arguments: {}, _meta: { progressToken: `projects/x/step_index/${step}` } } });


/** 等条件成立（事件/轮询微任务），不做固定 sleep；超时算失败。 */
async function waitFor(pred: () => boolean, label: string, ms = 2000): Promise<void> {
	const started = Date.now();
	while (!pred()) {
		if (Date.now() - started > ms) throw new Error(`等待超时：${label}`);
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}
	/** 真桥 + 假进程：阶段由测试控制（等价于 AcpProcess.phase 的三个取值） */
	function rig(phase: "loading" | "prompt" | "idle" = "idle", profileId = "account-a") {
		const sessions = new AgySessionRegistry();
		const proc = sessions.beginProcess("c_1", profileId);
		const turn = sessions.beginTurn(proc, "recovery");
		const calls: BridgeCall[] = [];
		const state = { phase: phase as "loading" | "prompt" | "idle" };
		const bridge = new AgyGuardedBridge((p, at) => sessions.callVerdict(p, at));
		const run = bridge.forProcess(proc, () => state.phase).register({ tools: [tool], onCall: (c) => calls.push(c), callKey: agyAcpCallKey });
		return { sessions, calls, bridge, run, proc, turn, state };
	}

	it("空闲（进程不在受理段）时：不执行、立即返回已取消，不留挂起", async () => {
		const { run, bridge } = rig("idle");
		const response = (await Promise.race([run.handleMessage(call(1, "0")), new Promise((_, reject) => setTimeout(() => reject(new Error("MCP 调用没有及时结束")), 500))])) as { result: { isError?: boolean; content: Array<{ text: string }> } };
		assert.equal(response.result.isError, true);
		assert.match(response.result.content[0]?.text ?? "", /已取消/);
		assert.deepEqual(run.pendingIds(), []);
		assert.equal(bridge.blockedCount("idle"), 1);
	});

	it("进行中的轮内：正常交给宿主执行；一轮结束后同一世代立刻拦", async () => {
		const rigged = rig("prompt");
		const pending = rigged.run.handleMessage(call(2, "1")) as Promise<{ result: { isError?: boolean } }>;
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(rigged.calls.length, 1, "进行中的调用交给宿主");
		rigged.state.phase = "idle";
		rigged.sessions.endTurn(rigged.turn);
		rigged.run.resolveTool(rigged.calls[0]!.toolUseId, { content: [{ type: "text", text: "ok" }] });
		assert.equal((await pending).result.isError, undefined);
		const after = (await rigged.run.handleMessage(call(3, "2"))) as { result: { isError?: boolean } };
		assert.equal(after.result.isError, true, "空闲后的调用被拦");
		assert.equal(rigged.calls.length, 1);
	});

	it("切账号后：旧世代的工具调用一律不执行，且判定不看 MCP 连接是否还活着", async () => {
		const rigged = rig("prompt");
		rigged.sessions.switchAccount("c_1");
		rigged.state.phase = "prompt"; // 就算旧进程还没死、还显示在受理段，也不算
		const response = (await rigged.run.handleMessage(call(4, "3"))) as { result: { isError?: boolean } };
		assert.equal(response.result.isError, true);
		assert.equal(rigged.calls.length, 0, "旧账号的迟到调用没有落到宿主");
	});

	it("新账号新进程开着新轮时，旧进程的迟到调用依然被拒（绑定的是进程身份，不是全局当前轮）", async () => {
		const rigged = rig("prompt");
		// 真实切号：推进世代 → 停旧进程 → B 起新进程并进入 prompt 受理段
		rigged.sessions.switchAccount("c_1");
		rigged.sessions.endProcess(rigged.proc);
		const next = rigged.sessions.beginProcess("c_1", "account-b");
		const nextTurn = rigged.sessions.beginTurn(next, "recovery");
		assert.equal(rigged.sessions.markPromptActive(nextTurn), true, "B 真的进入 prompt 受理段");
		const response = (await rigged.run.handleMessage(call(5, "4"))) as { result: { isError?: boolean } };
		assert.equal(response.result.isError, true, "旧进程的调用不能因为新轮开着就放行");
		assert.equal(rigged.calls.length, 0);
		// 反证：B 自己的桥在同一次活跃轮里照常执行（区分合法续用与旧桥）
		const calls: BridgeCall[] = [];
		const bridgeB = new AgyGuardedBridge((p, at) => rigged.sessions.callVerdict(p, at));
		const runB = bridgeB.forProcess(next, () => "prompt").register({ tools: [tool], onCall: (c) => calls.push(c), callKey: agyAcpCallKey });
		const okCall = runB.handleMessage(call(6, "5")) as Promise<{ result: { isError?: boolean } }>;
		await waitFor(() => calls.length === 1, "B 自己的合法调用交给宿主");
		runB.resolveTool(calls[0]!.toolUseId, { content: [{ type: "text", text: "ok" }] });
		assert.equal((await okCall).result.isError, undefined);
	});

	it("恢复重放期间（进程还在 loading）的 MCP 调用：不执行且立刻结束", async () => {
		const { run, calls } = rig("loading");
		const started = Date.now();
		const response = (await Promise.race([run.handleMessage(call(6, "load")), new Promise((_, reject) => setTimeout(() => reject(new Error("MCP 调用没有及时结束")), 500))])) as { result: { isError?: boolean; content: Array<{ text: string }> } };
		assert.equal(response.result.isError, true);
		assert.match(response.result.content[0]?.text ?? "", /已取消/);
		assert.ok(Date.now() - started < 100, "回包不能等到回放结束");
		assert.deepEqual(calls, [], "回放期间宿主一个工具都不执行");
		assert.deepEqual(run.pendingIds(), []);
	});

	it("切号后迟到的通知与权限请求被判定过期，不进新账号", () => {
		const sessions = new AgySessionRegistry();
		const turn = sessions.beginTurn(sessions.beginProcess("c_1", "account-a"), "prompt");
		assert.equal(sessions.acceptUpdates(turn), true);
		sessions.switchAccount("c_1");
		assert.equal(sessions.acceptUpdates(turn), false, "旧世代通知丢弃");
		const next = sessions.beginTurn(sessions.beginProcess("c_1", "account-b"), "prompt");
		assert.equal(sessions.acceptUpdates(next), true, "新账号自己的事件照常受理");
	});

	it("tools/list 等握手不受闸门影响（只拦会执行的动作）", async () => {
		const { run } = rig("idle");
		const listed = (await run.handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/list" })) as { result: { tools: Array<{ name: string }> } };
		assert.equal(listed.result.tools[0]?.name, "pia_test");
	});
});

describe("能力缺口显式说明", () => {
	it("官方 ACP 没有额度通道时显式不可用，不退回内部 HTTP", () => {
		assert.equal(AGY_ACP_QUOTA.available, false);
		assert.match(AGY_ACP_QUOTA.reason, /额度/);
	});
});
