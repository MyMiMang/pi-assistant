/**
 * 反重力（agy）ACP 适配层：把已验证的通用 ACP 客户端接上「账号档案隔离 + 代理门禁 + 会话世代」三件事。
 *
 * 分工：
 * - **官方 agy 负责授权与会话**：`agy acp` 自己走登录、自己存会话；Pi 只按账号档案 ID 给一套私有目录，
 *   不读、不写、不迁移 OAuth 凭证，不调用官方内部额度接口，也不冒充 IDE 客户端（启动参数就是 `agy acp`，不额外伪造 `clientInfo`）。
 * - **门禁 fail-closed**：专属代理启用时，缺绑定 / 节点失败 / 隔离出口建立不起来，一律抛错拦截整轮（认证、聊天、官方查询、子进程都不例外），
 *   不退回直连。代理变量只从门禁给出的那一份里取，不从宿主环境继承。
 * - **按账号 + 进程世代隔离**：每个账号一份 HOME / 工作目录 / 运行目录；切账号推进世代，旧世代的迟到通知、工具调用、权限请求全部丢弃。
 *
 * 阶段一没有接进生产入口：这里只提供可独立测试的适配层（配置、环境、门禁、账本、闸门），
 * 由总管决定什么时候在 `cli-models/acp.ts` / `cli-channel-service.ts` 里挂上。
 */
import { join } from "node:path";
import type { AcpProfile } from "./acp-process.ts";
import { AGY_ENV_ISOLATION, AgyIsolationError, agyAcpEnv, prepareAgyAcpProfile, type AgyAcpProfile } from "./agy-acp-profile.ts";
import { AGY_ACP_QUOTA, AgyGuardedBridge, AgySessionRegistry, type AgyTurnToken } from "./agy-acp-session.ts";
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
	profile: AgyAcpProfile;
	command: string;
	env: Record<string, string>;
}

/**
 * 造一套反重力 ACP 适配器。用法（宿主侧）：
 * `const start = await adapter.startTurn()` → 用 `start.command` / `start.env` / `adapter.profile` 起 ACP 进程 →
 * 一轮结束后 `adapter.endTurn(start.token)`；切账号 `adapter.switchAccount()` 再 `startTurn()`。
 */
export function createAgyAcpAdapter(deps: AgyAcpDeps) {
	const sessions = new AgySessionRegistry();
	const bridge = new AgyGuardedBridge(() => Boolean(current) && sessions.isAccepting(current), deps.toolBridge ?? toolBridge);
	let current: AgyTurnToken | undefined;
	let gateEnv: Record<string, string> | undefined;
	let gateEnabled = false;
	/** 本轮门禁是否已经跑过（负责在进程启动前拦住）；没有跑过时 `env` 直接抛错，绝不带着半套环境起进程 */
	let gateDone = false;

	const profile: AcpProfile = {
		mode: "native",
		label: "反重力",
		toolPrefix: "pia_",
		args: () => (deps.processPerSession ? ["acp", "--process-per-session"] : ["acp"]),
		env: (input) => {
			if (gateEnabled && !gateDone) throw new AgyEgressError("proxy", "专属代理已启用，但这一轮没有先过代理门禁，拒绝启动");
			const isolated = prepareAgyAcpProfile(deps.dataDir, deps.accountProfileId());
			return agyAcpEnv({ profile: isolated, baseEnv: input.baseEnv, egressEnv: gateEnv });
		},
		prepare: () => {
			prepareAgyAcpProfile(deps.dataDir, deps.accountProfileId());
		},
		runFiles: () => [],
		mcpServers: (url: string, token: string) => [{ name: "pia", url, headers: { authorization: `Bearer ${token}` } }],
	};

	async function gate(): Promise<void> {
		const verdict = await deps.egress({ subject: deps.subject(), purpose: "cli" });
		// 先记下「代理已启用」再判定：判定失败时 `env()` 也会拦，fail-closed 不依赖调用顺序
		gateEnabled = verdict.enabled;
		gateDone = false;
		const blocker = agyEgressBlocker(verdict);
		if (blocker) throw new AgyEgressError(verdict.denied ? "proxy" : "isolation", blocker);
		gateEnabled = verdict.enabled;
		gateEnv = verdict.enabled ? verdict.env : undefined;
		gateDone = true;
	}

	return {
		profile,
		sessions,
		bridge,
		quota: AGY_ACP_QUOTA,
		envIsolation: AGY_ENV_ISOLATION,
		/** 当前轮（给闸门 / 宿主判断用） */
		current: () => current,
		async startTurn(): Promise<AgyAcpStart> {
			const command = deps.command();
			if (!command) throw new AgyIsolationError("没有找到官方 agy，不能启动反重力 ACP");
			const conversationId = deps.conversationId();
			const isolated = prepareAgyAcpProfile(deps.dataDir, deps.accountProfileId());
			await gate();
			const token = sessions.beginTurn(conversationId, isolated.profileId);
			current = token;
			return { token, profile: isolated, command, env: agyAcpEnv({ profile: isolated, baseEnv: process.env, egressEnv: gateEnv }) };
		},
		endTurn(token?: AgyTurnToken): void {
			if (token) sessions.endTurn(token);
			if (current === token) current = undefined;
		},
		/** 切账号 / 停旧进程：推进世代，旧世代一切事件立刻作废（含独立 MCP 闸门） */
		switchAccount(): { previousEpoch: number; epoch: number } {
			current = undefined;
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
	};
}

export type AgyAcpAdapter = ReturnType<typeof createAgyAcpAdapter>;
export { PROXY_KEYS };
