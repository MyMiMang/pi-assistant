/**
 * `claude-code` 模型渠道：把本机已登录的 `claude` 包装成 Pi 的一个模型渠道（方案 docs/design/cli-models.md §3、§4）。
 * 流程骨架在 `channel-core.ts`，这里只写 claude 自己的协议适配（`CliBackend`）：
 *
 * - 每轮用户消息起一个 claude 进程（`cli-agents/claude-process.ts`），内置工具全关，只能用 Pi 里的工具（经工具桥 MCP）。
 * - claude 想调工具：这一段 Pi 消息以 `toolUse` 结束，**claude 进程留在「进行中运行」表里**；Pi 执行完工具再调 `streamSimple`，
 *   骨架发现末尾是这些 toolCall 的 toolResult，就按 id 把结果回填，接着把 claude 后续事件流给这次调用。
 * - 跨轮靠 `sync-map.ts` 的对照表 `--resume`；对不上就新开会话，把 Pi 上下文渲染成文字送进去。
 * - 没有工具的请求（Pi 整理上下文时的总结等）：单次跑完，不续用会话、不留 claude 会话记录。
 */
import { prepareClaudeEnv } from "../../claude-egress/guard.ts";
import { buildClaudeEnv } from "../../cli-agents/launch.ts";
import { mkdirSync } from "node:fs";
import { observeClaudeQuotaEvent } from "../../provider-quota/passive.ts";
import { join } from "node:path";
import { ClaudeRun, type ClaudeExit } from "../../cli-agents/claude-process.ts";
import { listClaudeModels } from "../../cli-agents/claude-models.ts";
import { CLAUDE_FALLBACK_MODELS, mergeClaudeModels, type ClaudeModelInfo } from "../../cli-agents/claude-models-parse.ts";
import { managedCliEnv } from "../../cli-agents/managed-env.ts";
import type { ClaudeEvent } from "../../cli-agents/events.ts";
import { toolBridge, type Tool, type ToolBridge } from "../../cli-agents/tool-bridge.ts";
import type { PiModels } from "../index.ts";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "./channel-core.ts";
import { toolResultToMcp, userMessagesToClaude, toolsPromptComposite } from "./convert.ts";
import { EventQueue } from "./event-queue.ts";
import { describeCliError, registerCliProvider, thinkingMapOf } from "./provider.ts";
import { openChannelHandleStore, type HandleStore } from "./handle-store.ts";

export const CLAUDE_CODE_PROVIDER = "claude-code";
/** Pi 的 `api` 字段：自定义流式实现的名字 */
export const CLAUDE_CODE_API = "claude-code-cli";

export interface ClaudeCodeDeps {
	contextOverride?: (modelId: string) => { autoCompactLimit?: number } | undefined;
	onContextWindowObserved?: (modelId: string, limits: { contextWindow: number; maxTokens?: number }) => void;
	/** 数据目录：对照表放 `<dataDir>/cli-models/claude-sessions.json`，没给 cwd 时工作目录放 `<dataDir>/cli-models/work` */
	dataDir: string;
	commandArgs?: () => string[];
	/** 工具桥地址的前缀，生产里是 `http://127.0.0.1:${config.port}` */
	bridgeBaseUrl: () => string;
	/** claude 可执行文件；不给就自己找。测试用它换成假 claude */
	command?: () => string | null;
	/** claude 的工作目录；不给用 `<dataDir>/cli-models/work` */
	cwd?: () => string;
	baseEnv?: NodeJS.ProcessEnv;
	/** 额外环境变量（测试选假 claude 场景用） */
	extraEnv?: () => Record<string, string>;
	/** 用户自定义的模型 ID（并进模型列表）；不给就没有 */
	customModels?: () => string[];
	/** 测试可换成独立的工具桥登记表 */
	bridge?: ToolBridge;
	/** 对照表（默认放数据目录的小 JSON） */
	store?: HandleStore;
}

type Item = ClaudeEvent | { type: "exit"; exit: ClaudeExit };

interface ClaudeLive extends CliLive {
	modelId: string;
	run: ClaudeRun;
	claudeSessionId?: string;
	lastStop?: string;
}

/** claude 报错 → 中文说明，带上原文 */
export const describeClaudeError = (text: string): string => describeCliError({ label: "Claude Code", loginCommand: "claude auth login", notLoggedIn: /not logged in|please run \/login|\/login/i, authFailed: /invalid bearer token|authenticat/i }, text);

const RESUME_FAILED = /no conversation found|session id|could not resume/i;

function claudeBackend(deps: ClaudeCodeDeps): CliBackend<ClaudeLive> {
	return {
		label: "Claude Code",
		composite: toolsPromptComposite,
		async launch(req: LaunchRequest) {
			req.checkFramed?.(req.input, { input: req.input, systemPrompt: req.systemPrompt, tools: req.tools });
			const command = deps.command?.() ?? null;
			if (!command) throw new Error("还没在 Pi 里安装 Claude Code：到 设置 › 模型服务 › 编程工具 里点「安装」，装好后点「登录」。");
			const queue = new EventQueue<Item | { type: "aborted" }>();
			const cwd = (deps.cwd ?? (() => join(deps.dataDir, "cli-models", "work")))();
			mkdirSync(cwd, { recursive: true }); // 目录不存在时 spawn 会报 ENOENT
			const baseEnv = managedCliEnv(deps.dataDir, "claude-code", { baseEnv: deps.baseEnv });
			const compact = req.oneShot ? undefined : deps.contextOverride?.(req.model)?.autoCompactLimit;
			const extra = { ...deps.extraEnv?.(), ...(compact && { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compact) }) };
			const { env, release } = await prepareClaudeEnv(buildClaudeEnv({ baseEnv, command, extra }), { conversation: true, signal: req.signal });
			try {
				req.signal?.throwIfAborted();
				const run = new ClaudeRun({
					command,
					commandArgs: deps.commandArgs?.(),
					cwd,
					bridgeBaseUrl: deps.bridgeBaseUrl(),
					tools: req.tools as Tool[],
					args: { model: req.model, effort: req.effort, resumeSessionId: req.resumeSessionId, systemPrompt: req.systemPrompt, noSessionPersistence: req.oneShot || undefined },
					onEvent: (e) => {
						if (e.type === "rate_limit_event") { observeClaudeQuotaEvent(e); return; }
						queue.push(e);
					},
					preparedEnv: env,
					bridge: deps.bridge ?? toolBridge,
				});
				const lr: ClaudeLive = { modelId: req.model, key: req.key, run, queue, pendingIds: new Set(), dead: false, offs: [], composite: req.composite };
				void run.done.then((exit) => {
					release();
					queue.push({ type: "exit", exit });
					req.forget(lr);
				});
				run.start();
				run.sendUserMessage(req.input);
				return lr;
			} catch (error) { release(); throw error; }
		},
		async resume(lr, cont, ids, checkFramed) {
			const extras = userMessagesToClaude(cont.extras);
			const results = ids.map(id => toolResultToMcp(cont.results.get(id)!));
			checkFramed?.(extras, { extras, results });
			// 插话先写进 stdin：claude 会在工具返回之后、下一次请求之前并入同一轮（实测 6）；先回填结果的话，下一次请求可能已经发出
			if (extras.length) lr.run.sendUserMessage(extras);
			ids.forEach((id, i) => lr.run.resolveTool(id, results[i]));
		},
		abort: (lr) => lr.run.abort(),
		isResumeFailure: () => false,
		step(lr, raw, b): Step[] {
			const item = raw as Item;
			if (item.type === "exit") {
				const x = item.exit;
				if (x.aborted) return [{ type: "fail", reason: "aborted", message: "已停止" }];
				if (x.spawnError) return [{ type: "fail", reason: "error", message: `无法启动 claude：${x.spawnError}` }];
				return [{ type: "fail", reason: "error", message: `Claude Code 进程意外退出（退出码 ${x.code ?? x.signal ?? "未知"}）${x.stderr ? `：${x.stderr}` : ""}` }];
			}
			if (item.type === "init") {
				lr.claudeSessionId ||= item.sessionId;
				return [{ type: "responded" }];
			}
			if (item.type === "result") {
				if (item.modelLimits) deps.onContextWindowObserved?.(lr.modelId, item.modelLimits);
				if (item.isError) return [{ type: "fail", reason: "error", message: describeClaudeError(item.text), resumeFailed: RESUME_FAILED.test(item.text), fallbackUsage: item.usage }];
				return [{ type: "finish", reason: lr.lastStop === "max_tokens" ? "length" : "stop", sessionId: item.sessionId || lr.claudeSessionId, fallbackUsage: item.usage }];
			}
			const steps: Step[] = [{ type: "content", ev: item }];
			if (item.type === "message_end") {
				lr.lastStop = item.stopReason;
				// 这条助理消息里 claude 调了工具：交给 Pi，进程留着等结果
				if (item.stopReason === "tool_use" && b.hasToolCalls) steps.push({ type: "tool_use" });
			}
			return steps;
		},
	};
}

/** 本渠道一个实例 = 一张进行中运行表 + 一张对照表（带上 deps，重新检测时刷新模型列表要用） */
export function createClaudeCodeChannel(deps: ClaudeCodeDeps) {
	return { ...createCliChannel(claudeBackend(deps), deps.store ?? openChannelHandleStore({ dataDir: deps.dataDir, channel: "claude-code", legacyJson: join(deps.dataDir, "cli-models", "claude-sessions.json") })), deps };
}

export type ClaudeCodeChannel = ReturnType<typeof createClaudeCodeChannel>;

/** 向 claude 问模型列表；问不到（没登录、超时、回包没有 models）退回内置三个别名；再并入内置「更多模型」清单和用户自定义 ID，保证已选 opus / sonnet / haiku 的助理照常能用。永不抛错。 */
async function claudeModelList(deps: ClaudeCodeDeps): Promise<ClaudeModelInfo[]> {
	return mergeClaudeModels(await claudeAliasList(deps), deps.customModels?.() ?? []);
}

async function claudeAliasList(deps: ClaudeCodeDeps): Promise<ClaudeModelInfo[]> {
	const command = deps.command?.() ?? null;
	if (!command) return [...CLAUDE_FALLBACK_MODELS];
	try {
		return await listClaudeModels(command, { commandArgs: deps.commandArgs?.(), cwd: (deps.cwd ?? (() => join(deps.dataDir, "cli-models", "work")))(), baseEnv: managedCliEnv(deps.dataDir, "claude-code", { baseEnv: deps.baseEnv }), extraEnv: deps.extraEnv?.() });
	} catch (e) {
		console.warn(`[claude-code] 没取到模型列表，用内置的 opus / sonnet / haiku：${e instanceof Error ? e.message : String(e)}`);
		return [...CLAUDE_FALLBACK_MODELS];
	}
}

/** 向 claude 问模型列表并（重新）注册 `claude-code` 渠道；重新检测时再调一次就刷新列表。 */
export async function registerClaudeCodeModels(models: PiModels, channel: ClaudeCodeChannel): Promise<ClaudeModelInfo[]> {
	const list = await claudeModelList(channel.deps);
	await registerCliProvider(models, {
		id: CLAUDE_CODE_PROVIDER,
		name: "Claude Code（本机）",
		api: CLAUDE_CODE_API,
		baseUrl: "claude-code://local",
		streamSimple: channel.streamSimple as never,
		predictFrame: channel.predictFrame,
		models: list.map((m) => ({
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
			// 思考强度对应 claude --effort 的 low…max；minimal 没有对应档位
			thinkingLevelMap: thinkingMapOf(m.efforts),
			image: true,
			contextWindow: m.contextWindow,
			contextWindowSource: m.contextWindowSource,
			maxTokens: m.maxTokens ?? 64_000,
			maxTokensSource: m.maxTokens ? "official" : "default",
		})),
	});
	return list;
}

/** 创建渠道并注册模型（模型列表向 claude 问一次，问不到退回三个别名）。 */
export async function registerClaudeCodeProvider(models: PiModels, deps: ClaudeCodeDeps): Promise<ClaudeCodeChannel> {
	const channel = createClaudeCodeChannel(deps);
	await registerClaudeCodeModels(models, channel);
	return channel;
}
