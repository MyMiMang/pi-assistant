/**
 * 统一固定代理节点体检摘要卡（固定代理页、Claude 代理区、反重力代理区共用）：
 * - 展示体检结论、延迟、出口 IP（支持隐去打码）、地区/时区/运营商、锁定 IP 一致性；
 * - 展示 Claude（API / Web）与 Google（API / 授权）可达状态徽标，以及阻断原因告警。
 */
import { AlertTriangle, CheckCircle2, Eye, EyeOff, Globe, Loader2, Lock, Network, RefreshCw, ShieldAlert, Unlock } from "lucide-react";
import { useId, useState } from "react";
import {
	formatIpVersionLabel,
	formatPoolProbeLocation,
	maskIpAddress,
	normalizeIpForCompare,
	type PoolProbeResult,
} from "../egress-api";
import { fmtFullTime } from "../clock";
import { Badge, Button, cx, fmtTime } from "./ui";

export interface EgressPoolProbeSummaryProps {
	scope?: "pool" | "claude" | "antigravity";
	result: PoolProbeResult | null | undefined;
	lockedIp?: string | null;
	lockEnabled?: boolean;
	probing?: boolean;
	locking?: boolean;
	disabled?: boolean;
	compact?: boolean;
	hideIp?: boolean;
	testId?: string;
	onToggleHideIp?: (next: boolean) => void;
	onProbe?: () => void;
	onLockIp?: (result: PoolProbeResult) => void;
	onUnlockIp?: () => void;
}

function maskKnownIps(text: string, hideIp: boolean, ips: Array<string | null | undefined>): string {
	if (!hideIp) return text;
	let out = text;
	for (const ip of ips) {
		if (ip) out = out.replaceAll(ip, maskIpAddress(ip));
	}
	return out;
}

export function EgressPoolProbeSummary({
	scope = "pool",
	result,
	lockedIp = null,
	lockEnabled = false,
	probing = false,
	locking = false,
	disabled = false,
	compact = false,
	hideIp: controlledHideIp,
	testId = "egress-probe-summary",
	onToggleHideIp,
	onProbe,
	onLockIp,
	onUnlockIp,
}: EgressPoolProbeSummaryProps) {
	const [localHideIp, setLocalHideIp] = useState(false);
	const hideSwitchId = useId();
	const hideIp = controlledHideIp ?? localHideIp;
	const setHideIp = (next: boolean) => {
		if (onToggleHideIp) onToggleHideIp(next);
		else setLocalHideIp(next);
	};

	const busy = disabled || probing || locking;
	const displayIp = (ip: string | null | undefined) => (hideIp ? maskIpAddress(ip) : (ip?.trim() || "未检测到"));
	const passed = result ? (scope === "claude" ? result.claudeOk : scope === "antigravity" ? result.antigravityOk : result.ok) : false;
	const ipVersionLabel = result ? formatIpVersionLabel(result.ipVersion) : null;
	const passLabel = scope === "claude" ? "Claude 体检通过" : scope === "antigravity" ? "反重力体检通过" : "体检通过";

	const effectiveMatchesLock: boolean | null = result
		? result.lockedMatch !== null
			? result.lockedMatch
			: lockEnabled && lockedIp && result.exitIp
				? normalizeIpForCompare(result.exitIp) === normalizeIpForCompare(lockedIp)
				: null
		: null;

	const isLockedToCurrent = Boolean(
		lockedIp && result?.exitIp && normalizeIpForCompare(result.exitIp) === normalizeIpForCompare(lockedIp),
	);

	return (
		<div className={cx("space-y-2.5 rounded-xl border border-line bg-card text-xs", compact ? "p-3" : "p-3.5")} data-testid={testId}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="font-semibold text-fg">出口防泄露体检</span>
					{result ? (
						<Badge tone={passed ? "green" : "red"}>
							{passed ? <CheckCircle2 size={12} aria-hidden="true" /> : <ShieldAlert size={12} aria-hidden="true" />}
							{passed ? passLabel : "存在拦截风险"}
						</Badge>
					) : (
						<Badge tone="zinc">尚未体检</Badge>
					)}
					{result?.latencyMs != null && <Badge tone="zinc">{result.latencyMs} ms</Badge>}
					{result && (
						<span className="text-[11px] text-mut2" title={fmtFullTime(result.at)}>
							{fmtTime(result.at)}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{onToggleHideIp && (
						<label
							htmlFor={hideSwitchId}
							className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-line px-2 text-[11px] text-mut hover:text-fg"
						>
							{hideIp ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
							<span>隐去 IP</span>
							<input
								id={hideSwitchId}
								type="checkbox"
								role="switch"
								className="pa-switch scale-90"
								checked={hideIp}
								onChange={(e) => setHideIp(e.target.checked)}
							/>
						</label>
					)}
					{result?.exitIp && onLockIp && !isLockedToCurrent && (
						<Button type="button" size="sm" variant="outline" className="h-7 px-2 text-[11px]" disabled={busy} onClick={() => onLockIp(result)}>
							{locking ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Lock size={12} aria-hidden="true" />}
							{lockedIp ? "锁定此新 IP" : "锁定当前 IP"}
						</Button>
					)}
					{lockedIp && onUnlockIp && (
						<Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={onUnlockIp}>
							<Unlock size={12} aria-hidden="true" /> 解除锁定
						</Button>
					)}
					{onProbe && (
						<Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-[11px]" disabled={busy} onClick={onProbe}>
							{probing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />}
							{probing ? "体检中…" : result ? "重新体检" : "一键体检"}
						</Button>
					)}
				</div>
			</div>

			{!result ? (
				<div className="rounded-lg border border-dashed border-line px-3 py-2.5 text-[11.5px] text-mut">
					点「一键体检」测试代理出口 IP、地区、时区及目标接口连通性。
				</div>
			) : (
				<>
					{result.blockReasons.length > 0 && (
						<div role="alert" className="space-y-1 rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 text-red-700 dark:text-red-300">
							<div className="flex items-center gap-1.5 font-semibold">
								<AlertTriangle size={13} aria-hidden="true" />
								<span>阻断原因（启动或请求时将自动拦截）</span>
							</div>
							<ul className="list-disc space-y-0.5 pl-4 text-[11.5px]">
								{result.blockReasons.map((reason, idx) => (
									<li key={idx} className="[overflow-wrap:anywhere]">
										{maskKnownIps(reason, hideIp, [result.exitIp, lockedIp])}
									</li>
								))}
							</ul>
						</div>
					)}

					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<div className="rounded-lg border border-line/80 bg-hover/30 p-2.5">
							<div className="mb-1 flex items-center gap-1.5 text-[11px] text-mut">
								<Network size={12} aria-hidden="true" /> 出口 IP 与锁定状态
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-mono text-sm font-semibold text-fg [overflow-wrap:anywhere]">{displayIp(result.exitIp)}</span>
								{ipVersionLabel && <Badge tone="zinc">{ipVersionLabel}</Badge>}
								{effectiveMatchesLock === true && <Badge tone="green">与锁定 IP 一致</Badge>}
								{effectiveMatchesLock === false && <Badge tone="red">IP 已漂移</Badge>}
							</div>
							{lockedIp && (
								<div className="mt-1 text-[11px] text-mut2 [overflow-wrap:anywhere]">
									已锁定：{displayIp(lockedIp)}
								</div>
							)}
						</div>

						<div className="rounded-lg border border-line/80 bg-hover/30 p-2.5">
							<div className="mb-1 flex items-center gap-1.5 text-[11px] text-mut">
								<Globe size={12} aria-hidden="true" /> 归属地与运营商
							</div>
							<div className="font-medium text-fg [overflow-wrap:anywhere]">{formatPoolProbeLocation(result)}</div>
							<div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-mut2 [overflow-wrap:anywhere]">
								{result.timezone && <span>时区：{result.timezone}</span>}
								{result.isp && <span>{result.isp}</span>}
							</div>
						</div>
					</div>

					<div className="flex flex-wrap items-center gap-1.5 text-[11px]">
						{(scope === "pool" || scope === "claude") && (
							<>
								<Badge tone={result.claudeApiReachable ? "green" : "red"}>
									Claude API {result.claudeApiReachable ? "可达" : "不可达"}
								</Badge>
								<Badge tone={result.claudeWebReachable ? "green" : "amber"}>
									Claude Web {result.claudeWebReachable ? "可达" : "受阻"}
								</Badge>
							</>
						)}
						{(scope === "pool" || scope === "antigravity") && (
							<>
								<Badge tone={result.googleApiReachable ? "green" : "red"}>
									Google API {result.googleApiReachable ? "可达" : "不可达"}
								</Badge>
								<Badge tone={result.googleAuthReachable ? "green" : "red"}>
									Google 授权 {result.googleAuthReachable ? "可达" : "不可达"}
								</Badge>
							</>
						)}
					</div>
				</>
			)}
		</div>
	);
}
