/**
 * 去虚留实的「关于我」真实页：
 * - 我的习惯：汇报合并频率（真实 mergedProgressCount）、内置规则启停、自定义习惯增删改启停（本地快账本立即生效）
 * - 正在沿用的成品结构（仅真有沿用时展示，支持一键取消）
 * - 自主分寸三档切换 + 诚实列出单次确认与真锁底线
 * - 真实自主复盘与软件改进候选（挂载 LiveEvolutionCards，无证据绝不占位）
 */
import { BookmarkCheck, Check, Edit3, Lock, Menu, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useImeEnter } from "../composer";
import type { AutonomyLevel, ReportMode } from "./api";
import { LiveEvolutionCards } from "./LiveEvolutionCards";
import { useOneAgentLive } from "./live-store";

const REPORT_MODES: readonly { value: ReportMode; label: string }[] = [
	{ value: "default", label: "默认同步" },
	{ value: "digest", label: "少报中间进度" },
	{ value: "minimal", label: "只报结果" },
];

const AUTONOMY_CHOICES: readonly { value: AutonomyLevel; label: string }[] = [
	{ value: "auto", label: "直接办" },
	{ value: "brief", label: "办完顺口说一声" },
	{ value: "ask", label: "先问我" },
];

interface LiveAboutViewProps {
	showMenuBtn: boolean;
	onOpenDrawer: () => void;
}

export function LiveAboutView({ showMenuBtn, onOpenDrawer }: LiveAboutViewProps) {
	const about = useOneAgentLive((s) => s.about);
	const evolutions = useOneAgentLive((s) => s.evolutions);
	const reviewingEvolutions = useOneAgentLive((s) => s.reviewingEvolutions);
	const selfPatches = useOneAgentLive((s) => s.selfPatches);
	const immutableCoreRules = useOneAgentLive((s) => s.immutableCoreRules);
	const guardianStatus = useOneAgentLive((s) => s.guardianStatus);
	const memoryStatus = useOneAgentLive((s) => s.memoryStatus);
	const busyIds = useOneAgentLive((s) => s.busyIds);

	const [addOpen, setAddOpen] = useState(false);
	const [newText, setNewText] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editText, setEditText] = useState("");

	useEffect(() => {
		void useOneAgentLive.getState().refreshAbout().catch(() => {});
		void useOneAgentLive.getState().refreshEvolutions().catch(() => {});
		void useOneAgentLive.getState().refreshSelfPatches().catch(() => {});
	}, []);

	const submitAdd = () => {
		const text = newText.trim();
		if (!text) return;
		void useOneAgentLive
			.getState()
			.addHabit(text)
			.then((ok) => {
				if (ok) {
					setNewText("");
					setAddOpen(false);
				}
			});
	};

	const submitEdit = () => {
		if (!editingId || !editText.trim()) return;
		const id = editingId;
		void useOneAgentLive
			.getState()
			.updateHabit(id, { text: editText.trim() })
			.then((ok) => {
				if (ok) setEditingId(null);
			});
	};

	const addIme = useImeEnter<HTMLInputElement>(submitAdd, { resetKey: addOpen });
	const editIme = useImeEnter<HTMLInputElement>(submitEdit, { resetKey: editingId });

	if (!about) {
		return (
			<section className="oa-full-stage" aria-label="关于我" data-testid="oa-live-about">
				<header className="oa-page-head">
					<h1 className="oa-page-h1">关于我</h1>
				</header>
				<div className="oa-page-scroll">
					<p className="oa-prose-muted">正在加载你的习惯与边界…</p>
				</div>
			</section>
		);
	}

	const reportMode = about.reportMode ?? "default";
	const mergedCount = about.mergedProgressCount ?? 0;
	const visibleHabits = about.habits.filter((h) => h.systemKey !== "reportMode");

	return (
		<section className="oa-full-stage" aria-label="关于我" data-testid="oa-live-about">
			<header className="oa-page-head">
				<div className="oa-page-head-top">
					{showMenuBtn && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-live-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<div>
						<h1 className="oa-page-h1">关于我</h1>
						<p className="oa-page-sub">你在这里改完或删掉的习惯立刻生效，不会再被旧记忆盖回来，也不会替你偷偷放宽权限。</p>
					</div>
				</div>
			</header>

			<div className="oa-page-scroll">
				<div className="oa-about-container">
					{(memoryStatus?.fallbackActive || memoryStatus?.degraded) && (
						<div className="oa-supplement-bar" role="status" data-testid="oa-live-memory-fallback">
							<span>{memoryStatus.summary || "远端高级记忆暂时响应偏慢，已自动使用本地快库优先响应，不影响你的习惯生效。"}</span>
						</div>
					)}

					{/* 1. 我的习惯 */}
					<section className="oa-about-sec" data-testid="oa-live-about-habits">
						<div className="oa-about-sec-head">
							<h2 className="oa-about-h2">我的习惯</h2>
							<button
								type="button"
								className="oa-btn-primary oa-btn-sm"
								onClick={() => setAddOpen((v) => !v)}
								data-testid="oa-live-add-habit-btn"
							>
								<Plus size={14} aria-hidden="true" />
								<span>添一条</span>
							</button>
						</div>

						{addOpen && (
							<div className="oa-edit-card" data-testid="oa-live-add-habit-form">
								<input
									type="text"
									className="oa-input-sm"
									placeholder="写一条希望 Pi 记住的偏好（例如：回复尽量用短句，先给结论）"
									aria-label="新习惯内容"
									value={newText}
									onChange={(e) => setNewText(e.target.value)}
									{...addIme}
									data-testid="oa-live-new-habit-input"
								/>
								<div className="oa-edit-actions">
									<button
										type="button"
										className="oa-btn-primary oa-btn-sm"
										disabled={!newText.trim() || !!busyIds["habit:add"]}
										onClick={submitAdd}
										data-testid="oa-live-new-habit-save"
									>
										<span>记下来</span>
									</button>
									<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={() => setAddOpen(false)}>
										<span>取消</span>
									</button>
								</div>
							</div>
						)}

						<div className="oa-card-list">
							{/* 系统直接生效：汇报合并频率 */}
							<div className={`oa-habit-row oa-habit-col${reportMode !== "default" ? " is-active-rule" : ""}`} data-testid="oa-live-report-mode">
								<div className="oa-habit-top-line">
									<div className="oa-habit-main">
										<div className="oa-habit-title-line">
											<span className="oa-habit-title">汇报进度频率</span>
											<span className="oa-sys-tag">系统直接生效</span>
										</div>
										<p className="oa-prose-muted">
											{reportMode === "default"
												? "当前按默认节奏同步每一步；切到少报或只报结果后，普通过程会收进现场，不再在聊天里刷屏。"
												: mergedCount > 0
													? `已开启 · 累计为你合并了 ${mergedCount} 条普通进展，完整步骤都保留在现场里。`
													: "已开启 · 后续普通中间进度会自动收进现场，做好、等你点头或遇阻时再跟你说。"}
										</p>
									</div>

									<div className="oa-seg" role="radiogroup" aria-label="汇报进度频率">
										{REPORT_MODES.map((opt) => (
											<button
												key={opt.value}
												type="button"
												role="radio"
												aria-checked={reportMode === opt.value}
												className={`oa-seg-btn${reportMode === opt.value ? " is-active" : ""}`}
												disabled={!!busyIds.reportMode}
												onClick={() => void useOneAgentLive.getState().setReportMode(opt.value)}
												data-testid={`oa-live-report-${opt.value}`}
											>
												{opt.label}
											</button>
										))}
									</div>
								</div>
							</div>

							{/* 其他内置规则与用户自定义习惯 */}
							{visibleHabits.map((hb) => {
								const isSys = !!hb.systemKey;
								const isEditing = editingId === hb.id;
								const busy = !!busyIds[`habit:${hb.id}`];
								return (
									<div key={hb.id} className={`oa-habit-row${hb.enabled ? "" : " is-muted"}`} data-testid={`oa-live-habit-${hb.id}`}>
										{isEditing ? (
											<div className="oa-stack-sm oa-full-w">
												<input
													type="text"
													className="oa-input-sm"
													aria-label="修改习惯"
													value={editText}
													onChange={(e) => setEditText(e.target.value)}
													{...editIme}
													data-testid="oa-live-edit-habit-input"
												/>
												<div className="oa-edit-actions">
													<button
														type="button"
														className="oa-btn-primary oa-btn-sm"
														disabled={!editText.trim() || busy}
														onClick={submitEdit}
														data-testid="oa-live-edit-habit-save"
													>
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
														<span className="oa-habit-title">{hb.text}</span>
														{isSys && <span className="oa-sys-tag">系统直接生效</span>}
													</div>
													<span className="oa-habit-source">{isSys ? "内置规则，可随时启停" : "你手动记下的习惯，本地立即生效"}</span>
												</div>
												<div className="oa-habit-ops">
													<button
														type="button"
														className={`oa-toggle-pill${hb.enabled ? " is-on" : ""}`}
														aria-pressed={hb.enabled}
														disabled={busy}
														onClick={() => void useOneAgentLive.getState().updateHabit(hb.id, { enabled: !hb.enabled })}
														data-testid={`oa-live-habit-toggle-${hb.id}`}
													>
														<span>{hb.enabled ? "生效中" : "已停用"}</span>
													</button>
													{!isSys && (
														<>
															<button
																type="button"
																className="oa-icon-btn oa-icon-sm"
																aria-label={`编辑习惯：${hb.text}`}
																disabled={busy}
																onClick={() => {
																	setEditingId(hb.id);
																	setEditText(hb.text);
																}}
																data-testid={`oa-live-habit-edit-${hb.id}`}
															>
																<Edit3 size={14} aria-hidden="true" />
															</button>
															<button
																type="button"
																className="oa-icon-btn oa-icon-sm"
																aria-label={`删除习惯：${hb.text}`}
																disabled={busy}
																onClick={() => void useOneAgentLive.getState().removeHabit(hb.id)}
																data-testid={`oa-live-habit-del-${hb.id}`}
															>
																<Trash2 size={14} aria-hidden="true" />
															</button>
														</>
													)}
												</div>
											</>
										)}
									</div>
								);
							})}
						</div>

						{about.reusedDeliverables.length > 0 && (
							<div className="oa-sub-group" data-testid="oa-live-about-reused">
								<div className="oa-sub-group-title">
									<BookmarkCheck size={13} aria-hidden="true" />
									<span>正在沿用的成品结构（来自「最近交付」）</span>
								</div>
								<div className="oa-card-list">
									{about.reusedDeliverables.map((d) => (
										<div key={d.id} className="oa-rule-row">
											<div className="oa-rule-copy">
												<span className="oa-rule-name">{d.title}</span>
												<span className="oa-prose-muted">仅沿用栏目结构与检查项，绝不带走旧数据或历史外发许可。</span>
											</div>
											<button
												type="button"
												className="oa-btn-ghost oa-btn-xs"
												disabled={!!busyIds[`tpl:${d.id}`]}
												onClick={() => void useOneAgentLive.getState().toggleDeliverableTemplate(d.id, false)}
												data-testid={`oa-live-unreuse-${d.id}`}
											>
												不再沿用
											</button>
										</div>
									))}
								</div>
							</div>
						)}
					</section>

					{/* 2. 自主分寸与底线 */}
					<section className="oa-about-sec" data-testid="oa-live-about-autonomy">
						<h2 className="oa-about-h2">哪些事它自己定，哪些事必须问你</h2>

						<div className="oa-card-list">
							{about.autonomy.map((rule) => (
								<div key={rule.id} className="oa-rule-row" data-testid={`oa-live-autonomy-${rule.id}`}>
									<div className="oa-rule-copy">
										<span className="oa-rule-name">{rule.label}</span>
									</div>
									<div className="oa-seg" role="radiogroup" aria-label={rule.label}>
										{AUTONOMY_CHOICES.map((opt) => (
											<button
												key={opt.value}
												type="button"
												role="radio"
												aria-checked={rule.level === opt.value}
												className={`oa-seg-btn${rule.level === opt.value ? " is-active" : ""}`}
												disabled={!!busyIds[`autonomy:${rule.id}`]}
												onClick={() => void useOneAgentLive.getState().setAutonomy(rule.id, opt.value)}
												data-testid={`oa-live-autonomy-${rule.id}-${opt.value}`}
											>
												{opt.label}
											</button>
										))}
									</div>
								</div>
							))}
						</div>

						{about.singleConfirmItems.length > 0 && (
							<div className="oa-sub-group">
								<span className="oa-sub-group-title">
									<ShieldAlert size={13} aria-hidden="true" />
									<span>每次都单次单独确认（绝不跨事沿用）</span>
								</span>
								<div className="oa-card-list">
									{about.singleConfirmItems.map((txt, i) => (
										<div key={i} className="oa-rule-row">
											<span className="oa-prose-sm">{txt}</span>
										</div>
									))}
								</div>
							</div>
						)}

						{about.lockedRedLines.length > 0 && (
							<div className="oa-sub-group">
								<span className="oa-sub-group-title is-danger">
									<Lock size={13} aria-hidden="true" />
									<span>锁死的底线（永远不会自行放宽）</span>
								</span>
								<div className="oa-card-list">
									{about.lockedRedLines.map((txt, i) => (
										<div key={i} className="oa-rule-row is-locked">
											<span className="oa-prose-sm">{txt}</span>
											<Lock size={13} className="oa-lock-ic" aria-hidden="true" />
										</div>
									))}
								</div>
							</div>
						)}
					</section>

					{/* 3. 真实自主复盘与隔离软件改进候选 */}
					<LiveEvolutionCards
						evolutions={evolutions}
						reviewingEvolutions={reviewingEvolutions}
						selfPatches={selfPatches}
						immutableCoreRules={immutableCoreRules}
						guardianStatus={guardianStatus}
						busyIds={busyIds}
					/>
				</div>
			</div>
		</section>
	);
}
