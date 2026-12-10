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
import { abortSession, createPiSession, defineTool, lastAssistantText, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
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

// 单调世代：每次切号（含 A→B→A 回到同一档案）都推进，宿主据此识别“同一档案的新一代”
let scopeGen = 0;
const scope = (v: string) => { writeFileSync(scopeFile, v); scopeGen += 1; };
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
		scopeGeneration: () => scopeGen,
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

async function makeSession(id: string, provider = "agy-acp-sim") {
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
		model: { provider, id: MODEL.id },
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
		// 常驻进程续用：这一轮的新工具调用必须真正执行一次（不是重放、也不是被当成重复调用拒掉）
		assert.equal(probeRuns.length, 3, "同进程后续轮次的新工具调用真正执行一次");
		assert.deepEqual(probeRuns, ["lifecycle", "lifecycle", "lifecycle"], "历史工具没有被重跑，本轮新调用只执行一次");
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
		// 五次宿主调用 = 反重力首轮 + Codex + 同进程续轮 + B 新进程 + 切回 A 的恢复轮；每轮各一次，没有重跑历史工具
		assert.deepEqual(probeRuns, ["lifecycle", "lifecycle", "lifecycle", "lifecycle", "lifecycle"], "来回切换没有重跑历史工具");
		// 桥的应答必须是真执行结果，不能是「已取消」这种 HTTP 200 的假成功
		const statuses = trace(traceAgy).filter((l) => l.method === "tool-status").map((l) => l.sid ?? "");
		// 反重力侧共 4 轮（首轮、同进程续轮、B、切回 A）；Codex 那轮的应答记在它自己的 trace 里
		assert.equal(statuses.length, 4, "每次反重力工具调用都有一次桥应答");
		for (const raw of statuses) {
			assert.match(raw, /^200 /, "桥应答 HTTP 200");
			assert.doesNotMatch(raw, /已取消/, "HTTP 200 不等于执行成功：不能回「已取消」");
			assert.match(raw, /probe:lifecycle/, "桥回的是真执行结果");
		}
		// 同进程续轮的调用落在原 PID 上，切号后的调用落在新 PID 上
		const promptPids = trace(traceAgy).filter((l) => l.method === "prompt").map((l) => l.pid);
		assert.equal(new Set(promptPids).size, 3, "A 首轮/续轮同 PID，B 与切回 A 各一个新 PID");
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

test("每轮独立桥：轮次结束即退役进程；旧桥被拒、新轮工具各执行一次；宿主基础环境不进入子进程", { timeout: 120_000 }, async () => {
	const t4 = join(root, "trace-retire.log");
	const opts = {
		...makeOptions("agy-acp-retire", "反重力每轮独立", t4, "每轮独立回答"),
		args: () => ["--trace", t4, "--tool-call", "--trace-env", "PIA_HOST_SENTINEL"],
		// 宿主基础环境里放哨兵值：候选走显式替换，哨兵不能出现在子进程里
		baseEnv: () => ({ PIA_HOST_SENTINEL: "leak", PATH: process.env.PATH }),
		retirePerTurn: true,
		scopeGeneration: () => 1,
	};
	const candidate = createAgyAcpCandidate(opts);
	candidates.push(candidate);
	await registerAgyAcpCandidate(models, opts, candidate);
	const session = await makeSession("e2e-retire", "agy-acp-retire");
	try {
		await promptSession(session, "第一轮：需要工具");
		await settle(session);
		assert.equal(lastAssistantText(session), "每轮独立回答");
		assert.deepEqual(probeRuns, ["lifecycle"], "第一轮工具执行一次");
		const envLine = trace(t4).find((l) => l.method === "env");
		assert.ok(envLine, "子进程报告了环境探针");
		assert.match(envLine!.sid ?? "", /PIA_HOST_SENTINEL=absent/, "宿主基础环境的哨兵值没有进入子进程");
		const pid1 = trace(t4).filter((l) => l.method === "prompt")[0]!.pid;

		// 不等旧 PID 退出就直接提交第二轮：新进程必须由「等待旧进程退出」保证，而不是靠测试 sleep
		await promptSession(session, "第二轮：还需要工具");
		await settle(session);
		assert.equal(lastAssistantText(session), "每轮独立回答");
		assert.deepEqual(probeRuns, ["lifecycle", "lifecycle"], "第二轮工具只再执行一次");
		const prompts = trace(t4).filter((l) => l.method === "prompt");
		assert.equal(prompts.length, 2);
		assert.notEqual(prompts[1]!.pid, pid1, "第二轮用新进程与新桥凭据");
		assert.equal(alive(pid1), false, "第二轮启动前旧 PID 已真正退出");

		// 取消：第三轮必须真的拿到 PID 并进入 prompt，再取消；之后第三 PID 与它的桥都失效，下一轮正常
		const pid2 = prompts[1]!.pid;
		const third = promptSession(session, "第三轮：马上取消").catch(() => {});
		for (let i = 0; i < 200 && trace(t4).filter((l) => l.method === "prompt").length < 3; i++) await sleep(20);
		const pid3 = trace(t4).filter((l) => l.method === "prompt")[2]?.pid;
		assert.ok(pid3 && pid3 !== pid2, "第三轮已实际取得新 PID 并进入 prompt");
		assert.equal(alive(pid3!), true, "取消前第三轮进程仍在");
		abortSession(session);
		await third;
		await settle(session);
		for (let i = 0; i < 200 && alive(pid3!); i++) await sleep(20);
		assert.equal(alive(pid3!), false, "取消后第三轮进程同样退役，旧桥随之失效");

		await promptSession(session, "第四轮：取消之后仍要正常");
		await settle(session);
		assert.equal(lastAssistantText(session), "每轮独立回答");
		const prompts4 = trace(t4).filter((l) => l.method === "prompt");
		assert.equal(prompts4.length, 4);
		assert.notEqual(prompts4[3]!.pid, pid3, "取消后的下一轮用新进程与新桥凭据");
		assert.deepEqual(probeRuns, ["lifecycle", "lifecycle", "lifecycle"], "取消那一轮没有执行工具，第四轮只执行一次");
	} finally {
		candidate.disposeAll();
	}
});

test("onPayload 暂停期间切 A→B→A：旧轮不启动、不发 prompt、对照表不坏；新一轮正常", async () => {
	const session = await makeSession("e2e-onpayload-switch");
	await promptSession(session, "第一问：建立会话");
	await settle(session);
	assert.match(lastAssistantText(session), /反重力回答/, "第一轮有正文");
	const promptsBefore = trace(traceAgy).filter((l) => l.method === "prompt").length;
	const initsBefore = trace(traceAgy).filter((l) => l.method === "initialize").length;

	// 用 Pi 公开的 onPayload 钩子在真正发请求前停住
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	let hits = 0;
	const agent = (session as unknown as { agent: { onPayload?: (payload: unknown, model: unknown) => unknown } }).agent;
	const prev = agent.onPayload;
	agent.onPayload = async (payload, model) => {
		if (hits++ === 0) await gate;
		return prev ? prev(payload, model) : payload;
	};

	const paused = promptSession(session, "第二问：暂停中切号");
	for (let i = 0; i < 200 && hits === 0; i++) await sleep(10);
	assert.equal(hits, 1, "旧轮已经进入 onPayload 暂停点");

	// 旧轮还挂着时切 A→B→A（回到同一档案，但世代已推进两代）
	scope("B");
	scope("A");
	release();
	await paused;
	await settle(session);

	const afterSwitch = trace(traceAgy);
	assert.equal(afterSwitch.filter((l) => l.method === "prompt").length, promptsBefore, "旧轮被取消：没有发出任何 prompt");
	assert.equal(afterSwitch.filter((l) => l.method === "initialize").length, initsBefore, "旧轮被取消：没有为它新起进程");

	// 对照表没坏：同一聊天继续对话，照常走 A 的会话并拿到正文
	agent.onPayload = prev;
	await promptSession(session, "第三问：切回后继续");
	await settle(session);
	assert.match(lastAssistantText(session), /反重力回答/, "新一轮正常拿到正文");
	const promptsAfter = trace(traceAgy).filter((l) => l.method === "prompt");
	assert.equal(promptsAfter.length, promptsBefore + 1, "只有新一轮这一次 prompt");
	const last = promptsAfter.at(-1)!;
	// 旧轮被取消时一个字都没发；第二轮的用户文本会作为 Pi 历史的一部分随下一轮增量补发（正常语义）
	assert.ok((last.text ?? "").includes("第三问"), "新一轮的输入确实到达官方会话");
});
