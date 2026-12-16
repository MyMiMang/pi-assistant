/**
 * 实时单页「现场」详情视图：
 * - 严格按 sceneKind 诚实呈现：live_page（真内置浏览器画面与接手/交回）/ draft（大纲与全文）/ evidence（只读核对依据）
 * - 展示持久化暂停锁、待确认单次决定卡、规矩清单、步骤时间线、吸底暂停/恢复与插一句要求
 */
import { ArrowLeft, CheckCircle2, ChevronDown, CircleDot, FileText, MessageSquarePlus, Pause, PauseCircle, PenLine, Play, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import Markdown from "../components/Markdown";
import { fmtTime } from "../components/ui";
import { useImeEnter } from "../composer";
import { PanelRightActions } from "../one-agent/PiBrand";
import { LiveBrowserEmbed } from "./LiveBrowserEmbed";
import { canPauseLiveStatus, LiveStatusTag } from "./LiveStatusTag";
import { useOneAgentLive } from "./live-store";

interface LiveSceneViewProps {
	workId: string;
	isFullPage: boolean;
	isOverlay: boolean;
	isExpanded?: boolean;
	onBack: () => void;
	onToggleExpand?: () => void;
	onClose?: () => void;
	onSupplementInChat: (workId: string) => void;
}

const STEP_KIND_LABEL: Record<string, string> = {
	created: "已立项",
	decision_requested: "等待你的单次确认",
	decided: "已记录你的决定",
	queued: "已进入排队",
	progress: "进展更新",
	note: "补充了新要求",
	paused: "已按要求暂停",
	held: "已自动停止",
	cancelled: "已撤销",
	delivered: "已交付成品",
	attempt_failed: "遇到执行问题",
};

export function LiveSceneView({
	workId,
	isFullPage,
	isOverlay,
	isExpanded,
	onBack,
	onToggleExpand,
	onClose,
	onSupplementInChat,
}: LiveSceneViewProps) {
	const item = useOneAgentLive((s) => s.taskDetails[workId] ?? s.tasks.find((t) => t.id === workId) ?? null);
	const deliverable = useOneAgentLive((s) => (item?.deliverableId ? s.deliverableBodies[item.deliverableId] ?? null : null));
	const busyIds = useOneAgentLive((s) => s.busyIds);

	const [draftTab, setDraftTab] = useState<"preview" | "outline">("preview");
	const [rulesOpen, setRulesOpen] = useState(false);
	const [stepsOpen, setStepsOpen] = useState(true);
	const [noteOpen, setNoteOpen] = useState(false);
	const [noteText, setNoteText] = useState("");

	useEffect(() => {
		void useOneAgentLive.getState().loadWorkDetail(workId);
	}, [workId]);

	useEffect(() => {
		if (item?.deliverableId) {
			void useOneAgentLive.getState().loadDeliverableDetail(item.deliverableId);
		}
	}, [item?.deliverableId]);

	const submitNote = () => {
		const trimmed = noteText.trim();
		if (!trimmed) return;
		void useOneAgentLive
			.getState()
			.noteWork(workId, trimmed)
			.then((ok) => {
				if (ok) {
					setNoteText("");
					setNoteOpen(false);
				}
			});
	};

	const noteIme = useImeEnter<HTMLInputElement>(submitNote, { resetKey: `${workId}:${noteOpen}` });

	const wrapClass = isFullPage
		? "oa-full-stage"
		: isOverlay
			? "oa-scene-overlay"
			: isExpanded
				? "oa-scene-expanded"
				: "oa-scene-dock";

	if (!item) {
		return (
			<section className={wrapClass} aria-label="事项现场" data-testid="oa-live-scene-loading">
				<header className="oa-panel-head">
					<div className="oa-panel-head-left">
						<button type="button" className="oa-icon-btn" aria-label="返回正在做的事" onClick={onBack}>
							<ArrowLeft size={16} aria-hidden="true" />
						</button>
						<h2 className="oa-panel-title">正在读取现场…</h2>
					</div>
					<PanelRightActions isFullPage={isFullPage} isExpanded={isExpanded} onToggleExpand={onToggleExpand} onClose={onClose} />
				</header>
				<div className="oa-panel-scroll">
					<p className="oa-prose-muted">正在加载这件事的实时进展…</p>
				</div>
			</section>
		);
	}

	const workBusy = !!busyIds[`work:${item.id}`];
	const screenBusy = !!busyIds[`screen:${item.id}`];
	const noteBusy = !!busyIds[`note:${item.id}`];
	const decision = item.status === "blocked" ? item.pendingDecision : null;
	const decideBusy = !!(decision && busyIds[`decide:${decision.decisionId}`]);
	const fullDraftText = deliverable?.body ?? item.draftPreview ?? "";

	return (
		<section className={wrapClass} aria-label={`现场：${item.title}`} data-testid={`oa-live-scene-${item.id}`}>
			<header className="oa-panel-head">
				<div className="oa-panel-head-left">
					<button type="button" className="oa-icon-btn" aria-label="返回正在做的事" onClick={onBack} data-testid="oa-live-scene-back">
						<ArrowLeft size={16} aria-hidden="true" />
					</button>
					<h2 className="oa-panel-title oa-trunc">{item.title}</h2>
				</div>
				<PanelRightActions isFullPage={isFullPage} isExpanded={isExpanded} onToggleExpand={onToggleExpand} onClose={onClose} />
			</header>

			<div className="oa-panel-scroll">
				<div className="oa-scene-summary">
					<div className="oa-scene-badges">
						<LiveStatusTag status={item.status} />
						<span className="oa-soft-tag">
							{item.sceneKind === "live_page" ? "实时网页现场" : item.sceneKind === "draft" ? "起草成品" : "只读核对"}
						</span>
						{item.ephemeral && <span className="oa-ephem-pill">只聊这一次</span>}
					</div>
					<p className="oa-scene-lead">{item.progress || "已收件，正在按步骤处理。"}</p>
					{item.requirement && <p className="oa-prose-muted">当前要求：{item.requirement}</p>}
				</div>

				{item.paused && (
					<div className="oa-pause-banner" role="status" data-testid="oa-live-pause-banner">
						这件事已暂停。{item.blocker ? `${item.blocker} ` : ""}重启、迟到结果或交回页面都不会自动继续，只有你点下方「继续做」才会重新开始。
					</div>
				)}

				{!item.paused && item.blocker && (
					<div className="oa-live-err" role="status">
						<span>{item.blocker}</span>
					</div>
				)}

				{decision && (
					<div className="oa-scene-ask" data-testid={`oa-live-scene-decision-${decision.decisionId}`}>
						<p className="oa-prose-sm">{decision.question}</p>
						<div className="oa-ask-btns">
							{decision.options.map((opt, idx) => (
								<button
									key={opt.id}
									type="button"
									className={idx === 0 ? "oa-btn-primary oa-btn-sm" : "oa-btn-secondary oa-btn-sm"}
									disabled={decideBusy}
									onClick={() => void useOneAgentLive.getState().decideWork(item.id, decision.decisionId, opt.id, decision.expectedRevision)}
								>
									<span>{opt.label}</span>
								</button>
							))}
						</div>
						<p className="oa-ask-note">仅对这一次与这一版有效，确认后立即失效。</p>
					</div>
				)}

				{/* 严格按 sceneKind 诚实呈现：live_page / draft / evidence */}
				{item.sceneKind === "live_page" && item.browserPageId ? (
					<div className="oa-scene-block">
						<div className="oa-block-head">
							<span className="oa-block-label">绑定网页实时画面</span>
						</div>
						<LiveBrowserEmbed
							agentId={item.agentId}
							pageId={item.browserPageId}
							screenMode={item.screenMode ?? "watch"}
							paused={item.paused}
							switching={screenBusy}
							onSwitchMode={(mode) => void useOneAgentLive.getState().setWorkScreenMode(item.id, mode)}
						/>
					</div>
				) : item.sceneKind === "draft" ? (
					<div className="oa-scene-block" data-testid="oa-live-scene-draft">
						<div className="oa-block-head">
							<span className="oa-block-label">
								<FileText size={14} aria-hidden="true" />
								<span>当前稿件内容</span>
							</span>
							<div className="oa-seg">
								<button
									type="button"
									className={`oa-seg-btn${draftTab === "preview" ? " is-active" : ""}`}
									onClick={() => setDraftTab("preview")}
								>
									全文预览
								</button>
								<button
									type="button"
									className={`oa-seg-btn${draftTab === "outline" ? " is-active" : ""}`}
									onClick={() => setDraftTab("outline")}
								>
									大纲
								</button>
							</div>
						</div>

						<div className="oa-draft-card">
							<div className="oa-screen-body">
								{draftTab === "outline" ? (
									<p className="oa-prose-sm">{item.outline || "正在整理稿件大纲…"}</p>
								) : fullDraftText ? (
									<div className="oa-draft-full oa-live-md">
										<Markdown text={fullDraftText} />
									</div>
								) : (
									<p className="oa-prose-muted">{item.outline ? `结构框架：${item.outline}` : "正在起草正文，完成后会自动存入「最近交付」。"}</p>
								)}
								<div className="oa-draft-foot">
									<button type="button" className="oa-btn-secondary oa-btn-xs" onClick={() => onSupplementInChat(item.id)}>
										<PenLine size={12} aria-hidden="true" />
										<span>回聊天补充修改意见</span>
									</button>
								</div>
							</div>
						</div>
					</div>
				) : (
					<div className="oa-scene-block" data-testid="oa-live-scene-evidence">
						<div className="oa-block-head">
							<span className="oa-block-label">
								<ShieldCheck size={14} aria-hidden="true" />
								<span>只读核对依据</span>
							</span>
							<span className="oa-readonly-pill">只核对，不改配置</span>
						</div>

						<div className="oa-evidence-list">
							{(item.evidence ?? []).length > 0 ? (
								item.evidence!.map((ev, i) => (
									<div key={i} className="oa-evidence-row">
										<span className="oa-prose-sm">{ev}</span>
									</div>
								))
							) : (
								<div className="oa-evidence-row">
									<span className="oa-prose-muted">正在整理本次提供的核对材料…</span>
								</div>
							)}
						</div>

						<div className="oa-evidence-safety">
							<span>{item.verification || "只核对本次提供的材料，不修改本机配置、不访问未授权文件、不对外发送。"}</span>
						</div>
					</div>
				)}

				{/* 规矩与做法清单 */}
				<div className="oa-fold-group">
					<button type="button" className="oa-fold-head" aria-expanded={rulesOpen} onClick={() => setRulesOpen((v) => !v)}>
						<span>这件事的做法与规矩（{item.cards.length + item.rules.length}）</span>
						<ChevronDown size={14} className={`oa-chev-rot${rulesOpen ? " is-open" : ""}`} aria-hidden="true" />
					</button>
					{rulesOpen && (
						<div className="oa-fold-body">
							{item.cards.length > 0 && (
								<>
									<span className="oa-sub-label">执行步骤卡片</span>
									<ul className="oa-plain-list">
										{item.cards.map((c, i) => (
											<li key={i}>{c}</li>
										))}
									</ul>
								</>
							)}
							{item.rules.length > 0 && (
								<>
									<span className="oa-sub-label">必须遵守的规矩</span>
									<ul className="oa-plain-list">
										{item.rules.map((r, i) => (
											<li key={i}>{r}</li>
										))}
									</ul>
								</>
							)}
						</div>
					)}
				</div>

				{/* 实时步骤时间线 */}
				<div className="oa-fold-group">
					<button type="button" className="oa-fold-head" aria-expanded={stepsOpen} onClick={() => setStepsOpen((v) => !v)}>
						<span>步骤记录（{item.steps.length}）</span>
						<ChevronDown size={14} className={`oa-chev-rot${stepsOpen ? " is-open" : ""}`} aria-hidden="true" />
					</button>
					{stepsOpen && (
						<div className="oa-fold-body">
							<div className="oa-step-list">
								{item.steps.map((st, idx) => {
									const isDone = st.kind === "delivered" || st.kind === "decided";
									const isPaused = st.kind === "paused" || st.kind === "held" || st.kind === "attempt_failed";
									const detail = st.label || st.reason || st.root || st.text || "";
									return (
										<div key={`${st.createdAt}-${idx}`} className={`oa-step-item${isDone ? " is-done" : isPaused ? " is-paused" : " is-active"}`}>
											<span className="oa-step-ic" aria-hidden="true">
												{isDone ? <CheckCircle2 size={14} /> : isPaused ? <PauseCircle size={14} /> : <CircleDot size={14} />}
											</span>
											<div className="oa-step-body">
												<div className="oa-step-head">
													<span className="oa-step-label">{STEP_KIND_LABEL[st.kind] ?? "步骤记录"}</span>
													{st.merged && <span className="oa-step-tag">已合并进现场</span>}
													<span className="oa-work-time">{fmtTime(st.createdAt)}</span>
												</div>
												{detail && <p className="oa-step-detail">{detail}</p>}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					)}
				</div>
			</div>

			<footer className="oa-scene-foot">
				{noteOpen && (
					<div className="oa-note-drawer" data-testid="oa-live-note-drawer">
						<input
							type="text"
							className="oa-input-sm"
							aria-label="给这件事插一句要求"
							placeholder="说说想补充或调整的具体要求…"
							value={noteText}
							disabled={noteBusy}
							onChange={(e) => setNoteText(e.target.value)}
							{...noteIme}
							data-testid="oa-live-note-input"
						/>
						<div className="oa-note-actions">
							<button
								type="button"
								className="oa-btn-primary oa-btn-xs"
								disabled={noteBusy || !noteText.trim()}
								onClick={submitNote}
								data-testid="oa-live-note-submit"
							>
								补进这件事
							</button>
							<button type="button" className="oa-btn-ghost oa-btn-xs" onClick={() => setNoteOpen(false)}>
								取消
							</button>
						</div>
					</div>
				)}

				<div className="oa-scene-foot-btns">
					{canPauseLiveStatus(item.status) ? (
						<button
							type="button"
							className="oa-btn-danger oa-btn-sm"
							disabled={workBusy}
							onClick={() => void useOneAgentLive.getState().pauseWork(item.id)}
							data-testid="oa-live-scene-pause"
						>
							<Pause size={14} aria-hidden="true" />
							<span>暂停这件事</span>
						</button>
					) : item.status === "paused" ? (
						<button
							type="button"
							className="oa-btn-primary oa-btn-sm"
							disabled={workBusy}
							onClick={() => void useOneAgentLive.getState().resumeWork(item.id)}
							data-testid="oa-live-scene-resume"
						>
							<Play size={14} aria-hidden="true" />
							<span>继续做</span>
						</button>
					) : null}

					{item.status !== "paused" && item.status !== "cancelled" && (
						<button
							type="button"
							className="oa-btn-secondary oa-btn-sm"
							onClick={() => setNoteOpen((v) => !v)}
							data-testid="oa-live-scene-note-toggle"
						>
							<MessageSquarePlus size={14} aria-hidden="true" />
							<span>插一句要求</span>
						</button>
					)}
				</div>
			</footer>
		</section>
	);
}
