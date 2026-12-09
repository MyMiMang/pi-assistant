/**
 * 反重力（agy）ACP 适配层：把已验证的通用 ACP 客户端接上「账号档案隔离 + 代理门禁 + 会话世代」三件事。
 *
 * 分工：
 * - **官方 agy 负责授权与会话**：`agy acp` 自己走登录、自己存会话；Pi 只按账号档案 ID 给一套私有目录，
 *   不读、不写、不迁移 OAuth 凭证，不调用官方内部额度接口，也不冒充 IDE 客户端（启动参数就是 `agy acp`，不额外伪造 `clientInfo`）。
 * - **代理门禁（进程环境级）**：专属代理启用时，缺绑定 / 节点失败 / 隔离出口建立不起来，一律抛错拦截整轮
 *   （认证、聊天、官方查询、子进程都不例外），不退回直连；代理变量只从门禁给出的那一份里复制，不从宿主环境继承。
 *   注意：这只是把子进程的环境变量和目录钉住，**不构成「官方进程一定直连不了」的系统级证据**；
 *   要证明出口不回落、二进制不碰系统凭证库，得另做系统调用级 / 抓包实测（见 test/manual 的复跑步骤）。
 * - **按账号 + 进程世代隔离**：每个账号一份 HOME / 工作目录 / 运行目录；切账号推进世代，旧世代的迟到通知、工具调用、权限请求全部丢弃。
 *
 * 启动绑定：`startTurn()` 返回一张**这一次启动独有的票**（账号档案 + 世代 + 代理 verdict + 进程身份一起冻结）。
 * 环境只能从这张票取一次，取的时候再核对会话 / 账号 / 世代 / 轮次没变；已切号、已关闭、已取过、门禁没跑完，
 * 一律拒绝启动，也不会退回去从别的轮次「借」环境。
 *
 * 阶段一没有接进生产入口：这里只提供可独立测试的适配层（配置、环境、门禁、账本、闸门），
 * 由总管决定什么时候在 `cli-models/acp.ts` / `cli-channel-service.ts` 里挂上。
 */
import { join } from "node:path";
import type { AcpProfile } from "./acp-process.ts";
import { AGY_ENV_ISOLATION, AgyIsolationError, agyAcpEnv, prepareAgyAcpProfile, type AgyAcpProfile } from "./agy-acp-profile.ts";
import { AGY_ACP_QUOTA, AgyGuardedBridge, AgySessionRegistry, type AgyProcessToken, type AgyTurnToken } from "./agy-acp-session.ts";
import { toolBridge, type ToolBridge } from "./tool-bridge.ts";

export class AgyEgressError extends Error {
	readonly kind: "proxy" | "isolation";
	constructor(kind: "proxy" | "isolation", message: string) {
		super(message);
		this.kind = kind;
	}
}

export interface AgyEgressVerdict {
	/** 专属代理是否启用 */
	enabled: boolean;
	/** 启用时：代理门禁给出的代理环境（指向本地桥）；未启用时不提供 */
	env?: Record<string, string>;
	/** 门禁明确拒绝 / 节点不可用的原因 */
	denied?: string;
}

/** agy 的配对键：`params._meta.progressToken` 末段（step_index）；取不到返回 undefined 交给桥兜底 */
export function agyAcpCallKey(meta: Record<string, unknown>): string | undefined {
	const token = meta.progressToken;
	if (typeof token !== "string" || !token) return undefined;
	const last = token.split(/[/:]/).filter(Boolean).pop();
	return last && last.length > 0 ? last : undefined;
}

const PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

/** 代理变量是否真的到位（http 与 https 至少各有一个值）。 */
export function agyEgressEnvReady(env: Record<string, string> | undefined): boolean {
	if (!env) return false;
	const pick = (keys: string[]) => keys.map((key) => env[key]).find((value) => typeof value === "string" && value.trim().length > 0);
	return Boolean(pick(["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) && pick(["HTTP_PROXY", "http_proxy"]));
}

/**
 * 门禁判定：返回 null 表示可以走；返回字符串表示必须拦截（已启用但不可用）。
 * 未启用专属代理时保持既有语义（直连），不因为没开代理就拦。
 */
export function agyEgressBlocker(verdict: AgyEgressVerdict): string | null {
	if (!verdict.enabled) return null;
	if (verdict.denied) return verdict.denied;
	if (!agyEgressEnvReady(verdict.env)) return "专属代理已启用，但隔离出口没有建立（缺绑定或节点不可用），已拒绝启动反重力 ACP";
	return null;
}

export type AgyAcpErrorKind = "auth" | "network" | "generic";

const AUTH_PATTERNS = [/authentication required/i, /not authenticated/i, /please (?:sign|log) ?in/i, /login required/i, /sign in to continue/i];
const NETWORK_PATTERNS = [/authmethods?/i, /enetunreach|enotfound|econnrefused|econnreset|etimedout|eai_again|socket hang up|getaddrinfo|network|fetch failed|proxy/i, /\b40[13]\b/, /\b50[234]\b/];

/**
 * 失败归类：只有官方**明确的认证拒绝**才算「需要登录」。
 * JSON-RPC `-32000`（agy 也用它报 MCP 启动失败）、裸 403、含 authMethod 字样（说明是接口形状 / 传输问题）都不算。
 */
export function classifyAgyAcpError(input: string | { message?: string; code?: number }): AgyAcpErrorKind {
	const raw = typeof input === "string" ? input : `${input.code ?? ""} ${input.message ?? ""}`;
	const text = raw.trim();
	if (!text) return "generic";
	// 明确文字（“Authentication required”等）优先：即使回包同时带状态码，也是官方在要求登录
	if (AUTH_PATTERNS.some((re) => re.test(text))) return "auth";
	// 形状 / 传输问题：-32000（agy 也用它报 MCP 启动失败）、裸 403/401、含 authMethod 字样、网络错误
	if (NETWORK_PATTERNS.some((re) => re.test(text))) return "network";
	return "generic";
}

export interface AgyAcpDeps {
	dataDir: string;
	/** Pi 内部生成的不透明账号档案 ID（不含邮箱 / 主题） */
	accountProfileId(): string;
	conversationId(): string;
	/** 官方 agy 可执行文件路径；找不到时返回 null */
	command(): string | null;
	/** 现有代理门禁（`withEgress`）：purpose=cli 表示 CLI 子进程用途 */
	egress(input: { subject: string | null; purpose: "cli" }): Promise<AgyEgressVerdict>;
	subject(): string | null;
	/** 测试注入 */
	toolBridge?: ToolBridge;
	/** `agy acp --process-per-session`（官方文档有，但真实双账号未验，默认关） */
	processPerSession?: boolean;
}

export interface AgyAcpStart {
	token: AgyTurnToken;
	process: AgyProcessToken;
	profile: AgyAcpProfile;
	command: string;
	/**
	 * 这次启动独有的环境取用函数：只认这一票（启动快照 + 进程身份 + 账号 + 世代），
	 * 只能取一次；取的时候再核对账号 / 世代没变，已切号 / 已关 / 已取过一律拒绝。
	 */
	env: (input?: { baseEnv?: NodeJS.ProcessEnv }) => NodeJS.ProcessEnv;
}

/** 一次启动尝试的不可变快照：账号档案、世代、命令一起冻结，后来者改不了。 */
interface AgyLaunchSnapshot {
	readonly id: number;
	readonly conversationId: string;
	readonly profileId: string;
	readonly epoch: number;
	readonly profile: AgyAcpProfile;
	readonly command: string;
}

/** 快照外面这层是可变的：门禁结果、是否已被取走、是否被切号取消。只被这一票自己引用。 */
interface AgyLaunch {
	readonly snapshot: AgyLaunchSnapshot;
	/** 门禁结论：只在 startTurn 里写一次，之后只读 */
	gate?: { readonly enabled: boolean; readonly env?: Readonly<Record<string, string>>; readonly blocker: string | null };
	turn?: AgyTurnToken;
	aborted?: string;
	consumed?: boolean;
}

/**
 * 造一套反重力 ACP 适配器。用法（宿主侧）：
 * `const start = await adapter.startTurn()` → 用 `start.command` / `start.env` / `adapter.profile` 起 ACP 进程 →
 * 一轮结束后 `adapter.endTurn(start.token)`；切账号 `adapter.switchAccount()` 再 `startTurn()`。
 */
export function createAgyAcpAdapter(deps: AgyAcpDeps) {
	const sessions = new AgySessionRegistry();
	const bridge = new AgyGuardedBridge((process, phase) => sessions.callVerdict(process, phase), deps.toolBridge ?? toolBridge);
	/**
	 * 还没被 env() 取走的启动票：只用来在切号 / 关闭时统一作废与诊断，绝不反过来给 env 找票。
	 * 环境和进程身份一律由 startTurn 返回的那一票自己携带（同一时刻多票互不干扰）。
	 */
	const launches = new Set<AgyLaunch>();
	let seq = 0;
	let closed = false;

	const profile: AcpProfile = {
		mode: "native",
		label: "反重力",
		toolPrefix: "pia_",
		args: () => (deps.processPerSession ? ["acp", "--process-per-session"] : ["acp"]),
		// 环境必须走 `startTurn().env(...)`：这里没有「找一张待启动票」的兜底路径，
		// 免得并发 / 切号交错时拿成另一轮的环境。AcpProcess 用 envOverride 接住那一票。
		env: () => {
			throw new AgyEgressError("isolation", "反重力 ACP 的启动环境必须由 startTurn().env() 这一票提供，profile.env 不能直接使用");
		},
		// 账号目录已在 startTurn 里按冻结快照建好（AcpProcess 的 prepare 不携带账号档案，不能在这里再读一次会变的 deps）
		prepare: () => {},
		runFiles: () => [],
		// ACP 的 mcpServers 用的是 { type: "http", url, headers: [{ name, value }] }（与 agy 官方一致）
		mcpServers: (url: string, token: string) => [{ type: "http", name: "pia", url, headers: [{ name: "authorization", value: `Bearer ${token}` }] }],
	};

	return {
		profile,
		sessions,
		bridge,
		quota: AGY_ACP_QUOTA,
		envIsolation: AGY_ENV_ISOLATION,
		/** 当前轮（给闸门 / 宿主判断用）：判定以注册时绑定的进程为准，这里只是诊断 */
		phaseOf: (turn: AgyTurnToken) => sessions.phaseOf(turn),
		async startTurn(): Promise<AgyAcpStart> {
			if (closed) throw new AgyEgressError("isolation", "适配层已关闭");
			const command = deps.command();
			if (!command) throw new AgyIsolationError("没有找到官方 agy，不能启动反重力 ACP");
			// 一次性冻结：后面所有判断都用这份，不再二次读取会变的 deps
			const conversationId = deps.conversationId();
			const profileId = deps.accountProfileId();
			const epoch = sessions.epochOf(conversationId);
			const snapshot: AgyLaunchSnapshot = Object.freeze({
				id: (seq += 1),
				conversationId,
				profileId,
				epoch,
				profile: prepareAgyAcpProfile(deps.dataDir, profileId),
				command,
			});
			const launch: AgyLaunch = { snapshot };
			launches.add(launch);
			let process: AgyProcessToken | undefined;
			try {
				const verdict = await deps.egress({ subject: deps.subject(), purpose: "cli" }).catch((error: unknown) => {
					throw new AgyEgressError("proxy", `代理门禁没有完成：${error instanceof Error ? error.message : String(error)}`);
				});
				if (launch.aborted) throw new AgyEgressError("isolation", launch.aborted);
				// 等门禁期间被切号 / 换档案 → 拒绝这套快照（不拿旧档案配新世代启动）
				if (sessions.epochOf(snapshot.conversationId) !== snapshot.epoch || deps.accountProfileId() !== snapshot.profileId) {
					throw new AgyEgressError("isolation", "等待代理门禁期间账号已切换，拒绝用旧档案启动反重力 ACP");
				}
				const blocker = agyEgressBlocker(verdict);
				launch.gate = Object.freeze({ enabled: verdict.enabled, env: Object.freeze({ ...(verdict.env ?? {}) }), blocker });
				if (blocker) throw new AgyEgressError(verdict.denied ? "proxy" : "isolation", blocker);
				// 进程绑定：从这一刻起，独立 MCP 闸门只看这个进程身份
				process = sessions.beginProcess(snapshot.conversationId, snapshot.profileId);
				launch.turn = sessions.beginTurn(process, "recovery");
			} catch (error) {
				// 失败即清账：票作废、进程租约（若有）释放，下一轮能立刻重试
				launches.delete(launch);
				launch.consumed = true;
				if (process) sessions.endProcess(process);
				throw error;
			}
			const token = launch.turn as AgyTurnToken;
			const env = (input?: { baseEnv?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv => {
				if (launch.consumed) throw new AgyEgressError("isolation", "这次启动的环境已经取过，一张票只能用一次");
				if (launch.aborted) throw new AgyEgressError("isolation", launch.aborted);
				if (closed) throw new AgyEgressError("isolation", "适配层已关闭");
				const snap = launch.snapshot;
				const reject = (message: string): never => {
					launch.consumed = true;
					launches.delete(launch);
					throw new AgyEgressError("isolation", message);
				};
				if (deps.conversationId() !== snap.conversationId || deps.accountProfileId() !== snap.profileId) reject("账号在启动前被切走，拒绝用旧档案启动");
				if (sessions.epochOf(snap.conversationId) !== snap.epoch) reject("账号已切换到新世代，旧启动票作废");
				if (!sessions.isTurnCurrent(token)) reject("这一轮已经不是当前轮次，拒绝启动");
				const gate = launch.gate;
				if (!gate) throw new AgyEgressError("proxy", "这一轮没有跑完代理门禁，拒绝启动");
				if (gate.blocker) throw new AgyEgressError("proxy", gate.blocker);
				launch.consumed = true;
				launches.delete(launch);
				// 代理变量复制一份，避免调用方之后改到同一个对象
				return agyAcpEnv({ profile: snap.profile, baseEnv: input?.baseEnv, egressEnv: { ...(gate.env ?? {}) } });
			};
			// 环境由 AcpProcess 通过 envOverride 取这一票，不再从全局表里猜
			return { token, process: process as AgyProcessToken, profile: snapshot.profile, command, env };
		},
		/**
		 * 交给 AcpProcess 的桥：注册时绑定这个进程身份；判受理只看进程自己的真实阶段（phase()）。
		 * 旧进程的桥在账号切走、或新进程开新轮之后，一律按 stale-process / recovery / idle 拒绝。
		 */
		bridgeFor(process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle"): ToolBridge {
			return bridge.forProcess(process, phase);
		},
		/** 握手 / load 完成，要真正发 prompt 了：受理窗口从 recovery 切到 prompt */
		beginPrompt(token: AgyTurnToken): boolean {
			return sessions.markPromptActive(token);
		},
		endTurn(token?: AgyTurnToken): void {
			if (token) sessions.endTurn(token);
		},
		/**
		 * 宿主侧接线：子进程真的退出（崩溃 / 被停）时按**这个进程身份**结清登记，
		 * 只清它自己的轮次，不动同会话的其他轮次；之后同一账号档案可以重新拿到新进程。
		 */
		endProcess(process: AgyProcessToken): void {
			sessions.endProcess(process);
		},
		/** 切账号 / 停旧进程：先作废还在等门禁的启动，再推进世代（旧世代一切事件立刻作废） */
		switchAccount(): { previousEpoch: number; epoch: number } {
			for (const launch of launches) launch.aborted = "账号切换中，这一轮启动被取消";
			launches.clear();
			return sessions.switchAccount(deps.conversationId());
		},
		/** 官方会话 / 运行目录，按账号隔离（不同账号不同目录） */
		runDir(): string {
			return join(prepareAgyAcpProfile(deps.dataDir, deps.accountProfileId()).runsRoot, deps.conversationId());
		},
		claimToolCall(token: AgyTurnToken, toolCallId: string): boolean {
			return sessions.claimToolCall(token, toolCallId);
		},
		recordUsage(token: AgyTurnToken): boolean {
			return sessions.recordUsage(token);
		},
		pendingLaunches(): number {
			return launches.size;
		},
		close(): void {
			closed = true;
			for (const launch of launches) launch.aborted = "适配层已关闭";
			launches.clear();
			sessions.close();
		},
	};
}

export type AgyAcpAdapter = ReturnType<typeof createAgyAcpAdapter>;
export { PROXY_KEYS };
