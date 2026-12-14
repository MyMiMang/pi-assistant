import { ArrowUpRight, Check, ChevronDown, ChevronRight, ChevronUp, Loader2, RefreshCw, Send } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError, api } from "../api";
import { useStore } from "../store";
import type { Message } from "../types";
import { cx } from "./ui";
import {
	CONFIRM_CANCEL_MS, canCancelDelegation, canHandleDelegation, canRedeliverDelegation, canResumeDelegation,
	consumeDelegationMessageJump, delegationJumpMessageId, delegationLastActivityTs, delegationTone,
	delegationVersionBody, failureClassLabel, formatDelegationRelativeTime, formatDelegationSummary,
	formatSingleDelegationLine, isActiveDelegationPhase, mergeUpdatedDelegation, partitionDelegations,
	phaseLabel, phaseTone, queueDelegationMessageJump, reconcileDelegations, subscribeDelegationMessageJump,
	targetDisplayName, type DelegationItem,
} from "./delegation-helpers";

type BusyKind = "resume" | "cancel" | "redeliver" | "handle";
interface DelegationHandlers {
	onJump: (item: DelegationItem) => void;
	onResume: (item: DelegationItem) => void;
	onRedeliver: (item: DelegationItem) => void;
	onCancelClick: (item: DelegationItem) => void;
	onHandle: (item: DelegationItem) => void;
}

export const omitRecordKey = <T,>(rec: Record<string, T>, k: string): Record<string, T> => {
	if (!(k in rec)) return rec;
	const next = { ...rec };
	delete next[k];
	return next;
};

export function formatDelegationActionError(e: unknown, fallback: string): { isConflict: boolean; message: string } {
	if (e instanceof ApiError && e.status === 409) {
		const raw = e.message?.trim() ?? "";
		return { isConflict: true, message: !raw || /委派状态已更新|状态已更新/.test(raw) ? "状态已更新，已为你刷新" : `${raw}（状态已刷新）` };
	}
	return { isConflict: false, message: e instanceof Error && e.message ? e.message : fallback };
}

export async function jumpToAgentConversation(
	target: { agentId: string; conversationId?: string | null; messageId?: string | null },
	store = useStore,
	isCurrent?: () => boolean,
): Promise<void> {
	await Promise.resolve(store.getState().selectAgent(target.agentId));
	if (isCurrent && !isCurrent()) return;
	const next = store.getState();
	const curConv = next.convs[target.agentId]?.current ?? next.agents.find((a) => a.id === target.agentId)?.conversation_id ?? null;
	if (target.conversationId && target.conversationId !== curConv) {
		await Promise.resolve(next.switchConversation(target.agentId, target.conversationId));
	}
	if (isCurrent && !isCurrent()) return;
	const finalConv = target.conversationId || curConv;
	if (target.messageId && finalConv) queueDelegationMessageJump(target.agentId, finalConv, target.messageId);
}

export function jumpToDelegationTarget(
	item: Pick<DelegationItem, "targetAgentId" | "targetConversationId">
		& Partial<Pick<DelegationItem, "phase" | "waitingCardMessageId" | "terminalMessageId" | "sourceMessageId">>,
	store = useStore,
	isCurrent?: () => boolean,
	messageId?: string | null,
): Promise<void> {
	return jumpToAgentConversation(
		{ agentId: item.targetAgentId, conversationId: item.targetConversationId, messageId: messageId ?? delegationJumpMessageId(item) },
		store,
		isCurrent,
	);
}

export function jumpToDelegationCaller(
	item: Pick<DelegationItem, "callerAgentId" | "callerConversationId">,
	store = useStore,
	isCurrent?: () => boolean,
): Promise<void> {
	return jumpToAgentConversation({ agentId: item.callerAgentId, conversationId: item.callerConversationId }, store, isCurrent);
}

export function useScopedDelegations(scope: "caller" | "target", agentId: string, conversationId: string | null) {
	const delegationsVersion = useStore((s) => s.delegationsVersion);
	const lastDelegation = useStore((s) => s.lastDelegation);
	const [items, setItems] = useState<DelegationItem[]>([]);
	const scopeKey = `${scope}:${agentId}:${conversationId ?? ""}`;
	const scopeRef = useRef(scopeKey);
	const fetchGenRef = useRef(0);
	const abortRef = useRef<AbortController | null>(null);
	const appliedWsRef = useRef<DelegationItem | null>(lastDelegation);

	const refresh = useCallback(() => {
		if (!conversationId) return;
		abortRef.current?.abort();
		const ctrl = new AbortController();
		abortRef.current = ctrl;
		const gen = ++fetchGenRef.current;
		const reqScope = scopeRef.current;
		void api<{ delegations?: DelegationItem[] }>(
			`/api/agents/${encodeURIComponent(agentId)}/delegations?scope=${scope}&conversationId=${encodeURIComponent(conversationId)}&limit=20`,
			{ signal: ctrl.signal },
		)
			.then((res) => {
				if (gen !== fetchGenRef.current || reqScope !== scopeRef.current) return;
				setItems((prev) => reconcileDelegations(prev, Array.isArray(res?.delegations) ? res.delegations : []));
			})
			.catch((e: unknown) => {
				if (ctrl.signal.aborted || (e as { name?: string })?.name === "AbortError") return;
			});
	}, [scope, agentId, conversationId]);

	useEffect(() => {
		scopeRef.current = scopeKey;
		fetchGenRef.current++;
		abortRef.current?.abort();
		abortRef.current = null;
		setItems([]);
	}, [scopeKey]);

	useEffect(() => { refresh(); return () => { abortRef.current?.abort(); }; }, [refresh, delegationsVersion, scopeKey]);

	useEffect(() => {
		if (!lastDelegation || lastDelegation === appliedWsRef.current) return;
		appliedWsRef.current = lastDelegation;
		if (!conversationId) return;
		const match = scope === "caller"
			? lastDelegation.callerAgentId === agentId && lastDelegation.callerConversationId === conversationId
			: lastDelegation.targetAgentId === agentId && lastDelegation.targetConversationId === conversationId;
		if (match) setItems((prev) => mergeUpdatedDelegation(prev, lastDelegation));
	}, [lastDelegation, scope, agentId, conversationId]);

	const mergeItem = useCallback((updated: DelegationItem) => setItems((prev) => mergeUpdatedDelegation(prev, updated)), []);
	return { items, scopeKey, scopeRef, refresh, mergeItem };
}

export function usePendingDelegationJump(agentId: string, convId: string | null, loaded: boolean, jump: (mid: string) => void) {
	const [tick, setTick] = useState(0);
	useEffect(() => subscribeDelegationMessageJump(() => setTick((v) => v + 1)), []);
	useEffect(() => {
		if (!loaded || !convId) return;
		const mid = consumeDelegationMessageJump(agentId, convId);
		if (mid) jump(mid);
	}, [agentId, convId, loaded, jump, tick]);
}

export function useChatDelegationLink(scopeKey: string, focusComposer: () => void) {
	const [continueTarget, setContinueTarget] = useState<DelegationItem | null>(null);
	const [ordinarySent, setOrdinarySent] = useState<{ seq: number; message: Message } | null>(null);
	const seqRef = useRef(0);
	const focusRef = useRef(focusComposer);
	focusRef.current = focusComposer;
	useEffect(() => { setContinueTarget(null); setOrdinarySent(null); }, [scopeKey]);
	const selectContinue = useCallback((item: DelegationItem) => { setContinueTarget(item); setOrdinarySent(null); focusRef.current(); }, []);
	const clearContinue = useCallback(() => setContinueTarget(null), []);
	const clearOrdinary = useCallback(() => setOrdinarySent(null), []);
	const noteOrdinarySent = useCallback((m: Message) => setOrdinarySent({ seq: ++seqRef.current, message: m }), []);
	const refreshOnConflict = useCallback(() => useStore.setState((s) => ({ delegationsVersion: s.delegationsVersion + 1 })), []);
	return { continueTarget, ordinarySent, selectContinue, clearContinue, clearOrdinary, noteOrdinarySent, refreshOnConflict };
}

interface ActionsProps extends DelegationHandlers {
	item: DelegationItem;
	target: string;
	busy?: BusyKind;
	confirmingCancel: boolean;
	readonlyEnded?: boolean;
}

function DelegationActions({ item, target, busy, confirmingCancel, readonlyEnded, onJump, onResume, onRedeliver, onCancelClick, onHandle }: ActionsProps) {
	return (
		<>
			<button type="button" className="pa-chip sm h-7 px-2 text-xs" onClick={() => onJump(item)} aria-label={`查看${target}的现场对话`} data-testid="delegation-jump">
				<ArrowUpRight size={12} />看现场
			</button>
			{!readonlyEnded && canRedeliverDelegation(item) && (
				<button type="button" className="pa-chip sm h-7 px-2 text-xs" disabled={!!busy} onClick={() => onRedeliver(item)} aria-label={`重新通知调用方${target}的委派结果`} data-testid="delegation-redeliver">
					{busy === "redeliver" ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
					{busy === "redeliver" ? "通知中…" : "重新通知"}
				</button>
			)}
			{!readonlyEnded && canResumeDelegation(item) && (
				<button type="button" className="pa-chip sm h-7 px-2 text-xs" disabled={!!busy} onClick={() => onResume(item)} data-testid="delegation-resume">
					{busy === "resume" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
					{busy === "resume" ? "续跑中…" : "续跑"}
				</button>
			)}
			{!readonlyEnded && canCancelDelegation(item) && (
				<button type="button" className={cx("pa-chip sm h-7 px-2 text-xs", confirmingCancel && "pa-delegation-confirm")} disabled={!!busy} onClick={() => onCancelClick(item)} aria-label={confirmingCancel ? `确认取消委派给${target}的任务` : `取消委派给${target}的任务`} data-testid="delegation-cancel" data-confirming={confirmingCancel ? "true" : undefined}>
					{busy === "cancel" ? "取消中…" : confirmingCancel ? "确认取消" : "取消"}
				</button>
			)}
			{!readonlyEnded && canHandleDelegation(item) && (
				<button type="button" className="pa-chip sm h-7 px-2 text-xs text-mut" disabled={!!busy} onClick={() => onHandle(item)} aria-label={`将${target}的委派标记为已处理`} title="标记为已处理并收入近期已结束（刷新后保持）" data-testid="delegation-handle">
					{busy === "handle" ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
					{busy === "handle" ? "处理中…" : "标记已处理"}
				</button>
			)}
		</>
	);
}

interface CardProps extends DelegationHandlers {
	item: DelegationItem;
	agents: readonly { id: string; name: string }[];
	now: number;
	busy?: BusyKind;
	confirmingCancel: boolean;
	error?: string;
	readonlyEnded?: boolean;
	hideActions?: boolean;
}

function DelegationCard({ item, agents, now, busy, confirmingCancel, error, readonlyEnded, hideActions, onJump, onResume, onRedeliver, onCancelClick, onHandle }: CardProps) {
	const tone = phaseTone(item.phase);
	const target = targetDisplayName(item, agents);
	const rel = formatDelegationRelativeTime(delegationLastActivityTs(item), now);
	const fc = failureClassLabel(item.failureClass);
	const undelivered = !readonlyEnded && canRedeliverDelegation(item);
	const showRetryLimit = (item.phase === "failed" || item.phase === "interrupted") && item.maxRetries > 0 && item.retryCount >= item.maxRetries;
	return (
		<article className="rounded-lg border border-line bg-card px-3 py-2 text-xs" data-testid="delegation-card" data-delegation-id={item.delegationId} data-phase={item.phase}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="pa-delegation-badge" data-tone={tone}><span className="pa-delegation-dot" data-tone={tone} aria-hidden="true" />{phaseLabel(item.phase)}</span>
					{undelivered && <span className="pa-delegation-badge" data-tone="warn">回执未送达</span>}
					{readonlyEnded && item.handledAt != null && <span className="pa-delegation-badge" data-tone="muted" data-testid="delegation-handled-tag">已处理</span>}
					{readonlyEnded && item.supersededBy != null && <span className="pa-delegation-badge" data-tone="muted" data-testid="delegation-superseded-tag">已替代</span>}
					<span className="font-medium text-fg">委派给 {target}</span>
					{rel && <span className="text-mut2">· 最近活动 {rel}</span>}
				</div>
				{!hideActions && (
					<div className="flex shrink-0 flex-wrap items-center gap-1">
						<DelegationActions item={item} target={target} busy={busy} confirmingCancel={confirmingCancel} readonlyEnded={readonlyEnded} onJump={onJump} onResume={onResume} onRedeliver={onRedeliver} onCancelClick={onCancelClick} onHandle={onHandle} />
					</div>
				)}
			</div>
			<div className="mt-1.5 space-y-1 text-xs leading-relaxed">
				<div className="text-fg [overflow-wrap:anywhere]"><span className="text-mut2">任务：</span>{item.title?.trim() || "跨助理委派任务"}</div>
				{item.phase === "waiting_user" && item.waitingReason?.trim() && <div className="text-fg [overflow-wrap:anywhere]"><span className="text-mut2">等待确认：</span>{item.waitingReason.trim()}</div>}
				{undelivered && (
					<div className="pa-delegation-note" data-testid="delegation-delivery-alert">
						<span className="font-medium">回执未送达：</span>
						{item.lastDeliveryError?.trim() || "目标已结束，但结果尚未送达当前对话，可点「重新通知」补投回执。"}
					</div>
				)}
				{item.doneCriteria?.trim() && <div className="text-mut [overflow-wrap:anywhere]"><span className="text-mut2">完成标准：</span>{item.doneCriteria.trim()}</div>}
				{(fc || item.error?.trim()) && (
					<div className="text-mut [overflow-wrap:anywhere]">
						<span className="text-mut2">异常原因：</span>
						{fc ? `${fc}${item.error?.trim() ? ` — ${item.error.trim()}` : ""}` : item.error?.trim()}
					</div>
				)}
				{item.advice?.trim() && <div className="text-mut [overflow-wrap:anywhere]" data-testid="delegation-advice"><span className="text-mut2">处理建议：</span>{item.advice.trim()}</div>}
				{!readonlyEnded && <div className="text-mut2">续跑进度：{item.retryCount}/{item.maxRetries}{showRetryLimit ? "（已达上限）" : ""}</div>}
				{item.summary?.trim() && (
					<div className="max-h-24 overflow-y-auto rounded bg-hover px-2 py-1 text-mut whitespace-pre-wrap [overflow-wrap:anywhere]">
						<span className="text-mut2">摘要：</span>{item.summary.trim()}
					</div>
				)}
				{error && <div className="pa-delegation-err" role="alert" data-testid="delegation-action-error">{error}</div>}
			</div>
		</article>
	);
}

export interface DelegationBarViewProps extends DelegationHandlers {
	visible: readonly DelegationItem[];
	ended: readonly DelegationItem[];
	agents: readonly { id: string; name: string }[];
	now: number;
	expanded: boolean;
	busyIds: Readonly<Record<string, BusyKind>>;
	confirmCancelId: string | null;
	actionErrors: Readonly<Record<string, string>>;
	onToggleExpand: () => void;
}

export function DelegationBarView({ visible, ended, agents, now, expanded, busyIds, confirmCancelId, actionErrors, onToggleExpand, onJump, onResume, onRedeliver, onCancelClick, onHandle }: DelegationBarViewProps) {
	const panelId = useId();
	if (!visible.length) return null;
	const topTone = delegationTone(visible[0]);
	const single = visible.length === 1 ? visible[0] : null;
	const summaryText = single ? formatSingleDelegationLine(single, agents) : formatDelegationSummary(visible);
	const singleTarget = single ? targetDisplayName(single, agents) : "";
	const singleErr = single ? actionErrors[single.delegationId] : undefined;
	const handlers = { onJump, onResume, onRedeliver, onCancelClick, onHandle };

	return (
		<div className="pa-delegation-bar" data-testid="delegation-bar" data-tone={topTone} data-count={visible.length}>
			{single ? (
				<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5 sm:flex-nowrap sm:px-5">
					<div className="flex min-w-0 flex-1 basis-[180px] items-center gap-2">
						<span className="pa-delegation-dot" data-tone={topTone} aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate font-medium text-fg" title={summaryText} data-testid="delegation-single-text">{summaryText}</span>
					</div>
					<div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
						<DelegationActions item={single} target={singleTarget} busy={busyIds[single.delegationId]} confirmingCancel={confirmCancelId === single.delegationId} {...handlers} />
						<button type="button" className="pa-icon-btn ghost h-7 w-7" aria-expanded={expanded} aria-controls={panelId} aria-label={expanded ? "收起委派详情" : "展开委派详情"} title={expanded ? "收起详情" : "展开详情"} onClick={onToggleExpand} data-testid="delegation-toggle">
							{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
						</button>
					</div>
				</div>
			) : (
				<button type="button" className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left transition hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:px-5" aria-expanded={expanded} aria-controls={panelId} onClick={onToggleExpand} data-testid="delegation-toggle">
					<span className="pa-delegation-dot" data-tone={topTone} aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate font-medium text-fg" title={summaryText} data-testid="delegation-summary-text">{summaryText}</span>
					<span className="inline-flex shrink-0 items-center gap-1 text-xs text-mut">{expanded ? "收起" : "展开"}{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>
				</button>
			)}
			{!expanded && singleErr && <div className="pa-delegation-err px-3 pb-1.5 sm:px-5" role="alert" data-testid="delegation-action-error">{singleErr}</div>}
			{expanded && (
				<div id={panelId} className="max-h-72 overflow-y-auto scrollbar-thin border-t border-line px-3 py-2 sm:px-5" data-testid="delegation-panel">
					<div className="space-y-2">
						{visible.map((item) => (
							<DelegationCard key={item.delegationId} item={item} agents={agents} now={now} busy={busyIds[item.delegationId]} confirmingCancel={confirmCancelId === item.delegationId} error={actionErrors[item.delegationId]} hideActions={!!single} {...handlers} />
						))}
					</div>
					{ended.length > 0 && (
						<details className="group pa-delegation-ended mt-2" data-testid="delegation-ended-fold">
							<summary className="rounded focus-visible:outline-2 focus-visible:outline-accent">
								<ChevronRight size={13} className="transition group-open:rotate-90" />
								近期已结束（{ended.length}）
							</summary>
							<div className="mt-1.5 space-y-1.5">
								{ended.map((item) => <DelegationCard key={item.delegationId} item={item} agents={agents} now={now} confirmingCancel={false} readonlyEnded {...handlers} />)}
							</div>
						</details>
					)}
				</div>
			)}
		</div>
	);
}

const ACTION_FALLBACK: Record<BusyKind, string> = {
	resume: "续跑失败，请稍后重试", cancel: "取消失败，请稍后重试",
	redeliver: "重新通知失败，请稍后重试", handle: "标记已处理失败，请稍后重试",
};

export function DelegationBar({ agentId, conversationId }: { agentId: string; conversationId: string | null }) {
	const agents = useStore((s) => s.agents);
	const { items, scopeKey, scopeRef, refresh, mergeItem } = useScopedDelegations("caller", agentId, conversationId);
	const [expanded, setExpanded] = useState(false);
	const [busyIds, setBusyIds] = useState<Record<string, BusyKind>>({});
	const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
	const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
	const [now, setNow] = useState(() => Date.now());
	const navGenRef = useRef(0);
	const pendingNavAgentRef = useRef<string | null>(null);
	const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearConfirmTimer = () => {
		if (!confirmTimerRef.current) return;
		clearTimeout(confirmTimerRef.current);
		confirmTimerRef.current = null;
	};
	useEffect(() => () => { clearConfirmTimer(); navGenRef.current++; pendingNavAgentRef.current = null; }, []);

	useEffect(() => {
		if (pendingNavAgentRef.current !== agentId) {
			navGenRef.current++;
			pendingNavAgentRef.current = null;
		}
		clearConfirmTimer();
		setExpanded(false); setBusyIds({}); setConfirmCancelId(null); setActionErrors({});
	}, [scopeKey, agentId]);

	const { visible, ended } = useMemo(
		() => partitionDelegations(items, { agentId, conversationId, now }),
		[items, agentId, conversationId, now],
	);
	const hasActive = visible.some((item) => isActiveDelegationPhase(item.phase));

	useEffect(() => { setNow(Date.now()); }, [items]);
	useEffect(() => {
		if (!hasActive) return;
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, [hasActive]);

	const handleJump = (item: DelegationItem) => {
		const navGen = ++navGenRef.current;
		pendingNavAgentRef.current = item.targetAgentId;
		void jumpToDelegationTarget(item, useStore, () => navGen === navGenRef.current).finally(() => {
			if (navGen === navGenRef.current) pendingNavAgentRef.current = null;
		});
	};

	const runAction = async (item: DelegationItem, kind: BusyKind, path: string, json: Record<string, unknown>) => {
		const id = item.delegationId;
		const reqScope = scopeRef.current;
		setBusyIds((prev) => ({ ...prev, [id]: kind }));
		setActionErrors((prev) => omitRecordKey(prev, id));
		try {
			const res = await api<{ delegation?: DelegationItem }>(path, { method: "POST", json });
			if (reqScope !== scopeRef.current) return;
			if (res?.delegation) mergeItem(res.delegation);
		} catch (e: unknown) {
			if (reqScope !== scopeRef.current) return;
			const { isConflict, message } = formatDelegationActionError(e, ACTION_FALLBACK[kind]);
			setActionErrors((prev) => ({ ...prev, [id]: message }));
			if (isConflict) refresh();
		} finally {
			if (reqScope === scopeRef.current) setBusyIds((prev) => omitRecordKey(prev, id));
		}
	};

	const handleResume = (item: DelegationItem) => {
		if (!busyIds[item.delegationId]) void runAction(item, "resume", `/api/delegations/${encodeURIComponent(item.delegationId)}/resume`, delegationVersionBody(item));
	};
	const handleRedeliver = (item: DelegationItem) => {
		if (!busyIds[item.delegationId]) void runAction(item, "redeliver", `/api/delegations/${encodeURIComponent(item.delegationId)}/redeliver`, delegationVersionBody(item));
	};
	const handleMarkHandled = (item: DelegationItem) => {
		if (!busyIds[item.delegationId]) void runAction(item, "handle", `/api/delegations/${encodeURIComponent(item.delegationId)}/handle`, { handled: true, ...delegationVersionBody(item) });
	};
	const handleCancelClick = (item: DelegationItem) => {
		const id = item.delegationId;
		if (busyIds[id]) return;
		if (confirmCancelId !== id) {
			clearConfirmTimer();
			setConfirmCancelId(id);
			confirmTimerRef.current = setTimeout(() => { confirmTimerRef.current = null; setConfirmCancelId((cur) => (cur === id ? null : cur)); }, CONFIRM_CANCEL_MS);
			return;
		}
		clearConfirmTimer();
		setConfirmCancelId(null);
		void runAction(item, "cancel", `/api/delegations/${encodeURIComponent(id)}/cancel`, delegationVersionBody(item));
	};

	return (
		<DelegationBarView
			visible={visible} ended={ended} agents={agents} now={now} expanded={expanded}
			busyIds={busyIds} confirmCancelId={confirmCancelId} actionErrors={actionErrors}
			onToggleExpand={() => setExpanded((v) => !v)}
			onJump={handleJump} onResume={handleResume} onRedeliver={handleRedeliver}
			onCancelClick={handleCancelClick} onHandle={handleMarkHandled}
		/>
	);
}
