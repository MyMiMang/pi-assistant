/**
 * 跨助理委派的显式状态机（纯逻辑，不碰数据库）。
 * 与 agent_receipts 表配合：status 仍是 pending|fired|cancelled（回执投递），phase 表达委派生命周期。
 */

export type DelegationPhase = "queued" | "running" | "waiting_user" | "stalled" | "completed" | "failed" | "interrupted" | "cancelled";

export type DelegationFailureClass = "rate_limit" | "network" | "auth" | "context_overflow" | "tool_or_runtime";

export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_STALL_MS = Number(process.env.PIA_DELEGATION_STALL_MS ?? 10 * 60_000);

export const DELEGATION_TRANSITIONS: Readonly<Record<DelegationPhase, readonly DelegationPhase[]>> = {
	queued: ["running", "completed", "failed", "interrupted", "cancelled"],
	running: ["waiting_user", "stalled", "completed", "failed", "interrupted", "cancelled"],
	waiting_user: ["running", "completed", "failed", "interrupted", "cancelled"],
	stalled: ["queued", "running", "waiting_user", "completed", "failed", "interrupted", "cancelled"],
	completed: ["queued", "running", "cancelled"],
	failed: ["queued", "running", "cancelled"],
	interrupted: ["queued", "running", "cancelled"],
	cancelled: [],
};

export function canTransitionDelegation(from: DelegationPhase, to: DelegationPhase): boolean {
	return DELEGATION_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalDelegationPhase(phase: DelegationPhase): boolean {
	return phase === "completed" || phase === "failed" || phase === "interrupted" || phase === "cancelled";
}

export function isActiveDelegationPhase(phase: DelegationPhase): boolean {
	return phase === "queued" || phase === "running" || phase === "waiting_user" || phase === "stalled";
}

const runtimeAdvice = "运行时或工具错误：先看目标现场摘要与日志，纠正后再续跑或返工。";
const RULES: readonly { cls: DelegationFailureClass; retryable: boolean; advice: string; re: RegExp }[] = [
	{ cls: "rate_limit", retryable: true, advice: "稍后重试或换模型；确认额度后可用续跑工具恢复。", re: /429|rate.?limit|too many requests|限流|冷却|quota|usage.?limit/i },
	{ cls: "network", retryable: true, advice: "检查网络或代理后重试；通常可直接续跑。", re: /timeout|timed out|超时|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed|socket|EOF|SSL|network/i },
	{ cls: "auth", retryable: false, advice: "凭据或登录状态失效，需用户本人重新登录或换账号。", re: /401|403|unauthorized|invalid api key|未登录|凭据|token expired|forbidden/i },
	{ cls: "context_overflow", retryable: false, advice: "上下文超出上限，需拆小任务或先整理上下文再重派。", re: /context (length|window)|too long|token limit|超出上下文|maximum context/i },
];

export function classifyDelegationError(error?: string | null): { failureClass: DelegationFailureClass; retryable: boolean; advice: string } {
	const text = error ?? "";
	for (const r of RULES) if (r.re.test(text)) return { failureClass: r.cls, retryable: r.retryable, advice: r.advice };
	return { failureClass: "tool_or_runtime", retryable: false, advice: runtimeAdvice };
}

/** 分类已经落库，展示时不再把枚举名当错误文本匹配。 */
export function delegationFailureAdvice(cls: DelegationFailureClass | null) {
	if (!cls) return null;
	return RULES.find(r => r.cls === cls)?.advice ?? runtimeAdvice;
}

/** 旧库回填：按原有 status / outcome / started_at 推断阶段。 */
export function phaseFromLegacy(status: string, outcome?: string | null, startedAt?: number | null): DelegationPhase {
	if (status === "pending") return startedAt ? "running" : "queued";
	if (status === "cancelled" || outcome === "cancelled") return "cancelled";
	if (outcome === "error" || outcome === "failed") return "failed";
	if (outcome === "aborted" || outcome === "stopped" || outcome === "interrupted") return "interrupted";
	return "completed";
}

/** 由回执终态 outcome 映射阶段（用于 fireAgentReceipt）。 */
export function phaseFromOutcome(outcome?: string | null): DelegationPhase {
	if (outcome === "error" || outcome === "failed") return "failed";
	if (outcome === "aborted" || outcome === "stopped" || outcome === "interrupted") return "interrupted";
	if (outcome === "cancelled") return "cancelled";
	return "completed";
}
