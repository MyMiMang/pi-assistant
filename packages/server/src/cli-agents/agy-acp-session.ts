/**
 * 反重力 ACP 适配层的会话账本与副作用闸门（不碰网络、不起进程）。
 *
 * 三件事：
 * 1. **按账号 + 进程世代隔离增量**：每次切账号就把该聊天推进到新世代，旧世代的后台通知、迟到工具调用、
 *    迟到的权限请求都按世代判定为过期——不执行、不记账、不落到新账号的对话里。
 * 2. **恢复重放不重复执行**：`session/load` 回放出来的历史工具调用在同一世代内按 toolCallId 去重，
 *    第二次出现只当历史数据，不交给宿主执行；用量按 turnId 去重，不重复记账。
 * 3. **独立 MCP 调用也要过闸**：通用 ACP 里历史通知 / 权限请求已有 `acceptingUpdates` 守卫，
 *    但独立 MCP（工具桥 HTTP 入口）没有同等守卫。这里包一层 `AgyGuardedBridge`：
 *    空闲、加载重放期间、取消后、切号后，桥调用立刻以「已取消」回包结束，宿主拿不到 tool_call，自然不执行。
 *    只在反重力适配范围启用（默认注入 `AgyGuardedBridge`），不改其它渠道的行为。
 *
 * 失败分类只做「官方明确认证失败」与「网络/代理故障」的区分，供上层给不同提示与重试策略。
 */
import { BridgeRun, ToolBridge, cancelledResult, type BridgeCall, type BridgeRunOptions } from "./tool-bridge.ts";
import type { CallToolResult } from "./tool-bridge.ts";

export interface AgyTurnToken {
	conversationId: string;
	/** 不透明账号档案 ID（见 agy-acp-profile） */
	profileId: string;
	/** 进程世代：切号 +1，旧世代的一切事件都作废 */
	epoch: number;
	/** 本轮唯一标识，用于用量去重 */
	turnId: string;
}

export class AgyBusyError extends Error {}

const keyOf = (conversationId: string, profileId: string) => `${conversationId}\u0000${profileId}`;

export class AgySessionRegistry {
	private readonly epochs = new Map<string, number>();
	private readonly accepting = new Map<string, AgyTurnToken>();
	private readonly seenCalls = new Map<string, Set<string>>();
	private readonly seenUsage = new Map<string, Set<string>>();
	private seq = 0;

	epochOf(conversationId: string): number {
		return this.epochs.get(conversationId) ?? 0;
	}

	/** 开一轮：同一聊天已有在跑的一轮就拒绝（busy 边界），不给两个账号/两个进程同时写一份对话。 */
	beginTurn(conversationId: string, profileId: string): AgyTurnToken {
		if (!conversationId) throw new AgyBusyError("缺少聊天的会话 ID，不能开轮");
		if (!profileId) throw new AgyBusyError("缺少账号档案 ID，不能开轮");
		const key = keyOf(conversationId, profileId);
		const running = this.accepting.get(key);
		if (running && this.isAccepting(running)) throw new AgyBusyError("上一轮还没结束，不能开新一轮");
		const token: AgyTurnToken = { conversationId, profileId, epoch: this.epochOf(conversationId), turnId: `t${++this.seq}` };
		this.accepting.set(key, token);
		return token;
	}

	/** 一轮结束（正常结束、取消、出错都要调）。不会影响更晚世代的轮次。 */
	endTurn(token: AgyTurnToken): void {
		const key = keyOf(token.conversationId, token.profileId);
		if (this.accepting.get(key) === token) this.accepting.delete(key);
	}

	isAccepting(token: AgyTurnToken | undefined): boolean {
		if (!token) return false;
		if (this.epochs.get(token.conversationId) !== undefined && token.epoch !== this.epochOf(token.conversationId)) return false;
		return this.accepting.get(keyOf(token.conversationId, token.profileId)) === token;
	}

	/** 迟到 / 跨世代的 ACP 通知：只接受仍在受理窗口内的那一轮，其余返回 undefined 由上层丢弃。 */
	acceptUpdates<T>(token: AgyTurnToken | undefined, update: T): T | undefined {
		return this.isAccepting(token) ? update : undefined;
	}

	/** 切账号（或停掉旧进程）：该聊天进入新世代，旧世代的一切调用立刻不再受理。 */
	switchAccount(conversationId: string): { previousEpoch: number; epoch: number } {
		const previousEpoch = this.epochOf(conversationId);
		const epoch = previousEpoch + 1;
		this.epochs.set(conversationId, epoch);
		for (const [key, token] of this.accepting) if (token.conversationId === conversationId) this.accepting.delete(key);
		return { previousEpoch, epoch };
	}

	/** 历史重放里的工具调用：同一世代内同 id 只认第一次，之后只当历史数据。 */
	claimToolCall(token: AgyTurnToken, toolCallId: string): boolean {
		const key = `${keyOf(token.conversationId, token.profileId)}\u0000${token.epoch}`;
		const seen = this.seenCalls.get(key) ?? new Set<string>();
		if (seen.has(toolCallId)) return false;
		seen.add(toolCallId);
		this.seenCalls.set(key, seen);
		return true;
	}

	/** 用量按轮去重：重放事件不会重复记账。 */
	recordUsage(token: AgyTurnToken): boolean {
		const key = `${keyOf(token.conversationId, token.profileId)}\u0000${token.epoch}`;
		const seen = this.seenUsage.get(key) ?? new Set<string>();
		if (seen.has(token.turnId)) return false;
		seen.add(token.turnId);
		this.seenUsage.set(key, seen);
		return true;
	}
}

/**
 * 独立 MCP（工具桥）闸门：不在受理窗口内的调用立刻回「已取消」。
 * 宿主侧不会收到 `onCall`，所以拿不到 tool_call、也不会执行；请求本身立刻结束，不挂在 ACP 进程里。
 */
export class AgyGuardedBridge extends ToolBridge {
	readonly blocked: BridgeCall[] = [];
	constructor(
		private readonly accepting: () => boolean,
		private readonly base: ToolBridge = new ToolBridge(),
	) {
		super();
	}

	register(opts: BridgeRunOptions): BridgeRun {
		let run: BridgeRun | undefined;
		run = this.base.register({
			...opts,
			onCall: (call) => {
				if (!this.accepting()) {
					this.blocked.push(call);
					run?.resolveTool(call.toolUseId, cancelledResult());
					return;
				}
				opts.onCall?.(call);
			},
		});
		return run;
	}

	authorize(runId: string, token: string | undefined): BridgeRun | undefined {
		return this.base.authorize(runId, token);
	}

	get size(): number {
		return this.base.size;
	}

	/** 只剩闸门计数用于断言，运行表由被包的那份持有 */
	get inner(): ToolBridge {
		return this.base;
	}
}

export type AgyFailureKind = "auth" | "proxy" | "network" | "isolation" | "unknown";

const AUTH_MARKERS = [/authentication required/i, /-32000/, /not logged in/i, /未登录/, /please (log|sign) in/i, /invalid_grant/, /reauth(entication)? required/i, /authMethods?/i];
const PROXY_MARKERS = [/\bproxy\b/i, /HTTP_PROXY|HTTPS_PROXY|ALL_PROXY/, /egress/i, /专属代理|代理/];
const NETWORK_MARKERS = [/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH/, /socket hang up/i, /network (error|unreachable)/i, /fetch failed/i];

/** 只认官方明确的认证失败；网络/代理故障单独归类，别混成「要重新登录」。 */
export function classifyAgyAcpError(input: { message?: string; isolation?: boolean; status?: number; exitCode?: number | null; signal?: string | null }): AgyFailureKind {
	if (input.isolation) return "isolation";
	const text = input.message ?? "";
	if (input.status === 401 || input.status === 403) return "auth";
	if (AUTH_MARKERS.some((re) => re.test(text))) return "auth";
	if (PROXY_MARKERS.some((re) => re.test(text))) return "proxy";
	if (NETWORK_MARKERS.some((re) => re.test(text))) return "network";
	return "unknown";
}

/**
 * 额度：官方 ACP 没有公开额度接口，这里显式「不可用」。
 * 禁止退回官方内部 HTTP 接口（那属于未公开协议，也不该由 Pi 代调）。
 */
export const AGY_ACP_QUOTA = {
	available: false as const,
	reason: "官方 ACP 未提供额度接口；不调用内部 HTTP，额度显示保持不可用",
};

export type { CallToolResult };
