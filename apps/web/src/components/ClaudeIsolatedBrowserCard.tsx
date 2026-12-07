/**
 * Claude 专属隔离浏览器控制卡（薄包装复用 IsolatedBrowserCard，保留兼容别名 ClaudeLoginBrowserNotice 与所有旧 testid）。
 */
import type { ClaudeLoginBrowserStatus, ClaudeManagedBrowserTarget } from "../claude-egress-api";
import type { IsolatedBrowserStatus } from "../egress-api";
import { IsolatedBrowserCard, type IsolatedBrowserTargetItem } from "./IsolatedBrowserCard";

export interface ClaudeIsolatedBrowserCardProps {
	loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus;
	proxyEnabled?: boolean;
	isDirty?: boolean;
	disabled?: boolean;
	busy?: boolean;
	openingTarget?: ClaudeManagedBrowserTarget | null;
	closing?: boolean;
	clearingProfile?: boolean;
	error?: string;
	notice?: string;
	onOpenBrowser?: (target: ClaudeManagedBrowserTarget) => void | Promise<unknown>;
	onCloseBrowser?: () => void | Promise<unknown>;
	onClearProfile?: () => void | Promise<unknown>;
}

const CLAUDE_BROWSER_TARGETS: ReadonlyArray<IsolatedBrowserTargetItem<ClaudeManagedBrowserTarget>> = [
	{ target: "claude", label: "打开 Claude 官网", testId: "claude-egress-browser-open-claude" },
	{ target: "billing", label: "打开账单与充值", testId: "claude-egress-browser-open-billing" },
	{ target: "console", label: "打开 API 控制台账单", testId: "claude-egress-browser-open-console" },
];

const CLAUDE_BROWSER_COPY = {
	title: "Claude 专属隔离浏览器",
	helpText: "与电脑日常浏览器完全隔离，启动前会先校验代理出口与锁定 IP；所有浏览、登录和充值流量均通过独立隔离目录走当前专属固定代理。",
	unconfiguredHint: "请先启用并保存上方 Claude 专属代理",
	dirtyHint: "代理配置有未保存改动，请先保存后再打开",
	activeManualText: "已通过 Claude 专属代理打开独立隔离窗口，官网访问、充值与账单操作均严格走专属固定代理（与电脑日常浏览器隔离）。",
	activeLoginText: "已通过 Claude 专属代理启动独立隔离登录窗口，请在该窗口完成登录（与电脑日常浏览器隔离）。",
	readyBodyText: "首次登录 Claude 将自动拉起同代理独立隔离浏览器窗口；也可随时手动打开下方入口完成登录、访问官网或账单充值。",
	manualOnlyHint: "当前系统暂不支持自动拦截命令行登录，但可手动打开下方专属隔离浏览器访问官网、完成登录或充值。",
	readyActionHint: "独立目录保存登录态；修改或关闭代理会自动关闭已开窗口",
	unavailableFallbackHint: "启用专属代理后首次登录将被拦截而不会漏回电脑默认浏览器，请安装受支持的 Chrome 或 Edge 后重试。",
	unavailableBodyFallback: "当前环境无法启动 Claude 专属隔离浏览器，请确认已安装 Chrome 或 Edge。",
	clearConfirmText: "将关闭专属窗口并清空独立目录中的 Cookie 和登录状态（不影响你日常浏览器），确认清空？",
};

export function ClaudeIsolatedBrowserCard({ loginBrowser, ...rest }: ClaudeIsolatedBrowserCardProps) {
	return (
		<IsolatedBrowserCard<ClaudeManagedBrowserTarget>
			sectionTestId="claude-egress-login-browser"
			testIdPrefix="claude-egress-browser"
			status={loginBrowser}
			targets={CLAUDE_BROWSER_TARGETS}
			copy={CLAUDE_BROWSER_COPY}
			{...rest}
		/>
	);
}

/** 兼容旧引用别名：ClaudeEgressSection 与既有单测均可直接使用。 */
export function ClaudeLoginBrowserNotice({ loginBrowser }: { loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus }) {
	return <ClaudeIsolatedBrowserCard loginBrowser={loginBrowser} />;
}
