/**
 * v4 终稿唯一终身主对话区（居中 700px，纯白/纯黑呼吸留白）：
 * - 极安静顶栏：左侧仅「Pi」（窄屏带菜单键），右侧仅 1 枚柔和胶囊「● N 件事进行中 ›」
 * - 唯一不断线时间线：昨日简短往来 + 「今天」日期分割线 + 今日两件事，支持「翻篇」水平分割线
 * - 输入框底栏两个极轻辅助出口：「翻篇」与「只聊这一次」（绝不造多对话列表）
 * - 输入区上方 4 枚自然快捷示例（宽屏单行排开，窄/矮屏折叠为「试试这些」，点击绝不覆盖草稿）
 */
import { ArrowUp, ChevronDown, ChevronRight, EyeOff, FileCheck2, Lock, Menu, Minus, Sparkles, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CompositionEvent, type KeyboardEvent, type RefObject } from "react";
import { InlineApproachRow, InlineDecisionBar, PauseClarifyInline, RoutingCorrectionBar } from "./ChatCards";
import { SAMPLE_PROMPTS } from "./scenario";
import type {
	ApproachScope,
	ChatMessage,
	DeliverableItem,
	ImprovementRecord,
	QuickChoiceItem,
	RoutingFixChoice,
	SendShortcut,
	TaskItem,
} from "./types";

interface ChatStageProps {
	messages: ChatMessage[];
	draft: string;
	ephemeralMode: boolean;
	tasks: Record<string, TaskItem>;
	deliverables: DeliverableItem[];
	quickChoices: Record<string, QuickChoiceItem>;
	improvement: ImprovementRecord;
	supplementTask: TaskItem | null;
	continueDeliverable: DeliverableItem | null;
	activeTaskCount: number;
	pendingDecisionCount: number;
	sendShortcut: SendShortcut;
	showMenuBtn: boolean;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	scrollerRef: RefObject<HTMLDivElement | null>;
	onOpenDrawer: () => void;
	onOpenWorkPanel: (focusDeliverableId?: string) => void;
	onOpenScene: (taskId: string) => void;
	onOpenAbout: () => void;
	onDraftChange: (text: string) => void;
	onToggleEphemeral: () => void;
	onTurnPage: () => void;
	onClearSupplement: () => void;
	onClearContinueDeliverable: () => void;
	onSend: (text: string, preserveDraft?: boolean) => void;
	onChangeApproach: (choiceId: string, scope: ApproachScope, customText?: string) => void;
	onResolveDecision: (taskId: string, decisionId: string, optionId: string) => void;
	onResolvePauseClarify: (clarifyId: string, choice: "all" | "none" | string) => void;
	onRoutingFix: (correctionId: string, fix: RoutingFixChoice) => void;
	onScrollSave: (top: number) => void;
}

const IME_WINDOW_MS = 120;

export function ChatStage({
	messages,
	draft,
	ephemeralMode,
	tasks,
	deliverables,
	quickChoices,
	improvement,
	supplementTask,
	continueDeliverable,
	activeTaskCount,
	pendingDecisionCount,
	sendShortcut,
	showMenuBtn,
	composerRef,
	scrollerRef,
	onOpenDrawer,
	onOpenWorkPanel,
	onOpenScene,
	onOpenAbout,
	onDraftChange,
	onToggleEphemeral,
	onTurnPage,
	onClearSupplement,
	onClearContinueDeliverable,
	onSend,
	onChangeApproach,
	onResolveDecision,
	onResolvePauseClarify,
	onRoutingFix,
	onScrollSave,
}: ChatStageProps) {
	const [pendingSample, setPendingSample] = useState<string | null>(null);
	const [quickOpen, setQuickOpen] = useState(false);
	const [isCompactQuick, setIsCompactQuick] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth <= 760 || window.innerHeight <= 520 : false,
	);
	const imeRef = useRef({ composing: false, acked: false, endEventTs: null as number | null, endLocalTs: null as number | null });

	useEffect(() => {
		const update = () => {
			const compact = window.innerWidth <= 760 || window.innerHeight <= 520;
			setIsCompactQuick(compact);
			if (!compact) setQuickOpen(false);
		};
		window.addEventListener("resize", update);
		return () => window.removeEventListener("resize", update);
	}, []);

	useLayoutEffect(() => {
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		const maxH = typeof window !== "undefined" && window.innerHeight <= 480 ? 56 : 148;
		el.style.height = `${Math.min(el.scrollHeight, maxH)}px`;
	}, [draft, composerRef]);

	const prevCountRef = useRef(messages.length);
	useLayoutEffect(() => {
		const el = scrollerRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
	}, [scrollerRef]);

	useEffect(() => {
		const el = scrollerRef.current;
		if (!el) return;
		if (messages.length > prevCountRef.current) el.scrollTop = el.scrollHeight;
		prevCountRef.current = messages.length;
	}, [messages.length, scrollerRef]);

	const triggerSend = () => {
		if (!draft.trim()) return;
		setPendingSample(null);
		onSend(draft, false);
	};

	const onCompStart = () => {
		imeRef.current = { composing: true, acked: false, endEventTs: null, endLocalTs: null };
	};

	const onCompEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
		const st = imeRef.current;
		st.composing = false;
		if (st.acked) {
			st.acked = false;
			st.endEventTs = null;
			st.endLocalTs = null;
			return;
		}
		const ts = e.nativeEvent?.timeStamp;
		st.endEventTs = typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : null;
		st.endLocalTs = performance.now();
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		const native = e.nativeEvent;
		const st = imeRef.current;
		const composing = st.composing || !!native.isComposing || native.keyCode === 229;
		if (composing) {
			if (e.key === "Enter") st.acked = true;
			return;
		}
		if (e.key !== "Enter" || e.repeat || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
		if (st.endEventTs !== null || st.endLocalTs !== null) {
			const evTs = typeof native.timeStamp === "number" && Number.isFinite(native.timeStamp) && native.timeStamp > 0 ? native.timeStamp : null;
			const delta = evTs !== null && st.endEventTs !== null ? evTs - st.endEventTs : performance.now() - (st.endLocalTs ?? performance.now());
			st.endEventTs = null;
			st.endLocalTs = null;
			if (Math.abs(delta) <= IME_WINDOW_MS) return;
		}
		const wantsSend = sendShortcut === "enter" ? !e.shiftKey : e.shiftKey;
		if (!wantsSend) return;
		e.preventDefault();
		triggerSend();
	};

	const handleSampleClick = (text: string) => {
		if (!draft.trim()) {
			onSend(text, false);
			return;
		}
		setPendingSample(text);
	};

	const dotTone = (status: TaskItem["status"]) =>
		status === "waiting_decision" ? "is-warn" : status === "done" ? "is-ok" : status === "paused" ? "is-danger" : "is-run";

	const renderEntry = (msg: ChatMessage) => {
		if (msg.kind === "date_divider") {
			return (
				<div key={msg.id} className="oa-date-divider" role="separator" aria-label={msg.text} data-testid={`oa-divider-${msg.id}`}>
					<span>{msg.text}</span>
				</div>
			);
		}
		if (msg.kind === "turn_page") {
			return (
				<div key={msg.id} className="oa-turn-divider" role="separator" aria-label={msg.text} data-testid="oa-turn-page-divider">
					<span>{msg.text}</span>
				</div>
			);
		}

		const isUser = msg.role === "user";
		const refs = (msg.taskRefs ?? []).map((id) => tasks[id]).filter(Boolean);
		const choice = msg.quickChoiceId ? quickChoices[msg.quickChoiceId] : undefined;
		const decTask = msg.decisionRef ? tasks[msg.decisionRef.taskId] : undefined;
		const dec = decTask?.decision?.id === msg.decisionRef?.decisionId ? decTask?.decision : undefined;
		const deliv = msg.deliverableRef ? deliverables.find((d) => d.id === msg.deliverableRef) : undefined;

		return (
			<article key={msg.id} className={`oa-msg ${isUser ? "is-user" : "is-pi"}`} data-testid={`oa-msg-${msg.id}`}>
				{isUser ? (
					<div className="oa-user-col">
						{(msg.targetLabel || msg.ephemeralTag) && (
							<div className="oa-user-tags">
								{msg.targetLabel && <span className="oa-target-tag">{msg.targetLabel}</span>}
								{msg.ephemeralTag && <span className="oa-target-tag is-ephem">只聊这一次</span>}
							</div>
						)}
						<div className="oa-user-bubble">{msg.text}</div>
						<div className="oa-msg-time">{msg.time}</div>
					</div>
				) : (
					<div className="oa-pi-col">
						{(msg.directBadge || msg.ephemeralTag) && (
							<div className="oa-pi-badges">
								{msg.directBadge && (
									<div className="oa-direct-badge" data-testid="oa-direct-badge">
										<Sparkles size={12} aria-hidden="true" />
										<span>{msg.directBadge}</span>
									</div>
								)}
								{msg.ephemeralTag && <span className="oa-ephem-pill">本次临时聊 · 不记入关于我</span>}
							</div>
						)}

						<div className="oa-pi-text">
							{msg.text}
							{msg.habitLinkId && (
								<button type="button" className="oa-inline-action" onClick={onOpenAbout} data-testid="oa-msg-goto-about">
									<span>去看看</span>
									<ChevronRight size={13} aria-hidden="true" />
								</button>
							)}
						</div>

						{(choice || msg.introSecondLine) && (
							<div className="oa-intro-list">
								{choice && (
									<InlineApproachRow
										item={choice}
										ephemeralMode={ephemeralMode}
										onChangeApproach={onChangeApproach}
										onOpenAbout={onOpenAbout}
									/>
								)}
								{msg.introSecondLine && (
									<div className="oa-intro-point">
										<div className="oa-intro-line">
											<span className="oa-bullet-dot" aria-hidden="true" />
											<div className="oa-intro-copy">
												<strong>远程桌面</strong>：{msg.introSecondLine.replace(/^远程桌面：/, "")}
											</div>
										</div>
									</div>
								)}
							</div>
						)}

						{dec && decTask && <InlineDecisionBar task={decTask} decision={dec} onResolve={onResolveDecision} />}

						{msg.clarifyPause && <PauseClarifyInline clarify={msg.clarifyPause} tasks={tasks} onPick={onResolvePauseClarify} />}

						{deliv && (
							<button
								type="button"
								className="oa-deliv-chip"
								onClick={() => onOpenWorkPanel(deliv.id)}
								data-testid={`oa-chat-deliv-${deliv.id}`}
							>
								<FileCheck2 size={14} aria-hidden="true" />
								<span className="oa-trunc">已交付 · {deliv.title}</span>
								<ChevronRight size={13} aria-hidden="true" />
							</button>
						)}

						{refs.length > 0 && (
							<div className="oa-inline-tasks" role="list" aria-label="手头进展">
								{refs.map((task) => (
									<button
										key={task.id}
										type="button"
										role="listitem"
										className="oa-task-row"
										onClick={() => onOpenScene(task.id)}
										data-testid={`oa-inline-task-${task.id}`}
									>
										<span className={`oa-row-dot ${dotTone(task.status)}`} aria-hidden="true" />
										<span className="oa-task-row-body">
											<span className="oa-task-row-title">{task.title}</span>
											<span className="oa-row-sep" aria-hidden="true">—</span>
											<span className="oa-task-row-change">{task.latestChange}</span>
											{task.modelLocked && (
												<span className="oa-inline-lock">
													<Lock size={11} aria-hidden="true" />
													<span>{task.model}</span>
												</span>
											)}
										</span>
										<ChevronRight size={14} className="oa-chevron" aria-hidden="true" />
									</button>
								))}
							</div>
						)}

						{msg.routingCorrection && <RoutingCorrectionBar correction={msg.routingCorrection} tasks={tasks} onFix={onRoutingFix} />}

						{msg.improvementRef && improvement.created && (
							<button type="button" className="oa-imp-link" onClick={onOpenAbout} data-testid="oa-open-about-opt">
								<Sparkles size={13} aria-hidden="true" />
								<span className="oa-trunc">
									{improvement.active ? "去「关于我」查看进度合并或一键撤回" : "进度合并已撤回 · 去「关于我」可重新打开"}
								</span>
								<ChevronRight size={13} aria-hidden="true" />
							</button>
						)}

						<div className="oa-msg-time">{msg.time}</div>
					</div>
				)}
			</article>
		);
	};

	const hintText = sendShortcut === "enter" ? "Enter 发送 · Shift+Enter 换行" : "Shift+Enter 发送 · Enter 换行";
	const showPulse = activeTaskCount > 0;
	const pulseText = `${activeTaskCount} 件事进行中`;

	const placeholder = continueDeliverable
		? `说说想把「${continueDeliverable.title}」怎么改…`
		: supplementTask
			? `给「${supplementTask.title}」插一句要求…`
			: ephemeralMode
				? "临时聊几句（不会记进「关于我」）…"
				: "直接告诉 Pi 你想办的事…";

	return (
		<main className="oa-main">
			<header className="oa-header">
				<div className="oa-header-left">
					{showMenuBtn && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<span className="oa-header-topic oa-trunc">Pi</span>
				</div>
				{showPulse && (
					<div className="oa-header-right">
						<button
							type="button"
							className={`oa-pulse-pill${pendingDecisionCount > 0 ? " is-warn" : ""}`}
							onClick={() => onOpenWorkPanel()}
							data-testid="oa-header-pulse"
						>
							<span className={`oa-pulse-dot${pendingDecisionCount > 0 ? " is-warn" : " is-ok"}`} aria-hidden="true" />
							<span>{pulseText}</span>
							<ChevronRight size={13} aria-hidden="true" />
						</button>
					</div>
				)}
			</header>

			<div ref={scrollerRef} className="oa-thread-scroll" onScroll={(e) => onScrollSave(e.currentTarget.scrollTop)} data-testid="oa-thread">
				<div className="oa-thread-inner">{messages.map(renderEntry)}</div>
			</div>

			<div className="oa-composer-dock">
				<div className="oa-composer-inner">
					{ephemeralMode && (
						<div className="oa-ephemeral-bar" role="status" data-testid="oa-ephemeral-bar">
							<span className="oa-ephem-bar-copy">
								<EyeOff size={13} aria-hidden="true" />
								<span>这次只临时聊，不记进「关于我」</span>
							</span>
							<button type="button" className="oa-inline-clear" onClick={onToggleEphemeral} data-testid="oa-ephemeral-close">
								<span>关闭</span>
							</button>
						</div>
					)}

					{supplementTask && (
						<div className="oa-supplement-bar" data-testid="oa-supplement-bar">
							<span className="oa-trunc">正在给「{supplementTask.title}」补一句要求</span>
							<button type="button" className="oa-inline-clear" aria-label="取消补充" onClick={onClearSupplement} data-testid="oa-supplement-clear">
								<X size={13} aria-hidden="true" />
								<span>取消</span>
							</button>
						</div>
					)}

					{continueDeliverable && (
						<div className="oa-supplement-bar" data-testid="oa-continue-deliv-bar">
							<span className="oa-trunc">正在接着改「{continueDeliverable.title}」（原成品会保留不丢）</span>
							<button
								type="button"
								className="oa-inline-clear"
								aria-label="取消接着改"
								onClick={onClearContinueDeliverable}
								data-testid="oa-continue-deliv-clear"
							>
								<X size={13} aria-hidden="true" />
								<span>取消</span>
							</button>
						</div>
					)}

					{pendingSample && (
						<div className="oa-sample-guard" role="region" aria-label="保留草稿提示" data-testid="oa-sample-guard">
							<span>你输入框里还有没发完的话，直接试试这句不会冲掉草稿：</span>
							<div className="oa-sample-guard-btns">
								<button
									type="button"
									className="oa-btn-primary oa-btn-sm"
									onClick={() => {
										const t = pendingSample;
										setPendingSample(null);
										onSend(t, true);
										composerRef.current?.focus();
									}}
									data-testid="oa-sample-run-keep-draft"
								>
									<span>留着草稿并试试</span>
								</button>
								<button
									type="button"
									className="oa-btn-ghost oa-btn-sm"
									onClick={() => {
										setPendingSample(null);
										composerRef.current?.focus();
									}}
									data-testid="oa-sample-cancel"
								>
									<span>算了</span>
								</button>
							</div>
						</div>
					)}

					<div className="oa-quick-wrap">
						{isCompactQuick && (
							<button
								type="button"
								className="oa-quick-toggle"
								aria-expanded={quickOpen}
								onClick={() => setQuickOpen((v) => !v)}
								data-testid="oa-quick-toggle"
							>
								<span>{quickOpen ? "收起示例" : "试试这些"}</span>
								<ChevronDown size={13} className={`oa-chev-rot${quickOpen ? " is-open" : ""}`} aria-hidden="true" />
							</button>
						)}
						{(!isCompactQuick || quickOpen) && (
							<div className="oa-quick-strip" role="group" aria-label="常见说法">
								{SAMPLE_PROMPTS.map((item) => (
									<button
										key={item.id}
										type="button"
										className="oa-quick-chip"
										onClick={() => {
											if (isCompactQuick) setQuickOpen(false);
											handleSampleClick(item.text);
										}}
										data-testid={`oa-sample-${item.id}`}
									>
										<span>{item.label}</span>
									</button>
								))}
							</div>
						)}
					</div>

					<div className={`oa-composer-box${ephemeralMode ? " is-ephemeral" : ""}`}>
						<textarea
							ref={composerRef}
							rows={1}
							className="oa-textarea"
							value={draft}
							placeholder={placeholder}
							aria-label="给 Pi 发消息"
							onChange={(e) => {
								setPendingSample(null);
								onDraftChange(e.target.value);
							}}
							onCompositionStart={onCompStart}
							onCompositionEnd={onCompEnd}
							onKeyDown={onKeyDown}
							data-testid="oa-input"
						/>
						<div className="oa-composer-foot">
							<div className="oa-composer-tools">
								<button
									type="button"
									className="oa-tool-pill"
									title="在聊天里划一条分割线，刚才聊的先放一边，后台的事照常跑"
									onClick={onTurnPage}
									data-testid="oa-turn-page"
								>
									<Minus size={13} aria-hidden="true" />
									<span>翻篇</span>
								</button>
								<button
									type="button"
									className={`oa-tool-pill${ephemeralMode ? " is-active" : ""}`}
									aria-pressed={ephemeralMode}
									title="开启后这次只临时聊，不记进「关于我」"
									onClick={onToggleEphemeral}
									data-testid="oa-ephemeral-toggle"
								>
									<EyeOff size={13} aria-hidden="true" />
									<span>只聊这一次</span>
								</button>
								<span className="oa-composer-hint">{hintText}</span>
							</div>
							<button type="button" className="oa-send-btn" disabled={!draft.trim()} aria-label="发送消息" onClick={triggerSend} data-testid="oa-send">
								<ArrowUp size={16} aria-hidden="true" />
							</button>
						</div>
					</div>
				</div>
			</div>
		</main>
	);
}
