/**
 * 目标侧来单状态条（IncomingDelegationBar）、输入框续跑武装条（ContinueDelegationBar）与非阻塞补关联确认条。
 * - 普通单聊无活跃来单、无近期未处理异常来单、无待确认补关联提示时返回 null（零视觉负担）。
 * - 绝不静默自动把普通消息关联到异常委派；仅在唯一命中时展示可取消的轻量确认条。
 */
import { ArrowUpRight, Check, ChevronDown, ChevronUp, CornerDownRight, Link2, Loader2, LocateFixed, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Message } from "../types";
import { cx } from "./ui";
import {
	callerDisplayName, canContinueIncomingDelegation, delegationLastActivityTs, delegationTone,
	delegationVersionBody, failureClassLabel, findAttachableDelegation, formatDelegationRelativeTime,
	formatIncomingDelegationLine, partitionIncomingDelegations, phaseLabel, phaseTone, type DelegationItem,
} from "./delegation-helpers";
import {
	formatDelegationActionError, jumpToDelegationCaller, omitRecordKey, useScopedDelegations,
} from "./DelegationBar";

export interface AttachPromptState {
	delegation: DelegationItem;
	messageId: string;
}

/** 输入框内的显式续跑武装条（紧邻 ReplyBar 位置），取消或切对话即解除武装。 */
export function ContinueDelegationBar({ item, agents, onCancel }: { item: DelegationItem; agents: readonly { id: string; name: string }[]; onCancel: () => void }) {
	const title = item.title?.trim() || "跨助理委派任务";
	const caller = callerDisplayName(item, agents);
	return (
		<div className="pa-quote-bar items-center" data-testid="continue-delegation-bar" role="status">
			<CornerDownRight className="pa-ic pa-quote-bar-ic shrink-0" />
			<div className="pa-quote-main text-xs text-fg [overflow-wrap:anywhere]">
				将作为继续「<span className="font-medium">{title}</span>」（来自 {caller}）发送
			</div>
			<button type="button" className="pa-chip sm h-7 shrink-0 px-2 text-xs text-mut" onClick={onCancel} data-testid="continue-delegation-cancel">
				取消
			</button>
		</div>
	);
}

interface IncomingHandlers {
	onJumpCaller: (item: DelegationItem) => void;
	onLocateCard: (messageId: string) => void;
	onContinue: (item: DelegationItem) => void;
	onHandle: (item: DelegationItem) => void;
}

function IncomingItemRow({
	item, agents, now, continueId, busy, error, onJumpCaller, onLocateCard, onContinue, onHandle,
}: IncomingHandlers & {
	item: DelegationItem;
	agents: readonly { id: string; name: string }[];
	now: number;
	continueId: string | null;
	busy?: boolean;
	error?: string;
}) {
	const caller = callerDisplayName(item, agents);
	const tone = phaseTone(item.phase);
	const isAbnormal = item.phase === "failed" || item.phase === "interrupted";
	const line = formatIncomingDelegationLine(item, agents);
	const fc = failureClassLabel(item.failureClass);
	const rel = formatDelegationRelativeTime(delegationLastActivityTs(item), now);
	const canContinue = canContinueIncomingDelegation(item);
	const selected = continueId === item.delegationId;

	if (!isAbnormal) {
		return (
			<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5 sm:flex-nowrap sm:px-5" data-testid="incoming-delegation-item" data-delegation-id={item.delegationId} data-phase={item.phase}>
				<div className="flex min-w-0 flex-1 basis-[180px] items-center gap-2">
					<span className="pa-delegation-dot" data-tone={tone} aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate font-medium text-fg" title={line} data-testid="incoming-delegation-text">{line}</span>
				</div>
				<div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
					{item.phase === "waiting_user" && item.waitingCardMessageId && (
						<button type="button" className="pa-chip sm h-7 px-2 text-xs" onClick={() => onLocateCard(item.waitingCardMessageId!)} data-testid="incoming-delegation-locate-card">
							<LocateFixed size={12} />定位确认卡
						</button>
					)}
					<button type="button" className="pa-chip sm h-7 px-2 text-xs" onClick={() => onJumpCaller(item)} aria-label={`查看派单方${caller}的对话`} data-testid="incoming-delegation-jump-caller">
						<ArrowUpRight size={12} />看派单方
					</button>
				</div>
			</div>
		);
	}

	return (
		<article className="px-3 py-2 text-xs sm:px-5" data-testid="incoming-delegation-item" data-delegation-id={item.delegationId} data-phase={item.phase}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="pa-delegation-badge" data-tone={tone}>
						<span className="pa-delegation-dot" data-tone={tone} aria-hidden="true" />
						{phaseLabel(item.phase)}
					</span>
					<span className="font-medium text-fg [overflow-wrap:anywhere]">来自 {caller} 的委派：{item.title?.trim() || "跨助理委派任务"}</span>
					{rel && <span className="text-mut2">· {rel}</span>}
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1">
					{canContinue ? (
						<button type="button" className={cx("pa-chip sm h-7 px-2 text-xs", selected && "pa-chip-on")} disabled={busy} onClick={() => onContinue(item)} aria-pressed={selected} data-testid="incoming-delegation-continue">
							<CornerDownRight size={12} />{selected ? "已选中继续" : "继续这项委派"}
						</button>
					) : (
						<span className="text-mut2">续跑已达上限（{item.retryCount}/{item.maxRetries}）</span>
					)}
					<button type="button" className="pa-chip sm h-7 px-2 text-xs text-mut" disabled={busy} onClick={() => onHandle(item)} aria-label={`将来自${caller}的异常委派标记为已处理`} data-testid="incoming-delegation-handle">
						{busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
						{busy ? "处理中…" : "标记已处理"}
					</button>
					<button type="button" className="pa-chip sm h-7 px-2 text-xs" onClick={() => onJumpCaller(item)} aria-label={`查看派单方${caller}的对话`} data-testid="incoming-delegation-jump-caller">
						<ArrowUpRight size={12} />看派单方
					</button>
				</div>
			</div>
			<div className="mt-1 space-y-0.5 leading-relaxed">
				{(fc || item.error?.trim()) && (
					<div className="text-mut [overflow-wrap:anywhere]">
						<span className="text-mut2">异常原因：</span>
						{fc ? `${fc}${item.error?.trim() ? ` — ${item.error.trim()}` : ""}` : item.error?.trim()}
					</div>
				)}
				{item.advice?.trim() && (
					<div className="text-mut [overflow-wrap:anywhere]" data-testid="incoming-delegation-advice">
						<span className="text-mut2">处理建议：</span>{item.advice.trim()}
					</div>
				)}
				{error && <div className="pa-delegation-err" role="alert" data-testid="incoming-delegation-error">{error}</div>}
			</div>
		</article>
	);
}

export interface IncomingDelegationBarViewProps extends IncomingHandlers {
	active: readonly DelegationItem[];
	abnormal: readonly DelegationItem[];
	agents: readonly { id: string; name: string }[];
	now: number;
	expanded: boolean;
	continueId: string | null;
	busyIds: Readonly<Record<string, boolean>>;
	actionErrors: Readonly<Record<string, string>>;
	attachPrompt: AttachPromptState | null;
	attaching: boolean;
	attachError: string | null;
	onToggleExpand: () => void;
	onConfirmAttach: () => void;
	onDismissAttach: () => void;
	onDismissAttachError: () => void;
}

export function IncomingDelegationBarView({
	active, abnormal, agents, now, expanded, continueId, busyIds, actionErrors,
	attachPrompt, attaching, attachError,
	onToggleExpand, onJumpCaller, onLocateCard, onContinue, onHandle,
	onConfirmAttach, onDismissAttach, onDismissAttachError,
}: IncomingDelegationBarViewProps) {
	const panelId = useId();
	const all = useMemo(() => [...active, ...abnormal], [active, abnormal]);
	if (!all.length && !attachPrompt && !attachError) return null;

	const topTone = all.length ? delegationTone(all[0]) : "active";
	const collapsible = all.length > 2;
	const summaryParts = [`收到 ${all.length} 项来单委派`];
	if (active.length) summaryParts.push(`${active.length} 项进行中`);
	if (abnormal.length) summaryParts.push(`${abnormal.length} 项待处理异常`);
	const summaryText = summaryParts.join(" · ");
	const handlers = { onJumpCaller, onLocateCard, onContinue, onHandle };
	const attachTitle = attachPrompt?.delegation.title?.trim() || "跨助理委派任务";
	const attachCaller = attachPrompt ? callerDisplayName(attachPrompt.delegation, agents) : "";
	const renderList = () => all.map((item) => (
		<IncomingItemRow key={item.delegationId} item={item} agents={agents} now={now} continueId={continueId} busy={!!busyIds[item.delegationId]} error={actionErrors[item.delegationId]} {...handlers} />
	));

	return (
		<div className="pa-delegation-bar" data-testid="incoming-delegation-bar" data-tone={topTone} data-count={all.length}>
			{collapsible ? (
				<>
					<button type="button" className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left transition hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:px-5" aria-expanded={expanded} aria-controls={panelId} onClick={onToggleExpand} data-testid="incoming-delegation-toggle">
						<span className="pa-delegation-dot" data-tone={topTone} aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate font-medium text-fg" title={summaryText}>{summaryText}</span>
						<span className="inline-flex shrink-0 items-center gap-1 text-xs text-mut">{expanded ? "收起" : "展开"}{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>
					</button>
					{expanded && <div id={panelId} className="max-h-72 divide-y divide-line overflow-y-auto scrollbar-thin border-t border-line" data-testid="incoming-delegation-panel">{renderList()}</div>}
				</>
			) : all.length > 0 ? <div className="divide-y divide-line">{renderList()}</div> : null}

			{attachPrompt && (
				<div className="pa-delegation-attach px-3 py-2 text-xs sm:px-5" role="status" data-testid="attach-delegation-prompt">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex min-w-0 flex-1 basis-[200px] items-start gap-1.5 text-fg [overflow-wrap:anywhere]">
							<Link2 size={13} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
							<span>刚才发出的消息看起来是在继续「<span className="font-medium">{attachTitle}</span>」，要关联到这条委派并同步给 {attachCaller} 吗？</span>
						</div>
						<div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
							<button type="button" className="pa-chip pa-chip-on sm h-7 px-2 text-xs" disabled={attaching} onClick={onConfirmAttach} data-testid="attach-delegation-confirm">
								{attaching ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
								{attaching ? "关联中…" : "关联并同步状态"}
							</button>
							<button type="button" className="pa-chip sm h-7 px-2 text-xs text-mut" disabled={attaching} onClick={onDismissAttach} data-testid="attach-delegation-dismiss">
								不用
							</button>
						</div>
					</div>
					{attachError && <div className="pa-delegation-err mt-1" role="alert" data-testid="attach-delegation-error">{attachError}</div>}
				</div>
			)}

			{!attachPrompt && attachError && (
				<div className="pa-delegation-attach flex items-center justify-between gap-2 px-3 py-1.5 text-xs sm:px-5" role="alert" data-testid="attach-delegation-error">
					<span className="pa-delegation-err">{attachError}</span>
					<button type="button" className="pa-icon-btn ghost h-6 w-6 shrink-0" aria-label="关闭提示" onClick={onDismissAttachError}>
						<X size={12} />
					</button>
				</div>
			)}
		</div>
	);
}

export function IncomingDelegationBar({
	agentId, conversationId, continueId, ordinarySent,
	onJumpMessage, onSelectContinue, onInvalidContinue, onClearOrdinarySent,
}: {
	agentId: string;
	conversationId: string | null;
	continueId: string | null;
	ordinarySent: { seq: number; message: Message } | null;
	onJumpMessage: (messageId: string) => void;
	onSelectContinue: (item: DelegationItem) => void;
	onInvalidContinue: () => void;
	onClearOrdinarySent: () => void;
}) {
	const agents = useStore((s) => s.agents);
	const { items, scopeKey, scopeRef, refresh, mergeItem } = useScopedDelegations("target", agentId, conversationId);
	const [expanded, setExpanded] = useState(false);
	const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
	const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
	const [attachPrompt, setAttachPrompt] = useState<AttachPromptState | null>(null);
	const [attaching, setAttaching] = useState(false);
	const [attachError, setAttachError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const navGenRef = useRef(0);
	const pendingNavAgentRef = useRef<string | null>(null);
	const checkedSeqRef = useRef(0);

	useEffect(() => () => { navGenRef.current++; pendingNavAgentRef.current = null; }, []);

	useEffect(() => {
		if (pendingNavAgentRef.current !== agentId) {
			navGenRef.current++;
			pendingNavAgentRef.current = null;
		}
		setExpanded(false); setBusyIds({}); setActionErrors({});
		setAttachPrompt(null); setAttaching(false); setAttachError(null);
	}, [scopeKey, agentId]);

	const { active, abnormal } = useMemo(
		() => partitionIncomingDelegations(items, { agentId, conversationId, now }),
		[items, agentId, conversationId, now],
	);

	useEffect(() => { setNow(Date.now()); }, [items]);
	useEffect(() => {
		if (!active.length) return;
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, [active.length]);

	useEffect(() => {
		if (!continueId) return;
		const matched = items.find((x) => x.delegationId === continueId);
		if (matched && !canContinueIncomingDelegation(matched)) onInvalidContinue();
	}, [items, continueId, onInvalidContinue]);

	useEffect(() => {
		if (!ordinarySent) { setAttachPrompt(null); setAttachError(null); return; }
		if (ordinarySent.seq === checkedSeqRef.current) return;
		checkedSeqRef.current = ordinarySent.seq;
		const messages = useStore.getState().messages[agentId] ?? [];
		const candidate = findAttachableDelegation({ incoming: items, messages, sentMessage: ordinarySent.message, now: Date.now() });
		setAttachPrompt(candidate ? { delegation: candidate, messageId: ordinarySent.message.id } : null);
		setAttachError(null);
	}, [ordinarySent, agentId, items]);

	useEffect(() => {
		if (!attachPrompt) return;
		const latest = items.find((x) => x.delegationId === attachPrompt.delegation.delegationId);
		const invalid = active.length > 0 || !latest || latest.phase !== attachPrompt.delegation.phase
			|| latest.stateVersion !== attachPrompt.delegation.stateVersion || !canContinueIncomingDelegation(latest);
		if (invalid) setAttachPrompt(null);
	}, [items, active.length, attachPrompt]);

	const handleJumpCaller = (item: DelegationItem) => {
		const navGen = ++navGenRef.current;
		pendingNavAgentRef.current = item.callerAgentId;
		void jumpToDelegationCaller(item, useStore, () => navGen === navGenRef.current).finally(() => {
			if (navGen === navGenRef.current) pendingNavAgentRef.current = null;
		});
	};

	const handleMarkHandled = async (item: DelegationItem) => {
		const id = item.delegationId;
		if (busyIds[id]) return;
		const reqScope = scopeRef.current;
		setBusyIds((prev) => ({ ...prev, [id]: true }));
		setActionErrors((prev) => omitRecordKey(prev, id));
		try {
			const res = await api<{ delegation?: DelegationItem }>(`/api/delegations/${encodeURIComponent(id)}/handle`, {
				method: "POST", json: { handled: true, ...delegationVersionBody(item) },
			});
			if (reqScope !== scopeRef.current) return;
			if (res?.delegation) mergeItem(res.delegation);
		} catch (e: unknown) {
			if (reqScope !== scopeRef.current) return;
			const { isConflict, message } = formatDelegationActionError(e, "标记已处理失败，请稍后重试");
			setActionErrors((prev) => ({ ...prev, [id]: message }));
			if (isConflict) refresh();
		} finally {
			if (reqScope === scopeRef.current) setBusyIds((prev) => omitRecordKey(prev, id));
		}
	};

	const handleConfirmAttach = async () => {
		if (!attachPrompt || attaching) return;
		const { delegation, messageId } = attachPrompt;
		const reqScope = scopeRef.current;
		setAttaching(true);
		setAttachError(null);
		try {
			const res = await api<{ delegation?: DelegationItem }>(`/api/delegations/${encodeURIComponent(delegation.delegationId)}/attach-message`, {
				method: "POST", json: { messageId, ...delegationVersionBody(delegation) },
			});
			if (reqScope !== scopeRef.current) return;
			if (res?.delegation) mergeItem(res.delegation);
			setAttachPrompt(null);
			setAttachError(null);
			onClearOrdinarySent();
		} catch (e: unknown) {
			if (reqScope !== scopeRef.current) return;
			const { isConflict, message } = formatDelegationActionError(e, "关联委派失败，请稍后重试");
			setAttachError(message);
			if (isConflict) refresh();
		} finally {
			if (reqScope === scopeRef.current) setAttaching(false);
		}
	};

	return (
		<IncomingDelegationBarView
			active={active} abnormal={abnormal} agents={agents} now={now} expanded={expanded}
			continueId={continueId} busyIds={busyIds} actionErrors={actionErrors}
			attachPrompt={attachPrompt} attaching={attaching} attachError={attachError}
			onToggleExpand={() => setExpanded((v) => !v)}
			onJumpCaller={handleJumpCaller} onLocateCard={onJumpMessage} onContinue={onSelectContinue}
			onHandle={(item) => void handleMarkHandled(item)}
			onConfirmAttach={() => void handleConfirmAttach()}
			onDismissAttach={() => { setAttachPrompt(null); setAttachError(null); onClearOrdinarySent(); }}
			onDismissAttachError={() => setAttachError(null)}
		/>
	);
}
