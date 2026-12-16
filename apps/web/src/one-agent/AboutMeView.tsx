/**
 * v4 「关于我」（去虚留实，彻底移除固定占位的「最近 Pi 自己优化了什么」）：
 * 1. 我的习惯（本地改完立刻生效）：区分系统直接生效规则（含真实进度合并计数与撤回）与通用偏好，
 *    仅在用户标记了「下次照这版」时展示沿用中的成品结构（无真实变化绝不硬凑占位）
 * 2. 哪些事它自己定，哪些事必须问你：小事自主档位、每次单次单独确认的事、真锁死的底线
 */
import { BookmarkCheck, Check, ChevronDown, Edit3, Lock, Menu, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import { LOCKED_RED_LINES, SINGLE_CONFIRM_ITEMS } from "./scenario";
import type { AboutMeState, AutonomyLevel, DeliverableItem, ImprovementRecord, ReportMode } from "./types";

interface AboutMeViewProps {
	about: AboutMeState;
	improvement: ImprovementRecord;
	deliverables: DeliverableItem[];
	showMenuBtn: boolean;
	onOpenDrawer: () => void;
	onAddHabit: (title: string, detail?: string) => void;
	onUpdateHabit: (id: string, title: string, detail: string) => void;
	onToggleHabit: (id: string) => void;
	onDeleteHabit: (id: string) => void;
	onSetAutonomyLevel: (id: string, level: AutonomyLevel) => void;
	onSetImprovementMode: (mode: ReportMode) => void;
	onRevertImprovement: () => void;
	onReapplyImprovement: () => void;
	onToggleDeliverableTemplate: (deliverableId: string) => void;
}

const AUTONOMY_CHOICES: Array<{ value: AutonomyLevel; label: string }> = [
	{ value: "auto", label: "直接办" },
	{ value: "brief", label: "办完顺口说一声" },
	{ value: "ask", label: "先问我" },
];

export function AboutMeView({
	about,
	improvement,
	deliverables,
	showMenuBtn,
	onOpenDrawer,
	onAddHabit,
	onUpdateHabit,
	onToggleHabit,
	onDeleteHabit,
	onSetAutonomyLevel,
	onSetImprovementMode,
	onRevertImprovement,
	onReapplyImprovement,
	onToggleDeliverableTemplate,
}: AboutMeViewProps) {
	const [addOpen, setAddOpen] = useState(false);
	const [newTitle, setNewTitle] = useState("");
	const [newDetail, setNewDetail] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editTitle, setEditTitle] = useState("");
	const [editDetail, setEditDetail] = useState("");
	const [whyOpen, setWhyOpen] = useState(false);

	const reusedDeliverables = deliverables.filter((d) => d.reuseAsTemplate);

	const submitNew = () => {
		if (!newTitle.trim()) return;
		onAddHabit(newTitle.trim(), newDetail.trim());
		setNewTitle("");
		setNewDetail("");
		setAddOpen(false);
	};

	const startEdit = (id: string, title: string, detail: string) => {
		setEditingId(id);
		setEditTitle(title);
		setEditDetail(detail);
	};

	const saveEdit = () => {
		if (!editingId || !editTitle.trim()) return;
		onUpdateHabit(editingId, editTitle.trim(), editDetail.trim());
		setEditingId(null);
	};

	return (
		<section className="oa-full-stage" aria-label="关于我" data-testid="oa-about-view">
			<header className="oa-page-head">
				<div className="oa-page-head-top">
					{showMenuBtn && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<div>
						<h1 className="oa-page-h1">关于我</h1>
						<p className="oa-page-sub">你定下的习惯、分寸和底线都在这一页，本地改完立刻生效，绝不偷偷替你拍板。</p>
					</div>
				</div>
			</header>

			<div className="oa-page-scroll">
				<div className="oa-about-container">
					{/* 1. 我的习惯 */}
					<section className="oa-about-sec" data-testid="oa-about-habits">
						<div className="oa-about-sec-head">
							<h2 className="oa-about-h2">我的习惯</h2>
							<button type="button" className="oa-btn-primary oa-btn-sm" onClick={() => setAddOpen((v) => !v)} data-testid="oa-add-habit-btn">
								<Plus size={14} aria-hidden="true" />
								<span>添一条</span>
							</button>
						</div>

						{addOpen && (
							<div className="oa-edit-card" data-testid="oa-add-habit-form">
								<input
									type="text"
									className="oa-input-sm"
									placeholder="写一条希望 Pi 记住的习惯（例如：对外文案尽量简短，别堆形容词）"
									aria-label="新习惯内容"
									value={newTitle}
									onChange={(e) => setNewTitle(e.target.value)}
									data-testid="oa-new-habit-title"
								/>
								<input
									type="text"
									className="oa-input-sm"
									placeholder="补充说明（可选）"
									aria-label="新习惯补充说明"
									value={newDetail}
									onChange={(e) => setNewDetail(e.target.value)}
									data-testid="oa-new-habit-detail"
								/>
								<div className="oa-edit-actions">
									<button type="button" className="oa-btn-primary oa-btn-sm" disabled={!newTitle.trim()} onClick={submitNew} data-testid="oa-new-habit-save">
										<span>记下来</span>
									</button>
									<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={() => setAddOpen(false)}>
										<span>取消</span>
									</button>
								</div>
							</div>
						)}

						<div className="oa-card-list">
							{/* 系统直接生效规则：汇报进度合并（真实状态，仅在生效/产生真实合并时显示依据与计数） */}
							<div className={`oa-habit-row oa-habit-col${improvement.active ? " is-active-rule" : ""}`} data-testid="oa-rule-report-rhythm">
								<div className="oa-habit-top-line">
									<div className="oa-habit-main">
										<div className="oa-habit-title-line">
											<span className="oa-habit-title">少报中间进度，做好或卡住再说</span>
											<span className="oa-sys-tag">系统直接生效</span>
											{improvement.active && (
												<span className="oa-status oa-status-done" data-testid="oa-report-active-tag">
													{improvement.mode === "minimal" ? "只说最终结果" : "已开启"}
												</span>
											)}
										</div>
										<p className="oa-prose-muted">
											{improvement.active
												? improvement.mergedProgressCount > 0
													? `已开启 · 本次已合并 ${improvement.mergedProgressCount} 条普通进度，细节都留在现场里。`
													: "已开启 · 后续普通中间进度会自动合并进现场，做好或卡住再跟你说。"
												: "当前按默认节奏同步重要步骤；打开后普通过程不再刷屏。"}
										</p>
									</div>

									<div className="oa-habit-ops">
										{improvement.active ? (
											<>
												<button
													type="button"
													className="oa-btn-ghost oa-btn-xs"
													onClick={() => onSetImprovementMode(improvement.mode === "minimal" ? "digest" : "minimal")}
													data-testid="oa-opt-report-minimal"
												>
													<span>{improvement.mode === "minimal" ? "改回做好再说" : "再少说点"}</span>
												</button>
												<button type="button" className="oa-btn-secondary oa-btn-xs" onClick={onRevertImprovement} data-testid="oa-opt-report-revert">
													<RotateCcw size={12} aria-hidden="true" />
													<span>撤回</span>
												</button>
											</>
										) : (
											<button type="button" className="oa-btn-secondary oa-btn-xs" onClick={onReapplyImprovement} data-testid="oa-opt-report-apply">
												<span>开启</span>
											</button>
										)}
										{improvement.created && (
											<button
												type="button"
												className="oa-btn-ghost oa-btn-xs"
												aria-expanded={whyOpen}
												onClick={() => setWhyOpen((v) => !v)}
												data-testid="oa-opt-report-why"
											>
												<span>说明</span>
												<ChevronDown size={13} className={`oa-chev-rot${whyOpen ? " is-open" : ""}`} aria-hidden="true" />
											</button>
										)}
									</div>
								</div>

								{whyOpen && improvement.created && (
									<div className="oa-rule-detail-box" data-testid="oa-opt-report-detail">
										<p className="oa-prose-sm">{improvement.whyText}</p>
										<div className="oa-opt-compare">
											<div>{improvement.beforeSample}</div>
											<div>{improvement.mode === "minimal" ? improvement.minimalSample : improvement.afterSample}</div>
										</div>
									</div>
								)}
							</div>

							{/* 系统直接生效规则与通用偏好 */}
							{about.habits.map((hb) => {
								const isEditing = editingId === hb.id;
								return (
									<div key={hb.id} className={`oa-habit-row${hb.fresh ? " is-fresh" : ""}${hb.enabled ? "" : " is-muted"}`} data-testid={`oa-habit-${hb.id}`}>
										{isEditing ? (
											<div className="oa-stack-sm oa-full-w">
												<input
													type="text"
													className="oa-input-sm"
													aria-label="修改习惯"
													value={editTitle}
													onChange={(e) => setEditTitle(e.target.value)}
													data-testid="oa-edit-habit-title"
												/>
												<input
													type="text"
													className="oa-input-sm"
													aria-label="修改习惯说明"
													value={editDetail}
													onChange={(e) => setEditDetail(e.target.value)}
													data-testid="oa-edit-habit-detail"
												/>
												<div className="oa-edit-actions">
													<button type="button" className="oa-btn-primary oa-btn-sm" onClick={saveEdit} data-testid="oa-edit-habit-save">
														<Check size={13} aria-hidden="true" />
														<span>保存</span>
													</button>
													<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={() => setEditingId(null)}>
														<span>取消</span>
													</button>
												</div>
											</div>
										) : (
											<>
												<div className="oa-habit-main">
													<div className="oa-habit-title-line">
														<span className="oa-habit-title">{hb.title}</span>
														{hb.kind === "system" && <span className="oa-sys-tag">系统直接生效</span>}
														{hb.fresh && (
															<span className="oa-fresh-tag" data-testid="oa-fresh-habit-tag">
																刚记住
															</span>
														)}
													</div>
													<p className="oa-prose-muted">{hb.detail}</p>
													<span className="oa-habit-source">{hb.source}</span>
												</div>
												<div className="oa-habit-ops">
													<button
														type="button"
														className={`oa-toggle-pill${hb.enabled ? " is-on" : ""}`}
														aria-pressed={hb.enabled}
														onClick={() => onToggleHabit(hb.id)}
														data-testid={`oa-toggle-habit-${hb.id}`}
													>
														<span>{hb.enabled ? "生效中" : "已停用"}</span>
													</button>
													<button
														type="button"
														className="oa-icon-btn oa-icon-sm"
														aria-label={`编辑习惯：${hb.title}`}
														onClick={() => startEdit(hb.id, hb.title, hb.detail)}
														data-testid={`oa-edit-habit-${hb.id}`}
													>
														<Edit3 size={14} aria-hidden="true" />
													</button>
													<button
														type="button"
														className="oa-icon-btn oa-icon-sm"
														aria-label={`删除习惯：${hb.title}`}
														onClick={() => onDeleteHabit(hb.id)}
														data-testid={`oa-del-habit-${hb.id}`}
													>
														<Trash2 size={14} aria-hidden="true" />
													</button>
												</div>
											</>
										)}
									</div>
								);
							})}
						</div>

						{/* 仅当用户真正标记了「下次照这版」的成品时才呈现，没标记绝不占位 */}
						{reusedDeliverables.length > 0 && (
							<div className="oa-sub-group" data-testid="oa-about-reused-templates">
								<div className="oa-sub-group-title">
									<BookmarkCheck size={13} aria-hidden="true" />
									<span>正在沿用的成品结构（来自「最近交付」）</span>
								</div>
								<div className="oa-card-list">
									{reusedDeliverables.map((d) => (
										<div key={d.id} className="oa-rule-row" data-testid={`oa-about-tpl-${d.id}`}>
											<div className="oa-rule-copy">
												<div className="oa-rule-name">{d.title}</div>
												<p className="oa-prose-muted">{d.reuseScopeNote}</p>
											</div>
											<button
												type="button"
												className="oa-btn-secondary oa-btn-xs"
												onClick={() => onToggleDeliverableTemplate(d.id)}
												data-testid={`oa-about-tpl-remove-${d.id}`}
											>
												<span>不再沿用</span>
											</button>
										</div>
									))}
								</div>
							</div>
						)}
					</section>

					{/* 2. 哪些事它自己定，哪些事必须问你 */}
					<section className="oa-about-sec" data-testid="oa-about-boundaries">
						<h2 className="oa-about-h2">哪些事它自己定，哪些事必须问你</h2>

						<div className="oa-sub-group">
							<div className="oa-sub-group-title">小事和能反悔的事</div>
							<div className="oa-card-list">
								{about.autonomy.map((item) => (
									<div key={item.id} className="oa-rule-row" data-testid={`oa-autonomy-${item.id}`}>
										<div className="oa-rule-copy">
											<div className="oa-rule-name">{item.title}</div>
											<p className="oa-prose-muted">{item.desc}</p>
										</div>
										<div className="oa-seg" role="radiogroup" aria-label={item.title}>
											{AUTONOMY_CHOICES.map((opt) => (
												<button
													key={opt.value}
													type="button"
													role="radio"
													aria-checked={item.level === opt.value}
													className={`oa-seg-btn${item.level === opt.value ? " is-active" : ""}`}
													onClick={() => onSetAutonomyLevel(item.id, opt.value)}
													data-testid={`oa-au-${item.id}-${opt.value}`}
												>
													<span>{opt.label}</span>
												</button>
											))}
										</div>
									</div>
								))}
							</div>
						</div>

						<div className="oa-sub-group">
							<div className="oa-sub-group-title">每次必须针对这一次单独确认的事（单次有效 · 绝不跨事沿用）</div>
							<div className="oa-card-list">
								{SINGLE_CONFIRM_ITEMS.map((item) => (
									<div key={item.title} className="oa-rule-row">
										<div className="oa-rule-copy">
											<div className="oa-rule-name">{item.title}</div>
											<p className="oa-prose-muted">{item.desc}</p>
										</div>
										<span className="oa-soft-tag">单次有效</span>
									</div>
								))}
							</div>
						</div>

						<div className="oa-sub-group">
							<div className="oa-sub-group-title is-danger">
								<Lock size={13} aria-hidden="true" />
								<span>永远锁死的底线（任何情况下它都改不了）</span>
							</div>
							<div className="oa-card-list">
								{LOCKED_RED_LINES.map((item) => (
									<div key={item.title} className="oa-rule-row is-locked">
										<div className="oa-rule-copy">
											<div className="oa-rule-name">{item.title}</div>
											<p className="oa-prose-muted">{item.desc}</p>
										</div>
										<Lock size={14} className="oa-lock-ic" aria-hidden="true" />
									</div>
								))}
							</div>
						</div>
					</section>
				</div>
			</div>
		</section>
	);
}
