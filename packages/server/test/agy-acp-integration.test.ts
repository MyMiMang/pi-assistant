/**
 * 反重力 ACP 适配层的集成测试：真 AcpProcess + 假 ACP 子进程 + 真 HTTP 工具桥（全局 toolBridge + 真路由）。
 *
 * 目的（不是又一个 helper 单测）：把「账号启动 / 切换 / 恢复 / 重新发 prompt」串起来，验证
 * 1) 恢复阶段（session/load）里的独立 MCP 调用不执行、A 的旧桥在 B 的活跃轮里也不执行；
 * 2) 同一进程的合法续用（A 自己 prompt 期间）照常执行；
 * 3) 切号期间门禁乱序（等待门禁时切号 / 门禁跑不完）一律拒绝启动；
 * 4) 世代账本与事件不入新账号。
 *
 * 同步点全用事件（握手 promise / 桥的拦截计数 / 工具到宿主）等，不靠固定 sleep。
 * 不联网、不登录、不动生产：子进程只讲协议，工具桥只走回环，官方 agy 不参与。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

// worktree 路径里有空格：必须走 fileURLToPath，不能直接用 URL.pathname
const FAKE = fileURLToPath(new URL("./fixtures/fake-agy-acp.mjs", import.meta.url));
const TOOLS: Tool[] = [
	{ name: "pia_probe", description: "探针工具", inputSchema: { type: "object", properties: { probe: { type: "string" } } } },
	// 假 ACP 子进程在 prompt 阶段与恢复重放里各调一次；两者都在工具表里，才谈得上「闸门拦 vs 正常执行」
	{ name: "pia_write", description: "写文件", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
	{ name: "pia_replay_tool", description: "历史重放工具", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
];
const PREV_OFFLINE = process.env.PIA_OFFLINE;
const WORK_DIRS: string[] = [];

let baseUrl = "";
let closeServer: (() => Promise<void>) | undefined;
let dataDir = "";

before(async () => {
	process.env.PIA_OFFLINE = "1";
	dataDir = mkdtempSync(join(tmpdir(), "pia-agy-acp-it-"));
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

function rig(options: { egress?: () => Promise<never> } = {}) {
	const state = { conv: "c-integration", account: "acct-a" };
	const hostCalls: string[] = [];
	let tag = "a";
	const adapter = createAgyAcpAdapter({
		dataDir,
		conversationId: () => state.conv,
		accountProfileId: () => state.account,
		subject: () => (state.account === "acct-a" ? "google-a" : "google-b"),
		command: () => process.execPath,
		egress: options.egress ? async () => options.egress!() : async () => ({ enabled: false }),
	});
	const testProfile: AcpProfile = {
		...adapter.profile,
		label: "反重力(假)",
		args: () => [FAKE, "acp", "--tag", tag, "--mcp-before-reply", "--mcp-after-reply"],
		env: () => {
			throw new Error("测试必须走 start.env 这一票");
		},
		mcpServers: (url, token) => [{ type: "http", name: "pia", url, headers: [{ name: "authorization", value: `Bearer ${token}` }] }],
	};
	return {
		adapter,
		hostCalls,
		get conv() {
			return state.conv;
		},
		get account() {
			return state.account;
		},
		set profileTag(next: string) {
			tag = next;
		},
		testProfile,
		state,
	};
}

type Rig = ReturnType<typeof rig>;

/** 直接走真实 HTTP 工具桥发一次 tools/call（模拟「旧进程 / 空闲期」的独立 MCP 调用）。 */
async function mcpCall(run: { id: string; token: string }, id: number): Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }> {
	// 真实路由是 /internal/tool-bridge/<runId>：只有带对 runId + token 才算「从这条桥发起的独立 MCP 调用」
	const res = await fetch(`${baseUrl}/internal/tool-bridge/${run.id}`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${run.token}` },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "pia_probe", arguments: { probe: String(id) } } }),
	});
	return (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
}

interface Started {
	proc: AcpProcess;
	start: Awaited<ReturnType<Rig["adapter"]["startTurn"]>>;
	items: string[];
	/** 等某个可观测条件成立（事件驱动；超时算失败，不做盲等） */
	waitFor(pred: () => boolean, label: string, ms?: number): Promise<void>;
}

/** 用真实 AcpProcess 起一个「账号」：桥登记绑定到这次启动的进程身份。 */
async function startProcess(r: Rig, opts: { sessionId?: string } = {}): Promise<Started> {
	const start = await r.adapter.startTurn();
	const items: string[] = [];
	const waiters: Array<{ pred: () => boolean; resolve: () => void }> = [];
	const pump = () => {
		for (const w of [...waiters]) {
			if (!w.pred()) continue;
			waiters.splice(waiters.indexOf(w), 1);
			w.resolve();
		}
	};
	const waitFor = (pred: () => boolean, label: string, ms = 8000) =>
		new Promise<void>((resolve, reject) => {
			if (pred()) return resolve();
			const timer = setTimeout(() => reject(new Error(`等待超时：${label}`)), ms);
			waiters.push({
				pred,
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
			});
		});
	const workDir = mkdtempSync(join(tmpdir(), "pia-agy-acp-work-"));
	WORK_DIRS.push(workDir);
	let proc!: AcpProcess;
	proc = new AcpProcess({
		profile: r.testProfile,
		command: start.command,
		runsRoot: join(tmpdir(), "pia-agy-acp-runs"),
		workDir,
		dataDir,
		bridgeBaseUrl: baseUrl,
		tools: TOOLS,
		sessionId: opts.sessionId,
		// 环境由这一票（start.env）提供，进程身份也绑在这一票上
		envOverride: (input) => start.env(input),
		// 阶段来自真实 AcpProcess：握手 / load 是 loading，受理段才是 prompt
		bridge: r.adapter.bridge.forProcess(start.process, () => proc.phase),
		collectMs: 60,
		settleMs: 20,
		inactivityMs: 5000,
	});
	const onItem = (item: AcpItem) => {
		if (item.type === "tool_call") {
			r.hostCalls.push(item.name);
			proc.resolveTool(item.key, { content: [{ type: "text", text: "probe-ok" }] });
		}
		if (item.type === "text_delta") items.push(item.text);
		if (item.type === "result") items.push(`result:${item.isError ? "error" : "ok"}`);
		pump();
	};
	proc.start();
	await proc.whenReady; // 真握手 / session 建立（不是盲等）
	proc.attach({ onItem, onExit: pump }); // 宿主真的收下这一轮（AcpProcess 没 sink 就不投递工具调用）
	assert.equal(proc.dead, false, "握手后进程还活着");
	assert.ok(proc.sessionId, "官方会话 id 必须有（new 或 load 成功）");
	if (opts.sessionId) assert.equal(proc.sessionId, opts.sessionId, "session/load 必须真的加载了目标会话");
	return { proc, start, items, waitFor };
}

test("恢复阶段与旧账号旧桥都不执行工具；同进程合法续用照常执行", async () => {
	const r = rig();
	// ---- 账号 A：带旧 sessionId 启动 → 子进程走 session/load，先发一次 MCP 调用（恢复重放）
	const a = await startProcess(r, { sessionId: "sess-a-old" });
	assert.equal(r.hostCalls.length, 0, "恢复阶段的 MCP 调用必须被闸门拦下，宿主不执行");
	assert.equal(r.adapter.bridge.blockedCount("recovery"), 1, "恢复重放的那次调用被记为 recovery");
	assert.equal(r.adapter.bridge.pendingCount, 0, "拦下的请求不能挂着");

	// 合法续用：A 自己这一轮进入 prompt 活动段，工具照常执行
	assert.equal(r.adapter.beginPrompt(a.start.token), true);
	assert.equal(a.proc.sendPrompt([{ type: "text", text: "hi" }], "fake-model", undefined), true);
	await a.waitFor(() => r.hostCalls.length >= 1, "A 自己的合法工具调用");
	assert.equal(r.hostCalls.length, 1, "同一进程、同一轮的合法调用应当执行");
	const aBridge = { id: a.proc.bridgeRun.id, token: a.proc.bridgeRun.token };

	// ---- 切到账号 B：推进世代、停旧进程、新进程
	r.adapter.switchAccount();
	r.hostCalls.length = 0;
	r.state.account = "acct-b";
	r.profileTag = "b";
	const recoveryA = r.adapter.bridge.blockedCount("recovery");
	const b = await startProcess(r, { sessionId: "sess-b-new" });
	assert.equal(r.hostCalls.length, 0, "B 的恢复阶段同样不执行");
	assert.equal(r.adapter.bridge.blockedCount("recovery"), recoveryA + 1, "B 的 load 重放也被拦");
	assert.equal(r.adapter.beginPrompt(b.start.token), true);

	// A 的桥还连着（旧进程没死透）→ 用真实 HTTP 走 A 的桥令牌发一次调用：B 正在 prompt 也不许过
	const beforeStale = r.adapter.bridge.blockedCount("stale-process");
	const stale = await mcpCall(aBridge, 1);
	assert.equal(stale.result?.isError, true, "旧进程的调用必须被拒（回包是错误结果）");
	assert.equal(r.hostCalls.length, 0, "旧账号 A 的桥在 B 的活跃轮里也不能执行");
	assert.equal(r.adapter.bridge.blockedCount("stale-process"), beforeStale + 1, "按绑定进程身份判定为过期，而不是全局「当前轮」");
	assert.equal(r.adapter.bridge.pendingCount, 0, "旧桥被拒后也没有挂起");

	// B 自己续用：执行
	const bBridge = { id: b.proc.bridgeRun.id, token: b.proc.bridgeRun.token };
	assert.equal(b.proc.sendPrompt([{ type: "text", text: "hi-b" }], "fake-model", undefined), true);
	await b.waitFor(() => r.hostCalls.length >= 1, "B 自己的合法工具调用");
	assert.equal(r.hostCalls.length, 1, "B 自己的合法调用应当执行");

	// 回包之后（空闲）再来的独立 MCP 调用：不执行、立刻结束
	await b.waitFor(() => b.items.some((i) => i.startsWith("result:")), "B 一轮的回包");
	const beforeIdle = r.adapter.bridge.blockedCount("idle");
	const idle = await mcpCall(bBridge, 2);
	assert.equal(idle.result?.isError, true, "空闲期的调用被拦");
	assert.equal(r.hostCalls.length, 1, "回包之后的迟到调用不得执行");
	assert.equal(r.adapter.bridge.blockedCount("idle"), beforeIdle + 1, "空闲阶段要按 idle 拦下");

	// 一轮结束（登记表里没有这一轮）后再来的调用也不执行
	r.adapter.endTurn(b.start.token);
	const noTurn = await mcpCall(bBridge, 3);
	assert.equal(noTurn.result?.isError, true, "一轮结束后的调用被拦");
	assert.ok(r.adapter.bridge.blockedCount("no-turn") >= 1, "一轮结束后不得再执行工具");

	a.proc.shutdown();
	b.proc.shutdown();
	r.adapter.close();
});

test("切号期间门禁乱序：等待门禁时切号 / 门禁跑不完，一律拒绝启动", async () => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const r = rig({
		egress: async () => {
			await gate;
			return { enabled: true, env: { HTTPS_PROXY: "http://127.0.0.1:9" }, denied: false } as never;
		},
	});
	const pending = r.adapter.startTurn();
	// 门禁还没回来就切号
	r.adapter.switchAccount();
	release?.();
	await assert.rejects(pending, /账号已切换|被取消/);
	assert.equal(r.adapter.pendingLaunches(), 0, "被拒绝的启动快照要清掉");

	// 已启用但缺绑定 → 拒绝（不降级直连）
	const noBind = rig({ egress: async () => ({ enabled: true, env: {}, denied: "代理已启用但没有绑定的节点" }) as never });
	await assert.rejects(noBind.adapter.startTurn(), /代理|节点|环境|隔离|未就绪/);
	noBind.adapter.close();
	r.adapter.close();
});

test("世代账本：过期世代不认领、不记账；切号后旧通知不入新账号", async () => {
	const r = rig();
	const a = await r.adapter.startTurn();
	assert.equal(r.adapter.claimToolCall(a.token, "call-1"), true);
	assert.equal(r.adapter.claimToolCall(a.token, "call-1"), false, "同一工具调用不能认领两次（重放不重跑）");
	assert.equal(r.adapter.recordUsage(a.token), true);
	assert.equal(r.adapter.recordUsage(a.token), false, "同一轮只记一次账");
	assert.equal(r.adapter.beginPrompt(a.token), true);
	r.adapter.switchAccount();
	assert.equal(r.adapter.beginPrompt(a.token), false, "旧世代的轮次不能再开受理窗口");
	assert.equal(r.adapter.claimToolCall(a.token, "call-2"), false, "过期世代不能认领新工具调用");
	assert.equal(r.adapter.recordUsage(a.token), false, "过期世代不能记账");
	// 新世代的轮次照常：能认领、能记账
	const next = await r.adapter.startTurn();
	assert.equal(r.adapter.claimToolCall(next.token, "call-2"), true);
	assert.equal(r.adapter.claimToolCall(next.token, "call-2"), false);
	assert.equal(r.adapter.recordUsage(next.token), true);
	r.adapter.endTurn(next.token);
	r.adapter.close();
});
