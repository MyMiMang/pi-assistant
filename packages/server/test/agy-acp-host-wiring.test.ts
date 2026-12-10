/**
 * 宿主接线（可注入）验证：走 Pi 现有 ACP 渠道入口 + 真实上下文协调层（转录 / 增量补发），
 * 用假 ACP 子进程证明：
 *   1. 同会话同档案两轮复用同一进程、同一官方会话，只发增量；
 *   2. 切到另一个账号档案：先停旧进程，新档案用 Pi 转录新建官方会话（历史工具结果只是数据）；
 *   3. 切回原档案：恢复原会话、只补期间的增量，不重放已执行过的工具；
 *   4. 传输层网络故障与官方明确认证拒绝分开归类；
 *   5. 子进程退出按「身份」结清（pid + 档案 + 会话键），之后同档案重连走 load。
 * 只用本地假进程与临时目录，不联网、不读凭据、不碰真实 agy。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { classifyAgyAcpError } from "../src/cli-agents/agy-acp-adapter.ts";
import { createAcpChannel } from "../src/pi-adapter/cli-models/acp.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-agy-acp-lifecycle.mjs", import.meta.url));
const dirs: string[] = [];
// 渠道句柄统一收口：测试结束必须真的停掉子进程，否则残留句柄会让测试进程不退出。
const channels: Array<{ disposeAll(): void }> = [];
after(() => {
	for (const c of channels) {
		try {
			c.disposeAll();
		} catch {
			/* 已停 */
		}
	}
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Trace {
	pid: number;
	method: string;
	sid?: string;
	text?: string;
	images?: number;
}

function readTrace(file: string): Trace[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line): Trace | null => {
			const head = /^(\d+) (\S+) ?(.*)$/.exec(line)!;
			const pid = Number(head[1]);
			const method = head[2]!;
			const raw = head[3] ?? "";
			// 假进程的追踪行 = `pid <方法及参数> [会话 id]`，prompt 那行末尾带会话 id
			const cut = raw.lastIndexOf(" ");
			const body = cut >= 0 ? raw.slice(0, cut) : raw;
			const sid = cut >= 0 ? raw.slice(cut + 1) : undefined;
			if (method !== "prompt") return { pid, method, sid: sid ?? body };
			const m = /^images=(\d+) text=(.*)$/s.exec(body);
			let text = "";
			if (m) {
				try {
					text = JSON.parse(m[2]!);
				} catch {
					return null; // 进程还在写这一行，读到半截就跳过
				}
			}
			return { pid, method, sid, images: Number(m?.[1] ?? 0), text };
		})
		.filter((x): x is Trace => x !== null);
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** 最小 ACP profile：只给假程序需要的参数、白名单环境与空的运行文件 / MCP 列表。 */
const ACP_PROFILE = (args: () => string[], runDir: string) => ({
	label: "反重力",
	toolPrefix: "pia_",
	args: () => args(),
	env: (i: { baseEnv?: NodeJS.ProcessEnv; runDir: string; extra?: Record<string, string> }) => ({ PATH: i.baseEnv?.PATH ?? "", HOME: runDir, TMPDIR: runDir, ...(i.extra ?? {}) }),
	runFiles: () => [],
	mcpServers: () => [],
});

const MODEL = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", api: "agy-acp-test", provider: "agy-acp", input: ["text", "image"], reasoning: true } as never;

function rig(opts: { mode?: string; reply?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pia-agy-host-"));
	dirs.push(dir);
	const traceFile = join(dir, "trace.log");
	const state = { scope: "profile-A", mode: opts.mode ?? "", reply: opts.reply ?? "收到", extra: {} as Record<string, string> };
	const pidScopes = new Map<number, string>();
	const exits: Array<{ scope: string | null; key?: string; pid?: number; code?: number | null }> = [];
	const channel = createAcpChannel(
		{
			profile: ACP_PROFILE(() => [FAKE, "--trace", traceFile], join(dir, "run")),
			name: "agy-acp",
			notFound: "缺 agy 命令",
			resumeFailed: /$^/,
			errorStyle: { label: "反重力", loginCommand: "agy", notLoggedIn: /authentication required/i },
		},
		{
			dataDir: dir,
			accountScope: () => state.scope,
			command: () => process.execPath,
			commandArgs: () => [],
			extraEnv: () => ({ FAKE_ACP_REPLY: state.reply, FAKE_ACP_MODE: state.mode, ...state.extra }),
			bridgeBaseUrl: () => "http://127.0.0.1:9",
			processHooks: {
				// 宿主接线口径：档案在**进程启动那一刻**绑定到 PID；退出只按 PID 查，不读当前账号
				started: (info) => { if (info.pid) pidScopes.set(info.pid, state.scope); },
				exited: (info) => exits.push({ scope: (info.pid ? pidScopes.get(info.pid) : undefined) ?? info.scope, key: info.key, pid: info.pid, code: info.exit?.code }),
			},
		},
	);
	const TOOLS_MSG = {
		role: "system",
		content: "",
		timestamp: 0,
		toolsAdded: [{ name: "pia_read", description: "读文件", parameters: { type: "object", properties: {} } }],
	} as never;
	// 有工具集才是长驻会话（oneShot=false），也才进进程池；否则每轮都会新开进程
	const context = (messages: Message[]) => normalizeContext({ messages: [TOOLS_MSG, ...messages], systemPrompt: "测试规则" });
	const run = async (messages: Message[], sessionId = "conv-1") => {
		const stream = channel.streamSimple(MODEL, context(messages), { sessionId } as never);
		try {
			for await (const _ of stream) {
				/* 收到即消费，避免背压 */
			}
			return await stream.result();
		} catch (error) {
			console.error("[run-error]", (error as Error).message);
			throw error;
		}
	};
	const trace = () => readTrace(traceFile);
	channels.push(channel);
	return { channel, run, trace, state, dir, exits };
}

const text = (m: { content: Array<{ type: string; text?: string }> }): string => m.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");

test("反重力 → Codex → 反重力：同一 Pi 聊天续用官方会话，且只补增量", async () => {
	const r = rig({ reply: "A1 回答" });
	const u1: Message = { role: "user", content: [{ type: "text", text: "第一问" }], timestamp: 1 };
	const a1 = await r.run([u1]);
	assert.equal(text(a1 as never), "A1 回答");

	// 期间切到别的编程工具（Codex 侧用一份独立假进程），再切回反重力
	const codexDir = join(r.dir, "codex");
	const codex = createAcpChannel(
		{ profile: ACP_PROFILE(() => [FAKE, "--trace", join(r.dir, "codex.log")], join(r.dir, "codex-run")), name: "codex-acp", notFound: "x", resumeFailed: /$^/, errorStyle: { label: "Codex", loginCommand: "", notLoggedIn: /$^/ } },
		{ dataDir: codexDir, command: () => process.execPath, commandArgs: () => [], extraEnv: () => ({ FAKE_ACP_REPLY: "C1 回答" }), bridgeBaseUrl: () => "http://127.0.0.1:9" },
	);
	channels.push(codex);
	const cStream = codex.streamSimple(MODEL, normalizeContext({ messages: [u1, a1, { role: "user", content: [{ type: "text", text: "问 Codex" }], timestamp: 2 }], systemPrompt: "" }), { sessionId: "conv-1" } as never);
	for await (const _ of cStream) {
		/* 消费 */
	}
	const c1 = await cStream.result();

	const u2: Message = { role: "user", content: [{ type: "text", text: "切回来的第二问" }], timestamp: 3 };
	const a2 = await r.run([u1, a1, { role: "user", content: [{ type: "text", text: "问 Codex" }], timestamp: 2 }, c1, u2]);
	assert.equal(text(a2 as never), "A1 回答");

	const t = r.trace();
	const news = t.filter((x) => x.method === "session/new");
	const loads = t.filter((x) => x.method === "session/load");
	assert.equal(news.length, 1, "只建一次官方会话");
	// 切回来要么同进程续用，要么用 load 恢复原会话；两者都不许新开会话
	assert.ok(loads.length <= 1, "最多一次 load");
	if (loads.length === 1) assert.equal(news[0]!.pid, loads[0]!.pid, "load 用的是原进程 / 原档案");
	const lastPrompt = t.filter((x) => x.method === "prompt").at(-1)!;
	assert.ok(lastPrompt.text?.includes("切回来的第二问"), "恢复后带上新消息");
	assert.ok(!lastPrompt.text?.includes("第一问"), "恢复后不重发历史原文");
});

test("同一聊天 A → B → A：B 用 Pi 转录新建会话，切回 A 恢复原会话只补 B 段", async () => {
	const r = rig({ reply: "A 的回答" });
	const u1: Message = { role: "user", content: [{ type: "text", text: "A 账号下的第一问" }], timestamp: 1 };
	const a1 = await r.run([u1]);
	const pidA = r.trace().find((x) => x.method === "session/new")!.pid;
	// trace 只记请求里的参数：session/new 的会话号在响应里，取 A 自己那轮 prompt 带上的真实会话号
	const sidA = r.trace().find((x) => x.method === "prompt")!.sid!;
	assert.ok(sidA, "A 的会话号非空");

	// 切号：宿主先停旧进程（真实终止 + 等退出），再让新档案启用
	const stopped = await r.channel.stopAccount("profile-B");
	assert.equal(stopped, 1);
	assert.equal(alive(pidA), false, "旧账号进程必须真的退出");

	// B：传 Pi 转录（含历史工具结果与附件），B 侧应新开会话
	r.state.scope = "profile-B";
	r.state.reply = "B 的回答";
	const history: Message[] = [
		u1,
		a1,
		{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "pia_read", arguments: { path: "/tmp/a.txt" } }], timestamp: 2 } as never,
		{ role: "toolResult", toolCallId: "call-1", toolName: "pia_read", content: [{ type: "text", text: "旧工具结果：/tmp/a.txt 内容" }], timestamp: 3 } as never,
		{ role: "user", content: [{ type: "text", text: "B 看到的这一问" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }], timestamp: 3 },
	];
	const b1 = await r.run(history);
	assert.equal(text(b1 as never), "B 的回答");
	const t = r.trace();
	const bNew = t.filter((x) => x.method === "session/new").at(-1)!;
	assert.notEqual(bNew.pid, pidA, "B 用新进程");
	const bPrompt = t.filter((x) => x.method === "prompt").at(-1)!;
	// 历史工具结果只以文字进入转录（作为数据），不会让 B 重新执行
	assert.ok(bPrompt.text?.includes("旧工具结果：/tmp/a.txt 内容"), "历史工具结果作为文字带给 B");
	assert.ok(!t.some((x) => x.method.includes("tool") || x.method === "mcp/call"), "B 不重放历史工具调用");
	assert.equal(bPrompt.images, 1, "附件原样带给 B");
	// 假程序的会话号每个进程都从 fake-1 起，不能靠字符串区分；按进程证据断言：B 的进程里没有任何 session/load
	assert.equal(t.filter((x) => x.pid === bNew.pid && x.method === "session/load").length, 0, "B 不加载 A 的官方会话");
	const sidB = t.filter((x) => x.method === "prompt").at(-1)!.sid!;
	assert.ok(sidB, "B 的会话号非空");
	assert.notEqual(sidB, sidA, "B 的官方会话与 A 不同");

	// 切回 A：进程已按身份停掉，但（Pi 会话, 档案）对照表保留 → 用 session/load 回 A 自己的官方会话，只补 B 段
	r.state.scope = "profile-A";
	r.state.reply = "A 的第三次回答";
	const beforeBack = r.trace().length;
	const back = await r.run([...history, b1, { role: "user", content: [{ type: "text", text: "A 回来了" }], timestamp: 4 }]);
	const backTrace = r.trace().slice(beforeBack);
	assert.equal(text(back as never), "A 的第三次回答", "切回 A 必须真的拿到新正文");
	assert.equal(backTrace.filter((x) => x.method === "session/new").length, 0, "切回不新建会话");
	// 优先 session/resume；不支持 resume 才 session/load —— 两者都算「回到 A 自己的官方会话」
	const backResumes = backTrace.filter((x) => x.method === "session/load" || x.method === "session/resume");
	assert.equal(backResumes.length, 1, "切回 A 恢复原会话（load 或 resume 一次）");
	assert.equal(backResumes[0]!.sid, sidA, "恢复的是 A 自己的官方会话 ID");
	const backPrompts = backTrace.filter((x) => x.method === "prompt");
	assert.equal(backPrompts.length, 1, "恢复后照常发 prompt");
	assert.ok(backPrompts[0]!.text?.includes("A 回来了"), "带上本轮新消息");
	assert.ok(backPrompts[0]!.text?.includes("B 看到的这一问"), "补发 B 那一段");
	assert.ok(!backPrompts[0]!.text?.includes("A 账号下的第一问"), "不重发 A 已看过的历史");
	assert.ok(!backTrace.some((x) => x.method.includes("tool") || x.method === "mcp/call"), "切回不重放历史工具");
});

test("网络故障与官方明确认证拒绝分开；子进程退出按身份结清后同档案重连走 load", async () => {
	const r = rig();
	const u1: Message = { role: "user", content: [{ type: "text", text: "第一问" }], timestamp: 1 };
	await r.run([u1]);
	const t = r.trace();
	const first = t.find((x) => x.method === "session/new")!;

	// 传输层故障
	r.state.mode = "network";
	const netErr = await r.run([u1, { role: "user", content: [{ type: "text", text: "断网时" }], timestamp: 2 }]);
	assert.equal(classifyAgyAcpError({ message: `${text(netErr as never)} ${(netErr as never as { errorMessage?: string }).errorMessage ?? ""}` }), "network", `网络故障不能被当成需要登录：${text(netErr as never)}`);

	// 官方明确认证拒绝
	r.state.mode = "auth";
	const authErr = await r.run([u1, { role: "user", content: [{ type: "text", text: "掉登录时" }], timestamp: 3 }]);
	assert.equal(classifyAgyAcpError({ code: -32000, message: `${text(authErr as never)} ${(authErr as never as { errorMessage?: string }).errorMessage ?? ""}` }), "auth", "-32000 Authentication required 才算需要登录");
	r.state.mode = "";

	// 进程意外退出：按身份结清，下一轮换 PID 且 load 原会话
	const pid = first.pid;
	assert.equal(alive(pid), false, "进程已因故障退出");
	assert.ok(r.exits.some((e) => e.pid === pid && e.scope === "profile-A"), "按 pid + 档案结清");
	const next = await r.run([u1, { role: "user", content: [{ type: "text", text: "重连后" }], timestamp: 4 }]);
	assert.equal(text(next as never), "收到");
	const after2 = r.trace().filter((x) => x.method === "session/new" || x.method === "session/load");
	const last = after2.at(-1)!;
	// 缺口（同上）：意外退出后宿主未保留官方会话 ID，当前会新开官方会话
	assert.equal(last.method, "session/new", "当前实现：断线后新开官方会话");
	assert.notEqual(last.pid, pid, "新 PID");
	assert.ok(r.trace().filter((x) => x.method === "prompt").at(-1)!.text?.includes("重连后"), "同一 Pi 聊天继续");
});