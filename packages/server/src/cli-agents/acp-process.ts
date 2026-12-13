import { AcpDiagnostics, AcpMcpNotReadyError } from "./acp-diagnostics.ts";
/**
 * 一个长驻的 ACP 命令行进程（OpenCode 等；每个 Pi 会话一个，方案 docs/design/acp-cli-models.md）。
 *
 * 流程：起进程 → `initialize` → `session/new`（或 `session/resume` 续接）带协商传输的 `mcpServers` 指向工具桥（随机令牌放 Authorization 头）
 * → `session/set_config_option` 设模型 / 思考强度 → `session/prompt`（回包才算一轮结束）。JSON-RPC 读写复用 `jsonrpc-stdio.ts`。
 * brain 的 `session/request_permission` 沿用「允许一次」；native 经宿主异步回调，只认本请求提供的一次性选项。
 * 停止 = `session/cancel`（实测约 0.3 秒），再过一会儿关进程；空闲 10 分钟退出；运行目录（里面是带系统提示的配置文件，0700 / 0600）结束一定删，令牌和系统提示都不进命令行。
 *
 * **工具调用只认工具桥收到的 MCP `tools/call`**（工具名 + 参数）：ACP 的 `tool_call` 通知没有能和 MCP 请求配对的 id，并行时两边顺序也不一致（实测）。
 * 桥的配对键 = MCP 请求 id（`rpc-<id>`）。并行收齐：收到第一个 `tools/call` 后，等到「桥收到的数量 ≥ ACP 报告的我们的工具数」且安静了 `settleMs`，
 * 最多等 `collectMs`（300 毫秒，没有依据，要调就调这里）再发一个 `tools_ready`。
 * 本类不碰 Pi；Pi 渠道（`pi-adapter/cli-models/acp.ts`）拿它的条目去拼 Pi 的流。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ACP_IDLE_MS, ACP_TOOL_IDLE_MS, AcpInactivity, type AcpClock } from "./acp-inactivity.ts";
import { nativeMcpServers, nativeMcpTransport } from "./native-mcp.ts";
import { acpUsageOf, configValues, convertAcpUpdate, pickAllowOption, pickEffort, pickOnceOption, type AcpEvent, type NativeAcpToolEvent } from "./acp-events.ts";
import type { TokenUsage } from "./events.ts";
import { RpcClient, type RpcExit } from "./jsonrpc-stdio.ts";
import { toolBridge, type BridgeCall, type BridgeRun, type CallToolResult, type Tool, type ToolBridge } from "./tool-bridge.ts";

/** 收到第一个 `tools/call` 后最多等多久收齐并行调用 */
export const ACP_PARALLEL_WAIT_MS = 300;
/** 桥收到的数量已经不少于 ACP 报告的数量后，再安静多久才算收齐（ACP 报告第二个工具比第一个的 MCP 请求还晚几十毫秒，实测） */
export const ACP_SETTLE_MS = 50;
export { ACP_IDLE_MS, ACP_TOOL_IDLE_MS } from "./acp-inactivity.ts";
/** 取消后等多久再关进程（让它体面收尾） */
const ABORT_GRACE_MS = 1500;
/** 握手阶段每个请求的超时 */
const HANDSHAKE_TIMEOUT_MS = 60_000;

export interface AcpRunFile {
	/** 相对运行目录的路径 */
	path: string;
	content: string;
	/** 文件权限；含系统提示的都是 0600 */
	mode: number;
}

/** 每家命令行的启动方式（纯数据 / 纯函数，实例见 `opencode-launch.ts`） */
export interface AcpProfile {
	/** 缺省保持既有 brain 行为；native 保留工具方原生执行。 */
	mode?: "brain" | "native";
	/** 进程启动前准备专用 home / 工作区配置。 */
	prepare?(input: { workDir: string; dataDir: string; runDir: string }): void;
	/** 有已证实的抑制回放扩展时，由薄 profile 提供。 */
	loadParams?: Record<string, unknown>;
	/** 报错里的名字，如 `OpenCode` */
	label: string;
	/** 我们的工具在 ACP `tool_call` 标题里的前缀，如 `pia_` */
	toolPrefix: string;
	/** 命令行参数（`workDir` = 固定工作目录） */
	args(workDir: string): string[];
	/** 白名单环境；`runDir` = 运行目录（配置文件在里面） */
	env(input: { baseEnv?: NodeJS.ProcessEnv; command: string; dataDir: string; runDir: string; extra?: Record<string, string> }): NodeJS.ProcessEnv;
	/** 要写进运行目录的文件（系统提示等；进程级配置） */
	runFiles(input: { systemPrompt: string | undefined }): AcpRunFile[];
	/** `session/new` 的 `mcpServers`（工具桥） */
	mcpServers(url: string, token: string): unknown[];
	/**
	 * 把 Pi 的模型 id 解析成命令行认识的模型 id（可选）。
	 * 反重力用它把「家族 + 思考档位」拼成 `gemini-4-neon-xhigh` 这类合并 ID；
	 * 不给就是原样使用，其他渠道行为不变。
	 */
	resolveModel?(model: string, effort: string | undefined): string;
}

/** 交给上层的条目：文字 / 思考增量、工具桥收到的调用、「调用收齐了」、一轮的结果 */
export type AcpItem =
	| (NativeAcpToolEvent & { runId: string; sessionId: string })
	| Extract<AcpEvent, { type: "text_delta" | "thinking_delta" }>
	/** `id` 是交给 Pi 的 toolCall id（带进程随机前缀，跨进程不重复）；`key` 是工具桥配对键 */
	| { type: "tool_call"; id: string; key: string; name: string; args: Record<string, unknown> }
	| { type: "tools_ready" }
	/** 一轮结束：`session/prompt` 的回包（或握手 / 提示出错） */
	| { type: "result"; stopReason: string; isError: boolean; text: string; usage: TokenUsage; sessionId: string; context?: { used: number; size: number }; cause?: unknown };

export interface AcpExit extends RpcExit {
	/** 是我们主动中止的（abort） */
	aborted: boolean;
	/** 是空闲到时自己退的 */
	idle: boolean;
}

export type HandshakeOutcome = { ok: true } | { ok: false; mcpNotReady: boolean; message: string; cause?: unknown };

export interface AcpProcessOptions {
	requireMcpReadyBeforePrompt?: boolean;
	mcpReadyGraceMs?: number;
	profile: AcpProfile;
	command: string;
	/** 运行目录的父目录，不存在会建 */
	runsRoot: string;
	/** 固定的工作目录（会话续接要在同一个目录里），不存在会建 */
	workDir: string;
	/** 数据目录（隔离的配置目录在它下面） */
	dataDir: string;
	/** 工具桥地址前缀，如 `http://127.0.0.1:8787` */
	bridgeBaseUrl: string;
	tools: Tool[];
	systemPrompt?: string;
	/** 续用的会话 id（brain: session/resume；native: 协商 loadSession 后 session/load） */
	sessionId?: string;
	collectMs?: number;
	settleMs?: number;
	idleMs?: number;
	/** 每轮独立桥：一轮结束（正常 / 取消）同步撤销桥受理并让进程退役，不跨轮复用 */
	retireAfterTurn?: boolean;
	baseEnv?: NodeJS.ProcessEnv;
	extraEnv?: Record<string, string>;
	/**
	 * 上层绑定的启动环境（可选）：给了就完全替代 `profile.env`。
	 * 反重力用它把环境钉在「这一次启动」的账号 / 世代 / 代理结果快照上；
	 * 没给就是原有行为，其他渠道不受影响。
	 */
	envOverride?: (input: { baseEnv?: NodeJS.ProcessEnv; command: string; dataDir: string; runDir: string; extra?: Record<string, string> }) => NodeJS.ProcessEnv;
	/** 调用前闸门（按进程身份判定，宿主用它拦旧账号/旧进程的调用） */
	toolGate?: (call: BridgeCall, ctx: { pid: number | undefined; scope: string | null; key: string; generation?: number }) => CallToolResult | null;
	/** 启动世代（与 scope 一起构成进程身份；A→B→A 时同一档案也是新世代） */
	generation?: number;
	/** 本进程启动时冻结的账号档案（只读，不随后续切号变化） */
	scope?: string | null;
	/** 会话键（宿主侧标识，闸门据此判定归属） */
	key?: string;
	/** 测试可换成独立的工具桥登记表 */
	bridge?: ToolBridge;
	/** native：宿主异步审批，返回原样 optionId；只接受 allow_once / reject_once。 */
	requestPermission?: (params: unknown, signal: AbortSignal) => Promise<string | undefined>;
	isPaused?: () => boolean;
	/** 等待宿主审批或用户回答时也暂停无事件保护。 */
	isWaitingForApproval?: () => boolean;
	inactivityMs?: number;
	toolInactivityMs?: number;
	clock?: AcpClock;
}

/** 当前这一轮的接收方：每个条目 + 进程退出 */
export interface AcpSink {
	onItem(item: AcpItem): void;
	onExit(exit: AcpExit): void;
}

const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class AcpProcess {
	readonly bridgeRun: BridgeRun;
	/** 进程结束（运行目录已删）后 resolve；不会 reject */
	readonly done: Promise<AcpExit>;
	/** 会话 id：续用时一开始就有，新开的从 `session/new` 得到 */
	sessionId: string | undefined;
	/** 握手 / session 建立完成的信号（测试与上层可等待；不会 reject） */
	get whenReady(): Promise<void> { return this.ready; }
	get mcpToolsListed(): boolean { return this.diagnostics.hasToolsListed; }
	get wasAborted(): boolean { return this.aborted; }
	get exitInfo(): AcpExit | undefined { return this.lastExit; }
	async waitHandshake(): Promise<HandshakeOutcome> {
		await this.handshakeReady;
		if (this.handshakeOutcome.ok && this.dead) return { ok: false, mcpNotReady: false, message: this.aborted ? "已停止" : "握手期间进程已退出" };
		return this.handshakeOutcome;
	}
	mcpRetry(attempt: number, maxAttempts: number) { this.diagnostics.mcpRetry(attempt, maxAttempts); }
	mcpFailed(attempts: number) { this.diagnostics.mcpFailed(attempts); }
	private client: RpcClient | undefined;
	private dir: string | undefined;
	private sink: AcpSink | undefined;
	private ready: Promise<void> = Promise.resolve();
	private aborted = false;
	private idleExit = false;
	private exited = false;
	private handshakeReady = this.ready;
	private handshakeOutcome: HandshakeOutcome = { ok: true };
	private lastExit?: AcpExit;
	private promptRunning = false;
	private maxTimer: NodeJS.Timeout | undefined;
	private settleTimer: NodeJS.Timeout | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	/** 本轮工具调用 key → 轮次序号（回填时核对，拒绝错轮结果） */
	private readonly toolTurns = new Map<string, number>();
	private bridgeTurn = 0;
	private resolveDone!: (e: AcpExit) => void;
	/** 命令行当前的模型 / 思考强度，以及这个模型能选的思考强度 */
	private cur: { model?: string; effort?: string; efforts: string[] } = { efforts: [] };
	/** 这一轮：模型报告的我们的工具数 / 桥收到的调用数；这一批并行调用是否正在收齐 */
	private turn = { acpIds: new Set<string>(), acp: 0, bridge: 0, collecting: false };
	/** 原样 initialize 回包，供上层读取能力和认证方法，不做登录探测。 */
	initializeResult: unknown;
	private acceptingUpdates = false;
	private handshakeDone = false;
	private diagnostics: AcpDiagnostics;
	/** 能力不支持 load 而新建，必须使用上层提供的完整历史输入。 */
	private freshFallback = false;
	private turnContext?: { used: number; size: number };
	private readonly replayTools = new Set<string>();
	private readonly permissions = new Map<number | string, AbortController>();
	private readonly runningNativeTools = new Set<string>();
	private readonly inactivity: AcpInactivity;
	private nativeOptions: Array<{ id: string; category?: unknown; values: string[] }> = [];
	private legacyModels: string[] = [];

	constructor(private readonly opts: AcpProcessOptions) {
		this.sessionId = opts.sessionId;
		this.diagnostics = new AcpDiagnostics(opts.generation, opts.tools.length);
		const toolMs = opts.toolInactivityMs ?? opts.inactivityMs ?? ACP_TOOL_IDLE_MS;
		const timeoutMs = () => this.runningNativeTools.size ? toolMs : opts.inactivityMs ?? ACP_IDLE_MS;
		const waiting = () => this.permissions.size > 0 || this.bridgeRun.pendingCount > 0 || !!opts.isWaitingForApproval?.();
		this.inactivity = new AcpInactivity(timeoutMs, waiting, () => {
			const runningNativeTools = this.runningNativeTools.size;
			this.diagnostics.inactivity({ runningNativeTools, pendingBridgeCalls: this.bridgeRun.pendingCount, timeoutMs: timeoutMs() });
			const message = runningNativeTools
				? "工具执行长时间没有任何新进展，已停止这一轮（常见原因是命令在等待交互输入或已卡住）"
				: "编程工具长时间没有任何动静，已停止这一轮";
			this.abort();
			this.deliverResult(true, message, "inactivity");
		}, opts.clock);
		this.bridgeRun = (opts.bridge ?? toolBridge).register({
			tools: opts.tools, onDiscovery: (event, at, count) => this.diagnostics.discovery(event, at, count),
			callKey: () => undefined,
			onCall: (c) => this.onBridgeCall(c),
			// 调用前闸门按「进程身份」判定：本进程启动时冻结的档案 + 当前 pid + 会话键
			onToolCallGate: opts.toolGate ? (call) => opts.toolGate!(call, { pid: this.client?.pid, scope: opts.scope ?? null, key: opts.key ?? "", generation: opts.generation }) : undefined,
		});
		this.done = new Promise(resolve => { this.resolveDone = resolve; });
	}

	/** 运行目录（运行期间存在，结束后删除）；测试用 */
	get runDir(): string | undefined { return this.dir; }
	get pid(): number | undefined { return this.client?.pid; }
	get dead(): boolean { return this.exited || this.aborted || (!!this.client && !this.client.alive); }
	/** 门禁开启时，尚未 attach 的握手也占用该进程。 */
	get busy(): boolean { return !!this.sink || (!!this.opts.requireMcpReadyBeforePrompt && !this.handshakeDone); }
	private cleanup(): void {
		if (this.dir) rmSync(this.dir, { recursive: true, force: true });
		this.dir = undefined;
	}

	/** 启动进程并在后台握手。只能调一次。 */
	start(): void {
		if (this.client) throw new Error("AcpProcess 已经启动过");
		const o = this.opts;
		try {
			if (o.profile.mode === "native" && !isAbsolute(o.command)) throw new Error("原生 ACP command 必须是绝对路径");
			mkdirSync(o.runsRoot, { recursive: true, mode: 0o700 });
			mkdirSync(o.workDir, { recursive: true, mode: 0o700 });
			const dir = mkdtempSync(join(o.runsRoot, "run-"));
			this.dir = dir;
			chmodSync(dir, 0o700);
			o.profile.prepare?.({ workDir: o.workDir, dataDir: o.dataDir, runDir: dir });
			for (const f of o.profile.runFiles({ systemPrompt: o.systemPrompt })) {
				const full = join(dir, f.path);
				mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
				writeFileSync(full, f.content, { mode: f.mode });
			}
			this.client = new RpcClient({
				label: o.profile.label,
				command: o.command,
				args: o.profile.args(o.workDir),
				cwd: o.workDir,
				env: (o.envOverride ?? o.profile.env)({ baseEnv: o.baseEnv, command: o.command, dataDir: o.dataDir, runDir: dir, extra: o.extraEnv }),
				onNotification: (method, params) => this.onNotification(method, params),
				onRequest: (id, method, params) => this.onServerRequest(id, method, params),
				onExit: (exit) => this.onExit(exit),
			});
			this.client.start();
		} catch (e) {
			this.cleanup();
			this.bridgeRun.close();
			throw e;
		}
		this.ready = this.handshakeReady = this.handshake().catch((cause) => {
			const message = cause instanceof Error ? cause.message : String(cause);
			this.handshakeOutcome = { ok: false, mcpNotReady: cause instanceof AcpMcpNotReadyError, message, cause };
			if (this.sink) this.deliverResult(true, message, "error", undefined, cause);
		});
	}
	private async handshake(): Promise<void> {
		const c = this.client!;
		this.initializeResult = await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, HANDSHAKE_TIMEOUT_MS);
		const native = this.opts.profile.mode === "native";
		const url = `${this.opts.bridgeBaseUrl.replace(/\/+$/, "")}/internal/tool-bridge/${this.bridgeRun.id}`;
		const mcpServers = native ? nativeMcpServers(url, this.bridgeRun.token, this.initializeResult, this.dir!) : this.opts.profile.mcpServers(url, this.bridgeRun.token);
		this.diagnostics.start(this.bridgeRun.id, native ? nativeMcpTransport(this.initializeResult) : "http");
		const params = { cwd: this.opts.workDir, mcpServers };
		const caps = isObj(this.initializeResult) && isObj(this.initializeResult.agentCapabilities) ? this.initializeResult.agentCapabilities : {};
		if (native && this.sessionId && caps.loadSession !== true) {
			this.freshFallback = true;
			this.sessionId = undefined;
		}
		const sessionMethod = this.sessionId ? native ? "session/load" : "session/resume" : "session/new";
		const res = this.sessionId ? await c.request<unknown>(native ? "session/load" : "session/resume", { sessionId: this.sessionId, ...params, ...(native ? this.opts.profile.loadParams : {}) }, HANDSHAKE_TIMEOUT_MS) : await c.request<unknown>("session/new", params, HANDSHAKE_TIMEOUT_MS);
		if (!this.sessionId) this.sessionId = isObj(res) && typeof res.sessionId === "string" ? res.sessionId : undefined;
		if (!this.sessionId) throw new Error("session/new 没有返回会话 id");
		this.learnOptions(isObj(res) ? res.configOptions : undefined);
		this.diagnostics.sessionReady(sessionMethod);
		if (native && isObj(res) && isObj(res.models)) {
			const list = res.models.availableModels;
			this.legacyModels = Array.isArray(list) ? list.filter(isObj).flatMap(m => typeof m.modelId === "string" ? [m.modelId] : []) : [];
			if (typeof res.models.currentModelId === "string") this.cur.model = res.models.currentModelId;
		}
		if (this.opts.requireMcpReadyBeforePrompt && this.opts.tools.length > 0) {
			const ready = await this.diagnostics.waitForToolsList(this.opts.mcpReadyGraceMs ?? 500);
			if (this.dead) return;
			if (!ready) throw new AcpMcpNotReadyError("发送前未收到 Pi 内置工具目录");
		}
		this.handshakeDone = true;
	}

	/** 记下命令行当前的模型和这个模型能选的思考强度 */
	private learnOptions(configOptions: unknown): void {
		if (this.opts.profile.mode === "native") {
			this.nativeOptions = Array.isArray(configOptions) ? configOptions.filter(isObj).filter((o) => typeof o.id === "string").map((o) => ({ id: o.id as string, category: o.category, values: configValues(configOptions, o.id as string)?.values ?? [] })) : [];
		}
		const model = configValues(configOptions, "model");
		if (model) this.cur.model = model.current;
		const effort = configValues(configOptions, "effort");
		if (effort) this.cur = { ...this.cur, effort: effort.current, efforts: effort.values };
	}

	/** 把模型 / 思考强度切到想要的（和当前一样就不发）；模型切不过去是错误，思考强度切不过去不影响对话 */
	private async configure(requested: string, effort: string | undefined): Promise<void> {
		const model = this.opts.profile.resolveModel?.(requested, effort) ?? requested;
		const c = this.client!;
		if (this.opts.profile.mode === "native") {
			const values = this.nativeOptions.find(o => o.category === "model")?.values ?? this.legacyModels;
			const selected = values.includes(model) ? model : values.includes(requested) ? requested : model;
   if (!this.nativeOptions.some(o => o.category === "model") && this.legacyModels.includes(selected) && this.cur.model !== selected) {
    await c.request("session/set_model", { sessionId: this.sessionId, modelId: selected }, HANDSHAKE_TIMEOUT_MS);
    this.cur.model = selected;
   }
			for (const category of ["model", "thought_level"]) {
				const o = this.nativeOptions.find((v) => v.category === category);
				const want = category === "model" ? selected : pickEffort(o?.values ?? [], effort);
				if (!o || !want || !o.values.includes(want)) continue;
				await c.request("session/set_config_option", { sessionId: this.sessionId, configId: o.id, value: want }, HANDSHAKE_TIMEOUT_MS);
			}
			return;
		}
		const set = (configId: string, value: string) => c.request<unknown>("session/set_config_option", { sessionId: this.sessionId, configId, value }, HANDSHAKE_TIMEOUT_MS);
		if (this.cur.model !== model) {
			const res = await set("model", model);
			this.cur.model = model;
			this.learnOptions(isObj(res) ? res.configOptions : undefined);
		}
		const want = pickEffort(this.cur.efforts, effort);
		if (want && want !== this.cur.effort) {
			try {
				const res = await set("effort", want);
				this.cur.effort = want;
				this.learnOptions(isObj(res) ? res.configOptions : undefined);
			} catch {
				// 这个模型不支持这一档：用它当前的
			}
		}
	}
	private deliver(item: AcpItem): void {
		try { this.sink?.onItem(item); } catch { /* 回调出错不能打断读进程输出 */ }
	}
	private endTurn(): void {
		this.acceptingUpdates = false;
		this.inactivity.stop(); this.runningNativeTools.clear();
		this.cancelPermissions();
		this.clearCollect();
	}
	private deliverResult(isError: boolean, text: string, stopReason: string, usage: TokenUsage = emptyUsage(), cause?: unknown): void {
		this.promptRunning = false;
		this.endTurn();
		this.deliver({ type: "result", stopReason, isError, text, usage, sessionId: this.sessionId ?? "", context: this.turnContext, cause });
		if (this.aborted) { if (stopReason !== "inactivity") this.client?.close(); }
		else this.armIdle();
	}

	/**
	 * 供独立 MCP 工具桥判定：这个进程此刻处在哪个阶段。
	 * loading = 握手 / session 建立 / load 重放（这段时间来的工具调用一律不执行）；
	 * prompt = 真正在跑 session/prompt 的受理段；idle = 一轮结束 / 取消之后。
	 */
	get phase(): "loading" | "prompt" | "idle" {
		if (this.acceptingUpdates) return "prompt";
		return this.handshakeDone ? "idle" : "loading";
	}

	/** 往命令行发一轮用户输入（ACP 内容块）。进程已结束返回 false。 */
	sendPrompt(prompt: unknown[], model: string, effort: string | undefined, freshPrompt?: unknown[], checkFallback?: () => void): boolean {
		if (this.dead || !this.client || (this.opts.profile.mode === "native" && (this.promptRunning || this.opts.isPaused?.()))) return false;
		clearTimeout(this.idleTimer);
		this.turn = { acpIds: new Set(), acp: 0, bridge: 0, collecting: false };
		// 每轮更新工具序号，防止重复计数和迟到结果串轮。
		this.bridgeTurn = this.bridgeRun.beginTurn();
		this.toolTurns.clear();
		this.turnContext = undefined; this.runningNativeTools.clear();
		this.promptRunning = true;
		const c = this.client;
		this.ready = this.ready
			.then(async () => {
				if (!this.handshakeOutcome.ok || this.dead || !this.sessionId) return;
				await this.configure(model, effort);
				if (this.aborted || this.opts.isPaused?.()) { this.abort(); return; }
				if (this.freshFallback && !freshPrompt) throw new Error("原生 ACP 不支持 load，需上层提供完整历史和首条人设以新建会话");
				if (this.freshFallback) checkFallback?.();
				this.diagnostics.prompt();
				const pending = c.request<unknown>("session/prompt", { sessionId: this.sessionId, prompt: this.freshFallback ? freshPrompt : prompt }, 0);
				this.freshFallback = false;
				this.acceptingUpdates = true;
				if (this.opts.profile.mode === "native") this.inactivity.start();
				const res = await pending;
				if (!this.promptRunning) return;
				const r = isObj(res) ? res : {};
				this.deliverResult(false, "", typeof r.stopReason === "string" ? r.stopReason : "end_turn", acpUsageOf(r.usage));
			})
			.catch((e) => {
				if (!this.exited) this.deliverResult(true, e instanceof Error ? e.message : String(e), "error", undefined, e);
			});
		return true;
	}
	private onNotification(method: string, params: unknown): void {
		const update = isObj(params) && isObj(params.update) ? params.update : undefined;
		if (this.opts.profile.mode === "native") {
			if (isObj(params) && params.sessionId !== undefined && params.sessionId !== this.sessionId) return;
			this.inactivity.activity();
			if (!this.acceptingUpdates && update && typeof update.toolCallId === "string") this.replayTools.add(update.toolCallId);
			if (!this.acceptingUpdates || this.aborted || (update && typeof update.toolCallId === "string" && this.replayTools.has(update.toolCallId))) return;
		}
		if (method !== "session/update" || (isObj(params) && this.sessionId && params.sessionId !== this.sessionId)) return;
		for (const ev of convertAcpUpdate(params, this.opts.profile.toolPrefix, this.opts.profile.mode)) {
			if (ev.type === "our_tool_call") {
				if (!this.turn.acpIds.has(ev.id)) {
					this.turn.acpIds.add(ev.id);
					this.turn.acp++;
					this.recheckCollect();
				}
			} else if (ev.type === "native_tool") {
				if (ev.status === "completed" || ev.status === "failed" || update?.status === "cancelled" || update?.status === "canceled") this.runningNativeTools.delete(ev.id);
				else if (ev.update === "start" || ev.status === "pending" || ev.status === "in_progress") this.runningNativeTools.add(ev.id);
				this.inactivity.activity();
				this.deliver({ ...ev, runId: this.bridgeRun.id, sessionId: this.sessionId ?? "" });
			} else if (ev.type === "context") {
				if (ev.used > 0 || ev.size > 0) this.turnContext = { used: ev.used, size: ev.size };
			} else this.deliver(ev);
		}
	}

	/** 权限经模式分别处理；读写文件等未声明的客户端能力统一回「不支持」。 */
	private onServerRequest(id: number | string, method: string, params: unknown): void {
		const c = this.client;
		if (!c) return;
		if (this.opts.profile.mode === "native") this.inactivity.activity();
		if (method === "session/request_permission" && this.opts.profile.mode === "native") {
			void this.nativePermission(id, params);
		} else if (method === "session/request_permission") {
			const optionId = pickAllowOption(isObj(params) ? params.options : undefined);
			c.respond(id, { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
		} else c.respondError(id, { code: -32601, message: `不支持的方法：${method}` });
	}
	private async nativePermission(id: number | string, params: unknown): Promise<void> {
		const c = this.client!;
		const options = isObj(params) ? params.options : undefined;
		const reject = pickOnceOption(options, "reject_once");
		const respond = (optionId?: string) => c.respond(id, { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
		if (this.permissions.has(id)) return;
		if (this.dead || !this.acceptingUpdates || !isObj(params) || params.sessionId !== this.sessionId || !isObj(params.toolCall) || typeof params.toolCall.toolCallId !== "string" || this.opts.isPaused?.() || !pickOnceOption(options, "allow_once")) {
			respond(reject);
			return;
		}
		const controller = new AbortController();
		this.permissions.set(id, controller);
		try {
			const picked = await this.opts.requestPermission?.(params, controller.signal);
			if (!this.permissions.has(id)) return;
			const allow = pickOnceOption(options, "allow_once");
			respond(!this.dead && !controller.signal.aborted && !this.opts.isPaused?.() && picked === allow ? allow : reject);
		} catch {
			if (this.permissions.has(id)) respond(reject);
		} finally {
			this.permissions.delete(id);
			this.inactivity.activity();
		}
	}
	private cancelPermissions(): void {
		for (const [id, controller] of this.permissions) {
			controller.abort();
			this.client?.respond(id, { outcome: { outcome: "cancelled" } });
		}
		this.permissions.clear();
	}

	/** 工具桥收到 `tools/call`：交给上层，并开始（或沿用）收齐窗口 */
	private onBridgeCall(c: BridgeCall): void {
		if (this.opts.profile.mode === "native") this.inactivity.activity();
		this.turn.bridge++;
		this.toolTurns.set(c.toolUseId, this.bridgeTurn);
		this.deliver({ type: "tool_call", id: `acp-${this.bridgeRun.id.slice(0, 6)}-${c.toolUseId}`, key: c.toolUseId, name: c.name, args: c.args });
		if (!this.turn.collecting) {
			this.turn.collecting = true;
			this.maxTimer = setTimeout(() => this.fireReady(), this.opts.collectMs ?? ACP_PARALLEL_WAIT_MS);
		}
		this.recheckCollect();
	}

	/** 桥收到的数量不少于 ACP 报告的数量时，安静一会儿就算收齐；还差的话继续等（最多到 `collectMs`） */
	private recheckCollect(): void {
		if (!this.turn.collecting) return;
		clearTimeout(this.settleTimer);
		this.settleTimer = this.turn.bridge >= this.turn.acp ? setTimeout(() => this.fireReady(), this.opts.settleMs ?? ACP_SETTLE_MS) : undefined;
	}
	private clearCollect(): void {
		clearTimeout(this.maxTimer);
		clearTimeout(this.settleTimer);
		this.maxTimer = this.settleTimer = undefined;
		this.turn.collecting = false;
	}
	private fireReady(): void {
		if (!this.turn.collecting) return;
		this.clearCollect();
		this.deliver({ type: "tools_ready" });
	}
	private armIdle(): void {
		clearTimeout(this.idleTimer);
		if (this.sink) return; // 这一轮还没人收尾，等 detach 再计时
		this.idleTimer = setTimeout(() => {
			this.idleExit = true;
			this.shutdown();
		}, this.opts.idleMs ?? ACP_IDLE_MS);
		this.idleTimer.unref();
	}

	/** 这一轮开始：接收方就位，取消空闲计时。返回 `detach`（一轮结束 / 被丢弃时调；进程还活着就重新计空闲）。 */
	attach(sink: AcpSink): () => void {
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		this.sink = sink;
		return () => {
			if (this.sink !== sink) return;
			this.sink = undefined;
			if (this.dead) return;
			if (this.opts.retireAfterTurn) {
				// 先同步撤销旧桥受理（在途调用立刻失败），再让进程退役；下一轮由上层等旧 PID 退出后新起
				this.bridgeRun.cancelAll();
				this.shutdown();
				return;
			}
			this.armIdle();
		};
	}

	/** Pi 执行完工具后回填结果（`key` = 配对键）；false = 这个调用已取消 / 已回过。 */
	resolveTool(key: string, result: CallToolResult): boolean {
		// 只认本轮真正交给过宿主的调用：没交付过的 key、或属于上一轮的 key 一律拒绝
		const turn = this.toolTurns.get(key);
		if (turn === undefined || !this.bridgeRun.resolveTool(key, result, turn)) return false;
		if (this.opts.profile.mode === "native") this.inactivity.activity();
		return true;
	}

	/** 正常收摊：关 stdin 让命令行做完手上的就退出（`RpcClient.close` 3 秒不退就强杀）。 */
	shutdown(): void {
		this.diagnostics.cancelWait();
		this.inactivity.stop(); this.runningNativeTools.clear();
		this.cancelPermissions();
		this.client?.close();
	}

	/** 中止：先让挂起的工具调用返回「已取消」，再发 `session/cancel`，过一会儿（或它回包后）关进程。 */
	abort(): void {
		if (this.aborted) return;
		this.aborted = true;
		this.endTurn();
		this.diagnostics.cancelWait();
		clearTimeout(this.idleTimer);
		this.bridgeRun.cancelAll();
		const c = this.client;
		if (!c) {
			this.bridgeRun.close();
			this.cleanup();
			this.resolveDone({ code: null, signal: null, stderr: "", closedByUs: true, aborted: true, idle: false });
			return;
		}
		if (this.promptRunning && this.sessionId) c.notify("session/cancel", { sessionId: this.sessionId });
		else c.close();
		const t = setTimeout(() => c.close(), ABORT_GRACE_MS);
		t.unref();
		void this.done.then(() => clearTimeout(t));
	}
	private onExit(exit: RpcExit): void {
		this.exited = true;
		this.endTurn();
		this.diagnostics.cancelWait();
		clearTimeout(this.idleTimer);
		this.bridgeRun.close(); // 还挂着的工具调用统统返回「已取消」
		this.cleanup();
		const full: AcpExit = { ...exit, aborted: this.aborted, idle: this.idleExit };
		this.lastExit = full;
		const sink = this.sink;
		this.sink = undefined;
		try { sink?.onExit(full); } catch { /* 回调出错不能卡住收尾 */ }
		this.resolveDone(full);
	}
}
