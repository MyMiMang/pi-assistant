/**
 * 阶段一：进程生命周期三项补证（全部用假 ACP 子进程 + 临时目录 + 本地回环工具桥）。
 *
 * 1) 同一会话、同一账号档案连续两轮：**同一个子进程（PID 不变）**，不重开会话；
 * 2) 测试子进程意外退出：宿主重起后是**新 PID**，且走 `session/load` 用回**原档案的原会话**；
 * 3) 切账号档案：真实测试子进程**被终止并回收**（PID 消失），旧桥的独立 MCP 调用**宿主不执行**。
 *
 * 说明分工：进程的创建 / 关闭 / 重起属于「宿主接线」（生产上由 `cli-models/acp.ts` 那侧负责，
 * 阶段一没有迁移默认入口），这里由测试显式扮演宿主，用真实 `AcpProcess` 跑，不是适配层内部空转。
 *
 * 不启动本机正式 agy、不联网、不碰账号 / 凭据 / 生产代理。同步点全部是事件（握手 promise、
 * 结果事件、退出事件），没有固定 sleep。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Env } from "../src/routes/common.ts";
import { createAgyAcpAdapter } from "../src/cli-agents/agy-acp-adapter.ts";
import { AcpProcess } from "../src/cli-agents/acp-process.ts";
import type { AcpItem, AcpProfile } from "../src/cli-agents/acp-process.ts";
import { toolBridge } from "../src/cli-agents/tool-bridge.ts";
import type { Tool } from "../src/cli-agents/tool-bridge.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-agy-acp-lifecycle.mjs", import.meta.url));
const TOOLS: Tool[] = [{ name: "pia_probe", description: "探针工具", inputSchema: { type: "object", properties: { probe: { type: "string" } } } }];

const PREV_OFFLINE = process.env.PIA_OFFLINE;
const WORK_DIRS: string[] = [];
let baseUrl = "";
let closeServer: (() => Promise<void>) | undefined;
let dataDir = "";

before(async () => {
	process.env.PIA_OFFLINE = "1";
	dataDir = mkdtempSync(join(tmpdir(), "pia-agy-life-"));
	const app = new Hono<Env>();
	mountToolBridgeRoutes(app);
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(s));
	});
	const addr = server.address();
	baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
	closeServer = () => new Promise((resolve) => server.close(() => resolve()));
});

after(async () => {
	if (closeServer) await closeServer();
	for (const dir of WORK_DIRS) rmSync(dir, { recursive: true, force: true });
	rmSync(dataDir, { recursive: true, force: true });
	if (PREV_OFFLINE === undefined) delete process.env.PIA_OFFLINE;
	else process.env.PIA_OFFLINE = PREV_OFFLINE;
});

function rig() {
	const state = { conv: "c-life", account: "acct-a" };
	const hostCalls: string[] = [];
	let tag = "a";
	const adapter = createAgyAcpAdapter({
		dataDir,
		conversationId: () => state.conv,
		accountProfileId: () => state.account,
		subject: () => (state.account === "acct-a" ? "google-a" : "google-b"),
		command: () => process.execPath,
		egress: async () => ({ enabled: false }),
	});
	const profileFor = (trace: string, toolCall: boolean): AcpProfile => ({
		...adapter.profile,
		label: "反重力(假·生命周期)",
		args: () => [FAKE, "acp", "--trace", trace, ...(toolCall ? ["--tool-call"] : [])],
		env: () => {
			throw new Error("测试必须走 start.env 这一票");
		},
		mcpServers: (url, token) => [{ type: "http", name: "pia", url, headers: [{ name: "authorization", value: `Bearer ${token}` }] }],
	});
	return {
		adapter,
		hostCalls,
		state,
		profileFor,
		set tag(next: string) {
			tag = next;
		},
		get tag() {
			return tag;
		},
	};
}
type Rig = ReturnType<typeof rig>;

interface Started {
	proc: AcpProcess;
	start: Awaited<ReturnType<Rig["adapter"]["startTurn"]>>;
	/** 进程退出事件（宿主 onExit） */
	exited: Promise<void>;
	/** 下一轮/下一次 prompt 的结果事件 */
	nextResult(): Promise<AcpItem & { type: "result" }>;
	/** 若启动时 holdTool：放行被扣住的那次工具调用，让这一轮 prompt 得以结束 */
	releaseTool(): void;
	/** 清空这一轮累积的正文，用于断言「这一轮收到了非空正文」 */
	resetText(): void;
	/** 读这一轮累积的正文 */
	text(): string;
	tracePath: string;
	traceLines(): string[];
}

function tempFile(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-life-aux-"));
	WORK_DIRS.push(dir);
	return join(dir, name);
}

async function startProcess(r: Rig, opts: { sessionId?: string; toolCall?: boolean; holdTool?: boolean } = {}): Promise<Started> {
	const tracePath = tempFile("trace.log");
	const start = await r.adapter.startTurn();
	const workDir = mkdtempSync(join(tmpdir(), "pia-agy-life-work-"));
	WORK_DIRS.push(workDir);

	const resultWaiters: Array<(item: AcpItem & { type: "result" }) => void> = [];
	let exitResolve: () => void = () => {};
	const exited = new Promise<void>((resolve) => {
		exitResolve = resolve;
	});
	let proc!: AcpProcess;
	const heldTools: string[] = [];
	const resolveHeld = () => {
		for (const key of heldTools.splice(0)) proc.resolveTool(key, { content: [{ type: "text", text: "probe-ok" }] });
	};
	let turnText = "";
	const onItem = (item: AcpItem) => {
		// 正文以 text_delta 事件下发（result.text 由渠道层拼装，裸进程测试里为空）
		if (item.type === "text_delta") turnText += item.text;
		if (item.type === "tool_call") {
			r.hostCalls.push(item.name);
			// holdTool：宿主先扣住这次工具调用的回包，用来把这一轮稳定保持在 prompt 受理段
			if (opts.holdTool) heldTools.push(item.key);
			else proc.resolveTool(item.key, { content: [{ type: "text", text: "probe-ok" }] });
		}
		if (item.type === "result") {
			const waiter = resultWaiters.shift();
			if (waiter) waiter(item);
		}
	};
	proc = new AcpProcess({
		profile: r.profileFor(tracePath, Boolean(opts.toolCall)),
		command: start.command,
		runsRoot: join(tmpdir(), "pia-agy-life-runs"),
		workDir,
		dataDir,
		bridgeBaseUrl: baseUrl,
		tools: TOOLS,
		sessionId: opts.sessionId,
		envOverride: (input) => start.env(input),
		bridge: r.adapter.bridge.forProcess(start.process, () => proc.phase),
		collectMs: 60,
		settleMs: 20,
		inactivityMs: 5000,
	});
	proc.start();
	await proc.whenReady;
	proc.attach({ onItem, onExit: exitResolve });
	assert.equal(proc.dead, false, "握手后子进程必须活着");
	assert.ok(proc.sessionId, "必须建立或加载到官方会话 id");
	return {
		proc,
		start,
		exited,
		tracePath,
		releaseTool: resolveHeld,
		resetText: () => { turnText = ""; },
		text: () => turnText,
		traceLines: () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n").filter(Boolean) : []),
		nextResult: () =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("等结果事件超时")), 8000);
				resultWaiters.push((item) => {
					clearTimeout(timer);
					resolve(item);
				});
			}),
	};
}

/** 发一轮 prompt 并等结果事件（不盲等）。 */
async function prompt(s: Started, text: string): Promise<string> {
	const result = s.nextResult();
	s.resetText();
	assert.equal(s.proc.sendPrompt([{ type: "text", text }], "fake-model", undefined), true, "prompt 必须被受理");
	const item = await result;
	assert.equal(item.type, "result");
	return s.text();
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 事件式等待：条件成立即返回，最多等 ms（不盲等固定时长）。 */
async function waitFor(what: string, predicate: () => boolean, ms = 5000): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`等待超时：${what}`);
}

/** 子进程被内核回收是异步的：等退出事件后再按事件轮询，最多 2 秒（不 sleep）。 */
async function waitPidGone(pid: number): Promise<void> {
	for (let i = 0; i < 200; i += 1) {
		if (!pidAlive(pid)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function mcpCall(run: { id: string; token: string }, id: number) {
	const res = await fetch(`${baseUrl}/internal/tool-bridge/${run.id}`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${run.token}` },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "pia_probe", arguments: { probe: String(id) } } }),
	});
	const body = (await res.json()) as { result?: { isError?: boolean }; error?: { code?: number } };
	return { status: res.status, body };
}

test("同会话同档案连续两轮：同一个子进程、不重开会话", async (t) => {
	const r = rig();
	const first = await startProcess(r);
	t.after(async () => {
		first.proc.shutdown();
		await first.exited;
	});
	const pid = first.proc.pid;
	assert.ok(pid, "拿得到子进程 PID");
	const sessionId = first.proc.sessionId;

	// 第一轮：宿主开轮 → 进入受理段 → 发 prompt → 轮次结束（宿主结清轮次登记，进程保留）
	assert.equal(r.adapter.beginPrompt(first.start.token), true);
	assert.ok((await prompt(first, "第一轮")).length > 0, "第一轮必须拿到非空正文");
	r.adapter.endTurn(first.start.token);

	// 第二轮：同会话同档案再开一轮，必须复用同一个进程身份（合法续用，不是重启）
	const second = await r.adapter.startTurn();
	assert.equal(second.process.processId, first.start.process.processId, "同档案续用必须沿用同一进程身份");
	assert.equal(r.adapter.beginPrompt(second.token), true);
	assert.ok((await prompt(first, "第二轮")).length > 0, "第二轮必须拿到非空正文");
	r.adapter.endTurn(second.token);

	assert.equal(first.proc.pid, pid, "第二轮必须复用同一个子进程（PID 不变）");
	assert.equal(first.proc.sessionId, sessionId, "会话 id 不变");
	const methods = first.traceLines().map((line) => line.split(" ")[1]);
	assert.equal(methods.filter((m) => m === "session/new").length, 1, "整个过程只应建一次会话");
	assert.equal(methods.filter((m) => m === "session/prompt").length, 2, "两轮 prompt 都进了同一个进程");

	// 同账号档案：换票不换目录
	const other = await r.adapter.startTurn();
	assert.equal(other.profile.home, first.start.profile.home, "同一档案的 HOME 必须一致");
	r.adapter.endTurn(other.token);
});

test("子进程意外退出：新 PID 启动并 load 原档案的原会话", async (t) => {
	const r = rig();
	const first = await startProcess(r);
	const pid = first.proc.pid;
	const sessionId = first.proc.sessionId;
	assert.ok(pid && sessionId);

	process.kill(pid, "SIGKILL");
	await first.exited;
	await waitPidGone(pid);
	assert.equal(pidAlive(pid), false, "旧 PID 必须消失");

	// 宿主接线：崩溃后按**这个进程身份**结清登记（不清同会话的其他轮次），才能重新起进程
	r.adapter.endProcess(first.start.process);

	const revived = await startProcess(r, { sessionId });
	t.after(async () => {
		revived.proc.shutdown();
		await revived.exited;
	});
	assert.ok(revived.proc.pid);
	assert.notEqual(revived.proc.pid, pid, "重起必须是新 PID");
	assert.equal(revived.proc.sessionId, sessionId, "必须用回原会话 id");
	assert.equal(revived.start.profile.home, first.start.profile.home, "必须还是原账号档案的目录");
	// 断线恢复：load 之后这一轮要真的拿到非空正文（不是空回复也算通过）
	assert.equal(r.adapter.beginPrompt(revived.start.token), true);
	const revivedText = await prompt(revived, "断线之后的第一轮");
	r.adapter.endTurn(revived.start.token);
	assert.ok(revivedText.length > 0, "断线恢复后必须拿到非空正文");
	const lines = revived.traceLines().map((line) => line.split(" "));
	assert.ok(
		lines.some((parts) => parts[1] === "session/load" && parts[2] === sessionId),
		`新进程必须走 session/load 加载原会话，实际：${JSON.stringify(lines)}`,
	);
	assert.equal(lines.filter((parts) => parts[1] === "session/new").length, 0, "有可恢复会话时不应新开会话");
});

test("切账号档案：真实子进程被终止回收，旧桥请求不执行", async (t) => {
	const r = rig();
	const a = await startProcess(r, { toolCall: true });
	t.after(async () => {
		a.proc.shutdown();
		await a.exited.catch(() => {});
	});
	assert.equal(r.adapter.beginPrompt(a.start.token), true);
	await prompt(a, "A 的合法一轮");
	// 成功对照：A 自己这一轮的真实 HTTP 工具调用确实到达宿主并被回答
	assert.equal(r.hostCalls.length, 1, "A 自己这一轮工具正常执行（成功对照）");
	const aPid = a.proc.pid;
	const aBridge = { id: a.proc.bridgeRun.id, token: a.proc.bridgeRun.token };
	assert.ok(aPid);

	// 切号：推进世代 + 宿主停旧进程（真实接线要求）
	r.adapter.switchAccount();
	r.state.account = "acct-b";
	a.proc.shutdown();
	await a.exited;
	await waitPidGone(aPid);
	assert.equal(pidAlive(aPid), false, "切号后旧子进程必须真的没了（不是只标记过期）");

	const b = await startProcess(r, { toolCall: true, holdTool: true });
	t.after(async () => {
		b.proc.shutdown();
		await b.exited.catch(() => {});
	});
	assert.equal(r.adapter.beginPrompt(b.start.token), true);

	// 旧桥的独立 MCP 调用：B 正在受理段时也不许过，宿主零执行
	r.hostCalls.length = 0;
	const bPending = prompt(b, "B 正在跑的一轮");
	// B 自己的工具调用到达宿主 → 这一轮确实在 prompt 受理段（宿主还扣着回包）
	await waitFor("B 这一轮的工具调用到达宿主", () => r.hostCalls.length === 1);
	assert.equal(b.proc.phase, "prompt", "B 必须实际处于 prompt 受理段");
	const stale = await mcpCall(aBridge, 3);
	// 旧桥已被回收：要么回「已取消」错误结果，要么直接被拒（非 200 / JSON-RPC 错误），都不能执行
	const refused = stale.status !== 200 || stale.body.result?.isError === true || typeof stale.body.error?.code === "number";
	assert.equal(refused, true, `旧桥调用必须被拒，实际：${JSON.stringify(stale)}`);
	assert.equal(r.hostCalls.length, 1, "旧桥调用不得让宿主再执行一次（只有 B 自己那次）");
	b.releaseTool();
	await bPending;
	assert.equal(b.proc.pid === aPid, false, "B 必须是另一个子进程");
});

test("替代方案：每轮新进程 + 按档案 session/load，旧桥被拒、新轮工具只执行一次、历史不重跑", async (t) => {
	const r = rig();
	const first = await startProcess(r, { toolCall: true });
	t.after(async () => {
		first.proc.shutdown();
		await first.exited.catch(() => {});
	});
	assert.equal(r.adapter.beginPrompt(first.start.token), true);
	r.hostCalls.length = 0;
	await prompt(first, "第一轮：A 账号的原始问题");
	assert.equal(r.hostCalls.length, 1, "第一轮的工具调用必须真正执行一次");
	const sid = first.proc.sessionId;
	const firstPid = first.proc.pid;
	const firstBridge = { id: first.proc.bridgeRun.id, token: first.proc.bridgeRun.token };
	assert.ok(sid && firstPid);

	// 正常收尾并停掉旧进程：下一轮改用新进程 + 新桥凭据，靠 session/load 维持原 Pi 对话
	r.adapter.endTurn(first.start.token);
	first.proc.shutdown();
	await first.exited;
	await waitPidGone(firstPid);
	assert.equal(pidAlive(firstPid), false, "旧进程必须真的退出");

	const second = await startProcess(r, { toolCall: true, sessionId: sid });
	t.after(async () => {
		second.proc.shutdown();
		await second.exited.catch(() => {});
	});
	assert.equal(second.proc.sessionId, sid, "必须加载回同一档案的原官方会话");
	assert.notEqual(second.proc.pid, firstPid, "必须是新的子进程");
	assert.ok(second.traceLines().some((l) => l.includes("session/load")), `第二轮必须走 session/load，实际：${second.traceLines().join(" | ")}`);

	assert.equal(r.adapter.beginPrompt(second.start.token), true);
	r.hostCalls.length = 0;
	await prompt(second, "第二轮：只补这一段");
	assert.equal(r.hostCalls.length, 1, "新轮的工具调用必须执行一次（新桥凭据）");

	// 旧进程的桥在旧进程退出后不得执行任何东西
	const stale = await mcpCall(firstBridge, 7);
	const refused = stale.status !== 200 || stale.body.result?.isError === true || typeof stale.body.error?.code === "number";
	assert.equal(refused, true, `旧桥调用必须被拒，实际：${JSON.stringify(stale)}`);
	assert.equal(r.hostCalls.length, 1, "旧桥调用不得让宿主再执行");

	// 增量交接：第二轮 prompt 不带第一轮正文，历史工具结果不重放
	const prompts = second
		.traceLines()
		.filter((l) => l.includes("prompt images="))
		.join("\n");
	assert.match(prompts, /第二轮：只补这一段/);
	assert.doesNotMatch(prompts, /第一轮：A 账号的原始问题/, "历史正文不得整段重发");
});

// 用不到但仍然保留：避免 toolBridge 未被引用时 lint 误判
void toolBridge;
