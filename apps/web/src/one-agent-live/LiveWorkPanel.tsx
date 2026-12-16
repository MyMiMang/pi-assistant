/**
 * 实时「正在做的事」与下方「最近交付」成品库：
 * 1. 私人事项（严格按后端真实 running >= 2 标并行，支持单分支精准暂停/恢复与看画面/看草稿/看依据）
 * 2. 已有真实任务（legacyTasks，明确标注「只读查看」，绝不伪造操作按钮）
 * 3. 最近交付永久成品库（按需拉取完整正文、大纲/全文切换、「接着改这版」、「下次照这版 / 不再沿用」）
 */
import { BookmarkCheck, BookmarkPlus, ChevronDown, ChevronRight, Eye, FileText, Loader2, Menu, Pause, PenLine, Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import Markdown from "../components/Markdown";
import { fmtTime } from "../components/ui";
import { PanelRightActions } from "../one-agent/PiBrand";
import type { SceneKind } from "./api";
import { canPauseLiveStatus, LiveStatusTag } from "./LiveStatusTag";
import { useOneAgentLive } from "./live-store";

const SCENE_CTA: Record<SceneKind, string> = {
	live_page: "看画面",
	draft: "看草稿",
	evidence: "看依据",
};

interface LiveWorkPanelProps {
	focusDeliverableId?: string;
	isFullPage: boolean;
	isOverlay: boolean;
	isExpanded?: boolean;
	showMenuBtn?: boolean;
	onOpenDrawer?: () => void;
	onToggleExpand?: () => void;
	onClose?: () => void;
	onOpenScene: (workId: string) => void;
	onReviseDeliverable: (deliverableId: string) => void;
}

export function LiveWorkPanel({
	focusDeliverableId,
	isFullPage,
	isOverlay,
	isExpanded,
	showMenuBtn,
	onOpenDrawer,
	onToggleExpand,
	onClose,
	onOpenScene,
	onReviseDeliverable,
}: LiveWorkPanelProps) {
	const tasks = useOneAgentLive((s) => s.tasks);
	const running = useOneAgentLive((s) => s.running);
	const legacyTasks = useOneAgentLive((s) => s.legacyTasks);
	const deliverables = useOneAgentLive((s) => s.deliverables);
	const deliverableBodies = useOneAgentLive((s) => s.deliverableBodies);
	const busyIds = useOneAgentLive((s) => s.busyIds);

	const [openDelivs, setOpenDelivs] = useState<Record<string, boolean>>(() => (focusDeliverableId ? { [focusDeliverableId]: true } : {}));
	const [loadingDelivs, setLoadingDelivs] = useState<Record<string, boolean>>({});
	const [delivViewMode, setDelivViewMode] = useState<Record<string, "full" | "outline">>({});
	const [legacyExpanded, setLegacyExpanded] = useState(false);

	useEffect(() => {
		if (!focusDeliverableId) return;
		setOpenDelivs((prev) => ({ ...prev, [focusDeliverableId]: true }));
		setLoadingDelivs((prev) => ({ ...prev, [focusDeliverableId]: true }));
		void useOneAgentLive
			.getState()
			.loadDeliverableDetail(focusDeliverableId)
			.finally(() => setLoadingDelivs((prev) => ({ ...prev, [focusDeliverableId]: false })));
	}, [focusDeliverableId]);

	const sortedTasks = useMemo(() => {
		const rank = (status: string) => (status === "blocked" ? 0 : status === "active" ? 1 : status === "pending" ? 2 : 3);
		return [...tasks].sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt);
	}, [tasks]);

	const toggleDeliv = (id: string) => {
		const nextOpen = !openDelivs[id];
		setOpenDelivs((prev) => ({ ...prev, [id]: nextOpen }));
		if (nextOpen && !deliverableBodies[id]?.body) {
			setLoadingDelivs((prev) => ({ ...prev, [id]: true }));
			void useOneAgentLive
				.getState()
				.loadDeliverableDetail(id)
				.finally(() => setLoadingDelivs((prev) => ({ ...prev, [id]: false })));
		}
	};

	const wrapClass = isFullPage
		? "oa-full-stage"
		: isOverlay
			? "oa-scene-overlay"
			: isExpanded
				? "oa-scene-expanded"
				: "oa-scene-dock";

	const showLegacyCollapsed = legacyTasks.length > 5 && !legacyExpanded;
	const shownLegacy = showLegacyCollapsed ? legacyTasks.slice(0, 3) : legacyTasks;

	return (
		<section className={wrapClass} aria-label="正在做的事" data-testid="oa-live-work-panel">
			<header className="oa-panel-head">
				<div className="oa-panel-head-left">
					{isFullPage && showMenuBtn && onOpenDrawer && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-live-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<h2 className="oa-panel-title">正在做的事</h2>
					{running >= 2 && (
						<span className="oa-soft-tag" data-testid="oa-live-parallel-badge">
							{running} 件并行中
						</span>
					)}
				</div>
				<PanelRightActions isFullPage={isFullPage} isExpanded={isExpanded} onToggleExpand={onToggleExpand} onClose={onClose} />
			</header>

			<div className="oa-panel-scroll">
				<div className={isFullPage || isExpanded ? "oa-work-wrap-wide" : "oa-stack-lg"}>
					{/* 1. 私人事项 */}
					<div className="oa-work-sec" data-testid="oa-live-private-tasks">
						{sortedTasks.length === 0 ? (
							<div className="oa-work-group-card">
								<p className="oa-prose-muted">当前没有进行中或已暂停的事项。在聊天里交代新事后，每一件都会独立出现在这里。</p>
							</div>
						) : (
							<div className={isFullPage || isExpanded ? "oa-work-grid" : "oa-stack"}>
								{sortedTasks.map((item) => {
									const itemBusy = !!busyIds[`work:${item.id}`];
									return (
										<article key={item.id} className="oa-work-group-card" data-testid={`oa-live-task-${item.id}`}>
											<button
												type="button"
												className="oa-work-item-btn"
												onClick={() => onOpenScene(item.id)}
												data-testid={`oa-live-open-scene-${item.id}`}
											>
												<div className="oa-work-item-top">
													<span className="oa-work-item-title">{item.title}</span>
													<LiveStatusTag status={item.status} />
												</div>
												<p className="oa-work-item-change">
													{item.blocker || item.progress || (item.status === "paused" ? "已按要求暂停，点继续做才会恢复。" : "正在准备处理…")}
												</p>
												{item.ephemeral && (
													<div className="oa-work-item-meta">
														<span className="oa-ephem-pill">只聊这一次</span>
													</div>
												)}
											</button>

											<div className="oa-work-item-foot">
												{canPauseLiveStatus(item.status) ? (
													<button
														type="button"
														className="oa-btn-ghost oa-btn-xs"
														disabled={itemBusy}
														onClick={() => void useOneAgentLive.getState().pauseWork(item.id)}
														data-testid={`oa-live-pause-${item.id}`}
													>
														<Pause size={12} aria-hidden="true" />
														<span>先停下</span>
													</button>
												) : item.status === "paused" ? (
													<button
														type="button"
														className="oa-btn-ghost oa-btn-xs"
														disabled={itemBusy}
														onClick={() => void useOneAgentLive.getState().resumeWork(item.id)}
														data-testid={`oa-live-resume-${item.id}`}
													>
														<Play size={12} aria-hidden="true" />
														<span>继续做</span>
													</button>
												) : (
													<span className="oa-work-time">{fmtTime(item.updatedAt)}</span>
												)}
												<button type="button" className="oa-link-btn" onClick={() => onOpenScene(item.id)}>
													<span>{SCENE_CTA[item.sceneKind]}</span>
													<ChevronRight size={13} aria-hidden="true" />
												</button>
											</div>
										</article>
									);
								})}
							</div>
						)}
					</div>

					{/* 2. 已有真实任务（只读查看，绝不伪造操作按钮） */}
					{legacyTasks.length > 0 && (
						<section className="oa-deliv-sec" aria-label="已有任务" data-testid="oa-live-legacy-tasks">
							<div className="oa-deliv-head">
								<div>
									<h3 className="oa-deliv-h3">已有任务 · 只读查看</h3>
									<p className="oa-prose-muted">来自原有群聊或帮手的在途任务，这里仅同步显示当前状态，如需调整请切回经典模式处理。</p>
								</div>
								<span className="oa-soft-tag">{legacyTasks.length} 项</span>
							</div>

							<div className="oa-stack-sm">
								{shownLegacy.map((lt) => (
									<div key={`${lt.source}:${lt.id}`} className="oa-live-legacy-row" data-testid={`oa-live-legacy-${lt.id}`}>
										<div className="oa-habit-main">
											<div className="oa-habit-title-line">
												<span className="oa-habit-title">{lt.title}</span>
												<span className="oa-sys-tag">
													<Eye size={11} aria-hidden="true" /> 只读查看
												</span>
											</div>
											<span className="oa-habit-source">
												{lt.source === "subagent" ? "帮手任务" : "群聊任务"} · {fmtTime(lt.updatedAt)}
											</span>
										</div>
										<LiveStatusTag status={lt.status} />
									</div>
								))}
							</div>

							{legacyTasks.length > 5 && (
								<div>
									<button type="button" className="oa-btn-ghost oa-btn-xs" onClick={() => setLegacyExpanded((v) => !v)}>
										<span>{legacyExpanded ? "收起其余任务" : `展开全部 ${legacyTasks.length} 项`}</span>
									</button>
								</div>
							)}
						</section>
					)}

					{/* 3. 下方：最近交付（永久成品库） */}
					<section className="oa-deliv-sec" aria-label="最近交付" data-testid="oa-live-deliverables">
						<div className="oa-deliv-head">
							<div>
								<h3 className="oa-deliv-h3">最近交付</h3>
								<p className="oa-prose-muted">做完的成品永久独立留存，随时翻出来接着改（原版不覆盖），也可以把好的结构标成同类事的参考样板。</p>
							</div>
							<span className="oa-soft-tag">{deliverables.length} 份</span>
						</div>

						{deliverables.length === 0 ? (
							<div className="oa-work-group-card">
								<p className="oa-prose-muted">暂时还没有已交付的成品，完成后的稿件与核对报告会自动存到这里。</p>
							</div>
						) : (
							<div className={isFullPage || isExpanded ? "oa-deliv-grid" : "oa-stack"}>
								{deliverables.map((d) => {
									const isOpen = !!openDelivs[d.id];
									const detail = deliverableBodies[d.id];
									const mode = delivViewMode[d.id] ?? "full";
									const tplBusy = !!busyIds[`tpl:${d.id}`];
									return (
										<article
											key={d.id}
											className={`oa-deliv-card${d.reuse ? " is-template" : ""}${focusDeliverableId === d.id ? " is-focused" : ""}`}
											data-testid={`oa-live-deliv-${d.id}`}
										>
											<div className="oa-deliv-top">
												<div className="oa-deliv-title-wrap">
													<FileText size={15} className="oa-deliv-ic" aria-hidden="true" />
													<span className="oa-deliv-title">{d.title}</span>
													{d.reuse && (
														<span className="oa-deliv-tpl-badge" data-testid={`oa-live-deliv-tpl-${d.id}`}>
															下次照这版
														</span>
													)}
													{d.ephemeral && <span className="oa-ephem-pill">临时版</span>}
												</div>
												<span className="oa-work-time">{fmtTime(d.createdAt)}</span>
											</div>

											<p className="oa-deliv-summary">{d.outline || d.preview || "已生成完整成品"}</p>

											{isOpen && (
												<div className="oa-deliv-body" data-testid={`oa-live-deliv-body-${d.id}`}>
													<div className="oa-draft-head-ops">
														<button
															type="button"
															className={`oa-seg-btn${mode === "full" ? " is-active" : ""}`}
															onClick={() => setDelivViewMode((p) => ({ ...p, [d.id]: "full" }))}
														>
															全文
														</button>
														<button
															type="button"
															className={`oa-seg-btn${mode === "outline" ? " is-active" : ""}`}
															onClick={() => setDelivViewMode((p) => ({ ...p, [d.id]: "outline" }))}
														>
															结构大纲
														</button>
													</div>
													{loadingDelivs[d.id] ? (
														<span className="oa-prose-muted">
															<Loader2 size={12} className="inline animate-spin" aria-hidden="true" /> 正在读取完整成品…
														</span>
													) : mode === "outline" ? (
														<p className="oa-prose-sm">{detail?.outline ?? d.outline}</p>
													) : (
														<div className="oa-live-md">
															<Markdown text={detail?.body ?? d.body ?? d.preview ?? ""} />
														</div>
													)}
												</div>
											)}

											{d.reuse && (
												<p className="oa-deliv-scope-note">仅沿用这份成品的栏目结构与检查项，绝不带走旧数据或历史外发许可。</p>
											)}

											<div className="oa-deliv-actions">
												<button
													type="button"
													className="oa-btn-ghost oa-btn-xs"
													aria-expanded={isOpen}
													onClick={() => toggleDeliv(d.id)}
													data-testid={`oa-live-deliv-toggle-${d.id}`}
												>
													<span>{isOpen ? "收起内容" : "查看内容"}</span>
													<ChevronDown size={13} className={`oa-chev-rot${isOpen ? " is-open" : ""}`} aria-hidden="true" />
												</button>
												<button
													type="button"
													className="oa-btn-secondary oa-btn-xs"
													onClick={() => onReviseDeliverable(d.id)}
													data-testid={`oa-live-deliv-continue-${d.id}`}
												>
													<PenLine size={12} aria-hidden="true" />
													<span>接着改这版</span>
												</button>
												<button
													type="button"
													className={d.reuse ? "oa-btn-primary oa-btn-xs" : "oa-btn-ghost oa-btn-xs"}
													disabled={tplBusy || (!d.reuse && d.ephemeral)}
													title={d.ephemeral ? "临时聊天的成品不支持设为长期参考结构" : undefined}
													onClick={() => void useOneAgentLive.getState().toggleDeliverableTemplate(d.id, !d.reuse)}
													data-testid={`oa-live-deliv-reuse-${d.id}`}
												>
													{d.reuse ? <BookmarkCheck size={12} aria-hidden="true" /> : <BookmarkPlus size={12} aria-hidden="true" />}
													<span>{d.reuse ? "不再沿用" : "下次照这版"}</span>
												</button>
											</div>
										</article>
									);
								})}
							</div>
						)}
					</section>
				</div>
			</div>
		</section>
	);
}
