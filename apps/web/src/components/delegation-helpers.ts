/**
 * 跨助理委派状态条纯逻辑（状态文案、失败分类、优先级排序、筛选、跳转与相对时间），便于单测。
 */

export type DelegationPhase =
	| "queued"
	| "running"
	| "waiting_user"
	| "stalled"
	| "completed"
	| "failed"
	| "interrupted"
	| "cancelled";

export type DelegationFailureClass =
	| "rate_limit"
	| "network"
	| "auth"
	| "context_overflow"
	| "tool_or_runtime";

export type DelegationTone = "warn" | "danger" | "active" | "ok" | "muted";

export interface DelegationItem {
	delegationId: string;
	phase: DelegationPhase;
	status: "pending" | "fired" | "cancelled";
	outcome: string | null;
	callerAgentId: string;
	callerAgentName: string | null;
	callerAvatar: string | null;
	callerConversationId: string;
	targetAgentId: string;
	targetAgentName: string | null;
	targetAvatar: string | null;
	targetConversationId: string;
	title: string | null;
	doneCriteria: string | null;
	correlationId: string | null;
	failureClass: DelegationFailureClass | null;
	retryCount: number;
	maxRetries: number;
	waitingReason: string | null;
	lastActivityAt: number | null;
	stalledNotifiedAt: number | null;
	summary: string | null;
	error: string | null;
	deliveryStatus: string | null;
	createdAt: number;
	startedAt: number | null;
	updatedAt: number;
}

export const RECENT_DELEGATION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CONFIRM_CANCEL_MS = 3_000;

const PHASE_PRIORITY: Record<DelegationPhase, number> = {
	waiting_user: 0,
	stalled: 1,
	failed: 2,
	interrupted: 3,
	running: 4,
	queued: 5,
	completed: 6,
	cancelled: 7,
};

const PHASE_LABEL: Record<DelegationPhase, string> = {
	queued: "排队中",
	running: "进行中",
	waiting_user: "等你确认",
	stalled: "疑似卡住",
	failed: "失败",
	interrupted: "已中断",
	completed: "已完成",
	cancelled: "已取消",
};

const PHASE_TONE: Record<DelegationPhase, DelegationTone> = {
	waiting_user: "warn",
	stalled: "warn",
	failed: "danger",
	interrupted: "danger",
	running: "active",
	queued: "muted",
	completed: "ok",
	cancelled: "muted",
};

const FAILURE_CLASS_LABEL: Record<DelegationFailureClass, string> = {
	rate_limit: "限流",
	network: "网络异常",
	auth: "认证失败",
	context_overflow: "上下文超长",
	tool_or_runtime: "运行异常",
};

const SUMMARY_ORDER: readonly DelegationPhase[] = [
	"waiting_user",
	"stalled",
	"failed",
	"interrupted",
	"running",
	"queued",
];

export function phaseLabel(phase: DelegationPhase | string): string {
	return PHASE_LABEL[phase as DelegationPhase] ?? "处理中";
}

export function phaseTone(phase: DelegationPhase | string): DelegationTone {
	return PHASE_TONE[phase as DelegationPhase] ?? "muted";
}

export function failureClassLabel(failureClass: DelegationFailureClass | string | null | undefined): string {
	if (!failureClass) return "";
	return FAILURE_CLASS_LABEL[failureClass as DelegationFailureClass] ?? "运行异常";
}

export function isActiveDelegationPhase(phase: DelegationPhase | string): boolean {
	return phase === "queued" || phase === "running" || phase === "waiting_user" || phase === "stalled";
}

export function isAbnormalTerminalPhase(phase: DelegationPhase | string): boolean {
	return phase === "failed" || phase === "interrupted";
}

export function isEndedTerminalPhase(phase: DelegationPhase | string): boolean {
	return phase === "completed" || phase === "cancelled";
}

export function isRecentDelegation(item: Pick<DelegationItem, "updatedAt" | "createdAt">, now = Date.now()): boolean {
	const ts = item.updatedAt || item.createdAt;
	if (!ts) return false;
	return now - ts <= RECENT_DELEGATION_WINDOW_MS;
}

export function delegationDismissKey(item: Pick<DelegationItem, "phase" | "updatedAt">): string {
	return `${item.phase}:${item.updatedAt}`;
}

export function canResumeDelegation(item: Pick<DelegationItem, "phase" | "retryCount" | "maxRetries">): boolean {
	return isAbnormalTerminalPhase(item.phase) && item.retryCount < item.maxRetries;
}

export function canCancelDelegation(item: Pick<DelegationItem, "phase">): boolean {
	return isActiveDelegationPhase(item.phase);
}

export function canDismissDelegation(item: Pick<DelegationItem, "phase">): boolean {
	return isAbnormalTerminalPhase(item.phase);
}

export function compareDelegations(a: DelegationItem, b: DelegationItem): number {
	const pa = PHASE_PRIORITY[a.phase] ?? 99;
	const pb = PHASE_PRIORITY[b.phase] ?? 99;
	if (pa !== pb) return pa - pb;
	const ua = a.updatedAt ?? 0;
	const ub = b.updatedAt ?? 0;
	if (ub !== ua) return ub - ua;
	return (b.createdAt ?? 0) - (a.createdAt ?? 0);
}

export function sortDelegations(items: readonly DelegationItem[]): DelegationItem[] {
	return [...items].sort(compareDelegations);
}

export function partitionDelegations(
	items: readonly DelegationItem[],
	opts?: {
		agentId?: string | null;
		conversationId?: string | null;
		now?: number;
		dismissed?: Readonly<Record<string, string>>;
	},
): { visible: DelegationItem[]; ended: DelegationItem[] } {
	const now = opts?.now ?? Date.now();
	const dismissed = opts?.dismissed;
	const agentId = opts?.agentId ?? null;
	const conversationId = opts?.conversationId ?? null;
	const scoped = items.filter((item) => {
		if (agentId && item.callerAgentId && item.callerAgentId !== agentId) return false;
		if (conversationId && item.callerConversationId && item.callerConversationId !== conversationId) return false;
		return true;
	});
	const sorted = sortDelegations(scoped);
	const visible: DelegationItem[] = [];
	const ended: DelegationItem[] = [];
	for (const item of sorted) {
		if (isActiveDelegationPhase(item.phase)) {
			visible.push(item);
			continue;
		}
		if (isAbnormalTerminalPhase(item.phase)) {
			if (!isRecentDelegation(item, now)) continue;
			if (dismissed && dismissed[item.delegationId] === delegationDismissKey(item)) continue;
			visible.push(item);
			continue;
		}
		if (isEndedTerminalPhase(item.phase) && isRecentDelegation(item, now)) {
			ended.push(item);
		}
	}
	return { visible, ended };
}

export function targetDisplayName(
	item: Pick<DelegationItem, "targetAgentId" | "targetAgentName">,
	agents?: readonly { id: string; name: string }[],
): string {
	const direct = item.targetAgentName?.trim();
	if (direct) return direct;
	const matched = agents?.find((a) => a.id === item.targetAgentId)?.name?.trim();
	return matched || "其他助理";
}

export function formatSingleDelegationLine(
	item: DelegationItem,
	agents?: readonly { id: string; name: string }[],
): string {
	const target = targetDisplayName(item, agents);
	const status = phaseLabel(item.phase);
	const title = item.title?.trim() ?? "";
	const waitingReason = item.waitingReason?.trim() ?? "";
	if (item.phase === "waiting_user") {
		const detail = waitingReason || title;
		return detail ? `委派给 ${target} · ${status}：${detail}` : `委派给 ${target} · ${status}`;
	}
	if (item.phase === "failed" || item.phase === "interrupted") {
		const fc = failureClassLabel(item.failureClass);
		const tag = fc ? `${status}（${fc}）` : status;
		return title ? `委派给 ${target} · ${tag}：${title}` : `委派给 ${target} · ${tag}`;
	}
	return title ? `委派给 ${target} · ${status}：${title}` : `委派给 ${target} · ${status}`;
}

export function formatDelegationSummary(items: readonly DelegationItem[]): string {
	if (!items.length) return "";
	const counts = new Map<DelegationPhase, number>();
	for (const item of items) {
		counts.set(item.phase, (counts.get(item.phase) ?? 0) + 1);
	}
	const parts: string[] = [`${items.length} 项跨助理委派`];
	for (const phase of SUMMARY_ORDER) {
		const count = counts.get(phase) ?? 0;
		if (count > 0) parts.push(`${count} 项${phaseLabel(phase)}`);
	}
	return parts.join(" · ");
}

export function delegationLastActivityTs(
	item: Pick<DelegationItem, "lastActivityAt" | "updatedAt" | "startedAt" | "createdAt">,
): number {
	return item.lastActivityAt ?? item.updatedAt ?? item.startedAt ?? item.createdAt;
}

export function formatDelegationRelativeTime(ts: number | null | undefined, now = Date.now()): string {
	if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
	const diff = Math.max(0, now - ts);
	if (diff < 60_000) return "刚刚";
	if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
	if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
	if (diff < 2 * 86_400_000) return "昨天";
	const d = new Date(ts);
	return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function mergeUpdatedDelegation(items: readonly DelegationItem[], updated: DelegationItem): DelegationItem[] {
	let hit = false;
	const next = items.map((item) => {
		if (item.delegationId !== updated.delegationId) return item;
		hit = true;
		return updated;
	});
	return hit ? next : [updated, ...items];
}
