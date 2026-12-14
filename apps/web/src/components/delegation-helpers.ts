/**
 * 跨助理委派状态条纯逻辑（状态文案、失败分类、版本单调合并、优先级排序、调用方/目标侧筛选、补关联校验、跳转队列与相对时间），便于单测。
 */
import type { Message } from "../types";

export type DelegationPhase = "queued" | "running" | "waiting_user" | "stalled" | "completed" | "failed" | "interrupted" | "cancelled";
export type DelegationFailureClass = "rate_limit" | "network" | "auth" | "context_overflow" | "tool_or_runtime";
export type DelegationWaitingKind = "approval" | "question" | "chat_project";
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
	executionGen?: number;
	stateVersion?: number;
	advice?: string | null;
	deliveryAttempts?: number;
	lastDeliveryError?: string | null;
	nextDeliveryAt?: number | null;
	waitingKind?: DelegationWaitingKind | null;
	waitingRefId?: string | null;
	waitingCardMessageId?: string | null;
	handledAt?: number | null;
	supersededBy?: string | null;
	sourceMessageId?: string;
	terminalMessageId?: string | null;
	createdAt: number;
	startedAt: number | null;
	updatedAt: number;
}

export const RECENT_DELEGATION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CONFIRM_CANCEL_MS = 3_000;

const PHASE_PRIORITY: Record<DelegationPhase, number> = {
	waiting_user: 0, stalled: 1, failed: 2, interrupted: 3, running: 5, queued: 6, completed: 7, cancelled: 8,
};
const PHASE_LABEL: Record<DelegationPhase, string> = {
	queued: "排队中", running: "进行中", waiting_user: "等你确认", stalled: "疑似卡住",
	failed: "失败", interrupted: "已中断", completed: "已完成", cancelled: "已取消",
};
const PHASE_TONE: Record<DelegationPhase, DelegationTone> = {
	waiting_user: "warn", stalled: "warn", failed: "danger", interrupted: "danger",
	running: "active", queued: "muted", completed: "ok", cancelled: "muted",
};
const FAILURE_CLASS_LABEL: Record<DelegationFailureClass, string> = {
	rate_limit: "限流", network: "网络异常", auth: "认证失败", context_overflow: "上下文超长", tool_or_runtime: "运行异常",
};
const SUMMARY_ORDER: readonly DelegationPhase[] = ["waiting_user", "stalled", "failed", "interrupted", "running", "queued"];

// 与 packages/server/src/interject.ts 保持一致：只认整条消息就是停止词，避免误判正常任务。
const STOP_WORDS = [
	"停", "停止", "停下", "停下来", "先停", "先停下", "别做了", "不要做了", "不用做了", "别弄了", "不做了",
	"取消", "算了", "中止", "终止", "stop", "/stop", "cancel", "abort",
];

export function isStopCommandText(text: string): boolean {
	const t = String(text ?? "").trim().toLowerCase()
		.replace(/^[\s@]*/, "")
		.replace(/[\s。.!！~～,，、…]+$/u, "")
		.replace(/(吧|啊|呀|一下)$/u, "");
	if (!t || t.length > 12) return false;
	return STOP_WORDS.includes(t) || STOP_WORDS.includes(t.replace(/^(请|快)/, ""));
}

export const phaseLabel = (phase: DelegationPhase | string): string => PHASE_LABEL[phase as DelegationPhase] ?? "处理中";
export const phaseTone = (phase: DelegationPhase | string): DelegationTone => PHASE_TONE[phase as DelegationPhase] ?? "muted";
export const failureClassLabel = (fc: DelegationFailureClass | string | null | undefined): string =>
	fc ? (FAILURE_CLASS_LABEL[fc as DelegationFailureClass] ?? "运行异常") : "";
export const isActiveDelegationPhase = (phase: DelegationPhase | string): boolean =>
	phase === "queued" || phase === "running" || phase === "waiting_user" || phase === "stalled";
export const isAbnormalTerminalPhase = (phase: DelegationPhase | string): boolean => phase === "failed" || phase === "interrupted";
export const isEndedTerminalPhase = (phase: DelegationPhase | string): boolean => phase === "completed" || phase === "cancelled";

export function isRecentDelegation(item: Pick<DelegationItem, "updatedAt" | "createdAt">, now = Date.now()): boolean {
	const ts = item.updatedAt || item.createdAt;
	return !!ts && now - ts <= RECENT_DELEGATION_WINDOW_MS;
}

export const delegationDismissKey = (item: Pick<DelegationItem, "phase" | "updatedAt">): string => `${item.phase}:${item.updatedAt}`;

export function canRedeliverDelegation(item: Pick<DelegationItem, "status" | "deliveryStatus" | "handledAt" | "supersededBy">): boolean {
	return item.status === "fired" && item.deliveryStatus === "failed" && item.handledAt == null && !item.supersededBy;
}

export function delegationTone(item: Pick<DelegationItem, "phase" | "status" | "deliveryStatus" | "handledAt" | "supersededBy">): DelegationTone {
	const base = phaseTone(item.phase);
	return canRedeliverDelegation(item) && base !== "danger" ? "warn" : base;
}

export function canHandleDelegation(item: Pick<DelegationItem, "phase" | "status" | "deliveryStatus" | "handledAt" | "supersededBy">): boolean {
	return (isAbnormalTerminalPhase(item.phase) || canRedeliverDelegation(item)) && item.handledAt == null && !item.supersededBy;
}

export function canContinueIncomingDelegation(item: Pick<DelegationItem, "phase" | "retryCount" | "maxRetries" | "handledAt" | "supersededBy">): boolean {
	return isAbnormalTerminalPhase(item.phase) && item.handledAt == null && !item.supersededBy && item.retryCount < item.maxRetries;
}

export const canResumeDelegation = (item: Pick<DelegationItem, "phase" | "retryCount" | "maxRetries" | "handledAt" | "supersededBy">): boolean =>
	canContinueIncomingDelegation(item);
export const canCancelDelegation = (item: Pick<DelegationItem, "phase">): boolean => isActiveDelegationPhase(item.phase);
export const canDismissDelegation = (item: Pick<DelegationItem, "phase">): boolean => isAbnormalTerminalPhase(item.phase);

function effectivePriority(item: DelegationItem): number {
	const base = PHASE_PRIORITY[item.phase] ?? 99;
	return canRedeliverDelegation(item) && !isActiveDelegationPhase(item.phase) ? Math.min(base, 4) : base;
}

export function compareDelegations(a: DelegationItem, b: DelegationItem): number {
	const pa = effectivePriority(a), pb = effectivePriority(b);
	if (pa !== pb) return pa - pb;
	const ua = a.updatedAt ?? 0, ub = b.updatedAt ?? 0;
	return ub !== ua ? ub - ua : (b.createdAt ?? 0) - (a.createdAt ?? 0);
}

export const sortDelegations = (items: readonly DelegationItem[]): DelegationItem[] => [...items].sort(compareDelegations);

const delegationVersion = (item: Pick<DelegationItem, "stateVersion">): number | null =>
	typeof item.stateVersion === "number" && Number.isFinite(item.stateVersion) ? item.stateVersion : null;

/** 版本单调比较：同 delegationId 绝不允许旧 stateVersion 覆盖新 stateVersion。 */
export function isNewerOrEqualDelegation(existing: DelegationItem, incoming: DelegationItem): boolean {
	const ev = delegationVersion(existing), iv = delegationVersion(incoming);
	if (ev !== null && iv !== null) {
		if (iv !== ev) return iv > ev;
		const eg = existing.executionGen ?? 0, ig = incoming.executionGen ?? 0;
		return ig !== eg ? ig > eg : (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
	}
	if (ev !== null && iv === null) return (incoming.updatedAt ?? 0) > (existing.updatedAt ?? 0);
	if (ev === null && iv !== null) return true;
	return (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
}

export function mergeUpdatedDelegation(items: readonly DelegationItem[], updated: DelegationItem): DelegationItem[] {
	let hit = false, changed = false;
	const next = items.map((item) => {
		if (item.delegationId !== updated.delegationId) return item;
		hit = true;
		if (!isNewerOrEqualDelegation(item, updated)) return item;
		changed = true;
		return updated;
	});
	return !hit ? [updated, ...items] : changed ? next : [...items];
}

export function reconcileDelegations(current: readonly DelegationItem[], incoming: readonly DelegationItem[]): DelegationItem[] {
	const curMap = new Map<string, DelegationItem>();
	for (const item of current) {
		const prev = curMap.get(item.delegationId);
		if (!prev || isNewerOrEqualDelegation(prev, item)) curMap.set(item.delegationId, item);
	}
	const nextMap = new Map<string, DelegationItem>();
	for (const inc of incoming) {
		const prev = nextMap.get(inc.delegationId);
		const candidate = !prev || isNewerOrEqualDelegation(prev, inc) ? inc : prev;
		const cur = curMap.get(inc.delegationId);
		nextMap.set(inc.delegationId, cur && !isNewerOrEqualDelegation(cur, candidate) ? cur : candidate);
	}
	return Array.from(nextMap.values());
}

export function partitionDelegations(
	items: readonly DelegationItem[],
	opts?: { agentId?: string | null; conversationId?: string | null; now?: number; dismissed?: Readonly<Record<string, string>> },
): { visible: DelegationItem[]; ended: DelegationItem[] } {
	const now = opts?.now ?? Date.now();
	const { dismissed, agentId = null, conversationId = null } = opts ?? {};
	const sorted = sortDelegations(items.filter((item) =>
		(!agentId || !item.callerAgentId || item.callerAgentId === agentId)
		&& (!conversationId || !item.callerConversationId || item.callerConversationId === conversationId),
	));
	const visible: DelegationItem[] = [];
	const ended: DelegationItem[] = [];
	for (const item of sorted) {
		if (isActiveDelegationPhase(item.phase)) { visible.push(item); continue; }
		if (item.handledAt != null || item.supersededBy != null) { if (isRecentDelegation(item, now)) ended.push(item); continue; }
		if (canRedeliverDelegation(item)) { visible.push(item); continue; }
		if (isAbnormalTerminalPhase(item.phase)) {
			if (!isRecentDelegation(item, now)) continue;
			if (dismissed && dismissed[item.delegationId] === delegationDismissKey(item)) continue;
			visible.push(item);
			continue;
		}
		if (isEndedTerminalPhase(item.phase) && isRecentDelegation(item, now)) ended.push(item);
	}
	return { visible, ended };
}

export function partitionIncomingDelegations(
	items: readonly DelegationItem[],
	opts?: { agentId?: string | null; conversationId?: string | null; now?: number },
): { active: DelegationItem[]; abnormal: DelegationItem[] } {
	const now = opts?.now ?? Date.now();
	const { agentId = null, conversationId = null } = opts ?? {};
	const sorted = sortDelegations(items.filter((item) =>
		(!agentId || !item.targetAgentId || item.targetAgentId === agentId)
		&& (!conversationId || !item.targetConversationId || item.targetConversationId === conversationId),
	));
	const active: DelegationItem[] = [];
	const abnormal: DelegationItem[] = [];
	for (const item of sorted) {
		if (isActiveDelegationPhase(item.phase)) active.push(item);
		else if (isAbnormalTerminalPhase(item.phase) && item.handledAt == null && !item.supersededBy && isRecentDelegation(item, now)) {
			abnormal.push(item);
		}
	}
	return { active, abnormal };
}

const isTopLevelUserMsg = (m: Message) => m.role === "user" && !m.task_id && !m.subagent_id && !m.room_id;

/** 目标侧补关联「不乱猜」判定：仅在唯一可安全关联时返回该异常来单，否则返回 null。 */
export function findAttachableDelegation(input: {
	incoming: readonly DelegationItem[];
	messages: readonly Message[];
	sentMessage: Message | null | undefined;
	now?: number;
}): DelegationItem | null {
	const { incoming, messages, sentMessage } = input;
	const now = input.now ?? Date.now();
	if (!sentMessage || !isTopLevelUserMsg(sentMessage)) return null;
	const meta = sentMessage.meta ?? {};
	if (meta.optimistic || meta.delegated || meta.delegationId || meta.recalled) return null;
	if (["stop", "stopped", "failed"].includes(String(meta.delivery ?? ""))) return null;
	if (sentMessage.status === "failed" || sentMessage.status === "error") return null;
	if (isStopCommandText(sentMessage.content)) return null;
	if (sentMessage.created_at && now - sentMessage.created_at > RECENT_DELEGATION_WINDOW_MS) return null;

	const { active, abnormal } = partitionIncomingDelegations(incoming, {
		agentId: sentMessage.agent_id,
		conversationId: sentMessage.conversation_id ?? null,
		now,
	});
	if (active.length > 0 || abnormal.length !== 1) return null;
	const candidate = abnormal[0];
	if (!canContinueIncomingDelegation(candidate)) return null;
	if (candidate.sourceMessageId && sentMessage.id === candidate.sourceMessageId) return null;

	const anchorId = candidate.terminalMessageId ?? candidate.sourceMessageId ?? null;
	const anchorIdx = anchorId ? messages.findIndex((m) => m.id === anchorId) : -1;
	const sentIdx = messages.findIndex((m) => m.id === sentMessage.id);

	if (anchorIdx >= 0) {
		if (sentIdx >= 0) {
			if (sentIdx <= anchorIdx) return null;
			for (let i = anchorIdx + 1; i < messages.length; i++) {
				if (i !== sentIdx && isTopLevelUserMsg(messages[i])) return null;
			}
			return candidate;
		}
		const anchorTs = messages[anchorIdx].created_at ?? 0;
		if (sentMessage.created_at && anchorTs && sentMessage.created_at < anchorTs) return null;
		for (let i = anchorIdx + 1; i < messages.length; i++) {
			if (isTopLevelUserMsg(messages[i])) return null;
		}
		return candidate;
	}

	const refTs = candidate.updatedAt || candidate.createdAt;
	if (!sentMessage.created_at || sentMessage.created_at < refTs) return null;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m.id === sentMessage.id || (candidate.sourceMessageId && m.id === candidate.sourceMessageId)) continue;
		if (!isTopLevelUserMsg(m)) continue;
		if ((sentIdx >= 0 && i > sentIdx) || m.created_at >= refTs) return null;
	}
	return candidate;
}

export function targetDisplayName(item: Pick<DelegationItem, "targetAgentId" | "targetAgentName">, agents?: readonly { id: string; name: string }[]): string {
	return item.targetAgentName?.trim() || agents?.find((a) => a.id === item.targetAgentId)?.name?.trim() || "其他助理";
}

export function callerDisplayName(item: Pick<DelegationItem, "callerAgentId" | "callerAgentName">, agents?: readonly { id: string; name: string }[]): string {
	return item.callerAgentName?.trim() || agents?.find((a) => a.id === item.callerAgentId)?.name?.trim() || "其他助理";
}

export function formatSingleDelegationLine(item: DelegationItem, agents?: readonly { id: string; name: string }[]): string {
	const target = targetDisplayName(item, agents);
	const status = phaseLabel(item.phase);
	const title = item.title?.trim() ?? "";
	const undelivered = canRedeliverDelegation(item);
	if (item.phase === "waiting_user") {
		const detail = item.waitingReason?.trim() || title;
		return detail ? `委派给 ${target} · ${status}：${detail}` : `委派给 ${target} · ${status}`;
	}
	if (isAbnormalTerminalPhase(item.phase)) {
		const tags = [failureClassLabel(item.failureClass), undelivered ? "回执未送达" : ""].filter(Boolean).join(" · ");
		const tag = tags ? `${status}（${tags}）` : status;
		return title ? `委派给 ${target} · ${tag}：${title}` : `委派给 ${target} · ${tag}`;
	}
	const tag = undelivered ? `${status}（回执未送达）` : status;
	return title ? `委派给 ${target} · ${tag}：${title}` : `委派给 ${target} · ${tag}`;
}

export function formatDelegationSummary(items: readonly DelegationItem[]): string {
	if (!items.length) return "";
	const counts = new Map<DelegationPhase, number>();
	let redeliverCount = 0;
	for (const item of items) {
		counts.set(item.phase, (counts.get(item.phase) ?? 0) + 1);
		if (canRedeliverDelegation(item)) redeliverCount++;
	}
	const parts: string[] = [`${items.length} 项跨助理委派`];
	for (const phase of SUMMARY_ORDER) {
		const count = counts.get(phase) ?? 0;
		if (count > 0) parts.push(`${count} 项${phaseLabel(phase)}`);
	}
	if (redeliverCount > 0) parts.push(`${redeliverCount} 项回执未送达`);
	return parts.join(" · ");
}

export function formatIncomingDelegationLine(item: DelegationItem, agents?: readonly { id: string; name: string }[]): string {
	const caller = callerDisplayName(item, agents);
	const status = phaseLabel(item.phase);
	const detail = item.phase === "waiting_user" ? (item.waitingReason?.trim() || item.title?.trim() || "") : (item.title?.trim() ?? "");
	return detail ? `来自 ${caller} 的委派 · ${status}：${detail}` : `来自 ${caller} 的委派 · ${status}`;
}

export const delegationLastActivityTs = (item: Pick<DelegationItem, "lastActivityAt" | "updatedAt" | "startedAt" | "createdAt">): number =>
	item.lastActivityAt ?? item.updatedAt ?? item.startedAt ?? item.createdAt;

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

export function delegationVersionBody(item: Pick<DelegationItem, "stateVersion">): { expectedVersion?: number } {
	return typeof item.stateVersion === "number" && Number.isSafeInteger(item.stateVersion) && item.stateVersion > 0
		? { expectedVersion: item.stateVersion } : {};
}

export function delegationJumpMessageId(item: Partial<Pick<DelegationItem, "phase" | "waitingCardMessageId" | "terminalMessageId" | "sourceMessageId">>): string | null {
	if (item.phase === "waiting_user") return item.waitingCardMessageId || item.sourceMessageId || null;
	if (item.phase && isAbnormalTerminalPhase(item.phase)) return item.terminalMessageId || item.sourceMessageId || null;
	return null;
}

// ------------------------------------------------------------------ 跨对话跳转后一次性消息定位（极轻内存队列，不塞进 store）
const PENDING_JUMP_TTL_MS = 15_000;
let pendingJump: { agentId: string; conversationId: string; messageId: string; expiresAt: number } | null = null;
const pendingJumpListeners = new Set<() => void>();

export function queueDelegationMessageJump(agentId: string, conversationId: string, messageId: string, now = Date.now()): void {
	if (!agentId || !conversationId || !messageId) return;
	pendingJump = { agentId, conversationId, messageId, expiresAt: now + PENDING_JUMP_TTL_MS };
	for (const fn of [...pendingJumpListeners]) fn();
}

export function consumeDelegationMessageJump(agentId: string, conversationId: string | null | undefined, now = Date.now()): string | null {
	if (!pendingJump) return null;
	if (now > pendingJump.expiresAt) { pendingJump = null; return null; }
	if (pendingJump.agentId !== agentId || pendingJump.conversationId !== conversationId) return null;
	const mid = pendingJump.messageId;
	pendingJump = null;
	return mid;
}

export function subscribeDelegationMessageJump(fn: () => void): () => void {
	pendingJumpListeners.add(fn);
	return () => void pendingJumpListeners.delete(fn);
}

export function clearPendingDelegationJump(): void {
	pendingJump = null;
}
