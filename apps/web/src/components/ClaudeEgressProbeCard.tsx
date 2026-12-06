/**
 * Claude Code 一键 IP 防泄露体检结果卡与出口 IP 历史记录区（内嵌卡片，不使用弹窗）：
 * - 展示体检结论、拦截原因/提示、出口 IP（支持隐藏打码）、支持地区、ASN/属性、防泄露通道、官网连通性与历史记录；
 * - 支持一键锁定/解除 IP 锁定、重新体检、隐藏 IP 与行内二次确认清空历史。
 */
import { AlertTriangle, CheckCircle2, ChevronDown, Eye, EyeOff, Globe, Loader2, Lock, Network, RefreshCw, ShieldAlert, ShieldCheck, Trash2, Unlock } from "lucide-react";
import { useId, useState } from "react";
import {
	formatEgressLocation,
	formatIpKindLabel,
	maskIpAddress,
	normalizeIpForCompare,
	type ClaudeEgressProbeResult,
	type ClaudeEgressPublicConfig,
} from "../claude-egress-api";
import { fmtFullTime } from "../clock";
import { Badge, Button, cx, fmtTime } from "./ui";

export interface ClaudeEgressProbeCardProps {
	config: ClaudeEgressPublicConfig;
	result: ClaudeEgressProbeResult | null;
	history: readonly ClaudeEgressProbeResult[];
	probing?: boolean;
	locking?: boolean;
	clearingHistory?: boolean;
	disabled?: boolean;
	hideIp?: boolean;
	onToggleHideIp?: (next: boolean) => void;
	onProbe?: () => void;
	onLockIp?: (result: ClaudeEgressProbeResult) => void;
	onUnlockIp?: () => void;
	onClearHistory?: () => void;
}

function maskTextIps(text: string, hideIp: boolean, ips: Array<string | null | undefined>): string {
	if (!hideIp) return text;
	let out = text;
	for (const ip of ips) {
		if (!ip) continue;
		out = out.replaceAll(ip, maskIpAddress(ip));
	}
	return out;
}

export function ClaudeEgressProbeCard({
	config,
	result,
	history,
	probing = false,
	locking = false,
	clearingHistory = false,
	disabled = false,
	hideIp: controlledHideIp,
	onToggleHideIp,
	onProbe,
	onLockIp,
	onUnlockIp,
	onClearHistory,
}: ClaudeEgressProbeCardProps) {
	const [localHideIp, setLocalHideIp] = useState(false);
	const [historyExpanded, setHistoryExpanded] = useState(false);
	const [confirmClear, setConfirmClear] = useState(false);
	const hideSwitchId = useId();

	const hideIp = controlledHideIp ?? localHideIp;
	const setHideIp = (next: boolean) => {
		if (onToggleHideIp) onToggleHideIp(next);
		else setLocalHideIp(next);
	};

	const busy = disabled || probing || locking || clearingHistory;
	const displayIp = (ip: string | null | undefined) => (hideIp ? maskIpAddress(ip) : (ip?.trim() || "未检测到"));
	const ipKind = result ? formatIpKindLabel(result.ipKind) : null;

	const effectiveMatchesLock: boolean | null = result
		? result.matchesLock !== null
			? result.matchesLock
			: config.lockExitIp && config.lockedIp && result.ip
				? normalizeIpForCompare(result.ip) === normalizeIpForCompare(config.lockedIp)
				: null
		: null;

	const isLockedToCurrentResult = Boolean(
		config.lockExitIp && config.lockedIp && result?.ip && normalizeIpForCompare(result.ip) === normalizeIpForCompare(config.lockedIp),
	);

	const visibleHistory = historyExpanded ? history : history.slice(0, 3);
	const hasMoreHistory = history.length > 3;

	return (
		<div className="space-y-3 rounded-xl border border-line bg-card p-3.5 text-xs" data-testid="claude-egress-probe-card">
			{/* 顶栏：结论徽章 + 隐藏 IP + 锁定/解锁 + 重新体检 */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="font-semibold text-fg">出口防泄露体检</span>
					{result ? (
						result.ok ? (
							<Badge tone="green">
								<CheckCircle2 size={12} /> 体检通过
							</Badge>
						) : (
							<Badge tone="red">
								<ShieldAlert size={12} /> 存在拦截风险
							</Badge>
						)
					) : (
						<Badge tone="zinc">尚未体检</Badge>
					)}
					{result && <span className="text-[11px] text-mut2">{fmtTime(result.at)}</span>}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					<label
						htmlFor={hideSwitchId}
						className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-hover/40 px-2.5 text-xs text-fg select-none hover:bg-hover"
						data-testid="claude-egress-hide-ip-label"
					>
						<input
							id={hideSwitchId}
							type="checkbox"
							role="switch"
							className="pa-switch"
							checked={hideIp}
							onChange={(e) => setHideIp(e.target.checked)}
							data-testid="claude-egress-hide-ip"
						/>
						{hideIp ? <EyeOff size={13} className="text-mut" /> : <Eye size={13} className="text-mut" />}
						<span>隐藏 IP</span>
					</label>

					{result?.ip && !isLockedToCurrentResult && onLockIp && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() => onLockIp(result)}
							data-testid="claude-egress-lock-ip"
						>
							{locking ? <Loader2 size={12} className="animate-spin" /> : <Lock size={12} />}
							{config.lockExitIp ? "锁定此新 IP" : "一键锁定此 IP"}
						</Button>
					)}

					{config.lockExitIp && onUnlockIp && (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={onUnlockIp}
							data-testid="claude-egress-unlock-ip"
						>
							<Unlock size={12} /> 解除 IP 锁定
						</Button>
					)}

					{onProbe && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={onProbe}
							data-testid="claude-egress-reprobe"
						>
							<RefreshCw size={12} className={probing ? "animate-spin" : undefined} />
							{probing ? "体检中…" : result ? "重新体检" : "开始体检"}
						</Button>
					)}
				</div>
			</div>

			{!result ? (
				<div className="rounded-lg border border-dashed border-line bg-hover/20 p-3 text-xs text-mut" data-testid="claude-egress-probe-empty">
					填好上方代理地址后，可点「一键体检」先测试草稿（无需先保存），核验出口 IP、支持地区、DNS 隧道与 Anthropic 官网连通性。
				</div>
			) : (
				<>
					{/* 拦截条 / 提示条 */}
					{result.blockReasons.length > 0 && (
						<div className="space-y-1 rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300" role="alert" data-testid="claude-egress-block-reasons">
							{result.blockReasons.map((reason, idx) => (
								<div key={idx} className="flex items-start gap-1.5">
									<ShieldAlert size={14} className="mt-0.5 shrink-0" />
									<span className="min-w-0 [overflow-wrap:anywhere]">{maskTextIps(reason, hideIp, [result.ip, config.lockedIp])}</span>
								</div>
							))}
						</div>
					)}

					{result.warnings.length > 0 && (
						<div className="space-y-1 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200" data-testid="claude-egress-warnings">
							{result.warnings.map((warn, idx) => (
								<div key={idx} className="flex items-start gap-1.5">
									<AlertTriangle size={14} className="mt-0.5 shrink-0" />
									<span className="min-w-0 [overflow-wrap:anywhere]">{maskTextIps(warn, hideIp, [result.ip, config.lockedIp])}</span>
								</div>
							))}
						</div>
					)}

					{/* 核心指标网格 */}
					<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" data-testid="claude-egress-metrics">
						{/* 1. 出口 IP 与协议 */}
						<div className="space-y-1.5 rounded-lg border border-line bg-hover/20 p-2.5">
							<div className="flex items-center gap-1.5 text-[11px] font-medium text-mut">
								<Network size={12} className="shrink-0" /> 出口 IP 与协议
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-mono text-[13px] font-semibold text-fg [overflow-wrap:anywhere]" data-testid="claude-egress-ip">
									{displayIp(result.ip)}
								</span>
								<Badge tone={result.ipVersion === "ipv4" ? "sky" : result.ipVersion === "ipv6" ? "amber" : "zinc"}>
									{result.ipVersion === "ipv4" ? "IPv4" : result.ipVersion === "ipv6" ? "IPv6" : "未知协议"}
								</Badge>
								{effectiveMatchesLock === true && <Badge tone="green">与锁定 IP 一致</Badge>}
								{effectiveMatchesLock === false && <Badge tone="red">IP 已漂移</Badge>}
								{effectiveMatchesLock === null && <Badge tone="zinc">未锁定</Badge>}
							</div>
							{config.lockExitIp && config.lockedIp && (
								<div className="text-[11px] text-mut2 [overflow-wrap:anywhere]">
									当前锁定：{displayIp(config.lockedIp)}
								</div>
							)}
						</div>

						{/* 2. 归属地区与支持状态 */}
						<div className="space-y-1.5 rounded-lg border border-line bg-hover/20 p-2.5">
							<div className="flex items-center gap-1.5 text-[11px] font-medium text-mut">
								<Globe size={12} className="shrink-0" /> 归属地区与支持状态
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-medium text-fg [overflow-wrap:anywhere]" data-testid="claude-egress-location">
									{formatEgressLocation(result)}
								</span>
								<Badge tone={result.supportedRegion ? "green" : "red"}>
									{result.supportedRegion ? "Claude 支持区" : "受限地区"}
								</Badge>
							</div>
							<div className="text-[11px] text-mut2 [overflow-wrap:anywhere]">
								时区：{result.timezone ?? "未知"}
							</div>
						</div>

						{/* 3. 运营商与属性 */}
						<div className="space-y-1.5 rounded-lg border border-line bg-hover/20 p-2.5">
							<div className="text-[11px] font-medium text-mut">运营商与属性</div>
							<div className="flex flex-wrap items-center gap-1.5">
								{result.asn && <span className="font-mono text-xs font-medium text-fg">AS{result.asn}</span>}
								<span className="text-fg [overflow-wrap:anywhere]">{result.org ?? "运营商未知"}</span>
							</div>
							{ipKind && (
								<div>
									<Badge tone={ipKind.tone}>{ipKind.label}</Badge>
								</div>
							)}
						</div>

						{/* 4. 防泄露通道 */}
						<div className="space-y-1.5 rounded-lg border border-line bg-hover/20 p-2.5">
							<div className="flex items-center gap-1.5 text-[11px] font-medium text-mut">
								<ShieldCheck size={12} className="shrink-0" /> 防泄露通道
							</div>
							<div className="flex flex-wrap gap-1.5">
								<Badge tone={result.remoteDns && config.protocol === "socks5" ? "green" : "amber"}>
									远程 DNS 解析：{result.remoteDns && config.protocol === "socks5" ? "SOCKS5 已保护" : "上游代理解析"}
								</Badge>
								<Badge tone={result.tcpOnly ? "green" : "amber"}>
									纯 TCP 隧道（无 UDP）：{result.tcpOnly ? "已启用" : "未核验"}
								</Badge>
								<Badge tone={config.forceIpv4 ? (result.ipv4Ok ? "green" : "red") : "zinc"}>
									强制 IPv4：{config.forceIpv4 ? (result.ipv4Ok ? "已生效" : "出口非 IPv4") : "未开启"}
								</Badge>
							</div>
						</div>

						{/* 5. 官网连通性 */}
						<div className="space-y-1.5 rounded-lg border border-line bg-hover/20 p-2.5 sm:col-span-2" data-testid="claude-egress-connectivity">
							<div className="text-[11px] font-medium text-mut">官网连通性</div>
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line/60 bg-card px-2.5 py-1.5">
									<span className="font-mono text-[11.5px] text-fg">api.anthropic.com</span>
									<div className="flex items-center gap-1.5 tabular-nums">
										<Badge tone={result.connectivity.api.reachable ? "green" : "red"}>
											{result.connectivity.api.reachable ? "可达" : "不可达"}
										</Badge>
										{result.connectivity.api.latencyMs !== null && (
											<span className="text-[11px] text-mut2">{result.connectivity.api.latencyMs} ms</span>
										)}
									</div>
								</div>
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line/60 bg-card px-2.5 py-1.5">
									<span className="font-mono text-[11.5px] text-fg">claude.ai</span>
									<div className="flex items-center gap-1.5 tabular-nums">
										<Badge tone={result.connectivity.web.reachable ? "green" : "red"}>
											{result.connectivity.web.reachable ? "可达" : "不可达"}
										</Badge>
										{result.connectivity.web.latencyMs !== null && (
											<span className="text-[11px] text-mut2">{result.connectivity.web.latencyMs} ms</span>
										)}
									</div>
								</div>
							</div>
						</div>
					</div>
				</>
			)}

			{/* 出口 IP 历史记录 */}
			<div className="space-y-2 border-t border-line pt-2.5" data-testid="claude-egress-history">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-1.5">
						<span className="font-medium text-fg">出口 IP 历史记录</span>
						<Badge tone="zinc">{history.length}</Badge>
					</div>

					{history.length > 0 && onClearHistory && (
						confirmClear ? (
							<div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="确认清空体检历史">
								<span className="text-[11px] text-mut">确认清空全部 {history.length} 条记录？</span>
								<Button
									type="button"
									size="sm"
									variant="danger"
									className="h-7 px-2 text-[11px]"
									disabled={busy}
									onClick={() => {
										setConfirmClear(false);
										onClearHistory();
									}}
									data-testid="claude-egress-clear-confirm"
								>
									确认清空
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									className="h-7 px-2 text-[11px]"
									disabled={busy}
									onClick={() => setConfirmClear(false)}
								>
									取消
								</Button>
							</div>
						) : (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-7 px-2 text-[11px] text-mut hover:text-fg"
								disabled={busy}
								onClick={() => setConfirmClear(true)}
								data-testid="claude-egress-clear-history"
							>
								<Trash2 size={12} /> 清空历史
							</Button>
						)
					)}
				</div>

				{history.length === 0 ? (
					<div className="text-[11.5px] text-mut2">暂无体检历史记录。</div>
				) : (
					<>
						<ul
							className={cx("space-y-1", historyExpanded && "scrollbar-thin max-h-52 overflow-y-auto pr-1")}
							aria-label="出口 IP 历史记录"
							data-testid="claude-egress-history-list"
						>
							{visibleHistory.map((item, idx) => (
								<li
									key={`${item.at}-${idx}`}
									className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-lg border border-line/70 bg-hover/20 px-2.5 py-1.5 text-[11.5px]"
								>
									<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
										<span className="text-mut2 tabular-nums" title={fmtFullTime(item.at)}>{fmtTime(item.at)}</span>
										<span className="font-mono font-medium text-fg [overflow-wrap:anywhere]">{displayIp(item.ip)}</span>
										<span className="text-mut [overflow-wrap:anywhere]">{formatEgressLocation(item)}</span>
										{item.asn && <span className="font-mono text-[11px] text-mut2">AS{item.asn}</span>}
									</div>
									<Badge tone={item.ok ? "green" : "red"}>{item.ok ? "通过" : "拦截"}</Badge>
								</li>
							))}
						</ul>
						{hasMoreHistory && (
							<button
								type="button"
								onClick={() => setHistoryExpanded((v) => !v)}
								className="inline-flex items-center gap-1 text-[11px] text-mut hover:text-fg"
								data-testid="claude-egress-history-toggle"
							>
								<ChevronDown size={12} className={cx("transition-transform", historyExpanded && "rotate-180")} />
								<span>{historyExpanded ? "收起历史记录" : `展开全部 ${history.length} 条记录`}</span>
							</button>
						)}
					</>
				)}
			</div>
		</div>
	);
}
