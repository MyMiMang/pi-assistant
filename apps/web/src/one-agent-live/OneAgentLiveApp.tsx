/**
 * 正式应用内「唯一终身主会话」真实主壳：
 * - 极简 216px 左栏（<900px 收为抽屉）：彻底无「+ 新对话」与「最近聊过」，仅「聊天」「正在做的事」+ 底部「关于我」「设置（直拉生产全屏设置）」「切回经典模式」+ 明暗主题同步切换
 * - 宽屏 ≥1080px 支持聊天与右侧 440px「正在做的事 / 现场」并排并可展开；Esc 逐层返回（不与全局弹窗/设置冲突）
 * - 仅导入纯视觉 CSS 与 PiMark，绝不导入任何离线演示引擎
 */
import { ArrowLeftRight, ChevronRight, ListChecks, MessageCircle, Moon, Settings, Sun, UserRound, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hasOpenModalLayer } from "../modal-stack";
import { PiMark } from "../one-agent/PiBrand";
import { setAppearance, useStore } from "../store";
import { LiveAboutView } from "./LiveAboutView";
import { LiveChatStage } from "./LiveChatStage";
import { LiveSceneView } from "./LiveSceneView";
import { LiveWorkPanel } from "./LiveWorkPanel";
import { useOneAgentLive } from "./live-store";
import { subscribeOneAgentEvents } from "./ws-bridge";

type PrimaryView = "chat" | "work" | "about";
type PanelRoute = null | { kind: "list"; focusDeliverableId?: string } | { kind: "scene"; workId: string; returnToList: boolean };

function resolveDark(theme: string): boolean {
	if (theme === "dark") return true;
	if (theme === "light") return false;
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export default function OneAgentLiveApp() {
	const theme = useStore((s) => s.theme);
	const conn = useStore((s) => s.conn);
	const settingsOpen = useStore((s) => !!s.settings);

	const tasks = useOneAgentLive((s) => s.tasks);
	const notice = useOneAgentLive((s) => s.notice);
	const aboutUnread = useOneAgentLive((s) => s.aboutUnread);
	const ready = useOneAgentLive((s) => s.ready);
	const loading = useOneAgentLive((s) => s.loading);
	const switchBusy = useOneAgentLive((s) => !!s.busyIds["switch-classic"]);

	const [primaryView, setPrimaryView] = useState<PrimaryView>("chat");
	const [panel, setPanel] = useState<PanelRoute>(null);
	const [panelExpanded, setPanelExpanded] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [vw, setVw] = useState<number>(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
	const [sysDark, setSysDark] = useState<boolean>(() => resolveDark("system"));

	const composerRef = useRef<HTMLTextAreaElement>(null);
	const scrollerRef = useRef<HTMLDivElement>(null);
	const savedScrollRef = useRef<number | null>(null);
	const prevConnRef = useRef(conn);

	const isNarrowNav = vw < 900;
	const isOverlayPanel = vw < 1080;
	const resolvedMode = (theme === "system" ? sysDark : theme === "dark") ? "dark" : "light";

	// 监听窗口宽度与系统主题变化
	useEffect(() => {
		const onResize = () => {
			setVw(window.innerWidth);
			if (window.innerWidth >= 900) setDrawerOpen(false);
		};
		window.addEventListener("resize", onResize);
		const mq = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
		const onMedia = (ev: MediaQueryListEvent) => setSysDark(ev.matches);
		mq?.addEventListener?.("change", onMedia);
		return () => {
			window.removeEventListener("resize", onResize);
			mq?.removeEventListener?.("change", onMedia);
		};
	}, []);

	// 首次加载快照并订阅 WS 实时事件
	useEffect(() => {
		void useOneAgentLive.getState().bootstrap();
		const unsub = subscribeOneAgentEvents((ev) => useOneAgentLive.getState().handleWsEvent(ev));
		return () => unsub();
	}, []);

	// WS 断线重连后自动按 afterSeq 追平
	useEffect(() => {
		const prev = prevConnRef.current;
		prevConnRef.current = conn;
		if (prev !== "open" && conn === "open" && useOneAgentLive.getState().ready) {
			void useOneAgentLive.getState().syncEventsAfter();
		}
	}, [conn]);

	// 切回聊天时恢复滚动位置
	useEffect(() => {
		if (primaryView !== "chat") return;
		const el = scrollerRef.current;
		if (el && typeof savedScrollRef.current === "number") el.scrollTop = savedScrollRef.current;
	}, [primaryView]);

	// Esc 逐层退回（不与生产全屏 Settings 或全局 Modal 冲突）
	useEffect(() => {
		if (settingsOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
			if (hasOpenModalLayer() || document.querySelector('.pa-modal, .pa-settings-page, [data-testid=image-viewer], [role="menu"]')) return;
			if (drawerOpen) {
				e.preventDefault();
				setDrawerOpen(false);
				return;
			}
			if (primaryView === "about") {
				e.preventDefault();
				setPrimaryView("chat");
				return;
			}
			if (primaryView === "work") {
				e.preventDefault();
				if (panel?.kind === "scene") setPanel({ kind: "list" });
				else {
					setPrimaryView("chat");
					setPanel(null);
				}
				return;
			}
			if (panel) {
				e.preventDefault();
				if (panel.kind === "scene" && panel.returnToList) setPanel({ kind: "list" });
				else {
					setPanel(null);
					setPanelExpanded(false);
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [settingsOpen, drawerOpen, primaryView, panel]);

	const pendingDecisionCount = useMemo(() => tasks.filter((t) => t.status === "blocked" && !!t.pendingDecision).length, [tasks]);
	const activeTaskCount = useMemo(() => tasks.filter((t) => t.status === "active" || t.status === "pending" || t.status === "blocked").length, [tasks]);

	const openChat = useCallback(() => {
		setPrimaryView("chat");
		setPanel(null);
		setPanelExpanded(false);
		useOneAgentLive.getState().dismissNotice();
	}, []);

	const openWorkFull = useCallback((focusDeliverableId?: string) => {
		setPrimaryView("work");
		setPanel({ kind: "list", focusDeliverableId });
		setPanelExpanded(false);
		useOneAgentLive.getState().dismissNotice();
	}, []);

	const openAbout = useCallback(() => {
		setPrimaryView("about");
		setPanel(null);
		setPanelExpanded(false);
		useOneAgentLive.getState().clearAboutUnread();
		useOneAgentLive.getState().dismissNotice();
	}, []);

	const openWorkFromChat = useCallback(
		(focusDeliverableId?: string) => {
			if (focusDeliverableId) {
				setPanel({ kind: "list", focusDeliverableId });
				return;
			}
			if (isOverlayPanel) setPanel({ kind: "list" });
			else {
				setPanel((prev) => (prev ? null : { kind: "list" }));
				setPanelExpanded(false);
			}
		},
		[isOverlayPanel],
	);

	const openSceneFromChat = useCallback((workId: string) => {
		setPanel({ kind: "scene", workId, returnToList: true });
	}, []);

	const handleReviseDeliverable = useCallback((deliverableId: string) => {
		useOneAgentLive.getState().setReviseDeliverable(deliverableId);
		setPrimaryView("chat");
		setPanel(null);
		setPanelExpanded(false);
		requestAnimationFrame(() => composerRef.current?.focus());
	}, []);

	const handleSupplementInChat = useCallback(
		(workId: string) => {
			useOneAgentLive.getState().setSupplementWork(workId);
			setPrimaryView("chat");
			if (isOverlayPanel) setPanel(null);
			setPanelExpanded(false);
			requestAnimationFrame(() => composerRef.current?.focus());
		},
		[isOverlayPanel],
	);

	const toggleTheme = () => {
		setAppearance({ theme: resolvedMode === "dark" ? "light" : "dark" });
	};

	const renderSidebar = (isDrawer: boolean) => {
		const pick = (fn: () => void) => {
			fn();
			if (isDrawer) setDrawerOpen(false);
		};
		const primaryNav = [
			{ key: "chat" as const, label: "聊天", icon: MessageCircle, testId: "oa-live-nav-chat", onClick: openChat, count: 0, warn: 0 },
			{ key: "work" as const, label: "正在做的事", icon: ListChecks, testId: "oa-live-nav-work", onClick: () => openWorkFull(), count: activeTaskCount, warn: pendingDecisionCount },
		];
		return (
			<nav className="oa-nav" aria-label="主导航" data-testid="oa-live-sidebar">
				<div className="oa-nav-head">
					<div className="oa-brand">
						<PiMark size={24} />
						<span className="oa-brand-name">Pi</span>
					</div>
					{isDrawer && (
						<button type="button" className="oa-icon-btn" aria-label="关闭导航" onClick={() => setDrawerOpen(false)} data-testid="oa-live-drawer-close">
							<X size={17} aria-hidden="true" />
						</button>
					)}
				</div>

				<div className="oa-nav-primary">
					{primaryNav.map((nav) => {
						const Icon = nav.icon;
						const active = primaryView === nav.key;
						return (
							<button
								key={nav.key}
								type="button"
								className={`oa-nav-item${active ? " is-active" : ""}`}
								aria-current={active ? "page" : undefined}
								onClick={() => pick(nav.onClick)}
								data-testid={nav.testId}
							>
								<Icon size={15} aria-hidden="true" />
								<span className="oa-trunc">{nav.label}</span>
								{(nav.count > 0 || nav.warn > 0) && (
									<span className="oa-nav-right">
										{nav.warn > 0 && <span className="oa-dot-warn" aria-label={`${nav.warn} 件事等你点头`} />}
										{nav.count > 0 && <span className="oa-nav-count">{nav.count}</span>}
									</span>
								)}
							</button>
						);
					})}
				</div>

				<div className="oa-nav-spacer" aria-hidden="true" />

				<div className="oa-nav-foot">
					<button
						type="button"
						className={`oa-nav-item oa-foot-item${primaryView === "about" ? " is-active" : ""}`}
						aria-current={primaryView === "about" ? "page" : undefined}
						onClick={() => pick(openAbout)}
						data-testid="oa-live-nav-about"
					>
						<UserRound size={15} aria-hidden="true" />
						<span className="oa-trunc">关于我</span>
						{aboutUnread && (
							<span className="oa-nav-right">
								<span className="oa-dot-accent" aria-label="有新变化" />
							</span>
						)}
					</button>

					<button
						type="button"
						className="oa-nav-item oa-foot-item"
						onClick={() => pick(() => useStore.getState().set({ settings: "models" }))}
						data-testid="oa-live-open-settings"
					>
						<Settings size={15} aria-hidden="true" />
						<span className="oa-trunc">设置</span>
					</button>

					<div className="oa-nav-util-row">
						<button
							type="button"
							className="oa-util-btn"
							aria-label={resolvedMode === "dark" ? "切换到浅色模式" : "切换到深色模式"}
							title={resolvedMode === "dark" ? "浅色模式" : "深色模式"}
							onClick={toggleTheme}
							data-testid="oa-live-theme-toggle"
						>
							{resolvedMode === "dark" ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
						</button>
						<button
							type="button"
							className="oa-util-btn oa-util-reset"
							disabled={switchBusy}
							onClick={() => pick(() => void useOneAgentLive.getState().switchToClassicMode())}
							data-testid="oa-live-switch-classic"
						>
							<ArrowLeftRight size={13} aria-hidden="true" />
							<span>切回经典模式</span>
						</button>
					</div>
				</div>
			</nav>
		);
	};

	const renderPanel = (route: NonNullable<PanelRoute>, isFullPage: boolean) => {
		if (route.kind === "scene") {
			return (
				<LiveSceneView
					workId={route.workId}
					isFullPage={isFullPage}
					isOverlay={!isFullPage && isOverlayPanel}
					isExpanded={panelExpanded}
					onBack={() => setPanel({ kind: "list" })}
					onToggleExpand={isFullPage ? undefined : () => setPanelExpanded((v) => !v)}
					onClose={
						isFullPage
							? undefined
							: () => {
									setPanel(null);
									setPanelExpanded(false);
								}
					}
					onSupplementInChat={handleSupplementInChat}
				/>
			);
		}
		return (
			<LiveWorkPanel
				focusDeliverableId={route.focusDeliverableId}
				isFullPage={isFullPage}
				isOverlay={!isFullPage && isOverlayPanel}
				isExpanded={panelExpanded}
				showMenuBtn={isNarrowNav}
				onOpenDrawer={() => setDrawerOpen(true)}
				onToggleExpand={isFullPage ? undefined : () => setPanelExpanded((v) => !v)}
				onClose={
					isFullPage
						? undefined
						: () => {
								setPanel(null);
								setPanelExpanded(false);
							}
				}
				onOpenScene={(workId) => setPanel({ kind: "scene", workId, returnToList: true })}
				onReviseDeliverable={handleReviseDeliverable}
			/>
		);
	};

	const hideChatForExpanded = primaryView === "chat" && !!panel && panelExpanded && !isOverlayPanel;

	return (
		<div className="oa-shell" data-mode={resolvedMode} data-testid="oa-live-shell">
			<div className="oa-workspace">
				{!isNarrowNav && <aside className="oa-sidebar-fixed">{renderSidebar(false)}</aside>}

				<div className="oa-stage-area">
					{loading && !ready ? (
						<div className="flex h-full w-full items-center justify-center text-sm" style={{ color: "var(--mut)" }}>
							正在连接唯一主会话…
						</div>
					) : primaryView === "about" ? (
						<LiveAboutView showMenuBtn={isNarrowNav} onOpenDrawer={() => setDrawerOpen(true)} />
					) : primaryView === "work" ? (
						renderPanel(panel ?? { kind: "list" }, true)
					) : (
						<>
							{!hideChatForExpanded && (
								<div className="oa-stage-wrap">
									<LiveChatStage
										showMenuBtn={isNarrowNav}
										composerRef={composerRef}
										scrollerRef={scrollerRef}
										onOpenDrawer={() => setDrawerOpen(true)}
										onOpenWork={openWorkFromChat}
										onOpenScene={openSceneFromChat}
										onScrollPosChange={(top) => {
											savedScrollRef.current = top;
										}}
									/>
								</div>
							)}
							{panel && renderPanel(panel, false)}
						</>
					)}

					{notice && (
						<div className="oa-toast" role="status" aria-live="polite" data-testid="oa-live-toast">
							<span className="oa-toast-txt">{notice.text}</span>
							{notice.actionLabel && notice.actionKind && (
								<button
									type="button"
									className="oa-toast-action"
									onClick={() => {
										const act = notice.actionKind;
										const tid = notice.targetId;
										useOneAgentLive.getState().dismissNotice();
										if (act === "open_about") openAbout();
										else if (act === "open_work") openWorkFull(tid);
										else if (act === "open_scene" && tid) openSceneFromChat(tid);
									}}
								>
									<span>{notice.actionLabel}</span>
									<ChevronRight size={13} aria-hidden="true" />
								</button>
							)}
							<button
								type="button"
								className="oa-toast-close"
								aria-label="关闭提示"
								onClick={() => useOneAgentLive.getState().dismissNotice()}
							>
								<X size={13} aria-hidden="true" />
							</button>
						</div>
					)}
				</div>
			</div>

			{isNarrowNav && drawerOpen && (
				<div className="oa-drawer-layer" role="dialog" aria-modal="true" aria-label="导航菜单" data-testid="oa-live-drawer">
					<div className="oa-drawer-backdrop" onClick={() => setDrawerOpen(false)} />
					<div className="oa-drawer-sheet">{renderSidebar(true)}</div>
				</div>
			)}
		</div>
	);
}
