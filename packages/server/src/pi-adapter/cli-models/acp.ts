/**
 * 通用 ACP（Agent Client Protocol）模型渠道后端：把任何支持 ACP 的本机命令行（OpenCode 等）包装成 Pi 的一个模型渠道。方案 docs/design/acp-cli-models.md。
 * 流程骨架在 `channel-core.ts`，这里只写 ACP 协议适配（`CliBackend`）；每家命令行只给一份 `AcpChannelConfig`（启动方式 `AcpProfile` + 报错样式），
 * 例：`opencode.ts`。加新的一家 = 加一份配置，不要复制这里的流程。
 *
 * - 每个 Pi 会话一个**长驻**的命令行进程（`cli-agents/acp-process.ts`）。brain 关闭自带工具，native 保留原生能力并绑定宿主工作区 / 权限；两者都复用 Pi 工具桥 MCP。
 *   系统提示 / 工具集变了：弃用旧进程重开（配置是进程级的），能 `session/resume` 就续接。模型和思考强度是会话级的，变了不用重开（`session/set_config_option`）。
 * - 模型调工具：工具桥收到 `tools/call`，收齐并行调用后这一段 Pi 消息以 `toolUse` 结束，**调用挂着不回**；
 *   Pi 执行完工具再调 `streamSimple`，骨架发现末尾是这些 toolCall 的 toolResult，就按配对键（MCP 请求 id）回填，命令行接着往下生成。
 * - 插话：ACP 不能把消息并进当前轮，所以附在下一个工具结果文字后面（「[用户插话] …」）；没有挂起的工具时由骨架当作下一条消息。
 * - 停止 = `session/cancel`；跨轮靠对照表 + `session/resume`；空闲 10 分钟进程自己退出。
 * - 用量：ACP 回包可能是整轮累计，优先用实时占用校正异常回报，
 *   所以只有最后一段 Pi 消息有用量（正好是当前上下文大小），中间被工具打断的段没有。cost 一律 0。
 * - 没有工具的请求（Pi 整理上下文时的总结等）：单次跑完就关进程，不进对照表。
 */
import { isAbsolute, join } from "node:path";
import { AcpProcess, type AcpExit, type AcpItem, type AcpProfile, type HandshakeOutcome } from "../../cli-agents/acp-process.ts";
import { toolBridge, type Tool, type ToolBridge } from "../../cli-agents/tool-bridge.ts";
import { createCliChannel, type CliBackend, type CliLive, type LaunchRequest, type Step } from "./channel-core.ts";
import { blocksToAcpPrompt, toolsPromptComposite } from "./convert.ts";
import { EventQueue } from "./event-queue.ts";
import { ProcessPool, releaseProc, resolveToolResults } from "./process-pool.ts";
import { describeCliError, type CliErrorStyle } from "./provider.ts";
import { openChannelHandleStore, type HandleStore } from "./handle-store.ts";
import { getNativeSessionContext, addNativeSessionCleanup } from "./session-context.ts";

/** 每家 ACP 命令行的配置 */
export interface AcpChannelConfig {
	profile: AcpProfile;
	/** 旧渠道默认 brain；native 从已绑定宿主取得工作目录与权限路由。 */
	mode?: "brain" | "native";
	allowOneShotWithoutContext?: boolean;
	freshInputMaxChars?: number;
	/** 仅显式开启的渠道在发首条 prompt 前等待本进程的 Pi 工具目录。 */
	requireMcpReadyBeforePrompt?: boolean;
	mcpReadyGraceMs?: number;
	mcpReadyRetries?: number;
	/** 安装版本 / 隔离策略变更时更新，避免沿用旧线程。 */
	sessionPolicy?: string | (() => string);
	/** 数据目录下的子目录前缀，如 `opencode`：对照表 `<前缀>-sessions.json`、运行目录 `<前缀>-runs`、工作目录 `<前缀>-work` */
	name: string;
	/** 找不到命令时的说明 */
	notFound: string;
	errorStyle: CliErrorStyle;
	/** 匹配「续用的会话找不到」的原文 */
	resumeFailed: RegExp;
}

export interface AcpProcessInfo {
	/** 账号档案（切号渠道用它隔离会话映射与进程池） */
	scope: string | null;
	/** Pi 会话键 */
	key: string | undefined;
	pid: number | undefined;
	sessionId: string | undefined;
	exit?: { code?: number | null; signal?: string | null; aborted?: boolean };
}

export interface AcpDeps {
	sessionPolicy?: AcpChannelConfig["sessionPolicy"];
	onContextWindowObserved?: (modelId: string, contextWindow: number) => void;
	/** 数据目录 */
	dataDir: string;
	/** 账号档案：会话映射与进程池按它隔离；不给 = 沿用现状 */
	accountScope?: () => string | null;
	/** 每次启动前取本次环境（含代理门禁）；抛错即拒绝启动，返回 null = 不带额外环境 */
	launchEnv?: (req: LaunchRequest) => Promise<NodeJS.ProcessEnv | null>;
	/** 账号档案的单调世代：同一档案切走再切回也会变，用于识别 A→B→A（不给 = 只比档案） */
	scopeGeneration?: () => number;
	/** 子进程环境策略：merge（默认，沿用现状）| replace（启动票给的就是完整环境，不合并宿主 baseEnv） */
	envMode?: "merge" | "replace";
	/** 每轮独立桥：不跨轮复用进程，一轮结束同步撤销旧桥受理并退役，下一轮启动前等旧进程退出 */
	retirePerTurn?: boolean;
	/** 进程身份生命周期：宿主据 scope + key + pid 结清，不按全局当前轮 */
	processHooks?: {
		started?: (info: AcpProcessInfo) => void;
		exited?: (info: AcpProcessInfo) => void;
	};
	/** 调用前闸门（按进程身份判定；不给 = 原有行为） */
	toolGate?: (call: { toolUseId: string; name: string; args: unknown }, ctx: { pid: number | undefined; scope: string | null; key: string }) => { content: Array<{ type: "text"; text: string }>; isError?: boolean } | null;
	/** 工具桥地址的前缀，生产里是 `http://127.0.0.1:${config.port}` */
	bridgeBaseUrl: () => string;
	/** 命令行可执行文件；不给就自己找。测试用它换成假命令 */
	command?: () => string | null;
	commandArgs?: () => string[];
	baseEnv?: NodeJS.ProcessEnv;
	/** 额外环境变量（测试选假命令场景用） */
	extraEnv?: () => Record<string, string>;
	collectMs?: number;
	settleMs?: number;
	idleMs?: number;
	/** 测试可换成独立的工具桥登记表 / 对照表 */
	bridge?: ToolBridge;
	store?: HandleStore;
}

type Item = AcpItem | { type: "exit"; exit: AcpExit };

interface AcpLive extends CliLive {
	modelId: string;
	policy: string;
	contextWindow?: number;
	proc: AcpProcess;
	/** 交给 Pi 的 toolCall id → 工具桥的配对键（MCP 请求 id） */
	keyOf: Map<string, string>;
	responded: boolean;
	/** 思考块还开着（文字或工具来了先把它关掉） */
	thinking: boolean;
	/** 这一轮正常结束了（进程可以留着给下一轮用） */
	cleanEnd: boolean;
	cancelPending?: () => void;
}

type AcpBackend = CliBackend<AcpLive> & {
	/** 停掉其他账号档案的常驻进程（切号前先停旧进程）；返回停掉的个数 */
	stopAccount?: (keepScope?: string | null, keepGeneration?: number) => Promise<number>;
};

/** replace 模式：环境必须由启动票完整给出；拿不到就拒绝启动，绝不落回宿主 baseEnv。 */
export function requireLaunchEnv(envMode: "merge" | "replace" | undefined, extra: NodeJS.ProcessEnv | null | undefined, label: string): void {
	if (envMode === "replace" && !extra) throw new Error(`${label} 缺少本次启动的环境（启动票未返回），已拒绝启动`);
}

export interface LaunchCtx { scope: string | null; gen: number }

/** 同一份启动上下文：档案 + 单调世代都相同才算没变（A→B→A 回到同一档案也算变） */
export function sameLaunchCtx(a: LaunchCtx, b: LaunchCtx): boolean {
	return a.scope === b.scope && a.gen === b.gen;
}

function acpBackend(cfg: AcpChannelConfig, deps: AcpDeps): AcpBackend {
	const label = cfg.profile.label;
	const pool = new ProcessPool<AcpProcess>();
	let disposeEpoch = 0;
	// 进程 → 启动时的账号档案（不按“当前”账号判定，避免切号后误认）
	const scopes = new Map<AcpProcess, LaunchCtx>();
	const readCtx = (): LaunchCtx => ({ scope: deps.accountScope?.() ?? null, gen: deps.scopeGeneration?.() ?? 0 });
	const sameCtx = sameLaunchCtx;
	/** 进程是否已过期（按它自己启动时的档案 + 世代判定，不看“当前”） */
	const staleProc = (proc: AcpProcess) => {
		const c = scopes.get(proc);
		return !!c && !sameCtx(c, readCtx());
	};
	/** 同一进程的退出只上报一次：新起与续用两条路径都要能结清，但不能重复结清 */
	const exitReported = new WeakSet<object>();
	/** 因切号被主动停掉的进程：这一轮的对照表要留着，下一轮按同一档案 session/load 续用 */
	const suspended = new WeakSet<AcpProcess>();
	/** 每轮独立桥模式下正在退出的进程：下一轮启动前必须等它真正退出 */
	const dying = new Map<string, Promise<void>>();
	const reportExit = (proc: AcpProcess, key: string | undefined, exit: { code: number | null; signal: string | null; aborted: boolean }, ctx = scopes.get(proc) ?? null) => {
		const scope = ctx?.scope ?? null;
		if (exitReported.has(proc)) return;
		exitReported.add(proc);
		deps.processHooks?.exited?.({ ...info(proc, key), scope, exit });
	};
	const info = (proc: AcpProcess, key: string | undefined): AcpProcessInfo => ({ scope: scopes.get(proc)?.scope ?? null, key, pid: proc.pid, sessionId: proc.sessionId });
	const native = cfg.mode === "native";
	const policy = (p: AcpChannelConfig["sessionPolicy"]) => typeof p === "function" ? p() : p ?? "";
	const sessionPolicy = () => {
		const base = policy(cfg.sessionPolicy), extra = policy(deps.sessionPolicy);
		return extra ? JSON.stringify([base, extra]) : base;
	};
	const withoutContext = (key: string | undefined, tools: readonly unknown[]) => native && cfg.allowOneShotWithoutContext === true && !key && tools.length === 0;
	const nativeContext = (key: string | undefined) => {
		const context = getNativeSessionContext(key);
		if (!context) throw new Error(`${label} 缺少原生会话上下文，无法启动；无工具的单次总结请求不支持原生渠道`);
		if (!isAbsolute(context.workspace)) throw new Error(`${label} 的工作文件夹必须是绝对路径`);
		if (context.isPaused()) throw new Error("电脑操作已暂停，无法启动原生渠道");
		return context;
	};

	return {
		label,
		freshInputMaxChars: cfg.freshInputMaxChars,
		accountScope: deps.accountScope,
		async stopAccount(keepScope?: string | null, keepGeneration?: number): Promise<number> {
			const keep = keepScope === undefined ? (deps.accountScope?.() ?? null) : keepScope;
			const keepGen = keepGeneration === undefined ? undefined : keepGeneration;
			return pool.stopWhere((p) => {
				const c = scopes.get(p);
				const stale = (c?.scope ?? null) !== keep || (keepGen !== undefined && c?.gen !== keepGen);
				if (stale) suspended.add(p);
				return stale;
			});
		},
		launchContext: (): LaunchCtx => readCtx(),
		contextChanged: (ctx: LaunchCtx): boolean => !sameCtx(readCtx(), ctx),
		// 切号停机不算失败：保留（Pi 会话，账号档案）对照表，切回这一档案时原样 session/load 续用
		keepHandle: (l) => suspended.has((l as AcpLive).proc),
		checkContinuationComposite: native,
		// 进程级配置改变后下轮重开。无覆盖时保留原有组合键。
		composite(model, tools, systemPrompt, key) {
			const settings = sessionPolicy();
			const identity = withoutContext(key, tools) ? [model, "native-oneshot", deps.command?.(), settings]
				: native ? [model, "native", nativeContext(key).workspace, deps.command?.(), settings]
				: settings ? [model, settings] : undefined;
			return toolsPromptComposite(identity ? JSON.stringify(identity) : model, tools, systemPrompt);
		},
		// 原生过程可能已有副作用，不因一条报错自动重新发送整轮。
		isResumeFailure: (msg) => !native && cfg.resumeFailed.test(msg),
		async launch(req: LaunchRequest) {
			if (native && !deps.command) throw new Error(`${label} 缺少 Pi 配置的绝对命令路径`);
			const command = deps.command?.() ?? null;
			if (!command) throw new Error(cfg.notFound);
			if (native && !isAbsolute(command)) throw new Error(`${label} 必须使用 Pi 配置的绝对命令路径`);
			const policyAtLaunch = sessionPolicy();
			const oneShotNoContext = req.oneShot === true && withoutContext(req.key, req.tools);
			const context = native && !oneShotNoContext ? nativeContext(req.key) : undefined;
			const prefix = oneShotNoContext ? (req.systemPrompt?.trim() ?? "") : [req.systemPrompt, "你在 Pi 助理中为用户工作。保留你自己的系统指令与原生工具；工作地点是当前助理的工作文件夹。你也可以调用已提供的 Pi 工具使用助理电脑、浏览器、记忆、群聊以及发送文件；这些工具按 Pi 的权限规则执行。原生工具已执行的操作不要再交给 Pi 重复执行。"].filter(Boolean).join("\n\n");
			const prepend = (input: LaunchRequest["input"]) => [...(prefix ? [{ type: "text" as const, text: prefix }] : []), ...(typeof input === "string" ? [{ type: "text" as const, text: input }] : input)];
			const actual = native && !req.resumeSessionId ? prepend(req.input) : req.input;
			const fallback = native && !oneShotNoContext ? prepend(req.freshInput) : undefined;
			const checkFallback = () => { if (fallback) req.checkFramed?.(fallback, { prompt: blocksToAcpPrompt(fallback), tools: req.tools }, true); };
			const deferFallback = !!req.resumeSessionId && !req.protectFreshFallback;
			const check = () => {
				req.checkFramed?.(actual, { prompt: blocksToAcpPrompt(actual), systemPrompt: native ? undefined : req.systemPrompt, tools: req.tools }, native);
				if (!deferFallback && req.resumeSessionId) checkFallback();
			};
			check();
			const needsMcpGate = cfg.requireMcpReadyBeforePrompt === true && req.tools.length > 0;
			const retries = cfg.mcpReadyRetries ?? 2;
			const maxRetries = needsMcpGate && Number.isFinite(retries) ? Math.max(0, Math.floor(retries)) : 0;
			const epoch = disposeEpoch;
			// 账号档案在启动开始那一刻冻结：await 期间切号不得把新档案绑定到旧进程上
			// 一次启动 = 一份不可变上下文（档案 + 单调世代）：环境、复用、最终校验、桥、退出结清都用它
			const launchCtx = req.ctx ?? readCtx();
			const launchScope = launchCtx.scope;
			const scopeChanged = () => !sameCtx(readCtx(), launchCtx);
			const switched = `${label} 的账号在启动过程中已切换，本次启动已取消`;
			const paused = "电脑操作已暂停，无法启动原生渠道";
			const interrupted = (p?: AcpProcess) => {
				if (req.signal?.aborted) return "已停止";
				if ((p && suspended.has(p)) || scopeChanged()) return switched;
				if (context?.isPaused()) return paused;
				if (p?.wasAborted || epoch !== disposeEpoch) return "已停止";
			};
			// take 对不可复用的进程会先 shutdown 并等待 done，未拿到目录的旧桥不能借用。
			let proc = deps.retirePerTurn ? undefined : await pool.take(req.key, req.composite, (p) => {
				const c = scopes.get(p);
				return !!c && sameCtx(c, launchCtx) && !!req.resumeSessionId && p.sessionId === req.resumeSessionId
					&& (!needsMcpGate || p.mcpToolsListed);
			});
			if (proc && scopeChanged()) {
				proc.shutdown();
				throw new Error(`${label} 的账号在续用过程中已切换，本次启动已取消`);
			}
			if (proc) {
				try { check(); } catch (error) { proc.abort(); throw error; }
			}
			const initialInput = proc ? req.input : actual;
			for (let attempt = 1; !proc && attempt <= maxRetries + 1; attempt++) {
				// 每次尝试都等上一进程及其桥退役，用原始会话 id 和冻结的档案重新申请启动票。
				const pending = deps.retirePerTurn && dying.get(req.key ?? "");
				if (pending) await pending;
				check();
				const stopped = needsMcpGate && interrupted();
				if (stopped) throw new Error(stopped);
				const dir = join(deps.dataDir, "cli-models");
				const extra = (await deps.launchEnv?.({ ...req, scope: launchScope, generation: launchCtx.gen })) ?? null;
				const cancelled = needsMcpGate ? interrupted() : scopeChanged() ? switched : undefined;
				if (cancelled) throw new Error(cancelled);
				requireLaunchEnv(deps.envMode, extra, label);
				const fresh = new AcpProcess({
					profile: { ...cfg.profile, ...(native ? { mode: "native" as const } : {}), args: dir => [...(deps.commandArgs?.() ?? []), ...cfg.profile.args(dir)] },
					requestPermission: context ? (params) => (staleProc(fresh) ? Promise.resolve(undefined) : context.requestPermission(params)) : undefined,
					isPaused: context ? () => context.isPaused() : undefined,
					isWaitingForApproval: context ? () => context.isWaitingForApproval?.() ?? false : undefined,
					command,
					runsRoot: join(dir, `${cfg.name}-runs`),
					workDir: context?.workspace ?? join(dir, `${cfg.name}-work`),
					dataDir: deps.dataDir,
					bridgeBaseUrl: deps.bridgeBaseUrl(),
					tools: req.tools as Tool[],
					systemPrompt: req.systemPrompt,
					sessionId: req.resumeSessionId,
					collectMs: deps.collectMs,
					settleMs: deps.settleMs,
					idleMs: deps.idleMs,
					retireAfterTurn: deps.retirePerTurn,
					requireMcpReadyBeforePrompt: needsMcpGate,
					mcpReadyGraceMs: cfg.mcpReadyGraceMs,
					baseEnv: extra ? (deps.envMode === "replace" ? extra : { ...deps.baseEnv, ...extra }) : deps.baseEnv,
					extraEnv: deps.extraEnv?.(),
					bridge: deps.bridge ?? toolBridge,
					toolGate: deps.toolGate,
					scope: launchScope,
					generation: launchCtx.gen,
					key: req.key,
				});
				fresh.start();
				if (deps.retirePerTurn) {
					const k = req.key ?? "";
					const done = fresh.done.then(() => { if (dying.get(k) === done) dying.delete(k); });
					dying.set(k, done);
				}
				scopes.set(fresh, launchCtx);
				pool.add(req.key, fresh, req.composite);
				deps.processHooks?.started?.(info(fresh, req.key));
				void fresh.done.then((exit) => {
					// 先取启动时的档案，再出表：idle exit 也要带着启动档案上报
					const doneCtx = scopes.get(fresh) ?? launchCtx;
					scopes.delete(fresh);
					reportExit(fresh, req.key, { code: exit.code, signal: exit.signal, aborted: exit.aborted }, doneCtx);
				});
				if (context) {
					const off = context.onPause(() => { context.cancelPending?.(); fresh.abort(); });
					void fresh.done.then(off);
					if (req.key) {
						const offCleanup = addNativeSessionCleanup(req.key, () => { context.cancelPending?.(); fresh.abort(); });
						void fresh.done.then(offCleanup);
					}
					if (context.isPaused()) fresh.abort();
				}
				if (!needsMcpGate) { proc = fresh; break; }

				// 此时还没有 live/sink，必须在等待握手期间单独接管取消。
				const abort = () => fresh.abort();
				req.signal?.addEventListener("abort", abort, { once: true });
				let ready: HandshakeOutcome;
				try {
					if (req.signal?.aborted) abort();
					ready = await fresh.waitHandshake();
				} finally {
					req.signal?.removeEventListener("abort", abort);
				}
				const reason = interrupted(fresh);
				if (reason) {
					if (reason === switched) fresh.shutdown();
					else fresh.abort();
					await fresh.done;
					throw new Error(reason);
				}
				if (ready.ok) { proc = fresh; break; }

				// 只有握手成功但没拿到目录才可重试。先撤销旧桥（含所有挂起调用），等进程彻底退出。
				if (ready.mcpNotReady) fresh.bridgeRun.close();
				if (!fresh.dead) fresh.shutdown();
				await fresh.done;
				const stop = interrupted(fresh);
				if (stop) throw new Error(stop);
				if (fresh.exitInfo?.spawnError) throw new Error(`无法启动 ${label}：${fresh.exitInfo.spawnError}`);
				if (!ready.mcpNotReady) throw new Error(describeCliError(cfg.errorStyle, ready.message), { cause: ready.cause });
				if (attempt <= maxRetries) fresh.mcpRetry(attempt + 1, maxRetries + 1);
				else fresh.mcpFailed(attempt);
			}
			if (!proc) throw new Error(`${label} 未能在发送前挂载 Pi 内置工具桥（已重试 ${maxRetries} 次仍未收到工具目录），为避免丢失内置工具已中止本轮，请重新发送。`);
			const queue = new EventQueue<Item | { type: "aborted" }>();
			const l: AcpLive = { modelId: req.model, policy: policyAtLaunch, contextWindow: req.contextWindow, key: req.key, accountScope: launchScope ?? undefined, proc, queue, pendingIds: new Set(), dead: false, offs: [], composite: req.composite, keyOf: new Map(), responded: false, thinking: false, cleanEnd: false, cancelPending: context ? () => context.cancelPending?.() : undefined };
			l.offs.push(
				proc.attach({
					onItem: (i) => { if (staleProc(proc)) return; queue.push(i); },
					onExit: (exit) => {
						// 续用/池里复用的进程也要按身份结清（新起的那条已由 done 上报，这里会去重）
						reportExit(proc, req.key, { code: exit.code, signal: exit.signal, aborted: exit.aborted });
						queue.push({ type: "exit", exit });
						req.forget(l);
					},
				}),
			);
			if (!proc.sendPrompt(blocksToAcpPrompt(initialInput), req.model, req.effort, fallback ? blocksToAcpPrompt(fallback) : undefined, deferFallback ? checkFallback : undefined)) {
				proc.abort();
				for (const off of l.offs) off();
				throw new Error(`${label} 无法接收输入，运行已停止`);
			}
			return l;
		},
		resume: async (l, cont, ids, check) => resolveToolResults(l.keyOf, cont, ids, (key, result) => void l.proc.resolveTool(key, result), check),
		abort: (l) => { l.cancelPending?.(); l.proc.abort(); },
		release: (l, oneShot) => { if (!l.cleanEnd) l.cancelPending?.(); releaseProc(l.proc, l.cleanEnd, oneShot); },
		dispose: () => { disposeEpoch++; pool.disposeAll(); },
		step(l, raw, b): Step[] {
			const item = raw as Item;
			const first: Step[] = l.responded || item.type === "exit" ? [] : [{ type: "responded" }];
			l.responded = true;
			/** 开新内容前先关掉还开着的思考块 */
			const closeThinking = (): Step[] => (l.thinking ? ((l.thinking = false), [{ type: "content", ev: { type: "thinking_end" } }]) : []);
			switch (item.type) {
				case "exit": {
					const x = item.exit;
					if (x.aborted) return [{ type: "fail", reason: "aborted", message: "已停止" }];
					if (x.spawnError) return [{ type: "fail", reason: "error", message: `无法启动 ${label}：${x.spawnError}` }];
					return [{ type: "fail", reason: "error", message: `${label} 进程意外退出（退出码 ${x.code ?? x.signal ?? "未知"}）${x.stderr ? `：${x.stderr}` : ""}`, resumeFailed: !native && cfg.resumeFailed.test(x.stderr) }];
				}
				case "native_tool":
					// pump 已透传原生通知，绝不生成可被 Pi 再执行的 toolCall。
					return [...first, ...closeThinking()];
				case "thinking_delta":
					l.thinking = true;
					return [...first, { type: "content", ev: item }];
				case "text_delta":
					return [...first, ...closeThinking(), { type: "content", ev: item }];
				case "tool_call":
					l.keyOf.set(item.id, item.key);
					return [...first, ...closeThinking(), { type: "content", ev: { type: "tool_call_start", id: item.id, name: item.name } }, { type: "content", ev: { type: "tool_call_end", id: item.id, name: item.name, args: item.args } }];
				case "tools_ready":
					return b.hasToolCalls ? [...first, { type: "tool_use" }] : first;
				case "result": {
					// 配置已变化的旧进程不能污染刚恢复的自动值。
					if (item.context && item.context.size > 0 && l.policy === sessionPolicy())
						deps.onContextWindowObserved?.(l.modelId, item.context.size);
					const resumeFailed = !native && item.isError && cfg.resumeFailed.test(item.text);
					if (item.isError) return [{ type: "fail", reason: "error", message: describeCliError(cfg.errorStyle, item.text), cause: item.cause, resumeFailed }];
					if (item.stopReason === "cancelled") return [{ type: "fail", reason: "error", message: `${label} 提前结束了这一轮` }];
					if (item.stopReason === "refusal") return [{ type: "fail", reason: "error", message: `${label} 里的模型拒绝回答` }];
					l.cleanEnd = true;
					const { input, output, cacheRead, cacheWrite } = item.usage;
					const total = input + output + cacheRead + cacheWrite;
					const used = item.context?.used ?? 0;
					const limit = Math.max(l.contextWindow ?? 0, item.context?.size ?? 0);
					const fallbackUsage = used > 0 && total > used * 1.25 ? { input: used, output: 0, cacheRead: 0, cacheWrite: 0 }
						: native && used <= 0 && limit > 0 && total > limit ? undefined : item.usage;
					return [...first, ...closeThinking(), { type: "finish", reason: item.stopReason === "max_tokens" ? "length" : "stop", sessionId: item.sessionId || l.proc.sessionId, fallbackUsage }];
				}
			}
		},
	};
}

/** 一个 ACP 渠道实例 = 一张进行中运行表 + 一个进程池 + 一张对照表 */
export function createAcpChannel(cfg: AcpChannelConfig, deps: AcpDeps) {
	const backend = acpBackend(cfg, deps);
	const channel = createCliChannel(backend, deps.store ?? openChannelHandleStore({ dataDir: deps.dataDir, channel: cfg.name, legacyJson: join(deps.dataDir, "cli-models", `${cfg.name}-sessions.json`) }));
	return { ...channel, stopAccount: backend.stopAccount! };
}
