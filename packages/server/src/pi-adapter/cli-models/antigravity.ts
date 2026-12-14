/**
 * `antigravity` 模型渠道：把本机已登录的 Antigravity CLI（`agy`）包装成 Pi 的一个模型渠道，**实验性**（方案 docs/design/cli-models.md §5b）。
 * 流程骨架在 `channel-core.ts`，这里只写 agy 自己的协议适配（`CliBackend`）：
 *
 * - 每个 Pi 会话一个**长驻**的 agy 进程（`cli-agents/agy-process.ts`，启动约 35 秒所以不按轮起）；自带工具全关（工作区自定义代理），
 *   只剩工具桥 MCP 里的 Pi 工具。系统提示 / 工具集 / 模型变了就弃用旧进程、新开会话（历史渲染成文字）；思考强度变了只换进程、续用同一会话。
 * - 模型调工具：工具桥收到 `tools/call`，等 300 毫秒收齐并行调用，这一段 Pi 消息以 `toolUse` 结束，**调用挂着不回**；
 *   Pi 执行完工具再调 `streamSimple`，骨架发现末尾是这些 toolCall 的 toolResult，就按配对键（step_index）回填，agy 接着往下生成。
 * - 插话：agy 不能把消息并进当前轮，所以附在下一个工具结果文字后面（「[用户插话] …」）；没有挂起的工具时由骨架当作下一条消息。
 * - 停止 = SIGINT；跨轮靠对照表 `--conversation`；空闲 10 分钟进程自己退出，下一轮用 `--conversation` 再起。
 * - 不显示思考（agy 没有思考内容）；用量取每个 agent_response 步骤的 usage；cost 一律 0。
 * - 没有工具的请求（Pi 整理上下文时的总结等）：单次跑完就关进程，不进对照表。
 */
import { join } from "node:path";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { createAgyAcpCandidate } from "../../cli-agents/agy-acp-candidate.ts";
import { accountScope, activeAgyRtAccount } from "../../cli-agents/agy-account-journal.ts";
import { agyAccountGate } from "../../cli-agents/agy-account-gate.ts";
import { AgyProcess, type AgyExit, type AgyItem } from "../../cli-agents/agy-process.ts";
import { acquireEgressSlot, prepareAntigravityEgress } from "../../egress/runtime.ts";

/** 当前存活的长驻 agy 进程（旧 stream-json 通道）；换代理时必须全部停掉，避免继续走旧出口。 */
const liveProcesses = new Set<AgyProcess>();
/** 当前存活的正式 ACP 渠道；切号 / 换代理时同样必须停掉它里面的常驻进程。 */
const liveAcpChannels = new Set<{ disposeAll(): void }>();
export function disposeAntigravityProcesses() {
	for (const proc of [...liveProcesses]) { try { proc.abort(); } catch { /* 单个进程收尾失败不影响其他 */ } }
	for (const ch of [...liveAcpChannels]) {
		try { ch.disposeAll(); } catch { /* 停机失败不能阻断其他渠道/整轮请求 */ }
	}
}
import { agyThinkingMap, effortsOf, resolveAgyModel, resolveAgySelection, type AgyFamily } from "../../cli-agents/agy-models.ts";
import { missingAgyUsage, type AgyUsage } from "../../cli-agents/agy-usage.ts";
import { toolBridge, type Tool, type ToolBridge } from "../../cli-agents/tool-bridge.ts";
import type { PiModels } from "../index.ts";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "./channel-core.ts";
import { AGY_IMAGE_HINT, blocksToPlainText, toolsPromptComposite } from "./convert.ts";
import { EventQueue } from "./event-queue.ts";
import { ProcessPool, releaseProc, resolveToolResults } from "./process-pool.ts";
import { describeCliError, registerCliProvider } from "./provider.ts";
import { openChannelHandleStore, type HandleStore } from "./handle-store.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
/** Pi 的 `api` 字段：自定义流式实现的名字 */
import { AGY_INPUT_MAX_CHARS } from "../compaction-budget.ts";

export const ANTIGRAVITY_API = "antigravity-cli";
const catalogs = new WeakMap<PiModels, AgyFamily[]>();
export function agySelectionError(models: PiModels, id: string, effort?: string) {
	const families = catalogs.get(models);
	if (!families) return undefined; // 注册中的渠道由现有等待流程处理。
	try { resolveAgySelection(families, id, effort); } catch (error) { return (error as Error).message; }
}

export function legacyAgySelection(models: PiModels, id: string) {
	try {
		const selection = resolveAgySelection(catalogs.get(models) ?? [], id);
		return selection.source === "legacy-id" ? selection : undefined;
	} catch { return undefined; }
}

export interface AntigravityDeps {
	onContextWindowObserved?: (modelId: string, contextWindow: number) => void;
	/** 数据目录：对照表放 `<dataDir>/cli-models/agy-conversations.json`，运行目录放 `<dataDir>/cli-models/agy-runs/<随机>` */
	dataDir: string;
	/** 工具桥地址的前缀，生产里是 `http://127.0.0.1:${config.port}` */
	bridgeBaseUrl: () => string;
	/** agy 可执行文件；不给就自己找。测试用它换成假 agy */
	command?: () => string | null;
	commandArgs?: () => string[];
	baseEnv?: NodeJS.ProcessEnv;
	/** 额外环境变量（测试选假 agy 场景用） */
	extraEnv?: () => Record<string, string>;
	/** 模型家族（`agy models` 的解析结果）；用来把 Pi 的「模型 + 思考强度」拼成 agy 的完整模型 id */
	families?: AgyFamily[];
	collectMs?: number;
	idleMs?: number;
	/** 测试可换成独立的工具桥登记表 / 对照表 */
	bridge?: ToolBridge;
	store?: HandleStore;
	/**
	 * 正式 ACP 接入（官方 `agy acp`）：给了就走通用 ACP 渠道，不再走旧的 stream-json 进程。
	 * 账号档案、单调世代、启动票由调用方（cli-services）提供，全部来自 Pi 私有账号档案。
	 */
	acp?: {
		accountScope: () => string | null;
		scopeGeneration?: () => number;
		launchEnv: (req: { key?: string; scope?: string | null; generation?: number }) => Promise<NodeJS.ProcessEnv | null>;
		retirePerTurn?: boolean;
		requireMcpReadyBeforePrompt?: boolean;
		mcpReadyGraceMs?: number;
		mcpReadyRetries?: number;
	};
}

type Item = AgyItem | { type: "exit"; exit: AgyExit };

interface AgyLive extends CliLive {
	reported: AgyUsage;
	proc: AgyProcess;
	/** 交给 Pi 的 toolCall id → 工具桥的配对键（step_index） */
	keyOf: Map<string, string>;
	responded: boolean;
	/** 这一轮正常结束了（进程可以留着给下一轮用） */
	cleanEnd: boolean;
	/** 并发槽位按活跃轮次持有，幂等释放；长驻进程空闲退出与本槽位无关 */
	releaseSlot: () => void;
}

/** agy 报错 → 中文说明，带上原文；地区限制单独提示 */
export function describeAgyError(text: string): string {
	const base = describeCliError({ label: "Antigravity", loginCommand: "agy acp --login", loginHint: "请在模型服务中点击登录", notLoggedIn: /sign in|log in|login|not authenticated|unauthenticated|401/i }, text);
	return /location is not supported/i.test(text) ? `${base}（Gemini 模型在部分地区不可用，可以换 Claude 或 GPT-OSS 模型）` : base;
}

const RESUME_FAILED = /conversation[^\n]*(not found|does not exist|no such|unknown|invalid)|(not found|no such|unknown)[^\n]*conversation/i;

function antigravityBackend(deps: AntigravityDeps, state: { families: AgyFamily[] }): CliBackend<AgyLive> {
	const pool = new ProcessPool<AgyProcess>();

	return {
		label: "Antigravity",
		// agy 1.5.4 实测约 7.5 万字符截断；留余量，升级 agy 后复核。
		freshInputMaxChars: AGY_INPUT_MAX_CHARS,
		separateSystemPrompt: true,
		composite: toolsPromptComposite,
		accountScope,
		isResumeFailure: (message) => RESUME_FAILED.test(message),
		async launch(req: LaunchRequest) {
			const input = blocksToPlainText(req.input, AGY_IMAGE_HINT);
			const check = () => req.checkFramed?.(input, { input, systemPrompt: req.systemPrompt, tools: req.tools });
			check();
			const release = agyAccountGate.start();
			if (!release) throw new Error("Antigravity 账号正在切换或尚未核对，暂不能启动任务。");
			/** 进程是这次新建的，agyAccountGate 由 fresh.done 释放；复用池中进程时本槽位不持有 gate。 */
			let gateRetained = false;
			/** 槽位所有权已交给返回的 AgyLive，由它的 abort/release/onExit 释放。 */
			let slotHandedOff = false;
			const slot = await acquireEgressSlot("antigravity");
			let slotReleased = false;
			const releaseSlot = () => { if (slotReleased) return; slotReleased = true; slot(); };
			try {
			const command = deps.command?.() ?? null;
			if (!command) throw new Error("尚未安装 Antigravity，请在模型服务中安装并登录。");
			const model = resolveAgyModel(state.families, req.model, req.effort);
			let proc = await pool.take(req.key, req.composite, (p) => !!req.resumeSessionId && p.conversationId === req.resumeSessionId && p.model === model);
			try { check(); } catch (error) { proc?.abort(); throw error; }
			if (!proc) {
				// 对话长驻进程同样走专属代理；已启用但代理不可用会抛错拦截，绝不回落本机网络。
				const egress = await prepareAntigravityEgress({ purpose: "cli", subject: activeAgyRtAccount()?.subject });
				const fresh = new AgyProcess({
					command,
					commandArgs: deps.commandArgs?.(),
					dataDir: deps.dataDir,
					runsRoot: join(deps.dataDir, "cli-models", "agy-runs"),
					bridgeBaseUrl: deps.bridgeBaseUrl(),
					tools: req.tools as Tool[],
					model,
					systemPrompt: req.systemPrompt,
					conversationId: req.resumeSessionId,
					collectMs: deps.collectMs,
					idleMs: deps.idleMs,
					baseEnv: egress.enabled ? { ...deps.baseEnv, ...egress.env } : deps.baseEnv,
					extraEnv: deps.extraEnv?.(),
					bridge: deps.bridge ?? toolBridge,
				});
				liveProcesses.add(fresh);
				fresh.start();
				gateRetained = true;
				void fresh.done.then(() => { liveProcesses.delete(fresh); egress.release(); release(); });
				release.canRetire(() => !fresh.busy, () => { fresh.shutdown(); return fresh.done; });
				pool.add(req.key, fresh, req.composite);
				proc = fresh;
			}
			const queue = new EventQueue<Item | { type: "aborted" }>();
			const l: AgyLive = { key: req.key, proc, queue, pendingIds: new Set(), dead: false, offs: [], composite: req.composite, keyOf: new Map(), responded: false, cleanEnd: false, reported: {}, releaseSlot };
			l.offs.push(
				proc.attach({
					onItem: (i) => queue.push(i),
					onExit: (exit) => {
						releaseSlot();
						queue.push({ type: "exit", exit });
						req.forget(l);
					},
				}),
			);
			proc.sendUserMessage(input);
			slotHandedOff = true;
			return l;
			} finally { if (!slotHandedOff) releaseSlot(); if (!gateRetained) release(); }
		},
		resume: async (l, cont, ids, check) => resolveToolResults(l.keyOf, cont, ids, (key, result) => void l.proc.resolveTool(key, result), check),
		abort: (l) => { l.releaseSlot(); l.proc.abort(); },
		release: (l, oneShot) => { l.releaseSlot(); return releaseProc(l.proc, l.cleanEnd, oneShot); },
		dispose: () => pool.disposeAll(),
		step(l, raw, b): Step[] {
			const item = raw as Item;
			const first: Step[] = l.responded ? [] : [{ type: "responded" }];
			if (item.type !== "unparsed") l.responded = true;
			switch (item.type) {
				case "exit": {
					const x = item.exit;
					if (x.aborted) return [{ type: "fail", reason: "aborted", message: "已停止" }];
					if (x.spawnError) return [{ type: "fail", reason: "error", message: `无法启动 agy：${x.spawnError}` }];
					const why = x.stderr || "";
					return [{ type: "fail", reason: "error", message: `Antigravity 进程意外退出（退出码 ${x.code ?? x.signal ?? "未知"}）${why ? `：${why}` : ""}`, resumeFailed: RESUME_FAILED.test(why) }];
				}
				case "init":
					return first;
				case "text_delta":
					return [...first, { type: "content", ev: item }];
				case "message_end":
					for (const key of ["input", "output", "cacheRead"] as const) if (item.reported[key] !== undefined) l.reported[key] = item.reported[key];
					return [...first, { type: "content", ev: item.hasUsage ? item : { type: "text_end" } }];
				case "tool_call":
					l.keyOf.set(item.id, item.key);
					return [...first, { type: "content", ev: { type: "tool_call_start", id: item.id, name: item.name } }, { type: "content", ev: { type: "tool_call_end", id: item.id, name: item.name, args: item.args } }];
				case "tools_ready":
					if (!b.hasToolCalls) return first;
					l.reported = {};
					return [...first, { type: "tool_use" }];
				case "result": {
					const remainderUsage = missingAgyUsage(item.remainderUsage, l.reported);
					if (item.isError) return [{ type: "fail", reason: "error", message: describeAgyError(item.text), resumeFailed: RESUME_FAILED.test(item.text), remainderUsage }];
					l.cleanEnd = true;
					return [...first, { type: "finish", reason: "stop", sessionId: item.sessionId || l.proc.conversationId, remainderUsage }];
				}
				default:
					return first; // tool_step / step_error / unparsed：只是旁证
			}
		},
	};
}

/** 本渠道一个实例 = 一张进行中运行表 + 一个进程池 + 一张对照表 */
/**
 * 官方 `agy` 是否支持 ACP（1.5.3 起）。用 `--help` 里是否列出 `acp` 子命令判断：
 * 不联网、不起长驻进程；老版本或测试替身自然回落到原有 CLI 通道，CI 的旧默认行为门禁照旧有效。
 */
const acpSupportCache = new Map<string, { ok: boolean; until: number; stamp: string }>();
let acpCacheEpoch = 0;
const acpSupportFlights = new Map<string, Promise<boolean>>();
const commandStamp = (command: string) => { try { const s = statSync(command); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return "missing"; } };
/** Synchronous construction is cache-only: an unverified command is never launched. */
export function agySupportsAcp(command: string | undefined): boolean {
 const hit = command && acpSupportCache.get(command);
 return !!hit && hit.ok && hit.stamp === commandStamp(command!);
}
export function clearAgyAcpSupportCache(command?: string) {
 acpCacheEpoch++;
 if (command === undefined) { acpSupportCache.clear(); acpSupportFlights.clear(); }
 else {
  acpSupportCache.delete(command);
  for (const key of acpSupportFlights.keys()) if (JSON.parse(key)[0] === command) acpSupportFlights.delete(key);
 }
}
export function agySupportsAcpAsync(command: string | undefined, timeoutMs = 15_000): Promise<boolean> {
 if (!command) return Promise.resolve(false);
 const stamp = commandStamp(command), hit = acpSupportCache.get(command);
 if (hit && hit.stamp === stamp && hit.until > Date.now()) return Promise.resolve(hit.ok);
 const key = JSON.stringify([command, stamp]);
 const flight = acpSupportFlights.get(key); if (flight) return flight;
 const epoch = acpCacheEpoch;
 const result = new Promise<boolean>(resolve => {
  const child = spawn(command, ["--help"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, NO_COLOR: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
  let output = "", bytes = 0, errored = false, timedOut = false, settled = false;
  const collect = (chunk: Buffer) => {
   if (bytes >= 256 * 1024) return;
   const part = chunk.subarray(0, Math.max(0, 256 * 1024 - bytes));
   bytes += part.length; output += part.toString("utf8");
  };
  child.stdout.on("data", collect); child.stderr.on("data", collect);
  let immediate: ReturnType<typeof setImmediate> | undefined;
  const timer = setTimeout(() => {
   if (child.exitCode !== null || child.signalCode !== null) return;
   // Exit notification can itself be queued behind the expired timer after a blocked loop.
   immediate = setImmediate(() => {
    if (settled || child.exitCode !== null || child.signalCode !== null || child.stdout?.readableEnded) return;
    timedOut = true; child.kill("SIGKILL");
   });
  }, timeoutMs); timer.unref();
  const settle = (code: number | null) => {
   if (settled) return;
   settled = true; clearTimeout(timer); clearImmediate(immediate);
   const ok = !errored && !timedOut && code === 0 && /(^|\s)acp(\s|$)/m.test(output);
   if (!timedOut && epoch === acpCacheEpoch) acpSupportCache.set(command, { ok, stamp, until: Date.now() + (ok ? 300_000 : 3000) });
   resolve(ok);
  };
  child.once("error", () => { errored = true; settle(null); });
  child.once("close", settle);
 }).finally(() => { if (acpSupportFlights.get(key) === result) acpSupportFlights.delete(key); });
 acpSupportFlights.set(key, result); return result;
}

export function createAntigravityChannel(deps: AntigravityDeps) {
	const state = { families: deps.families ?? [] };
	// 发布版只走 ACP：不支持就明确报错让用户升级官方 CLI，绝不自动回落旧 CLI 通道。
	if (deps.acp) {
		const command = deps.command?.() ?? undefined;
		if (!agySupportsAcp(command)) {
			throw new Error("官方 agy 不支持 ACP，请升级官方 CLI（需要 1.5.3 及以上）后再使用反重力渠道");
		}
		// 正式路径：官方 ACP（会话映射、进程池、增量交接、每轮独立桥都由通用 ACP 负责）。
		const acp = createAgyAcpCandidate({
			id: ANTIGRAVITY_PROVIDER,
			freshInputMaxChars: AGY_INPUT_MAX_CHARS,
			label: "Antigravity",
			envName: "AGY_ACP_COMMAND",
			name: "agy-acp",
			args: () => ["acp"],
			commandArgs: deps.commandArgs,
			command: () => deps.command?.() ?? null,
			dataDir: deps.dataDir,
			bridgeBaseUrl: deps.bridgeBaseUrl,
			accountScope: deps.acp.accountScope,
			scopeGeneration: deps.acp.scopeGeneration,
			launchEnv: deps.acp.launchEnv,
			baseEnv: () => deps.baseEnv ?? {},
			extraEnv: deps.extraEnv,
			retirePerTurn: deps.acp.retirePerTurn ?? true,
			requireMcpReadyBeforePrompt: deps.acp.requireMcpReadyBeforePrompt ?? true,
			mcpReadyGraceMs: deps.acp.mcpReadyGraceMs,
			mcpReadyRetries: deps.acp.mcpReadyRetries,
			onContextWindowObserved: deps.onContextWindowObserved,
			models: [],
			// 家族 + 思考档位 → 官方 ACP 的模型 id（合并形态如 gemini-4-neon-xhigh；拆分形态原样返回家族）
			resolveModel: (model, effort) => (state.families.length ? resolveAgyModel(state.families, model, effort) : model),
			notFound: "还没在 Pi 里安装 Antigravity：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。",
		});
		const registered = { disposeAll: () => acp.channel.disposeAll() };
		liveAcpChannels.add(registered);
		return {
			...acp.channel,
			setFamilies: (families: AgyFamily[]) => void (state.families = families),
			// 渠道自身被丢弃时同步摘掉登记，避免登记表无限增长（停机仍由 disposeAll 负责）
			disposeAll: () => {
				liveAcpChannels.delete(registered);
				acp.channel.disposeAll();
			},
		};
	}
	const core = createCliChannel(antigravityBackend(deps, state), deps.store ?? openChannelHandleStore({ dataDir: deps.dataDir, channel: "antigravity", legacyJson: join(deps.dataDir, "cli-models", "agy-conversations.json") }));
	return { ...core, setFamilies: (families: AgyFamily[]) => void (state.families = families) };
}

export type AntigravityChannel = ReturnType<typeof createAntigravityChannel>;

/** 用 `agy models` 的结果（重新）注册 `antigravity` 渠道；重新检测时再调一次就刷新列表。 */
/** agy 1.5.4 的 stream-json 输入只收文字块（传图片报「only "text"」，实测）：图片换成这句提示，附件路径在同一条消息的「[附件: …]」里 */
export { AGY_IMAGE_HINT };

export async function registerAntigravityModels(models: PiModels, channel: AntigravityChannel, families: AgyFamily[]): Promise<void> {
	if (!families.length) throw new Error("Antigravity 没有返回任何模型");
	channel.setFamilies(families);
	await registerCliProvider(models, {
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity",
		api: ANTIGRAVITY_API,
		baseUrl: "antigravity://local",
		streamSimple: channel.streamSimple as never,
		predictFrame: channel.predictFrame,
		separateSystemPrompt: channel.separateSystemPrompt,
		models: families.map((f) => ({
			id: f.id,
			name: `Antigravity · ${f.name}`,
			reasoning: effortsOf(f).length > 0,
			thinkingLevelMap: agyThinkingMap(f),
			image: true, // 原图走不了 stdin（只收文字），靠 AGY_IMAGE_HINT 让模型用 look_at_image / read 工具看，工具结果里的图片 agy 会交给模型（实测）
			contextWindow: 200_000,
			maxTokens: 64_000,
		})),
	});
	catalogs.set(models, families);
}

/** 创建渠道并注册模型（模型家族由调用方先问 `agy models` 得到）。 */
export async function registerAntigravityProvider(models: PiModels, deps: AntigravityDeps & { families: AgyFamily[] }): Promise<AntigravityChannel> {
	if (deps.acp) await agySupportsAcpAsync(deps.command?.() ?? undefined);
	const channel = createAntigravityChannel(deps);
	try {
		await registerAntigravityModels(models, channel, deps.families);
	} catch (e) {
		channel.disposeAll();
		throw e;
	}
	return channel;
}
