/**
 * v4 「正在做的事」+ 下方「最近交付」成品找回（同一页，不新增侧栏）：
 * - 修复并行推断：严禁用 items.length > 1 猜测并行，仅统计真实处于 running 状态的任务数，>=2 才显示「N 件并行中」
 * - 下方「最近交付」独立留存已完成成品：支持展开正文、「接着改这版」（原成品不丢）、「下次照这版 / 不再沿用」（只沿用结构，不带旧数据）
 */
import { BookmarkCheck, BookmarkPlus, ChevronDown, ChevronRight, FileText, Menu, Pause, PenLine, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { canPauseStatus } from "./engine-tasks";
import { LockedModelBadge, PanelRightActions, TaskStatusTag } from "./PiBrand";
import type { DeliverableItem, ProjectGroup, SceneKind, TaskItem } from "./types";

interface WorkListPanelProps {
	projects: Record<string, ProjectGroup>;
	projectOrder: string[];
	tasks: Record<string, TaskItem>;
	taskOrder: string[];
	deliverables: DeliverableItem[];
	focusDeliverableId?: string;
	isFullPage: boolean;
	isOverlay: boolean;
	isExpanded?: boolean;
	showMenuBtn?: boolean;
	onOpenDrawer?: () => void;
	onToggleExpand?: () => void;
	onClose?: () => void;
	onOpenScene: (taskId: string) => void;
	onTogglePause: (taskId: string, pause: boolean) => void;
	onContinueDeliverable: (deliverableId: string) => void;
	onToggleDeliverableTemplate: (deliverableId: string) => void;
}

const SCENE_LINK_LABEL: Record<SceneKind, string> = {
	live_page: "看画面",
	draft: "看草稿",
	evidence: "看依据",
};

export function WorkListPanel({
	projects,
	projectOrder,
	tasks,
	taskOrder,
	deliverables,
	focusDeliverableId,
	isFullPage,
	isOverlay,
	isExpanded,
	showMenuBtn,
	onOpenDrawer,
	onToggleExpand,
	onClose,
	onOpenScene,
	onTogglePause,
	onContinueDeliverable,
	onToggleDeliverableTemplate,
}: WorkListPanelProps) {
	const [expandedDelivIds, setExpandedDelivIds] = useState<Record<string, boolean>>(() =>
		focusDeliverableId ? { [focusDeliverableId]: true } : {},
	);

	useEffect(() => {
		if (focusDeliverableId) {
			setExpandedDelivIds((prev) => ({ ...prev, [focusDeliverableId]: true }));
		}
	}, [focusDeliverableId]);

	const toggleDeliv = (id: string) => setExpandedDelivIds((prev) => ({ ...prev, [id]: !prev[id] }));

	const wrapClass = isFullPage
		? "oa-full-stage"
		: isOverlay
			? "oa-scene-overlay"
			: isExpanded
				? "oa-scene-expanded"
				: "oa-scene-dock";

	const groups = projectOrder
		.map((key) => {
			const group = projects[key];
			const items = taskOrder.map((id) => tasks[id]).filter((t): t is TaskItem => !!t && t.projectKey === key);
			return group && items.length > 0 ? { group, items } : null;
		})
		.filter((g): g is { group: ProjectGroup; items: TaskItem[] } => !!g);

	// 等你点头的组排最前，其次进行中，已暂停/已完成排在后
	groups.sort((a, b) => {
		const rank = (items: TaskItem[]) =>
			items.some((t) => t.status === "waiting_decision") ? 0 : items.some((t) => t.status === "running") ? 1 : 2;
		return rank(a.items) - rank(b.items);
	});

	return (
		<section className={wrapClass} aria-label="正在做的事" data-testid="oa-work-list">
			<header className="oa-panel-head">
				<div className="oa-panel-head-left">
					{isFullPage && showMenuBtn && onOpenDrawer && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<h2 className="oa-panel-title">正在做的事</h2>
				</div>
				<PanelRightActions isFullPage={isFullPage} isExpanded={isExpanded} onToggleExpand={onToggleExpand} onClose={onClose} />
			</header>

			<div className="oa-panel-scroll">
				<div className={isFullPage || isExpanded ? "oa-work-wrap-wide" : "oa-stack-lg"}>
					<div className="oa-work-sec">
						<div className={isFullPage || isExpanded ? "oa-work-grid" : "oa-stack"}>
							{groups.map(({ group, items }) => {
								const runningCount = items.filter((t) => t.status === "running").length;
								const isTrulyParallel = runningCount >= 2;
								return (
									<div key={group.projectKey} className="oa-work-group-card" data-testid={`oa-work-group-${group.projectKey}`}>
										<div className="oa-work-group-head">
											<span className="oa-work-group-name">{group.projectName}</span>
											{isTrulyParallel && (
												<span className="oa-soft-tag" data-testid={`oa-parallel-badge-${group.projectKey}`}>
													{runningCount} 件并行中
												</span>
											)}
										</div>

										<div className="oa-work-items">
											{items.map((item) => (
												<div key={item.id} className="oa-work-item-row" data-testid={`oa-work-item-${item.id}`}>
													<button
														type="button"
														className="oa-work-item-btn"
														onClick={() => onOpenScene(item.id)}
														data-testid={`oa-open-scene-${item.id}`}
													>
														<div className="oa-work-item-top">
															<span className="oa-work-item-title">
																{items.length > 1 ? item.shortTitle : item.title}
																{item.isParallelHelper && item.status === "running" && isTrulyParallel && (
																	<span className="oa-helper-pill">并行帮手</span>
																)}
															</span>
															<TaskStatusTag status={item.status} />
														</div>
														<p className="oa-work-item-change">{item.latestChange}</p>
														{item.modelLocked && (
															<div className="oa-work-item-meta">
																<LockedModelBadge model={item.model} />
															</div>
														)}
													</button>

													<div className="oa-work-item-foot">
														{canPauseStatus(item.status) ? (
															<button
																type="button"
																className="oa-btn-ghost oa-btn-xs"
																onClick={() => onTogglePause(item.id, true)}
																data-testid={`oa-work-pause-${item.id}`}
															>
																<Pause size={12} aria-hidden="true" />
																<span>先停下</span>
															</button>
														) : item.status === "paused" ? (
															<button
																type="button"
																className="oa-btn-ghost oa-btn-xs"
																onClick={() => onTogglePause(item.id, false)}
																data-testid={`oa-work-resume-${item.id}`}
															>
																<Play size={12} aria-hidden="true" />
																<span>继续做</span>
															</button>
														) : (
															<span className="oa-work-time">{item.updatedAt}</span>
														)}
														<button type="button" className="oa-link-btn" onClick={() => onOpenScene(item.id)}>
															<span>{SCENE_LINK_LABEL[item.sceneKind]}</span>
															<ChevronRight size={13} aria-hidden="true" />
														</button>
													</div>
												</div>
											))}
										</div>
									</div>
								);
							})}
						</div>
					</div>

					{/* 下部：最近交付（成品回到手边，不增新侧栏） */}
					<section className="oa-deliv-sec" aria-label="最近交付" data-testid="oa-deliverables-section">
						<div className="oa-deliv-head">
							<div>
								<h3 className="oa-deliv-h3">最近交付</h3>
								<p className="oa-prose-muted">做完的成品独立存在这里，随时翻出来接着改，也可以标记成下次同类事的默认结构。</p>
							</div>
							<span className="oa-soft-tag">{deliverables.length} 份</span>
						</div>

						<div className={isFullPage || isExpanded ? "oa-deliv-grid" : "oa-stack"}>
							{deliverables.map((d) => {
								const isOpen = !!expandedDelivIds[d.id];
								return (
									<article
										key={d.id}
										className={`oa-deliv-card${d.reuseAsTemplate ? " is-template" : ""}${focusDeliverableId === d.id ? " is-focused" : ""}`}
										data-testid={`oa-deliv-card-${d.id}`}
									>
										<div className="oa-deliv-top">
											<div className="oa-deliv-title-wrap">
												<FileText size={15} className="oa-deliv-ic" aria-hidden="true" />
												<span className="oa-deliv-title">{d.title}</span>
												{d.reuseAsTemplate && (
													<span className="oa-deliv-tpl-badge" data-testid={`oa-deliv-tpl-badge-${d.id}`}>
														下次照这版
													</span>
												)}
											</div>
											<span className="oa-work-time">{d.deliveredAt}</span>
										</div>

										<p className="oa-deliv-summary">{d.summary}</p>

										{isOpen && (
											<div className="oa-deliv-body" data-testid={`oa-deliv-body-${d.id}`}>
												{d.contentLines.map((line, i) => (
													<div key={i}>{line}</div>
												))}
											</div>
										)}

										{d.reuseAsTemplate && <p className="oa-deliv-scope-note">{d.reuseScopeNote}</p>}

										<div className="oa-deliv-actions">
											<button
												type="button"
												className="oa-btn-ghost oa-btn-xs"
												aria-expanded={isOpen}
												onClick={() => toggleDeliv(d.id)}
												data-testid={`oa-deliv-toggle-${d.id}`}
											>
												<span>{isOpen ? "收起内容" : "查看内容"}</span>
												<ChevronDown size={13} className={`oa-chev-rot${isOpen ? " is-open" : ""}`} aria-hidden="true" />
											</button>
											<button
												type="button"
												className="oa-btn-secondary oa-btn-xs"
												onClick={() => onContinueDeliverable(d.id)}
												data-testid={`oa-deliv-continue-${d.id}`}
											>
												<PenLine size={12} aria-hidden="true" />
												<span>接着改这版</span>
											</button>
											<button
												type="button"
												className={d.reuseAsTemplate ? "oa-btn-primary oa-btn-xs" : "oa-btn-ghost oa-btn-xs"}
												onClick={() => onToggleDeliverableTemplate(d.id)}
												data-testid={`oa-deliv-reuse-${d.id}`}
											>
												{d.reuseAsTemplate ? <BookmarkCheck size={12} aria-hidden="true" /> : <BookmarkPlus size={12} aria-hidden="true" />}
												<span>{d.reuseAsTemplate ? "不再沿用" : "下次照这版"}</span>
											</button>
										</div>
									</article>
								);
							})}
						</div>
					</section>
				</div>
			</div>
		</section>
	);
}
