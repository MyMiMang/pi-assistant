/**
 * v4 单件事「现场」（按事项真实类型诚实呈现，绝不强行每件事塞实时画面）：
 * - live_page：真实可操作画面 + 「我来接手操作」↔「交回给它继续」（交回控制权绝不解除暂停锁定）
 * - draft：当前草稿预览（支持大纲/全文切换与「接着改这版」），绝不渲染假接手按钮
 * - evidence：排查依据与发现记录（标注「只读查看 · 未修改本机配置」），绝不渲染假接手按钮
 */
import {
	ArrowLeft,
	CheckCircle2,
	ChevronDown,
	CircleDot,
	Clock,
	FileText,
	Hand,
	MessageSquarePlus,
	Monitor,
	Pause,
	PenLine,
	Play,
	ShieldCheck,
	Users,
} from "lucide-react";
import { useState } from "react";
import { canPauseStatus } from "./engine-tasks";
import { LockedModelBadge, PanelRightActions, TaskStatusTag } from "./PiBrand";
import type { ProjectGroup, TaskItem } from "./types";

interface SceneViewProps {
	task: TaskItem;
	group: ProjectGroup | undefined;
	siblingTasks: TaskItem[];
	isFullPage: boolean;
	isOverlay: boolean;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
	onBack: () => void;
	onClose?: () => void;
	onSelectSibling: (taskId: string) => void;
	onTogglePause: (taskId: string, pause: boolean) => void;
	onAddSceneNote: (taskId: string, text: string) => void;
	onResolveDecision: (taskId: string, decisionId: string, optionId: string) => void;
	onSetScreenMode: (taskId: string, mode: "watch" | "takeover") => void;
	onSetScreenView: (taskId: string, viewIndex: number) => void;
	onSetDraftViewMode: (taskId: string, viewMode: "outline" | "full") => void;
	onContinueDraftInChat: (taskId: string) => void;
}

export function SceneView({
	task,
	group,
	siblingTasks,
	isFullPage,
	isOverlay,
	isExpanded,
	onToggleExpand,
	onBack,
	onClose,
	onSelectSibling,
	onTogglePause,
	onAddSceneNote,
	onResolveDecision,
	onSetScreenMode,
	onSetScreenView,
	onSetDraftViewMode,
	onContinueDraftInChat,
}: SceneViewProps) {
	const [rulesOpen, setRulesOpen] = useState(false);
	const [stepsOpen, setStepsOpen] = useState(false);
	const [noteOpen, setNoteOpen] = useState(false);
	const [noteText, setNoteText] = useState("");

	const wrapClass = isFullPage
		? "oa-full-stage"
		: isOverlay
			? "oa-scene-overlay"
			: isExpanded
				? "oa-scene-expanded"
				: "oa-scene-dock";

	const canPause = canPauseStatus(task.status);
	const runningSiblings = siblingTasks.filter((s) => s.status === "running").length;
	const hasMultipleSiblings = siblingTasks.length > 1;
	const isTrulyParallel = runningSiblings >= 2;
	const rules = group?.rules ?? task.constraints;
	const pitfalls = group?.pitfalls ?? [];

	const submitNote = () => {
		const trimmed = noteText.trim();
		if (!trimmed) return;
		onAddSceneNote(task.id, trimmed);
		setNoteText("");
		setNoteOpen(false);
	};

	const renderSceneBody = () => {
		if (task.sceneKind === "live_page" && task.screen) {
			const screen = task.screen;
			const activeView = screen.views[screen.activeView] ?? screen.views[0];
			const isTakeover = screen.controlMode === "takeover";
			return (
				<div className="oa-scene-block" data-testid="oa-scene-kind-live">
					<div className="oa-block-head">
						<div className="oa-block-label">
							<Monitor size={13} aria-hidden="true" />
							<span>实时画面 · {screen.title}</span>
						</div>
						{!isTakeover ? (
							<button
								type="button"
								className="oa-btn-secondary oa-btn-xs"
								onClick={() => onSetScreenMode(task.id, "takeover")}
								data-testid="oa-screen-takeover"
							>
								<Hand size={12} aria-hidden="true" />
								<span>我来接手操作</span>
							</button>
						) : (
							<button
								type="button"
								className="oa-btn-primary oa-btn-xs"
								onClick={() => onSetScreenMode(task.id, "watch")}
								data-testid="oa-screen-handback"
							>
								<Play size={12} aria-hidden="true" />
								<span>{task.status === "paused" ? "交回画面（保持暂停）" : "交回给它继续"}</span>
							</button>
						)}
					</div>

					<div className={`oa-screen-card${isTakeover ? " is-takeover" : ""}`} data-testid="oa-live-screen">
						<div className="oa-screen-bar">
							<span className="oa-screen-loc oa-trunc">{screen.location}</span>
							<span className={`oa-screen-mode${isTakeover ? " is-takeover" : ""}`} data-testid="oa-screen-mode-tag">
								{isTakeover ? "正由你操作" : "正在查看"}
							</span>
						</div>

						{screen.views.length > 1 && (
							<div className="oa-screen-tabs" role="tablist" aria-label="切换画面">
								{screen.views.map((v, idx) => (
									<button
										key={v.label}
										type="button"
										role="tab"
										aria-selected={screen.activeView === idx}
										className={`oa-screen-tab${screen.activeView === idx ? " is-active" : ""}`}
										onClick={() => onSetScreenView(task.id, idx)}
										data-testid={`oa-screen-view-${idx}`}
									>
										<span>{v.label}</span>
									</button>
								))}
							</div>
						)}

						<div className="oa-screen-body">
							<div className="oa-screen-caption">{activeView.caption}</div>
							{activeView.metrics && (
								<div className="oa-metric-list">
									{activeView.metrics.map((m) => (
										<div key={m.label} className="oa-metric-row">
											<span className="oa-metric-name">{m.label}</span>
											<span className="oa-metric-vals">
												<span className="oa-metric-before">{m.before}</span>
												<span className="oa-metric-arrow">→</span>
												<span className={`oa-metric-after${m.ok ? " is-ok" : ""}`}>{m.after}</span>
											</span>
										</div>
									))}
								</div>
							)}
							<div className="oa-screen-lines">
								{activeView.lines.map((line, i) => (
									<div key={i}>{line}</div>
								))}
							</div>
							{isTakeover && (
								<div className="oa-takeover-tip" data-testid="oa-takeover-tip">
									{screen.lastControlNote ?? "现在由你操作，办完点右上角交回给它就行。"}
								</div>
							)}
							{!isTakeover && screen.lastControlNote && (
								<div className="oa-handback-note" data-testid="oa-handback-note">
									{screen.lastControlNote}
								</div>
							)}
						</div>
					</div>
				</div>
			);
		}

		if (task.sceneKind === "draft" && task.draftPreview) {
			const dp = task.draftPreview;
			return (
				<div className="oa-scene-block" data-testid="oa-scene-kind-draft">
					<div className="oa-block-head">
						<div className="oa-block-label">
							<FileText size={13} aria-hidden="true" />
							<span>当前草稿预览</span>
						</div>
						<div className="oa-draft-head-ops">
							<div className="oa-seg" role="radiogroup" aria-label="草稿查看方式">
								<button
									type="button"
									role="radio"
									aria-checked={dp.viewMode === "outline"}
									className={`oa-seg-btn${dp.viewMode === "outline" ? " is-active" : ""}`}
									onClick={() => onSetDraftViewMode(task.id, "outline")}
									data-testid="oa-draft-mode-outline"
								>
									<span>大纲</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={dp.viewMode === "full"}
									className={`oa-seg-btn${dp.viewMode === "full" ? " is-active" : ""}`}
									onClick={() => onSetDraftViewMode(task.id, "full")}
									data-testid="oa-draft-mode-full"
								>
									<span>全文</span>
								</button>
							</div>
						</div>
					</div>

					<div className="oa-draft-card" data-testid="oa-draft-preview">
						<div className="oa-screen-bar">
							<span className="oa-screen-loc oa-trunc">{dp.title}</span>
							<span className="oa-screen-mode">{dp.updatedNote}</span>
						</div>
						<div className="oa-screen-body">
							{dp.viewMode === "outline" ? (
								<ul className="oa-draft-outline">
									{dp.outline.map((line, i) => (
										<li key={i}>{line}</li>
									))}
								</ul>
							) : (
								<div className="oa-draft-full" data-testid="oa-draft-full-text">
									{dp.fullText}
								</div>
							)}
							<div className="oa-draft-foot">
								<button
									type="button"
									className="oa-btn-secondary oa-btn-xs"
									onClick={() => onContinueDraftInChat(task.id)}
									data-testid="oa-draft-continue-btn"
								>
									<PenLine size={12} aria-hidden="true" />
									<span>在聊天里接着改这版</span>
								</button>
							</div>
						</div>
					</div>
				</div>
			);
		}

		if (task.sceneKind === "evidence" && task.evidence) {
			const ev = task.evidence;
			return (
				<div className="oa-scene-block" data-testid="oa-scene-kind-evidence">
					<div className="oa-block-head">
						<div className="oa-block-label">
							<ShieldCheck size={13} aria-hidden="true" />
							<span>排查依据与发现记录</span>
						</div>
						<span className="oa-readonly-pill" data-testid="oa-readonly-badge">
							{ev.readonlyBadge}
						</span>
					</div>

					<div className="oa-screen-card" data-testid="oa-evidence-card">
						<div className="oa-screen-bar">
							<span className="oa-screen-loc oa-trunc">{ev.title}</span>
						</div>
						<div className="oa-screen-body">
							<div className="oa-screen-caption">{ev.caption}</div>
							<div className="oa-evidence-list">
								{ev.findings.map((f, i) => (
									<div key={i} className="oa-evidence-row">
										<div className="oa-evidence-top">
											<span className="oa-evidence-label">{f.label}</span>
											{f.time && <span className="oa-work-time">{f.time}</span>}
										</div>
										<p className="oa-step-detail">{f.detail}</p>
									</div>
								))}
							</div>
							<div className="oa-evidence-safety">
								{ev.safetyNotes.map((s, i) => (
									<div key={i}>· {s}</div>
								))}
							</div>
						</div>
					</div>
				</div>
			);
		}

		return null;
	};

	return (
		<section className={wrapClass} aria-label={`现场：${task.title}`} data-testid="oa-scene-view">
			<header className="oa-panel-head">
				<div className="oa-panel-head-left">
					<button type="button" className="oa-icon-btn" aria-label="返回正在做的事" onClick={onBack} data-testid="oa-scene-back">
						<ArrowLeft size={16} aria-hidden="true" />
					</button>
					<h2 className="oa-panel-title oa-trunc">{task.title}</h2>
				</div>
				<PanelRightActions isFullPage={isFullPage} isExpanded={isExpanded} onToggleExpand={onToggleExpand} onClose={onClose} closeLabel="关闭现场" />
			</header>

			<div className="oa-panel-scroll">
				<div className="oa-scene-summary">
					<div className="oa-scene-badges">
						<TaskStatusTag status={task.status} />
						{task.modelLocked && <LockedModelBadge model={task.model} />}
					</div>
					<p className="oa-scene-lead">{task.conclusion}</p>
				</div>

				{task.status === "paused" && (
					<div className="oa-pause-banner" role="status" data-testid="oa-scene-pause-banner">
						<span>{task.pauseNote ?? "已暂停 · 你没说继续前，不会自己偷偷接着做"}</span>
					</div>
				)}

				<div className="oa-scene-block">
					<div className="oa-block-label">
						<Users size={13} aria-hidden="true" />
						<span>谁在忙</span>
					</div>

					{hasMultipleSiblings ? (
						<div className="oa-helper-switch-wrap">
							<div className="oa-helper-pills" role="tablist" aria-label="切换查看同组事项">
								{siblingTasks.map((sib) => {
									const active = sib.id === task.id;
									const who = sib.isParallelHelper ? `帮手 · ${sib.shortTitle}` : `${group?.ownerName ?? "负责"} · ${sib.shortTitle}`;
									return (
										<button
											key={sib.id}
											type="button"
											role="tab"
											aria-selected={active}
											className={`oa-helper-tab${active ? " is-active" : ""}`}
											onClick={() => onSelectSibling(sib.id)}
											data-testid={`oa-helper-tab-${sib.id}`}
										>
											<span>{who}</span>
											{sib.status === "running" && isTrulyParallel && sib.isParallelHelper && <span className="oa-tab-note">并行中</span>}
										</button>
									);
								})}
							</div>
							<p className="oa-prose-muted">
								{isTrulyParallel ? "单独分人并行做，互不打架，做完自动解散。" : "同组事项各自独立留档，可随时切换查看。"}
							</p>
						</div>
					) : (
						<div className="oa-single-helper">
							<span className="oa-helper-name">{task.agents[0]?.name ?? "Pi"}</span>
							<span className="oa-helper-step">{task.agents[0]?.currentStep}</span>
						</div>
					)}
				</div>

				{task.decision && !task.decision.resolvedOptionId && task.status === "waiting_decision" && (
					<div className="oa-scene-ask">
						<div className="oa-ask-btns">
							{task.decision.options.map((opt) => (
								<button
									key={opt.id}
									type="button"
									className={opt.tone === "primary" ? "oa-btn-primary oa-btn-sm" : "oa-btn-secondary oa-btn-sm"}
									onClick={() => onResolveDecision(task.id, task.decision!.id, opt.id)}
									data-testid={`oa-scene-dec-${opt.id}`}
								>
									<span>{opt.label}</span>
								</button>
							))}
						</div>
						<p className="oa-ask-note">
							{task.decision.singleUseNote} {task.decision.note}
						</p>
					</div>
				)}

				{renderSceneBody()}

				<div className="oa-fold-group">
					<button
						type="button"
						className="oa-fold-head"
						aria-expanded={rulesOpen}
						onClick={() => setRulesOpen((v) => !v)}
						data-testid="oa-fold-rules"
					>
						<span>这件事记下来的规矩（{rules.length} 条）</span>
						<ChevronDown size={15} className={`oa-chev-rot${rulesOpen ? " is-open" : ""}`} aria-hidden="true" />
					</button>
					{rulesOpen && (
						<div className="oa-fold-body" data-testid="oa-fold-rules-body">
							<p className="oa-prose-muted">后面新加入的帮手也会自动记住并遵守这些规矩：</p>
							<ul className="oa-plain-list">
								{rules.map((r, i) => (
									<li key={i}>{r}</li>
								))}
							</ul>
							{pitfalls.length > 0 && (
								<>
									<div className="oa-sub-label">以前踩过的坑</div>
									<ul className="oa-plain-list">
										{pitfalls.map((p, i) => (
											<li key={i}>{p}</li>
										))}
									</ul>
								</>
							)}
						</div>
					)}
				</div>

				<div className="oa-fold-group">
					<button
						type="button"
						className="oa-fold-head"
						aria-expanded={stepsOpen}
						onClick={() => setStepsOpen((v) => !v)}
						data-testid="oa-fold-steps"
					>
						<span>做过的每一步（{task.steps.length} 步）</span>
						<ChevronDown size={15} className={`oa-chev-rot${stepsOpen ? " is-open" : ""}`} aria-hidden="true" />
					</button>
					{stepsOpen && (
						<div className="oa-fold-body" data-testid="oa-fold-steps-body">
							<div className="oa-step-list">
								{task.steps.map((st) => (
									<div key={st.id} className={`oa-step-item is-${st.status}`}>
										<span className="oa-step-ic" aria-hidden="true">
											{st.status === "done" ? (
												<CheckCircle2 size={14} />
											) : st.status === "paused" ? (
												<Pause size={14} />
											) : st.status === "waiting" ? (
												<Clock size={14} />
											) : (
												<CircleDot size={14} />
											)}
										</span>
										<div className="oa-step-body">
											<div className="oa-step-head">
												<span className="oa-step-label">{st.label}</span>
												{st.resultTag && <span className="oa-step-tag">{st.resultTag}</span>}
											</div>
											<p className="oa-step-detail">{st.detail}</p>
										</div>
									</div>
								))}
							</div>
						</div>
					)}
				</div>
			</div>

			<footer className="oa-scene-foot" data-testid="oa-scene-foot">
				{noteOpen && (
					<div className="oa-note-drawer" data-testid="oa-note-drawer">
						<input
							type="text"
							className="oa-input-sm"
							placeholder="写一句新要求（会同步给干活的人，也记进规矩里）…"
							aria-label="插一句要求"
							value={noteText}
							onChange={(e) => setNoteText(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									submitNote();
								}
							}}
							data-testid="oa-note-input"
						/>
						<div className="oa-note-actions">
							<button type="button" className="oa-btn-primary oa-btn-sm" disabled={!noteText.trim()} onClick={submitNote} data-testid="oa-note-submit">
								<span>发过去</span>
							</button>
							<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={() => setNoteOpen(false)}>
								<span>取消</span>
							</button>
						</div>
					</div>
				)}

				<div className="oa-scene-foot-btns">
					{canPause ? (
						<button
							key="pause"
							type="button"
							className="oa-btn-danger oa-btn-sm"
							onClick={() => onTogglePause(task.id, true)}
							data-testid="oa-scene-pause"
						>
							<Pause size={13} aria-hidden="true" />
							<span>暂停这件事</span>
						</button>
					) : task.status === "paused" ? (
						<button
							key="resume"
							type="button"
							className="oa-btn-primary oa-btn-sm"
							onClick={() => onTogglePause(task.id, false)}
							data-testid="oa-scene-resume"
						>
							<Play size={13} aria-hidden="true" />
							<span>继续做</span>
						</button>
					) : null}

					<button
						type="button"
						className="oa-btn-secondary oa-btn-sm"
						onClick={() => setNoteOpen((v) => !v)}
						data-testid="oa-scene-note-btn"
					>
						<MessageSquarePlus size={13} aria-hidden="true" />
						<span>插一句要求</span>
					</button>
				</div>
			</footer>
		</section>
	);
}
