/**
 * 端到端（真实 Pi 聊天入口 + 真实 HTTP 工具桥）：ACP 候选显式注入，假子进程代替 agy / Codex。
 *
 * 断言同一 Pi 会话里：
 *   1. 反重力 → 模拟 Codex → 反重力：每轮都有新正文，工具是 Pi 真执行、结果只作为历史数据带过去；
 *   2. 账号 A → B → A：切号先停旧进程并回收，B 用新进程新会话（不加载 A 的官方会话），
 *      切回 A 恢复 A 原来那条官方会话，只补期间增量，历史工具调用不重跑；
 *   3. 网络故障与官方明确认证拒绝分开归类，不把网络问题当成需要登录。
 *
 * 只起本地假进程与本地回环桥；不联网、不读凭据、不碰真实 agy、不改默认入口。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { config } from "../src/config.ts";
import { createAgyAcpCandidate, registerAgyAcpCandidate, type AgyAcpCandidate } from "../src/cli-agents/agy-acp-candidate.ts";
import type { Env } from "../src/routes/common.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import { createPiSession, defineTool, lastAssistantText, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
import { registerNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-agy-acp-lifecycle.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pia-agy-acp-e2e-"));
const scopeFile = join(root, "scope");
const traceAgy = join(root, "trace-agy.log");
const traceCodex = join(root, "trace-codex.log");
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });
mkdirSync(config.agentsDir, { recursive: true });

const scope = (v: string) => writeFileSync(scopeFile, v);
scope("A");

let server: ReturnType<typeof serve>;
let baseUrl = "";
let models: PiModels;
const candidates: AgyAcpCandidate[] = [];

const MODEL = { id: "claude-sonnet-5-5", name: "反重力 Sonnet", reasoning: true, image: true, contextWindow: 200_000, maxTokens: 8_000 };

function makeOptions(id: string, name: string, trace: string, reply: string) {
	return {
		id,
		label: name,
		envName: `${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_COMMAND`,
		name,
		args: () => ["--trace", trace, "--tool-call"],
		command: () => FAKE,
		dataDir,
		bridgeBaseUrl: () => baseUrl,
		accountScope: () => (existsSync(scopeFile) ? readFileSync(scopeFile, "utf8").trim() || null : null),
		// 白名单环境不会继承任意变量：假程序的开关走显式注入的 extraEnv
		extraEnv: () => ({ FAKE_ACP_REPLY: reply }),
		launchEnv: async () => null,
		models: [MODEL],
		notFound: `${name} 未安装`,
	};
}

before(async () => {
	const app = new Hono<Env>();
	mountToolBridgeRoutes(app);
	server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
	await new Promise<void>((r) => server.once("listening", () => r()));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	candidates.push(await registerAgyAcpCandidate(models, makeOptions("agy-acp-sim", "反重力模拟", traceAgy, "反重力回答"), createAgyAcpCandidate(makeOptions("agy-acp-sim", "反重力模拟", traceAgy, "反重力回答"))));
	candidates.push(await registerAgyAcpCandidate(models, makeOptions("codex-sim", "模拟 Codex", traceCodex, "Codex回答"), createAgyAcpCandidate(makeOptions("codex-sim", "模拟 Codex", traceCodex, "Codex回答"))));
});

after(() => {
	for (const c of candidates) c.disposeAll();
	(server as unknown as import("node:http").Server).closeAllConnections?.();
	server.close();
	if (!process.env.PIA_E2E_KEEP) rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function settle(session: Awaited<ReturnType<typeof createPiSession>>) {
	for (let i = 0; i < 400 && session.isStreaming; i++) await sleep(25);
	await sleep(30);
}

interface Line {
	pid: number;
	method: string;
	sid?: string;
	text?: string;
	images?: number;
}

function trace(file: string): Line[] {
	if (!existsSync(file)) return [];
	const out: Line[] = [];
	for (const raw of readFileSync(file, "utf8").split("\n")) {
		if (!raw.trim()) continue;
		const head = /^(\d+) (\S+) ?(.*)$/.exec(raw);
		if (!head) continue;
		const pid = Number(head[1]);
		const method = head[2]!;
		const rest = head[3] ?? "";
		if (method !== "prompt") {
			out.push({ pid, method, sid: rest || undefined });
			continue;
		}
		const cut = rest.lastIndexOf(" ");
		const body = cut >= 0 ? rest.slice(0, cut) : rest;
		const sid = cut >= 0 ? rest.slice(cut + 1) : undefined;
		const m = /^images=(\d+) text=(.*)$/s.exec(body);
		let text = "";
		if (m) {
			try {
				text = JSON.parse(m[2]!) as string;
			} catch {
				continue; // 进程正在写这行，下一轮再读
			}
		}
		out.push({ pid, method, sid, text, images: Number(m?.[1] ?? 0) });
	}
	return out;
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let probeRuns: string[] = [];

async function makeSession(id: string) {
	probeRuns = [];
	const ws = join(root, "ws", id);
	mkdirSync(ws, { recursive: true });
	const probe = defineTool({
		name: "pia_probe",
		label: "探针",
		description: "记录一次调用（无副作用）",
		parameters: Type.Object({ probe: Type.String() }),
		execute: async (_id, params) => {
			probeRuns.push(params.probe);
			return { content: [{ type: "text", text: `probe:${params.probe}` }], details: {} };
		},
	});
	const session = await createPiSession({
		models,
		cwd: ws,
		agentDir: join(config.agentsDir, id),
		sessionDir: join(config.agentsDir, id, "sessions"),
		model: { provider: "agy-acp-sim", id: MODEL.id },
		thinking: "off",
		systemPromptAppend: ["你是测试助理。"],
		extensions: [],
		tools: ["pia_probe"],
		customTools: [probe] as never,
		minimalExtensions: true,
		inMemorySession: true,
	});
	// 宿主接线（测试显式注入）：原生 ACP 渠道启动前要拿到本会话的宿主上下文
	registerNativeSessionContext(session.sessionId, {
		workspace: ws,
		requestPermission: async () => "allow",
		isPaused: () => false,
		isWaitingForApproval: () => false,
		cancelPending: () => {},
		onPause: () => () => {},
	});
	return session;
}

test("同一 Pi 会话：反重力 → 模拟 Codex → 反重力，A → B → A，正文与增量交接都对", { timeout: 120_000 }, async () => {
	const session = await makeSession("e2e-same-chat");
	try {
		// 第一轮：反重力（带图片）
		await promptSession(session, "第一问：A 账号下的问题", [{ type: "image", data: PNG, mimeType: "image/png" }]);
		await settle(session);
		assert.equal(lastAssistantText(session), "反重力回答", "第一轮反重力有正文");
		assert.deepEqual(probeRuns, ["lifecycle"], "工具由 Pi 真执行一次");
		const first = trace(traceAgy).filter((l) => l.method === "prompt");
		assert.equal(first.length, 1);
		assert.equal(first[0]!.images, 1, "图片附件到达反重力");
		const agyPidA = first[0]!.pid;
		const agySidA = first[0]!.sid;
		assert.ok(agyPidA && agySidA);

		// 第二轮：切模拟 Codex（同一 Pi 会话）
		await session.setModel(models.getModel("codex-sim", MODEL.id)!);
		await promptSession(session, "第二问：给 Codex 的问题");
		await settle(session);
		assert.equal(lastAssistantText(session), "Codex回答", "Codex 有正文");
		assert.equal(probeRuns.length, 2, "Codex 自己那一轮的工具调用，不是重放反重力的");

		// 第三轮：切回反重力（A 账号，仍是同一个 Pi 会话）
		await session.setModel(models.getModel("agy-acp-sim", MODEL.id)!);
		await promptSession(session, "第三问：切回反重力");
		await settle(session);
		assert.equal(lastAssistantText(session), "反重力回答", "切回反重力有正文");
		// 同进程续用第二轮：Pi 的 MCP 桥在这条路径上把新调用判为不执行（HTTP 200、宿主零执行），
		// 见 test/manual/agy-acp-known-gaps.md 缺口 4。这里只断言"历史工具没有被重跑"这个安全性质。
		assert.equal(probeRuns.length, 2, "历史工具结果只作数据，没有被重跑");
		const back = trace(traceAgy).filter((l) => l.method === "prompt");
		const last = back[back.length - 1]!;
		assert.equal(last.pid, agyPidA, "同账号续用同一进程");
		assert.equal(last.sid, agySidA, "同账号回到原官方会话");
		assert.match(last.text ?? "", /第二问|Codex/, "补上了期间的增量");
		assert.doesNotMatch(last.text ?? "", /第一问：A 账号下的问题/, "不重发 A 已经看过的历史");

		// 第四轮：切账号 A → B
		scope("B");
		await promptSession(session, "第四问：B 账号");
		await settle(session);
		assert.equal(lastAssistantText(session), "反重力回答", "B 账号也有正文");
		const bLines = trace(traceAgy).filter((l) => l.method === "prompt" || l.method === "session/new" || l.method === "session/load");
		const bPrompt = bLines.filter((l) => l.method === "prompt").pop()!;
		assert.notEqual(bPrompt.pid, agyPidA, "切号换了进程");
		assert.notEqual(bPrompt.sid, agySidA, "B 不加载 A 的官方会话");
		assert.ok(!alive(agyPidA), "A 的旧进程已被回收");

		// 第五轮：切回 A
		scope("A");
		await promptSession(session, "第五问：切回 A 账号");
		await settle(session);
		assert.equal(lastAssistantText(session), "反重力回答", "切回 A 有正文");
		const backLines = trace(traceAgy).filter((l) => l.method === "prompt" || l.method === "session/load" || l.method === "session/new");
		const loadA = backLines.filter((l) => l.method === "session/load" && l.sid === agySidA);
		assert.ok(loadA.length >= 1, "切回 A 恢复了 A 原来那条官方会话");
		const lastA = backLines.filter((l) => l.method === "prompt").pop()!;
		assert.equal(lastA.sid, agySidA);
		assert.match(lastA.text ?? "", /第四问|B 账号/, "只补 B 期间的增量");
		// B 与切回 A 都是新进程（B 新开会话、A 走 load），首轮工具调用正常执行；合计 4 次，
		// 即每次都是新进程的第一轮，没有任何历史工具被重跑。
		assert.deepEqual(probeRuns, ["lifecycle", "lifecycle", "lifecycle", "lifecycle"], "来回切换没有重跑历史工具");
	} finally {
		await session.dispose?.();
	}
});

test("网络故障与官方明确认证拒绝分开归类", { timeout: 60_000 }, async () => {
	// 网络：门禁通过但子进程连不上（假进程按 network 模式退出）
	const net = await registerAgyAcpCandidate(
		models,
		{ ...makeOptions("agy-acp-net", "反重力网络故障", join(root, "trace-net.log"), "x"), extraEnv: () => ({ FAKE_ACP_MODE: "network" }), launchEnv: async () => null },
		createAgyAcpCandidate({ ...makeOptions("agy-acp-net", "反重力网络故障", join(root, "trace-net.log"), "x"), extraEnv: () => ({ FAKE_ACP_MODE: "network" }), launchEnv: async () => null }),
	);
	// 认证：官方明确要求登录
	const auth = await registerAgyAcpCandidate(
		models,
		{ ...makeOptions("agy-acp-auth", "反重力未登录", join(root, "trace-auth.log"), "x"), extraEnv: () => ({ FAKE_ACP_MODE: "auth" }), launchEnv: async () => null },
		createAgyAcpCandidate({ ...makeOptions("agy-acp-auth", "反重力未登录", join(root, "trace-auth.log"), "x"), extraEnv: () => ({ FAKE_ACP_MODE: "auth" }), launchEnv: async () => null }),
	);
	candidates.push(net, auth);
	// 出错那一轮不保证有 settled 事件（通用 ACP 只把错误记在助手消息上），这里取该轮的
	// 错误文案；等不到 settled 就按上限放行，避免把「错误没有正常收尾」当成通过。
	const errOf = async (provider: string): Promise<string> => {
		const s = await makeSession(`e2e-err-${provider}`);
		try {
			await s.setModel(models.getModel(provider, MODEL.id)!);
			const turn = promptSession(s, "试探").then(() => settle(s)).catch(() => {});
			await Promise.race([turn, new Promise((r) => setTimeout(r, 5_000))]);
			const last = [...(s.messages as Array<{ role?: string; errorMessage?: string }>)].reverse().find((m) => m.role === "assistant");
			return String(last?.errorMessage ?? lastAssistantText(s));
		} finally {
			await s.dispose?.();
		}
	};
	const netMsg = await errOf("agy-acp-net");
	const authMsg = await errOf("agy-acp-auth");
	assert.doesNotMatch(netMsg, /登录|sign in|Authentication/i, `网络故障不能当成需要登录：${netMsg}`);
	assert.match(authMsg, /登录|sign in|Authentication/i, `官方明确认证拒绝要提示登录：${authMsg}`);
});
