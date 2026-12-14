import { ContextRejection } from "../context-rejection.ts";
import { channelCapabilities } from "../channel-capabilities.ts";
import { gatewayErrorResult, projectCliTools, resolveGatewayCall } from "./tool-gateway.ts";
/**
 * 本机命令行工具（claude / codex / 以后的 agy）当 Pi 模型渠道的**共用骨架**（方案 docs/design/cli-models.md §3、§5.3）。
 *
 * 骨架管流程：`streamSimple` 的入口、事件队列、SegmentBuilder 收尾、abort、「工具交回 Pi → 同一轮续接」、
 * 对照表续用、对不上 / 续用失败就重开（把 Pi 上下文渲染成文字）、没有工具的单次请求、onPayload / onResponse / onProviderStreamEvent 钩子。
 * 每家只写自己协议相关的 `CliBackend`：怎么启动并发首条输入、怎么把工具结果和插话交回去、怎么打断、原生事件怎么翻成 `Step`。
 * 加新的一家 = 写一个 `CliBackend`（见 docs/MODULES.md），不要复制这里的流程。
 */
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type Api, type AssistantMessageEventStream, type Message, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "../budget-meter.ts";
import { estimatedPayloadTokens, estimatedSummaryTokens, inputBudget, SUMMARY_INPUT_TOO_LARGE } from "../compaction-budget.ts";
import { inputChars, leadingCliTurnContext, projectCliTurnState, splitTurnMemory, summaryOf, unknownTurnState, withTurnMemory, type CliFrameOptions, type CliFramePrediction, type TurnStateBaseline } from "./context-input.ts";
import type { TokenUsage } from "../../cli-agents/events.ts";
import type { Tool } from "../../cli-agents/tool-bridge.ts";
import { isExtendedThinkingLevel } from "@pi-assistant/shared";
import { conversationOf, matchContinuation, renderFreshInput, thinkingToEffort, toolDefOf, userMessagesToClaude, type ClaudeBlock, type Continuation } from "./convert.ts";
import { SegmentBuilder, type SegmentEvent } from "./segment.ts";
import type { HandleStore } from "./handle-store.ts";
import { channelSummaryHash, makeSyncEntry, messageHash, planTurn, type SyncEntry, type TurnPlan } from "./sync-map.ts";

/** 发给命令行工具的用户输入：纯文字或统一的内容块（文字 / base64 图片） */
export type CliInput = string | ClaudeBlock[];

/** 一次启动的请求（骨架算好，交给 `backend.launch`） */
export interface LaunchRequest {
	contextWindow?: number;
	protectFreshFallback?: boolean;
	signal?: AbortSignal;
	/** Pi 会话键；单次请求（没有工具）没有 */
	key?: string;
	model: string;
	effort?: string;
	/** 请求级服务档位；由支持的后端消费，不参与线程指纹。 */
	serviceTier?: string;
	systemPrompt?: string;
	/** 续用的会话 / 线程 id；没有 = 新开 */
	resumeSessionId?: string;
	input: CliInput;
	/** 宿主冻结的启动上下文（档案 + 单调世代）；后端消费同一份，不自己重冻 */
	ctx?: { scope: string | null; gen: number };
	/** native 协商后无法 load 时的新会话完整输入；不用于任意错误重试。 */
	freshInput: CliInput;
	/** Validate additional backend framing before a protected request can enter RPC. */
	checkFramed?: (input: CliInput, value: unknown, force?: boolean) => void;
	tools: Tool[];
	/** 启动时冻结的账号档案（与 generation 一起绑定一次启动；launchEnv 用它，不再回读当前） */
	scope?: string | null;
	/** 账号档案的单调世代（同一档案切走再切回也会变），启动冻结与最终校验用它识别 A→B→A */
	generation?: number;
	oneShot: boolean;
	sandbox?: CliFrameOptions['piaSandbox'];
	/** 这一轮开始时「模型 + 工具集 + 系统提示」的指纹，结束时写对照表用 */
	composite: string;
	/** 运行自己没了（进程退出）时调用：从进行中表里去掉，之后不能再被续接 */
	forget: (live: CliLive) => void;
}

/** 一个进行中的运行（进程 / 线程）。各家在此基础上加自己的字段。 */
export interface CliLive {
	key?: string;
	/** Captured at launch; never read a later account when settling an old run. */
	accountScope?: string;
	/** 启动时冻结的作用域与世代；世代不同即视为另一个启动，不复用内存句柄。 */
	ctx?: { scope: string | null; gen: number };
	/** 原生事件队列；骨架自己会往里放 `{type:"aborted"}` */
	queue: { push(item: { type: string }): void; next(): Promise<{ type: string }> };
	dead: boolean;
	/** 结束时要执行的清理（取消监听等） */
	offs: Array<() => void>;
	/** 已交给 Pi、等 Pi 执行完工具回来的 toolCall id */
	pendingIds: Set<string>;
	composite: string;
	/** 挂起工具时的摘要；显式整理后重建该执行，避免把旧挂起工具结果交错回填。 */
	summary?: string;
	summaryHash?: string;
	recoveryGeneration?: object;
	protectedContinuation?: boolean;
	modelSelection?: AbortSignal;
}

/** 原生事件翻译出来的「步骤」：骨架按它推进 SegmentBuilder */
export type Step =
	| { type: "content"; ev: SegmentEvent }
	/** `set` = 整个换成这个值；`fallback` = 这一段没有别的用量时才用 */
	| { type: "usage"; usage: TokenUsage; mode: "set" | "fallback" }
	/** 对方已经有响应了（触发一次 `onResponse`） */
	| { type: "responded" }
	/** 这一段以 toolUse 结束，运行保持挂着；`ids` 默认取这一段里交给 Pi 的 toolCall */
	| { type: "tool_use"; ids?: string[] }
	/** 这一轮正常结束；`sessionId` 用来写对照表 */
	| { type: "finish"; reason: "stop" | "length"; sessionId?: string; fallbackUsage?: TokenUsage; remainderUsage?: TokenUsage }
	/** 出错 / 被中止；`resumeFailed`：是「续用的会话找不到」，骨架会改成新开重来一次 */
	| { type: "fail"; reason: "error" | "aborted"; message: string; cause?: unknown; resumeFailed?: boolean; fallbackUsage?: TokenUsage; remainderUsage?: TokenUsage };

/** 每家要实现的协议适配 */
export interface CliBackend<L extends CliLive> {
	/** 界面 / 错误里的名字，如 `Claude Code` */
	label: string;
	/** 重开会话的输入字符预算；当前用户输入始终完整保留。 */
	freshInputMaxChars?: number;
	separateSystemPrompt?: boolean;
	accountScope?(): string | null;
	/** 原生渠道同轮工具回填前也核对工作区等指纹；既有渠道保持原行为。 */
	checkContinuationComposite?: boolean;
	/** 续用判断用的指纹：不一样就不续用旧会话（至少含模型；codex 还含工具集和系统提示） */
	composite(modelId: string, tools: Tool[], systemPrompt: string | undefined, key?: string, sandbox?: CliFrameOptions['piaSandbox']): string;
	/** 启动 / 续用并发出首条输入；失败抛错（message 就是给用户看的中文说明） */
	launch(req: LaunchRequest): Promise<L>;
	/** 宿主在查 handle 那一刻捕获的不可变启动上下文（档案 + 单调世代） */
	launchContext?(): { scope: string | null; gen: number };
	/** 跨异步后复核：与捕获的那份是否已不同（A→B→A 也算不同） */
	contextChanged?(ctx: { scope: string | null; gen: number }): boolean;
	/** Pi 执行完工具回来：先交插话，再把结果回给挂着的那几个调用（`ids` = 之前挂着的 toolCall id） */
	resume(live: L, cont: Continuation, ids: string[], checkFramed?: LaunchRequest["checkFramed"]): Promise<void>;
	/** 打断运行（结束进程 / `turn/interrupt`），尽力而为；不负责从表里删 */
	abort(live: L): void;
	/** 原生事件 → 步骤。`b` 是当前这一段（可读 `toolCallIds` 等） */
	step(live: L, item: { type: string }, b: SegmentBuilder): Step[];
	/** 报错文字是不是「续用的会话找不到」（启动时就抛错的那种） */
	isResumeFailure(message: string): boolean;
	/** 运行结束后的清理（可选）：`oneShot` 的运行也会走到这里 */
	release?(live: L, oneShot: boolean): void;
	/** 本轮是不是「主动让位」（切号停机、宿主换代）：是则保留对照表，下一轮还能按同一档案续用。默认不保留。 */
	keepHandle?(live: L): boolean;
	/** 服务关闭 */
	dispose?(): void;
}

export function createCliChannel<L extends CliLive>(backend: CliBackend<L>, store: HandleStore) {
	const live = new Map<string, L>();
	// The exact sync entry scopes state to a confirmed thread/composite/anchor. Never persist
	// these hashes or inherit them across a reopen (even if a backend reuses an ID).
	const threadState = new WeakMap<SyncEntry, TurnStateBaseline>();
	const pendingState = new WeakMap<L, (sessionId: string) => TurnStateBaseline>();

	/** 一个运行不再进行：从表里去掉、不再被续接、执行清理 */
	function finish(l: L, oneShot = !l.key): void {
		if (l.key && live.get(l.key) === l) live.delete(l.key);
		l.dead = true;
		clearTurnWatch(l);
		for (const off of l.offs) off();
		l.offs = [];
		backend.release?.(l, oneShot);
	}

	function kill(key: string): void {
		const l = live.get(key);
		live.delete(key);
		if (l && !l.dead) {
			backend.abort(l);
			finish(l);
		}
	}

	const selectionWatched = new WeakSet<L>();
	const turnOffs = new WeakMap<L, () => void>();
	function clearTurnWatch(l: L) { turnOffs.get(l)?.(); turnOffs.delete(l); }
	function watch(l: L, signal: AbortSignal | undefined): void {
		const onAbort = () => {
			if (l.dead) return;
			backend.abort(l);
			finish(l); // 之后再有请求不能续接到这个已被中止的运行上
			l.queue.push({ type: "aborted" });
		};
		if (signal?.aborted || l.modelSelection?.aborted) return onAbort();
		const selection = l.modelSelection;
		if (selection && !selectionWatched.has(l)) {
			selectionWatched.add(l);
			selection.addEventListener("abort", onAbort, { once: true });
			l.offs.push(() => selection.removeEventListener("abort", onAbort));
		}
		clearTurnWatch(l);
		if (signal && signal !== selection) {
			signal.addEventListener("abort", onAbort, { once: true });
			turnOffs.set(l, () => signal.removeEventListener("abort", onAbort));
		}
	}

	async function pump(l: L, b: SegmentBuilder, model: Model<Api>, options: SimpleStreamOptions | undefined, ctx: { messages: Message[]; canRetryFresh: boolean }): Promise<"retry-fresh" | undefined> {
		let responded = false, rejectedBatches = 0;
		for (;;) {
			const item = await l.queue.next();
			if (l.modelSelection?.aborted) {
				if (!l.dead) { backend.abort(l); finish(l); }
				if (l.key && backend.keepHandle?.(l) !== true) store.delete(l.key, l.accountScope);
				b.fail("aborted", "模型已切换，旧轮次已停止。");
				return;
			}
			if (item.type === "aborted") {
				if (!l.dead) finish(l);
				if (l.key && backend.keepHandle?.(l) !== true) store.delete(l.key, l.accountScope);
				b.fail("aborted", "已停止");
				return;
			}
			if (item.type !== "exit") await options?.onProviderStreamEvent?.(item, model);
			for (const s of backend.step(l, item, b)) {
				switch (s.type) {
					case "content":
						b.handle(s.ev);
						break;
					case "usage":
						if (s.mode === "set") b.setUsage(s.usage);
						else b.useFallbackUsage(s.usage);
						break;
					case "responded":
						if (!responded) {
							responded = true;
							await options?.onResponse?.({ status: 200, headers: {} }, model);
						}
						break;
					case "tool_use": {
						// Reject in protocol space only; legitimate tools still return to Pi for approval/execution.
						const rejected = b.rejectedGatewayCalls.splice(0);
						const ids = (s.ids ?? b.toolCallIds).filter(id => b.toolCallIds.includes(id));
						if (rejected.length) {
							if (!ids.length && ++rejectedBatches >= 6) {
								backend.abort(l); finish(l); b.fail("error", "能力包工具连续六次调用无效，已停止，请先启用能力并检查参数。"); return;
							}
							const results = new Map(rejected.map(r => [r.id, gatewayErrorResult(r.id, r.error)]));
							try {
								await backend.resume(l, { results, extras: [] }, [...results.keys()], (_input, frame) => {
									options?.signal?.throwIfAborted(); l.modelSelection?.throwIfAborted();
									if (estimatedPayloadTokens(frame) > inputBudget(model, options?.maxTokens)) throw new Error("网关错误回填超过模型容量，已停止。");
								});
							} catch (error) { backend.abort(l); finish(l); b.fail("error", String(error)); return; }
						}
						if (!ids.length) break;
						rejectedBatches = 0;
						l.pendingIds = new Set(ids);
						b.finish("toolUse");
						return;
					}
					case "finish":
						finish(l);
						if (s.fallbackUsage) b.useFallbackUsage(s.fallbackUsage);
						if (s.remainderUsage) b.addUsage(s.remainderUsage);
						b.finish(s.reason);
						if (l.key && s.sessionId) {
							const entry = makeSyncEntry(s.sessionId, l.composite, ctx.messages, b.message, undefined, l.summaryHash);
							const accepted = pendingState.get(l)?.(s.sessionId);
							if (accepted) threadState.set(entry, accepted);
							store.set(l.key, entry, l.accountScope);
						}
						return;
					case "fail":
						finish(l);
						if (l.key && (b.message.content.length || s.resumeFailed || (s.reason === "aborted" && backend.keepHandle?.(l) !== true))) store.delete(l.key, l.accountScope);
						if (s.resumeFailed && ctx.canRetryFresh && !b.message.content.length) return "retry-fresh";
						if (s.fallbackUsage) b.useFallbackUsage(s.fallbackUsage);
						if (s.remainderUsage) b.addUsage(s.remainderUsage);
						b.fail(s.reason, s.message, s.cause);
						return;
				}
			}
		}
	}

	function prepare(model: Model<Api>, context: TranscriptContext, options: CliFrameOptions | undefined) {
		const piTools = getCurrentTools(context.messages);
		// 宿主在查 handle 的那一刻只捕获一次上下文（档案 + 单调世代）：后续读/写对照表、
		// 构造请求、跨 onPayload 异步复核，以及 backend 内部都用这一份，不再重读“当前”。
		// 有 launchContext 的渠道由它给出账号，避免再读一次 accountScope；没有 accountScope
		// 的渠道保持 undefined，显式 null 仍是 null。
		const captured = backend.launchContext?.();
		const hasAccountScope = typeof backend.accountScope === "function";
		const account = captured ? (hasAccountScope ? captured.scope ?? null : undefined) : backend.accountScope?.();
		const launchCtx = captured ?? { scope: account ?? null, gen: 0 };
		const scope = launchCtx.scope && launchCtx.scope !== "legacy" ? launchCtx.scope : "";
		const messages = conversationOf(context.messages);
		const oneShot = piTools.length === 0;
		const key = oneShot ? undefined : (options?.sessionId ?? `h:${messages[0] ? messageHash(messages[0]) : "empty"}`);
		const capabilities = channelCapabilities(model);
		let effort = thinkingToEffort(options?.reasoning);
		if (capabilities.rawEffort) effort = options && "agyEffort" in options ? options.agyEffort : options?.reasoning;
		if (capabilities.passthroughExtendedEffort && !oneShot && isExtendedThinkingLevel(options?.codexEffort)) effort = options.codexEffort;
		const gateway = capabilities.ownsContext && !capabilities.nativeExecution && piTools.some(t => t.name === "activate_tools");
		const deferred = options?.piaDeferredTools;
		const tools = gateway ? projectCliTools(piTools.map(toolDefOf), deferred) : piTools.map(toolDefOf);
		const { systemPrompt, memory } = splitTurnMemory(getCurrentSystemPrompt(context.messages) || undefined);
		const intent = options;
		const recovery = intent?.piaContextRecovery;
		// 对照表按规范化后的空串读写（legacy / 空作用域都是 ""），不能用原始 "legacy" 去查。
		const previous = key ? store.get(key, scope) : undefined;
		const summaryHash = capabilities.tracksCompactionEntry ? channelSummaryHash(messages, intent?.piaCompactionEntry) : undefined;
		const hasSummary = !!summaryOf(messages);
		const summaryChanged = Boolean(summaryHash && summaryHash !== previous?.summaryHash);
		const liveHandle = key ? live.get(key) : undefined;
		// 世代变化后上一世代的内存句柄（含挂起工具 id）不得被这一轮拾取。
		const existing = liveHandle && !(liveHandle.ctx && backend.contextChanged?.(liveHandle.ctx)) ? liveHandle : undefined;
		const matched = existing && !existing.dead ? matchContinuation(messages, existing.pendingIds) : null;
		const baseComposite = account === null || options?.signal?.aborted || intent?.piaModelSelection?.aborted ? undefined : backend.composite(model.id, tools, systemPrompt, key, options?.piaSandbox);
		const composite = account && account !== "legacy" ? JSON.stringify([account, baseComposite]) : baseComposite;
		// Legacy non-gateway channels retain the tool-pack handoff boundary.
		const toolPackHandoff = !gateway && !!existing && existing.composite !== composite && [...(matched?.results.values() ?? [])].some(result => result.toolName === "activate_tools" && !result.isError);
		const cont = existing && existing.composite === composite && (existing.summary ?? "") === summaryOf(messages) && existing.summaryHash === summaryHash ? matched : null;
		const protectedSend = () => recovery || summaryChanged || toolPackHandoff || intent?.piaContextSummary === true;
		const trimLimit = () => protectedSend() || hasSummary ? undefined : backend.freshInputMaxChars;
		let tightened: ClaudeBlock[] | undefined;
		const tightenFresh = (): boolean => {
			if (tightened || oneShot || intent?.piaContextSummary || backend.freshInputMaxChars === undefined || !options?.piaTightenFreshMessages) return Boolean(tightened);
			const full = withTurnMemory(renderFreshInput(messages, undefined, toolPackHandoff), memory);
			if (inputChars(full) <= backend.freshInputMaxChars) return Boolean(tightened);
			const tight = withTurnMemory(renderFreshInput(options.piaTightenFreshMessages(messages), undefined, toolPackHandoff), memory);
			if (inputChars(tight) <= backend.freshInputMaxChars) tightened = tight;
			return Boolean(tightened);
		};
		const freshInput = () => {
			if (tightened) return tightened;
			const limit = trimLimit();
			return withTurnMemory(renderFreshInput(messages, limit === undefined ? undefined : Math.max(0, limit - memory.length), toolPackHandoff), memory);
		};
		const leading = leadingCliTurnContext(messages);
		const project = (plan: TurnPlan) => plan.mode === "fresh"
			? projectCliTurnState(freshInput(), leading)
			: projectCliTurnState(withTurnMemory(plan.input, memory), leading, { baseline: (previous && threadState.get(previous)) ?? (capabilities.nativeExecution ? undefined : unknownTurnState) });
		const choosePlan = (): TurnPlan => {
			const plan: TurnPlan = oneShot ? { mode: "fresh", reason: "单次请求", input: freshInput() } : planTurn(summaryChanged || toolPackHandoff || (existing && existing.composite !== composite) ? undefined : previous, composite!, messages);
			if (!recovery && plan.mode === "resume" && backend.freshInputMaxChars !== undefined && inputChars(project(plan).input) > backend.freshInputMaxChars) {
				return { mode: "fresh", reason: "本轮状态和补发内容超过渠道上限", input: freshInput() };
			}
			return plan;
		};
		const payloadFor = (plan: TurnPlan, input: CliInput): Payload => ({ model: model.id, effort, systemPrompt, resumeSessionId: plan.mode === "resume" ? plan.claudeSessionId : undefined, input, tools: tools.map(t => t.name) });
		const oversizedFresh = () => {
			if (tightened) return;
			if (!oneShot && !hasSummary && backend.freshInputMaxChars !== undefined) {
				const input = withTurnMemory(renderFreshInput(messages, undefined, toolPackHandoff), memory);
				if (inputChars(input) > backend.freshInputMaxChars) return input;
			}
		};
		return { launchCtx, deferred, tightenFresh, gateway, piTools, account, scope, messages, oneShot, key, tools, systemPrompt, intent, recovery, previous, summaryHash, hasSummary, existing, composite, toolPackHandoff, cont, protectedSend, freshInput, project, choosePlan, payloadFor, oversizedFresh, leading };
	}

	function predictFrame(model: Model<Api>, context: TranscriptContext, options?: CliFrameOptions): CliFramePrediction | undefined {
		if (options?.signal?.aborted || options?.piaModelSelection?.aborted) return;
		const p = prepare(model, context, options);
		if (p.account === null || p.existing?.modelSelection?.aborted) return;
		const measure = options?.piaContextSummary ? estimatedSummaryTokens : estimatedPayloadTokens;
		if (p.cont) {
			if (p.existing?.recoveryGeneration !== p.recovery) return;
			const input = userMessagesToClaude([...Array.from(p.cont.results.values(), result => ({ ...result, role: "user" as const })), ...p.cont.extras]);
			const frame = { messages: p.messages, systemPrompt: p.systemPrompt, tools: p.tools };
			return { mode: "continuation", chars: inputChars(input), tokens: options?.piaContextSummary ? estimatedSummaryTokens(frame) : estimateContextTokens(frame, model), frame };
		}
		const plan = p.choosePlan();
		if (plan.mode === "fresh") p.tightenFresh();
		const input = (plan.mode === "fresh" ? p.oversizedFresh() : undefined) ?? p.project(plan).input;
		const frame = { ...p.payloadFor(plan, input), tools: p.tools };
		return { mode: plan.mode, chars: inputChars(input), tokens: measure(frame), frame };
	}

	async function drive(model: Model<Api>, context: TranscriptContext, options: CliFrameOptions | undefined, stream: AssistantMessageEventStream): Promise<void> {
		const p = prepare(model, context, options);
		const { piTools, account, scope, messages, oneShot, key, tools, systemPrompt, intent, recovery, previous, summaryHash, hasSummary, existing, composite, toolPackHandoff, cont, protectedSend, freshInput, project, choosePlan, payloadFor, oversizedFresh, leading } = p;
		const b = new SegmentBuilder(model, stream, new Set(piTools.map(t => t.name)), p.gateway ? (args, active) => resolveGatewayCall(args, active, p.deferred) : undefined);
		if (account === null) return b.fail("error", "Antigravity 当前账号尚未核对，暂不能启动任务。");
		if (options?.signal?.aborted) return b.fail("aborted", "已停止");
		if (intent?.piaModelSelection?.aborted) return b.fail("aborted", "模型已切换，未向旧模型发送请求。");
		const check = (input: CliInput, framing: unknown, { allowRecovery = messages.at(-1)?.role === "user", contextTokens, userInput = true }: { allowRecovery?: boolean; contextTokens?: number; userInput?: boolean } = {}) => {
			options?.signal?.throwIfAborted();
			const chars = typeof input === "string" ? input.length : inputChars(input);
			const measure = intent?.piaContextSummary ? estimatedSummaryTokens : estimatedPayloadTokens;
			// User-message transport limits do not apply to MCP/RPC tool replies.
			if ((userInput && backend.freshInputMaxChars !== undefined && chars > backend.freshInputMaxChars) || (contextTokens ?? measure(framing)) > inputBudget(model, options?.maxTokens)) {
				// Preserve the legacy display marker for fresh inputs. Structured eligibility
				// forbids restarting an executed tool turn or an ongoing recovery.
				const overflow = allowRecovery ? "（context window exceeded）" : "";
				throw new ContextRejection(intent?.piaContextSummary ? SUMMARY_INPUT_TOO_LARGE : recovery ? "历史已整理，本次输入仍超出模型容量，尚未发送。" : `本次发送上下文超出模型容量，尚未发送。${overflow}`, allowRecovery && !intent?.piaContextSummary && !recovery);
			}
		};
		// 同一轮续接也先核对宿主上下文与指纹，避免把结果交给已换工作目录的进程。
		if (key && existing) {
			if (existing.modelSelection?.aborted) {
				kill(key);
				return b.fail("aborted", "模型已切换，未向旧模型回填工具结果。");
			}
			if (cont) {
				if (existing.recoveryGeneration !== recovery) {
					kill(key);
					return b.fail("error", "历史已整理，旧工具轮次不安全，尚未继续发送。");
				}
				const protectContinuation = Boolean(protectedSend() || existing.protectedContinuation);
				if (protectContinuation) {
					try {
						const extra = [...cont.results.values(), ...cont.extras];
						check([{ type: "text", text: extra.flatMap(m => typeof m.content === "string" ? [m.content] : m.content.flatMap(p => p.type === "text" ? [p.text] : [])).join("\n") }], { messages, systemPrompt, tools }, { allowRecovery: false, userInput: false, contextTokens: intent?.piaContextSummary ? undefined : estimateContextTokens({ messages, systemPrompt, tools }, model) });
					} catch (error) { kill(key); return b.fail("error", error instanceof Error ? error.message : String(error), error); }
				}
				b.start();
				watch(existing, options?.signal);
				const ids = [...existing.pendingIds];
				existing.pendingIds = new Set();
				try {
					const ensureActive = () => { existing.modelSelection?.throwIfAborted(); options?.signal?.throwIfAborted(); };
					ensureActive();
					// Some backends send steering best-effort. Don't claim receipt of a new snapshot
					// delivered as steering, and don't alter tool result/steering ordering.
					if (leadingCliTurnContext(cont.extras)) pendingState.set(existing, () => unknownTurnState);
					await backend.resume(existing, cont, ids, (input, frame) => {
						ensureActive();
						if (protectContinuation) check(input, frame, { allowRecovery: false, userInput: false });
					});
				}
				catch (error) { kill(key); return b.fail("error", error instanceof Error ? error.message : String(error), error); }
				await pump(existing, b, model, options, { messages, canRetryFresh: false });
				return;
			}
			kill(key); // 对不上（Pi 重试 / 分支 / 进程已死）：丢掉旧的，当新的一轮
		}

		let plan = choosePlan();
		let started = false;
		for (let attempt = 0; attempt < 2; attempt++) {
			const tightenedFresh = plan.mode === "fresh" && p.tightenFresh();
			if (plan.mode === "fresh" && oversizedFresh()) return b.fail("error", `重开会话的历史超过 ${backend.freshInputMaxChars} 字，先整理上下文再继续（context window exceeded）`);
			const projection = project(plan);
			const base = payloadFor(plan, projection.input);
			const expectedWire = options?.onPayload ? projectionWire(base) : undefined;
			const protectProjection = toolPackHandoff || (hasSummary && plan.mode === "fresh");
			const originalInput = protectProjection && plan.mode === "fresh" ? JSON.stringify(base.input) : undefined;
			const payload = applyPayload(base, await options?.onPayload?.(base, model));
			const unchangedWire = expectedWire === undefined || projectionWire(payload) === expectedWire;
			let l: L;
			let freshHashes: TurnStateBaseline | undefined;
			try {
				if (backend.contextChanged?.(p.launchCtx)) return b.fail("error", "Antigravity 账号已变化，请重新发送。");
				const fresh = freshInput();
				if (payload.resumeSessionId && backend.checkContinuationComposite) freshHashes = projectCliTurnState(fresh, leading).hashes;
				intent?.piaModelSelection?.throwIfAborted();
				if (protectedSend() || protectProjection || tightenedFresh) {
					if (originalInput !== undefined && (payload.resumeSessionId !== undefined || JSON.stringify(payload.input) !== originalInput))
						throw new Error("请求改动了整理后的历史，尚未发送。");
					if (payload.model !== model.id) throw new Error("请求目标已变化，尚未发送。");
					check(payload.input, { ...payload, tools });
					if (backend.checkContinuationComposite && (plan.mode === "fresh" || protectedSend())) check(fresh, { ...payload, input: fresh, tools });
				}
				// Once a resume enters the backend it may have been partially accepted even
				// if it later fails. Keep unchanged hashes, but retry ambiguous sections.
				if (previous && payload.resumeSessionId === previous.claudeSessionId) {
					const before = threadState.get(previous) ?? {};
					const after = projection.hashes;
					threadState.set(previous, after && unchangedWire ? {
						active_projects: before.active_projects === after.active_projects ? before.active_projects : null,
						runtime_handles: before.runtime_handles === after.runtime_handles ? before.runtime_handles : null,
						memory: before.memory === after.memory ? before.memory : null,
					} : unknownTurnState);
				}
				l = await backend.launch({ contextWindow: model.contextWindow, protectFreshFallback: Boolean(protectedSend()), ctx: p.launchCtx, signal: options?.signal && intent?.piaModelSelection ? AbortSignal.any([options.signal, intent.piaModelSelection]) : options?.signal ?? intent?.piaModelSelection, key, model: payload.model, effort: payload.effort, serviceTier: payload.serviceTier, systemPrompt: payload.systemPrompt, resumeSessionId: payload.resumeSessionId, input: payload.input, freshInput: fresh, checkFramed: (input, frame, force) => { intent?.piaModelSelection?.throwIfAborted(); options?.signal?.throwIfAborted(); if (force || protectedSend() || protectProjection || tightenedFresh) check(input, frame); }, tools, oneShot, sandbox: options?.piaSandbox, composite: composite!, forget: (x) => finish(x as L) });
			} catch (e) {
				if (intent?.piaModelSelection?.aborted) return b.fail("aborted", "模型已切换，旧轮次已停止。");
				if (options?.signal?.aborted) return b.fail("aborted", "已停止");
				const msg = e instanceof Error ? e.message : String(e);
				if (!recovery && plan.mode === "resume" && attempt === 0 && backend.isResumeFailure(msg)) {
					if (key) store.delete(key, scope);
					plan = { mode: "fresh", reason: `${backend.label} 找不到要续用的会话`, input: freshInput() };
					continue;
				}
				return b.fail("error", msg, e);
			}
			if (!started) {
				started = true;
				b.start();
			}
			pendingState.set(l, sessionId => {
				if (!unchangedWire) return unknownTurnState;
				if (payload.resumeSessionId && sessionId !== payload.resumeSessionId) {
					// Native ACP can fall back to full freshInput without returning to the core.
					return backend.checkContinuationComposite ? freshHashes ?? unknownTurnState : unknownTurnState;
				}
				return projection.hashes ?? unknownTurnState;
			});
			l.accountScope = scope;
			l.ctx = p.launchCtx;
			l.summary = summaryOf(messages);
			l.summaryHash = summaryHash;
			l.recoveryGeneration = recovery;
			l.protectedContinuation = Boolean(protectedSend());
			l.modelSelection = intent?.piaModelSelection;
			if (key) live.set(key, l);
			watch(l, options?.signal);
			const out = await pump(l, b, model, options, { messages, canRetryFresh: !recovery && plan.mode === "resume" && attempt === 0 });
			if (out !== "retry-fresh") return;
			plan = { mode: "fresh", reason: `${backend.label} 找不到要续用的会话`, input: freshInput() };
		}
	}

	function streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		drive(model, context, options, stream).catch((e) => {
			const b = new SegmentBuilder(model, stream, new Set());
			b.fail("error", `${backend.label} 渠道出错：${e instanceof Error ? e.message : String(e)}`);
		});
		return stream;
	}

	/** 结束全部进行中的运行（服务关闭 / 测试收尾） */
	function disposeAll(): void {
		for (const key of [...live.keys()]) kill(key);
		try { backend.dispose?.(); } finally { store.close?.(); }
	}

	return { streamSimple, predictFrame, separateSystemPrompt: backend.separateSystemPrompt, disposeAll, liveCount: () => live.size, store };
}

/** 发给命令行工具的请求内容（`onPayload` 可看可换） */
interface Payload {
	model: string;
	effort: string | undefined;
	serviceTier?: string;
	systemPrompt: string | undefined;
	resumeSessionId: string | undefined;
	input: CliInput;
	tools: string[];
}

/** 只核对上下文投影字段；Fast 等请求选项不使已确认的热线程状态失效。 */
function projectionWire({ model, effort, systemPrompt, resumeSessionId, input }: Payload): string {
	return JSON.stringify({ model, effort, systemPrompt, resumeSessionId, input });
}

/** 取 onPayload 可能返回的替换内容里我们认得的字段 */
function applyPayload(payload: Payload, replaced: unknown): Payload {
	if (!replaced || typeof replaced !== "object") return payload;
	const r = replaced as Partial<Payload> & { service_tier?: unknown };
	return {
		model: typeof r.model === "string" ? r.model : payload.model,
		effort: r.effort === undefined ? payload.effort : r.effort,
		serviceTier: typeof r.service_tier === "string" && r.service_tier.trim() ? r.service_tier : payload.serviceTier,
		systemPrompt: typeof r.systemPrompt === "string" ? r.systemPrompt : payload.systemPrompt,
		resumeSessionId: r.resumeSessionId === undefined ? payload.resumeSessionId : r.resumeSessionId,
		input: typeof r.input === "string" || Array.isArray(r.input) ? r.input : payload.input,
		tools: payload.tools,
	};
}

export type CliChannel = ReturnType<typeof createCliChannel>;

export { predictCliFrame, registerCliFramePredictor, type CliFrameOptions, type CliFramePrediction, type CliFramePredictor } from "./context-input.ts";
