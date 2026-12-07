/**
 * Antigravity（反重力）专属固定代理与防泄露配置面板（挂在 CliAgentCard kind="antigravity" 中）：
 * - 基于 EgressChannelSection + IsolatedBrowserCard 接入统一固定代理池与反重力专属隔离浏览器；
 * - 开启专属代理时提示：反重力对话、模型列表、RT 刷新、后台查额度与账号核验均已锁死至所选代理，断连不退回本机。
 */
import { ShieldCheck } from "lucide-react";
import {
	clearAntigravityIsolatedBrowserProfile,
	closeAntigravityIsolatedBrowser,
	friendlyEgressError,
	openAntigravityIsolatedBrowser,
	saveAntigravityEgressBinding,
	type AntigravityBrowserTarget,
} from "../egress-api";
import { EgressChannelSection } from "./EgressChannelSection";
import { IsolatedBrowserCard, type IsolatedBrowserTargetItem } from "./IsolatedBrowserCard";

const AGY_BROWSER_TARGETS: ReadonlyArray<IsolatedBrowserTargetItem<AntigravityBrowserTarget>> = [
	{ target: "google-login", label: "Google 登录 / 授权", testId: "agy-egress-browser-open-google-login" },
	{ target: "google-account", label: "Google 账号", testId: "agy-egress-browser-open-google-account" },
	{ target: "google-billing", label: "账单与充值", testId: "agy-egress-browser-open-google-billing" },
	{ target: "google-one", label: "Google One 订阅", testId: "agy-egress-browser-open-google-one" },
];

const AGY_BROWSER_COPY = {
	title: "反重力专属隔离浏览器",
	helpText: "与日常浏览器完全隔离，打开前自动校验当前代理出口与锁定 IP；所有 Google 授权、账号管理与订阅账单流量均通过独立目录走反重力专属固定代理。",
	unconfiguredHint: "请先启用并保存上方反重力专属代理",
	dirtyHint: "代理配置有未保存改动，请先保存后再打开",
	activeManualText: "已通过反重力专属代理打开独立隔离窗口，Google 登录、账号与订阅操作均严格走专属固定代理（与日常浏览器隔离）。",
	activeLoginText: "已通过反重力专属代理启动独立隔离登录窗口，请在该窗口完成授权（与日常浏览器隔离）。",
	readyBodyText: "与日常浏览器完全隔离，打开前自动先做出口防泄露体检，支持 Google 授权、账号核验与账单充值。",
	manualOnlyHint: "当前系统暂不支持自动拦截命令行登录，但可手动打开下方专属隔离浏览器完成 Google 登录、账号核验与充值。",
	readyActionHint: "独立目录保存登录态；修改或关闭代理会自动关闭已开窗口",
	unavailableFallbackHint: "请安装受支持的 Chrome 或 Edge 后再打开反重力专属隔离浏览器。",
	unavailableBodyFallback: "当前环境无法启动反重力专属隔离浏览器，请确认已安装 Chrome 或 Edge。",
	clearConfirmText: "将关闭专属窗口并清空独立目录中的 Google Cookie 与登录状态（不影响日常浏览器），确认清空？",
};

export interface AgyEgressSectionProps {
	disabled?: boolean;
	onChanged?: () => void | Promise<unknown>;
}

export function AgyEgressSection({ disabled = false, onChanged }: AgyEgressSectionProps) {
	return (
		<EgressChannelSection<AntigravityBrowserTarget>
			channel="antigravity"
			testIdPrefix="agy-egress"
			sectionTitle="反重力专属固定代理与防泄露"
			sectionHelp="为反重力指定默认固定代理 IP，并支持在下方多账号列表里为单个账号单独绑 IP；开启后所有对话、模型列表、RT 刷新、查额度与账号核验全部强制走所选代理。"
			enableTitle="启用反重力专属固定代理"
			enableDesc="强制反重力全链路走固定代理；代理断连或 IP 漂移立即熔断，不回退直接连接"
			selectLabel="反重力默认固定代理 IP"
			syncTzTitle="同步进程时区与语言"
			syncTzDesc="仅对反重力进程与隔离浏览器生效，不改电脑系统设置"
			concurrencyLabel="最大并发数"
			emptyProxyError="启用反重力专属代理前请先选择一条默认固定代理 IP。"
			savedOnMsg="已保存反重力专属代理配置，后续全链路出网均已锁死到所选代理。"
			savedOffMsg="已保存配置（反重力专属固定代理当前为关闭状态）。"
			probeOkMsg="体检通过：出口防泄露与 Google 接口连通性正常。"
			probeWarnMsg="已完成体检：检测到异常或拦截风险，请查看下方详情。"
			disabled={disabled}
			onChanged={onChanged}
			saveBinding={saveAntigravityEgressBinding}
			browserOpen={(target) => openAntigravityIsolatedBrowser({ target })}
			browserClose={() => closeAntigravityIsolatedBrowser()}
			browserClearProfile={() => clearAntigravityIsolatedBrowserProfile()}
			formatBrowserError={friendlyEgressError}
			browserOpenMsg="已通过反重力专属代理打开独立隔离浏览器窗口。"
			browserCloseMsg="已关闭反重力专属隔离浏览器窗口。"
			browserClearMsg="已清空反重力隔离浏览器的本地登录态与缓存目录。"
			renderLockedNotice={(proxyReady) => proxyReady ? (
				<div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11.5px] text-emerald-800 dark:text-emerald-200" data-testid="agy-egress-locked-notice">
					<ShieldCheck size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
					<span>反重力对话、模型列表、RT 刷新、后台查额度与账号核验均已锁死至所选代理，断连不退回本机</span>
				</div>
			) : null}
			renderBrowserCard={(cardProps) => (
				<IsolatedBrowserCard<AntigravityBrowserTarget>
					sectionTestId="agy-egress-login-browser"
					testIdPrefix="agy-egress-browser"
					targets={AGY_BROWSER_TARGETS}
					copy={AGY_BROWSER_COPY}
					{...cardProps}
				/>
			)}
		/>
	);
}
