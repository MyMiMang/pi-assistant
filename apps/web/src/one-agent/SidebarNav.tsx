/**
 * v4 终稿极简左栏（216px，窄屏收为抽屉）：
 * - 彻底去掉「+ 新对话」与「最近聊过」多对话列表，回归唯一终身主会话
 * - 顶部：Pi 标志 + Pi
 * - 主导航仅 2 项：聊天、正在做的事
 * - 底部固定：关于我、设置、浅/深色切换、重新开始
 */
import { ListChecks, MessageCircle, Moon, RotateCcw, Settings, Sun, UserRound, X } from "lucide-react";
import { PiMark } from "./PiBrand";
import type { PrimaryView, ThemeMode } from "./types";

interface SidebarNavProps {
	primaryView: PrimaryView;
	activeTaskCount: number;
	pendingDecisionCount: number;
	hasFreshHabit: boolean;
	themeMode: ThemeMode;
	isDrawer?: boolean;
	onCloseDrawer?: () => void;
	onOpenChat: () => void;
	onOpenWork: () => void;
	onOpenAbout: () => void;
	onOpenSettings: () => void;
	onToggleTheme: () => void;
	onResetDemo: () => void;
}

export function SidebarNav({
	primaryView,
	activeTaskCount,
	pendingDecisionCount,
	hasFreshHabit,
	themeMode,
	isDrawer,
	onCloseDrawer,
	onOpenChat,
	onOpenWork,
	onOpenAbout,
	onOpenSettings,
	onToggleTheme,
	onResetDemo,
}: SidebarNavProps) {
	const pick = (fn: () => void) => {
		fn();
		onCloseDrawer?.();
	};

	return (
		<nav className="oa-nav" aria-label="主导航">
			<div className="oa-nav-head">
				<div className="oa-brand">
					<PiMark size={24} />
					<span className="oa-brand-name">Pi</span>
				</div>
				{isDrawer && onCloseDrawer && (
					<button type="button" className="oa-icon-btn" aria-label="关闭导航" onClick={onCloseDrawer} data-testid="oa-drawer-close">
						<X size={17} aria-hidden="true" />
					</button>
				)}
			</div>

			<div className="oa-nav-primary">
				<button
					type="button"
					className={`oa-nav-item${primaryView === "chat" ? " is-active" : ""}`}
					aria-current={primaryView === "chat" ? "page" : undefined}
					onClick={() => pick(onOpenChat)}
					data-testid="oa-nav-chat"
				>
					<MessageCircle size={15} aria-hidden="true" />
					<span className="oa-trunc">聊天</span>
				</button>

				<button
					type="button"
					className={`oa-nav-item${primaryView === "work" ? " is-active" : ""}`}
					aria-current={primaryView === "work" ? "page" : undefined}
					onClick={() => pick(onOpenWork)}
					data-testid="oa-nav-work"
				>
					<ListChecks size={15} aria-hidden="true" />
					<span className="oa-trunc">正在做的事</span>
					{(activeTaskCount > 0 || pendingDecisionCount > 0) && (
						<span className="oa-nav-right">
							{pendingDecisionCount > 0 && <span className="oa-dot-warn" aria-label={`${pendingDecisionCount} 件事等你点头`} />}
							{activeTaskCount > 0 && <span className="oa-nav-count">{activeTaskCount}</span>}
						</span>
					)}
				</button>
			</div>

			<div className="oa-nav-spacer" aria-hidden="true" />

			<div className="oa-nav-foot">
				<button
					type="button"
					className={`oa-nav-item oa-foot-item${primaryView === "about" ? " is-active" : ""}`}
					aria-current={primaryView === "about" ? "page" : undefined}
					onClick={() => pick(onOpenAbout)}
					data-testid="oa-nav-about"
				>
					<UserRound size={15} aria-hidden="true" />
					<span className="oa-trunc">关于我</span>
					{hasFreshHabit && (
						<span className="oa-nav-right">
							<span className="oa-dot-accent" aria-label="刚记下新习惯" data-testid="oa-about-dot" />
						</span>
					)}
				</button>

				<button type="button" className="oa-nav-item oa-foot-item" onClick={() => pick(onOpenSettings)} data-testid="oa-open-settings">
					<Settings size={15} aria-hidden="true" />
					<span className="oa-trunc">设置</span>
				</button>

				<div className="oa-nav-util-row">
					<button
						type="button"
						className="oa-util-btn"
						aria-label={themeMode === "dark" ? "切换到浅色模式" : "切换到深色模式"}
						title={themeMode === "dark" ? "浅色模式" : "深色模式"}
						onClick={onToggleTheme}
						data-testid="oa-quick-theme"
					>
						{themeMode === "dark" ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
					</button>
					<button type="button" className="oa-util-btn oa-util-reset" onClick={() => pick(onResetDemo)} data-testid="oa-reset-demo">
						<RotateCcw size={13} aria-hidden="true" />
						<span>重新开始</span>
					</button>
				</div>
			</div>
		</nav>
	);
}
