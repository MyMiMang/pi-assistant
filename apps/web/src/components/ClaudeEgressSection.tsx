/**
 * Claude Code 专属固定代理与防泄露配置面板（挂在 CliAgentCard kind="claude-code" 中）：
 * - 基于 EgressChannelSection 对接统一固定代理池；
 * - 保留 ClaudeIsolatedBrowserCard 与兼容别名 ClaudeLoginBrowserNotice。
 */
import {
	clearClaudeIsolatedBrowserProfile,
	closeClaudeIsolatedBrowser,
	friendlyClaudeEgressError,
	openClaudeIsolatedBrowser,
	type ClaudeManagedBrowserTarget,
} from "../claude-egress-api";
import { saveClaudeEgressBinding } from "../egress-api";
import { ClaudeIsolatedBrowserCard, ClaudeLoginBrowserNotice } from "./ClaudeIsolatedBrowserCard";
import { EgressChannelSection } from "./EgressChannelSection";

export { ClaudeIsolatedBrowserCard, ClaudeLoginBrowserNotice };

export interface ClaudeEgressSectionProps {
	disabled?: boolean;
	onChanged?: () => void | Promise<unknown>;
}

export function ClaudeEgressSection({ disabled = false, onChanged }: ClaudeEgressSectionProps) {
	return (
		<EgressChannelSection<ClaudeManagedBrowserTarget>
			channel="claude"
			testIdPrefix="claude-egress"
			sectionTitle="专属固定代理与防泄露"
			sectionHelp="为 Pi 内的 Claude Code 从固定代理池选用专属出口代理，强制覆盖系统代理环境。支持远程 DNS 解析、纯 TCP 无 UDP 泄露、一键体检及出口 IP 锁定熔断。"
			enableTitle="启用 Claude 专属固定代理"
			enableDesc="覆盖系统代理；代理断线、地区受限或 IP 漂移时立刻熔断，绝不回退直接连接"
			selectLabel="从固定代理池选择 IP"
			syncTzTitle="同步 Claude 进程时区与语言"
			syncTzDesc="仅对 Claude 子进程生效，不改电脑系统设置"
			concurrencyLabel="最大并发对话数"
			emptyProxyError="启用专属代理前请先从固定代理池选择一条 IP。"
			savedOnMsg="已保存 Claude 专属代理配置，后续启动将严格走所选出口。"
			savedOffMsg="已保存配置（Claude 专属固定代理当前为关闭状态）。"
			probeOkMsg="体检通过：出口防泄露与 Claude 连通性正常。"
			probeWarnMsg="已完成体检：检测到异常或拦截风险，请查看下方详情。"
			disabled={disabled}
			onChanged={onChanged}
			saveBinding={saveClaudeEgressBinding}
			browserOpen={openClaudeIsolatedBrowser}
			browserClose={closeClaudeIsolatedBrowser}
			browserClearProfile={clearClaudeIsolatedBrowserProfile}
			formatBrowserError={friendlyClaudeEgressError}
			browserOpenMsg="已通过 Claude 专属代理打开独立隔离浏览器窗口。"
			browserCloseMsg="已关闭 Claude 专属隔离浏览器窗口。"
			browserClearMsg="已清空 Claude 隔离浏览器的本地登录态与缓存目录。"
			renderBrowserCard={({ status, ...rest }) => (
				<ClaudeIsolatedBrowserCard loginBrowser={status} {...rest} />
			)}
		/>
	);
}
