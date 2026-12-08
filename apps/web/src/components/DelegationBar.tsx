import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, Loader2, RefreshCw, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { cx } from "./ui";
import {
	CONFIRM_CANCEL_MS, canCancelDelegation, canDismissDelegation, canResumeDelegation,
	delegationDismissKey, delegationLastActivityTs, failureClassLabel, formatDelegationRelativeTime,
	formatDelegationSummary, formatSingleDelegationLine, isActiveDelegationPhase, mergeUpdatedDelegation,
	partitionDelegations, phaseLabel, phaseTone, targetDisplayName, type DelegationItem,
} from "./delegation-helpers";

type BusyKind = "resume" | "cancel";
interface DelegationHandlers {
	onJump: (item: DelegationItem) => void;
	onResume: (item: DelegationItem) => void;
	onCancelClick: (item: DelegationItem) => void;
	onDismiss: (item: DelegationItem) => void;
}
const omitKey = <T,>(rec: Record<string, T>, k: string): Record<string, T> => {
	if (!(k in rec)) return rec;
	const next = { ...rec };
	delete next[k];
	return next;
};

export async function jumpToDelegationTarget(
	item: Pick<DelegationItem, "targetAgentId" | "targetConversationId">,
	store = useStore,
	isCurrent?: () => boolean,
): Promise<void> {
	await Promise.resolve(store.getState().selectAgent(item.targetAgentId));
	if (isCurrent && !isCurrent()) return;
	const next = store.getState();
	const curConv = next.convs[item.targetAgentId]?.current ?? next.agents.find((a) => a.id === item.targetAgentId)?.conversation_id ?? null;
	if (item.targetConversationId && item.targetConversationId !== curConv) {
		await Promise.resolve(next.switchConversation(item.targetAgentId, item.targetConversationId));
	}
}

interface ActionsProps extends DelegationHandlers {
	item: DelegationItem;
	target: string;
	busy?: BusyKind;
	confirmingCancel: boolean;
	readonlyEnded?: boolean;
	compactDismiss?: boolean;
}

function DelegationActions({ item, target, busy, confirmingCancel, readonlyEnded, compactDismiss, onJump, onResume, onCancelClick, onDismiss }: ActionsProps) {
	return (
		<>
			<button type="button" className="pa-chip sm h-7 px-2 text-xs" onClick={() => onJump(item)} aria-label={`查看${target}的现场对话`} data-testid="delegation-jump">
				<ArrowUpRight size={12} />看现场
			</button>
			{!readonlyEnded && canResumeDelegation(item) && (
				<button type="button" className="pa-chip sm h-7 px-2 text-xs" disabled={!!busy} onClick={() => onResume(item)} data-testid="delegation-resume">
					{busy === "resume" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
					{busy === "resume" ? "续跑中…" : "续跑"}
				</button>
			)}
			{!readonlyEnded && canCancelDelegation(item) && (
				<button
					type="button"
					className={cx("pa-chip sm h-7 px-2 text-xs", confirmingCancel && "pa-delegation-confirm")}
					disabled={!!busy}
					onClick={() => onCancelClick(item)}
					aria-label={confirmingCancel ? `确认取消委派给${target}的任务` : `取消委派给${target}的任务`}
					data-testid="delegation-cancel"
					data-confirming={confirmingCancel ? "true" : undefined}
				>
					{busy === "cancel" ? "取消中…" : confirmingCancel ? "确认取消" : "取消"}
				</button>
			)}
			{!readonlyEnded && canDismissDelegation(item) && (compactDismiss ? (
				<button type="button" className="pa-icon-btn ghost h-7 w-7" onClick={() => onDismiss(item)} aria-label={`忽略${target}的异常提醒`} title="暂时隐藏（状态更新后会再显示）" data-testid="delegation-dismiss">
					<X size={13} />
				</button>
			) : (
				<button type="button" className="pa-chip sm h-7 px-2 text-xs text-mut" onClick={() => onDismiss(item)} aria-label={`忽略${target}的异常提醒`} title="暂时隐藏（状态更新后会再显示）" data-testid="delegation-dismiss">
					忽略
				</button>
			))}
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

function DelegationCard({ item, agents, now, busy, confirmingCancel, error, readonlyEnded, hideActions, onJump, onResume, onCancelClick, onDismiss }: CardProps) {
	const tone = phaseTone(item.phase);
	const target = targetDisplayName(item, agents);
	const rel = formatDelegationRelativeTime(delegationLastActivityTs(item), now);
	const fc = failureClassLabel(item.failureClass);
	const showRetryLimit = (item.phase === "failed" || item.phase === "interrupted") && item.maxRetries > 0 && item.retryCount >= item.maxRetries;
	return (
		<article className="rounded-lg border border-line bg-card px-3 py-2 text-xs" data-testid="delegation-card" data-delegation-id={item.delegationId} data-phase={item.phase}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="pa-delegation-badge" data-tone={tone}>
						<span className="pa-delegation-dot" data-tone={tone} aria-hidden="true" />
						{phaseLabel(item.phase)}
					</span>
					<span className="font-medium text-fg">委派给 {target}</span>
					{rel && <span className="text-mut2">· 最近活动 {rel}</span>}
				</div>
				{!hideActions && (
					<div className="flex shrink-0 flex-wrap items-center gap-1">
						<DelegationActions item={item} target={target} busy={busy} confirmingCancel={confirmingCancel} readonlyEnded={readonlyEnded} onJump={onJump} onResume={onResume} onCancelClick={onCancelClick} onDismiss={onDismiss} />
					</div>
				)}
			</div>
			<div className="mt-1.5 space-y-1 text-xs leading-relaxed">
				<div className="text-fg [overflow-wrap:anywhere]"><span className="text-mut2">任务：</span>{item.title?.trim() || "跨助理委派任务"}</div>
				{item.phase === "waiting_user" && item.waitingReason?.trim() && (
					<div className="text-fg [overflow-wrap:anywhere]"><span className="text-mut2">等待确认：</span>{item.waitingReason.trim()}</div>
				)}
				{item.doneCriteria?.trim() && (
					<div className="text-mut [overflow-wrap:anywhere]"><span className="text-mut2">完成标准：</span>{item.doneCriteria.trim()}</div>
				)}
				{(fc || item.error?.trim()) && (
					<div className="text-mut [overflow-wrap:anywhere]">
						<span className="text-mut2">异常原因：</span>
						{fc ? `${fc}${item.error?.trim() ? ` — ${item.error.trim()}` : ""}` : item.error?.trim()}
					</div>
				)}
				{!readonlyEnded && (
					<div className="text-mut2">续跑进度：{item.retryCount}/{item.maxRetries}{showRetryLimit ? "（已达上限）" : ""}</div>
				)}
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

export function DelegationBarView({ visible, ended, agents, now, expanded, busyIds, confirmCancelId, actionErrors, onToggleExpand, onJump, onResume, onCancelClick, onDismiss }: DelegationBarViewProps) {
	const panelId = useId();
	if (!visible.length) return null;
	const topTone = phaseTone(visible[0].phase);
	const single = visible.length === 1 ? visible[0] : null;
	const summaryText = single ? formatSingleDelegationLine(single, agents) : formatDelegationSummary(visible);
	const singleTarget = single ? targetDisplayName(single, agents) : "";
	const singleErr = single ? actionErrors[single.delegationId] : undefined;
	const handlers = { onJump, onResume, onCancelClick, onDismiss };

	return (
		<div className="pa-delegation-bar" data-testid="delegation-bar" data-tone={topTone} data-count={visible.length}>
			{single ? (
				<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5 sm:flex-nowrap sm:px-5">
					<div className="flex min-w-0 flex-1 basis-[180px] items-center gap-2">
						<span className="pa-delegation-dot" data-tone={topTone} aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate font-medium text-fg" title={summaryText} data-testid="delegation-single-text">{summaryText}</span>
					</div>
					<div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
						<DelegationActions item={single} target={singleTarget} busy={busyIds[single.delegationId]} confirmingCancel={confirmCancelId === single.delegationId} compactDismiss {...handlers} />
						<button type="button" className="pa-icon-btn ghost h-7 w-7" aria-expanded={expanded} aria-controls={panelId} aria-label={expanded ? "收起委派详情" : "展开委派详情"} title={expanded ? "收起详情" : "展开详情"} onClick={onToggleExpand} data-testid="delegation-toggle">
							{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
						</button>
					</div>
				</div>
			) : (
				<button type="button" className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left transition hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:px-5" aria-expanded={expanded} aria-controls={panelId} onClick={onToggleExpand} data-testid="delegation-toggle">
					<span className="pa-delegation-dot" data-tone={topTone} aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate font-medium text-fg" title={summaryText} data-testid="delegation-summary-text">{summaryText}</span>
					<span className="inline-flex shrink-0 items-center gap-1 text-xs text-mut">
						{expanded ? "收起" : "展开"}{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
					</span>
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
								{ended.map((item) => (
									<DelegationCard key={item.delegationId} item={item} agents={agents} now={now} confirmingCancel={false} readonlyEnded {...handlers} />
								))}
							</div>
						</details>
					)}
				</div>
			)}
		</div>
	);
}

export function DelegationBar({ agentId, conversationId }: { agentId: string; conversationId: string | null }) {
	const delegationsVersion = useStore((s) => s.delegationsVersion);
	const agents = useStore((s) => s.agents);
	const [items, setItems] = useState<DelegationItem[]>([]);
	const [expanded, setExpanded] = useState(false);
	const [dismissed, setDismissed] = useState<Record<string, string>>({});
	const [busyIds, setBusyIds] = useState<Record<string, BusyKind>>({});
	const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
	const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
	const [now, setNow] = useState(() => Date.now());

	const scopeKey = `${agentId}:${conversationId ?? ""}`;
	const scopeRef = useRef(scopeKey);
	const fetchGenRef = useRef(0);
	const navGenRef = useRef(0);
	const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearConfirmTimer = () => {
		if (!confirmTimerRef.current) return;
		clearTimeout(confirmTimerRef.current);
		confirmTimerRef.current = null;
	};

	useEffect(() => () => clearConfirmTimer(), []);

	useEffect(() => {
		scopeRef.current = scopeKey;
		fetchGenRef.current++;
		clearConfirmTimer();
		setItems([]);
		setExpanded(false);
		setBusyIds({});
		setConfirmCancelId(null);
		setActionErrors({});
	}, [scopeKey]);

	useEffect(() => {
		if (!conversationId) return;
		const gen = ++fetchGenRef.current;
		const reqScope = scopeKey;
		const ctrl = new AbortController();
		void api<{ delegations?: DelegationItem[] }>(
			`/api/agents/${encodeURIComponent(agentId)}/delegations?scope=caller&conversationId=${encodeURIComponent(conversationId)}&limit=20`,
			{ signal: ctrl.signal },
		)
			.then((res) => {
				if (gen !== fetchGenRef.current || reqScope !== scopeRef.current) return;
				setItems(Array.isArray(res?.delegations) ? res.delegations : []);
			})
			.catch((e: unknown) => {
				if (ctrl.signal.aborted || (e as { name?: string })?.name === "AbortError") return;
			});
		return () => ctrl.abort();
	}, [agentId, conversationId, delegationsVersion, scopeKey]);

	const { visible, ended } = useMemo(
		() => partitionDelegations(items, { agentId, conversationId, now, dismissed }),
		[items, agentId, conversationId, now, dismissed],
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
		void jumpToDelegationTarget(item, useStore, () => navGen === navGenRef.current);
	};

	const runAction = async (id: string, kind: BusyKind, path: string) => {
		const reqScope = scopeRef.current;
		setBusyIds((prev) => ({ ...prev, [id]: kind }));
		setActionErrors((prev) => omitKey(prev, id));
		try {
			const res = await api<{ delegation?: DelegationItem }>(path, { method: "POST" });
			if (reqScope !== scopeRef.current) return;
			if (res?.delegation) setItems((prev) => mergeUpdatedDelegation(prev, res.delegation!));
		} catch (e: unknown) {
			if (reqScope !== scopeRef.current) return;
			const msg = e instanceof Error && e.message ? e.message : kind === "resume" ? "续跑失败，请稍后重试" : "取消失败，请稍后重试";
			setActionErrors((prev) => ({ ...prev, [id]: msg }));
		} finally {
			if (reqScope === scopeRef.current) setBusyIds((prev) => omitKey(prev, id));
		}
	};

	const handleResume = (item: DelegationItem) => {
		if (!busyIds[item.delegationId]) void runAction(item.delegationId, "resume", `/api/delegations/${encodeURIComponent(item.delegationId)}/resume`);
	};

	const handleCancelClick = (item: DelegationItem) => {
		const id = item.delegationId;
		if (busyIds[id]) return;
		if (confirmCancelId !== id) {
			clearConfirmTimer();
			setConfirmCancelId(id);
			confirmTimerRef.current = setTimeout(() => {
				confirmTimerRef.current = null;
				setConfirmCancelId((cur) => (cur === id ? null : cur));
			}, CONFIRM_CANCEL_MS);
			return;
		}
		clearConfirmTimer();
		setConfirmCancelId(null);
		void runAction(id, "cancel", `/api/delegations/${encodeURIComponent(id)}/cancel`);
	};

	const handleDismiss = (item: DelegationItem) => {
		setDismissed((prev) => ({ ...prev, [item.delegationId]: delegationDismissKey(item) }));
		setActionErrors((prev) => omitKey(prev, item.delegationId));
	};

	return (
		<DelegationBarView
			visible={visible} ended={ended} agents={agents} now={now} expanded={expanded}
			busyIds={busyIds} confirmCancelId={confirmCancelId} actionErrors={actionErrors}
			onToggleExpand={() => setExpanded((v) => !v)}
			onJump={handleJump} onResume={handleResume} onCancelClick={handleCancelClick} onDismiss={handleDismiss}
		/>
	);
}
