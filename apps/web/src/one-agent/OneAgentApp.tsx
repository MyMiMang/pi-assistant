/**
 * 下一代 Pi Assistant（v4 终稿定版：唯一终身主会话 + 按事隔离）主壳：
 * - 极简左栏（216px，≤899px 收为抽屉）：仅「聊天」「正在做的事」+ 底部「关于我」「设置」
 * - 主舞台：唯一聊天流 / 正在做的事（含最近交付成品找回 + 三类诚实现场）/ 去虚留实的关于我 / 全屏双栏设置
 * - 宽屏 ≥1080px 支持聊天 + 右侧 440px 现场并排并可展开；Esc 逐层返回，绝不丢草稿
 */
import { ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AboutMeView } from "./AboutMeView";
import { ChatStage } from "./ChatStage";
import { reduceOneAgent } from "./engine";
import { createInitialState } from "./scenario";
import { SceneView } from "./SceneView";
import { SettingsView } from "./SettingsView";
import { SidebarNav } from "./SidebarNav";
import type { DensityMode, PanelRoute, PrimaryView, SendShortcut, ThemeMode } from "./types";
import { WorkListPanel } from "./WorkListPanel";

function detectInitialTheme(): ThemeMode {
	try {
		if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
			return "dark";
		}
	} catch {
		/* sandbox fallback */
	}
	return "light";
}

function getViewportWidth(): number {
	return typeof window !== "undefined" ? window.innerWidth : 1440;
}

export function OneAgentApp() {
	const [state, dispatch] = useReducer(reduceOneAgent, undefined, createInitialState);
	const [primaryView, setPrimaryView] = useState<PrimaryView>("chat");
	const [panel, setPanel] = useState<PanelRoute>(null);
	const [panelExpanded, setPanelExpanded] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsSection, setSettingsSection] = useState("models");
	const [themeMode, setThemeMode] = useState<ThemeMode>(detectInitialTheme);
	const [density, setDensity] = useState<DensityMode>("comfortable");
	const [sendShortcut, setSendShortcut] = useState<SendShortcut>("enter");
	const [vw, setVw] = useState<number>(getViewportWidth);

	const composerRef = useRef<HTMLTextAreaElement>(null);
	const scrollerRef = useRef<HTMLDivElement>(null);
	const savedScrollRef = useRef<number | null>(null);
	const lastTriggerRef = useRef<HTMLElement | null>(null);
	const manualThemeRef = useRef(false);

	const isNarrowNav = vw < 900;
	const isOverlayPanel = vw < 1080;
	const isNarrowSettings = vw < 760;

	useEffect(() => {
		const onResize = () => {
			const w = window.innerWidth;
			setVw(w);
			if (w >= 900) setDrawerOpen(false);
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	useEffect(() => {
		try {
			const mq = window.matchMedia("(prefers-color-scheme: dark)");
			const onChange = (e: MediaQueryListEvent) => {
				if (!manualThemeRef.current) setThemeMode(e.matches ? "dark" : "light");
			};
			mq.addEventListener("change", onChange);
			return () => mq.removeEventListener("change", onChange);
		} catch {
			return undefined;
		}
	}, []);

	useEffect(() => {
		document.documentElement.dataset.oaMode = themeMode;
		document.documentElement.dataset.oaDensity = density;
	}, [themeMode, density]);

	const restoreFocus = useCallback(() => {
		requestAnimationFrame(() => {
			const prev = lastTriggerRef.current;
			if (prev && prev.isConnected) {
				prev.focus();
				return;
			}
			composerRef.current?.focus();
		});
	}, []);

	const captureTrigger = () => {
		const el = document.activeElement;
		if (el instanceof HTMLElement) lastTriggerRef.current = el;
	};

	const setThemeUser = (mode: ThemeMode) => {
		manualThemeRef.current = true;
		setThemeMode(mode);
	};

	// Esc 逐层返回：设置（内部处理） → 抽屉 → 关于我 → 现场 → 正在做的事 → 聊天
	useEffect(() => {
		if (settingsOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			if (drawerOpen) {
				e.preventDefault();
				setDrawerOpen(false);
				restoreFocus();
				return;
			}
			if (primaryView === "about") {
				e.preventDefault();
				setPrimaryView("chat");
				restoreFocus();
				return;
			}
			if (primaryView === "work") {
				e.preventDefault();
				if (panel?.kind === "scene") {
					setPanel({ kind: "list" });
				} else {
					setPrimaryView("chat");
					setPanel(null);
					restoreFocus();
				}
				return;
			}
			if (panel) {
				e.preventDefault();
				if (panel.kind === "scene" && panel.returnToList) {
					setPanel({ kind: "list" });
				} else {
					setPanel(null);
					setPanelExpanded(false);
					restoreFocus();
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [settingsOpen, drawerOpen, primaryView, panel, restoreFocus]);

	// 回到聊天时恢复原滚动位置
	useEffect(() => {
		if (primaryView !== "chat") return;
		const el = scrollerRef.current;
		if (!el) return;
		if (typeof savedScrollRef.current === "number") el.scrollTop = savedScrollRef.current;
	}, [primaryView]);

	// 仅对预置样例自动推进（暂停/重置自动取消，任意新建事务不无证据宣称完成）
	const scriptedKey = state.taskOrder
		.map((id) => {
			const t = state.tasks[id];
			return t?.autoScript && t.status === "running" ? `${t.id}:${t.autoScript}:${t.autoStage ?? 0}` : "";
		})
		.filter(Boolean)
		.join("|");

	useEffect(() => {
		if (!scriptedKey) return;
		const timers: ReturnType<typeof setTimeout>[] = [];
		for (const item of scriptedKey.split("|")) {
			const [taskId, script, stageStr] = item.split(":");
			const delayMs = script === "canvas-speed" ? 12000 : script === "launch-outline" ? 4500 : 3800;
			const eventId = `auto:${taskId}:${stageStr}`;
			timers.push(
				setTimeout(() => {
					dispatch({ type: "ADVANCE_TASK", taskId, eventId });
				}, delayMs),
			);
		}
		return () => {
			for (const tm of timers) clearTimeout(tm);
		};
	}, [scriptedKey]);

	const taskList = useMemo(
		() => state.taskOrder.map((id) => state.tasks[id]).filter(Boolean),
		[state.taskOrder, state.tasks],
	);

	const pendingDecisionCount = useMemo(
		() => taskList.filter((t) => t.status === "waiting_decision").length,
		[taskList],
	);

	const activeTaskCount = useMemo(
		() => taskList.filter((t) => t.status === "running" || t.status === "waiting_decision").length,
		[taskList],
	);

	const supplementTask = state.supplementTaskId ? (state.tasks[state.supplementTaskId] ?? null) : null;
	const continueDeliverable = state.continueDeliverableId
		? (state.deliverables.find((d) => d.id === state.continueDeliverableId) ?? null)
		: null;

	const openSettings = () => {
		captureTrigger();
		setDrawerOpen(false);
		setSettingsOpen(true);
	};

	const closeSettings = () => {
		setSettingsOpen(false);
		restoreFocus();
	};

	const openChat = () => {
		setPrimaryView("chat");
		setPanelExpanded(false);
		dispatch({ type: "DISMISS_NOTICE" });
	};

	const openAbout = () => {
		setPrimaryView("about");
		setPanel(null);
		setPanelExpanded(false);
		dispatch({ type: "CLEAR_ABOUT_UNREAD" });
		dispatch({ type: "DISMISS_NOTICE" });
	};

	const openWorkFull = (focusDeliverableId?: string) => {
		setPrimaryView("work");
		setPanel({ kind: "list", focusDeliverableId });
		setPanelExpanded(false);
	};

	const openWorkFromChat = (focusDeliverableId?: string) => {
		captureTrigger();
		if (focusDeliverableId) {
			setPanel({ kind: "list", focusDeliverableId });
			return;
		}
		if (isOverlayPanel) {
			setPanel({ kind: "list" });
		} else {
			setPanel((prev) => (prev ? null : { kind: "list" }));
			setPanelExpanded(false);
		}
	};

	const openSceneFromChat = (taskId: string) => {
		if (!state.tasks[taskId]) return;
		captureTrigger();
		setPanel({ kind: "scene", taskId, returnToList: true });
	};

	const handleContinueDeliverable = (deliverableId: string) => {
		dispatch({ type: "CONTINUE_DELIVERABLE", deliverableId });
		setPrimaryView("chat");
		setPanel(null);
		setPanelExpanded(false);
		requestAnimationFrame(() => composerRef.current?.focus());
	};

	const handleContinueDraftInChat = (taskId: string) => {
		dispatch({ type: "SET_SUPPLEMENT", taskId });
		setPrimaryView("chat");
		if (isOverlayPanel) setPanel(null);
		setPanelExpanded(false);
		requestAnimationFrame(() => composerRef.current?.focus());
	};

	const handleResetDemo = () => {
		dispatch({ type: "RESET" });
		setPrimaryView("chat");
		setPanel(null);
		setPanelExpanded(false);
		setDrawerOpen(false);
		setSettingsOpen(false);
		savedScrollRef.current = null;
		requestAnimationFrame(() => composerRef.current?.focus());
	};

	const renderPanel = (route: NonNullable<PanelRoute>, isFullPage: boolean) => {
		if (route.kind === "scene") {
			const task = state.tasks[route.taskId];
			if (!task) return null;
			const siblings = taskList.filter((t) => t.projectKey === task.projectKey);
			return (
				<SceneView
					task={task}
					group={state.projects[task.projectKey]}
					siblingTasks={siblings}
					isFullPage={isFullPage}
					isOverlay={!isFullPage && isOverlayPanel}
					isExpanded={panelExpanded}
					onToggleExpand={isFullPage ? undefined : () => setPanelExpanded((v) => !v)}
					onBack={() => setPanel({ kind: "list" })}
					onClose={
						isFullPage
							? undefined
							: () => {
									setPanel(null);
									setPanelExpanded(false);
									restoreFocus();
								}
					}
					onSelectSibling={(id) => setPanel({ kind: "scene", taskId: id, returnToList: route.returnToList })}
					onTogglePause={(taskId, pause) => dispatch({ type: "TOGGLE_PAUSE_TASK", taskId, pause, fromScene: true })}
					onAddSceneNote={(taskId, text) => dispatch({ type: "ADD_SCENE_NOTE", taskId, text })}
					onResolveDecision={(taskId, decisionId, optionId) =>
						dispatch({ type: "RESOLVE_DECISION", taskId, decisionId, optionId, eventId: `dec:${taskId}:${decisionId}:${optionId}` })
					}
					onSetScreenMode={(taskId, mode) => dispatch({ type: "SET_SCREEN_MODE", taskId, mode })}
					onSetScreenView={(taskId, viewIndex) => dispatch({ type: "SET_SCREEN_VIEW", taskId, viewIndex })}
					onSetDraftViewMode={(taskId, viewMode) => dispatch({ type: "SET_DRAFT_VIEW_MODE", taskId, viewMode })}
					onContinueDraftInChat={handleContinueDraftInChat}
				/>
			);
		}
		return (
			<WorkListPanel
				projects={state.projects}
				projectOrder={state.projectOrder}
				tasks={state.tasks}
				taskOrder={state.taskOrder}
				deliverables={state.deliverables}
				focusDeliverableId={route.focusDeliverableId}
				isFullPage={isFullPage}
				isOverlay={!isFullPage && isOverlayPanel}
				isExpanded={panelExpanded}
				showMenuBtn={isFullPage && isNarrowNav}
				onOpenDrawer={() => {
					captureTrigger();
					setDrawerOpen(true);
				}}
				onToggleExpand={isFullPage ? undefined : () => setPanelExpanded((v) => !v)}
				onClose={
					isFullPage
						? undefined
						: () => {
								setPanel(null);
								setPanelExpanded(false);
								restoreFocus();
							}
				}
				onOpenScene={(taskId) => setPanel({ kind: "scene", taskId, returnToList: true })}
				onTogglePause={(taskId, pause) => dispatch({ type: "TOGGLE_PAUSE_TASK", taskId, pause, fromScene: true })}
				onContinueDeliverable={handleContinueDeliverable}
				onToggleDeliverableTemplate={(deliverableId) => dispatch({ type: "TOGGLE_DELIVERABLE_TEMPLATE", deliverableId })}
			/>
		);
	};

	const chatBlockedByOverlay = primaryView === "chat" && isOverlayPanel && !!panel;
	const mainInert = settingsOpen || drawerOpen || chatBlockedByOverlay;
	const showSidePanel = primaryView === "chat" && !!panel;
	const hideChatBehindExpanded = showSidePanel && !isOverlayPanel && panelExpanded;

	return (
		<div className="oa-shell" data-mode={themeMode} data-density={density}>
			{!settingsOpen && (
				<div className="oa-workspace">
					{!isNarrowNav && (
						<aside className="oa-sidebar-fixed" aria-hidden={drawerOpen || undefined}>
							<SidebarNav
								primaryView={primaryView}
								activeTaskCount={activeTaskCount}
								pendingDecisionCount={pendingDecisionCount}
								hasFreshHabit={!!state.about.unreadHabitId}
								themeMode={themeMode}
								onOpenChat={openChat}
								onOpenWork={() => openWorkFull()}
								onOpenAbout={openAbout}
								onOpenSettings={openSettings}
								onToggleTheme={() => setThemeUser(themeMode === "dark" ? "light" : "dark")}
								onResetDemo={handleResetDemo}
							/>
						</aside>
					)}

					<div className="oa-stage-area">
						{primaryView === "chat" && !hideChatBehindExpanded && (
							<div className="oa-stage-wrap" aria-hidden={mainInert || undefined} inert={mainInert || undefined}>
								<ChatStage
									messages={state.messages}
									draft={state.draft}
									ephemeralMode={state.ephemeralMode}
									tasks={state.tasks}
									deliverables={state.deliverables}
									quickChoices={state.quickChoices}
									improvement={state.improvement}
									supplementTask={supplementTask}
									continueDeliverable={continueDeliverable}
									activeTaskCount={activeTaskCount}
									pendingDecisionCount={pendingDecisionCount}
									sendShortcut={sendShortcut}
									showMenuBtn={isNarrowNav}
									composerRef={composerRef}
									scrollerRef={scrollerRef}
									onOpenDrawer={() => {
										captureTrigger();
										setDrawerOpen(true);
									}}
									onOpenWorkPanel={openWorkFromChat}
									onOpenScene={openSceneFromChat}
									onOpenAbout={openAbout}
									onDraftChange={(text) => dispatch({ type: "SET_DRAFT", text })}
									onToggleEphemeral={() => dispatch({ type: "SET_EPHEMERAL_MODE", enabled: !state.ephemeralMode })}
									onTurnPage={() => dispatch({ type: "TURN_PAGE" })}
									onClearSupplement={() => dispatch({ type: "SET_SUPPLEMENT", taskId: null })}
									onClearContinueDeliverable={() => dispatch({ type: "CONTINUE_DELIVERABLE", deliverableId: null })}
									onSend={(text, preserveDraft) => dispatch({ type: "SEND_MESSAGE", text, preserveDraft })}
									onChangeApproach={(choiceId, scope, customText) =>
										dispatch({ type: "CHANGE_APPROACH", choiceId, scope, customText, eventId: `chg:${choiceId}` })
									}
									onResolveDecision={(taskId, decisionId, optionId) =>
										dispatch({ type: "RESOLVE_DECISION", taskId, decisionId, optionId, eventId: `dec:${taskId}:${decisionId}:${optionId}` })
									}
									onResolvePauseClarify={(clarifyId, choice) =>
										dispatch({ type: "RESOLVE_PAUSE_CLARIFY", clarifyId, choice, eventId: `clarify:${clarifyId}:${choice}` })
									}
									onRoutingFix={(correctionId, fix) =>
										dispatch({ type: "APPLY_ROUTING_CORRECTION", correctionId, fix, eventId: `fix:${correctionId}:${fix}` })
									}
									onScrollSave={(top) => {
										savedScrollRef.current = top;
									}}
								/>
							</div>
						)}

						{showSidePanel && panel && renderPanel(panel, false)}

						{primaryView === "work" && renderPanel(panel ?? { kind: "list" }, true)}

						{primaryView === "about" && (
							<AboutMeView
								about={state.about}
								improvement={state.improvement}
								deliverables={state.deliverables}
								showMenuBtn={isNarrowNav}
								onOpenDrawer={() => {
									captureTrigger();
									setDrawerOpen(true);
								}}
								onAddHabit={(title, detail) => dispatch({ type: "ADD_HABIT", title, detail })}
								onUpdateHabit={(id, title, detail) => dispatch({ type: "UPDATE_HABIT", id, title, detail })}
								onToggleHabit={(id) => dispatch({ type: "TOGGLE_HABIT", id })}
								onDeleteHabit={(id) => dispatch({ type: "DELETE_HABIT", id })}
								onSetAutonomyLevel={(id, level) => dispatch({ type: "SET_AUTONOMY_LEVEL", id, level })}
								onSetImprovementMode={(mode) => dispatch({ type: "SET_IMPROVEMENT_MODE", mode })}
								onRevertImprovement={() => dispatch({ type: "REVERT_IMPROVEMENT" })}
								onReapplyImprovement={() => dispatch({ type: "REAPPLY_IMPROVEMENT" })}
								onToggleDeliverableTemplate={(deliverableId) => dispatch({ type: "TOGGLE_DELIVERABLE_TEMPLATE", deliverableId })}
							/>
						)}

						{state.lastNotice && (
							<div className="oa-toast" role="status" data-testid="oa-toast">
								<span className="oa-toast-txt">{state.lastNotice.text}</span>
								{state.lastNotice.actionLabel && (
									<button
										type="button"
										className="oa-toast-action"
										onClick={() => (state.lastNotice?.actionKind === "open-work" ? openWorkFull() : openAbout())}
										data-testid="oa-toast-action"
									>
										<span>{state.lastNotice.actionLabel}</span>
										<ChevronRight size={13} aria-hidden="true" />
									</button>
								)}
								<button type="button" className="oa-toast-close" aria-label="关闭提示" onClick={() => dispatch({ type: "DISMISS_NOTICE" })}>
									<X size={13} aria-hidden="true" />
								</button>
							</div>
						)}
					</div>
				</div>
			)}

			{isNarrowNav && drawerOpen && !settingsOpen && (
				<div className="oa-drawer-layer" role="dialog" aria-modal="true" aria-label="导航菜单" data-testid="oa-drawer">
					<button
						type="button"
						className="oa-drawer-backdrop"
						aria-label="关闭导航遮罩"
						onClick={() => {
							setDrawerOpen(false);
							restoreFocus();
						}}
					/>
					<div className="oa-drawer-sheet">
						<SidebarNav
							primaryView={primaryView}
							activeTaskCount={activeTaskCount}
							pendingDecisionCount={pendingDecisionCount}
							hasFreshHabit={!!state.about.unreadHabitId}
							themeMode={themeMode}
							isDrawer
							onCloseDrawer={() => {
								setDrawerOpen(false);
								restoreFocus();
							}}
							onOpenChat={openChat}
							onOpenWork={() => openWorkFull()}
							onOpenAbout={openAbout}
							onOpenSettings={openSettings}
							onToggleTheme={() => setThemeUser(themeMode === "dark" ? "light" : "dark")}
							onResetDemo={handleResetDemo}
						/>
					</div>
				</div>
			)}

			{settingsOpen && (
				<SettingsView
					section={settingsSection}
					themeMode={themeMode}
					density={density}
					sendShortcut={sendShortcut}
					isNarrow={isNarrowSettings}
					onSelectSection={setSettingsSection}
					onThemeModeChange={setThemeUser}
					onDensityChange={setDensity}
					onSendShortcutChange={setSendShortcut}
					onClose={closeSettings}
				/>
			)}
		</div>
	);
}
