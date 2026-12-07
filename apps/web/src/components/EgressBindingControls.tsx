/**
 * 渠道专属固定代理绑定公共表单控件（ClaudeEgressSection 与 AgyEgressSection 共用）：
 * - 代理池为空时展示友好空态提示与一键前往「固定代理」设置页；
 * - 提供开启开关、固定代理池下拉选择、「管理固定代理」跳转按钮、4 项防泄露熔断参数及保存/体检操作。
 */
import { ArrowRight, CheckCircle2, Loader2, Sparkles, Unlock } from "lucide-react";
import { useId, type FormEvent } from "react";
import {
	formatLockedLocationSummary,
	formatProxyEndpoint,
	formatProxyOptionLabel,
	maskIpAddress,
	type ChannelEgressBinding,
	type EgressConcurrency,
	type PoolProbeResult,
	type PublicProxyNode,
} from "../egress-api";
import { Badge, Button, Select, cx } from "./ui";

const CONCURRENCY_OPTIONS = [
	{ value: "unlimited", label: "不限并发" },
	{ value: "1", label: "1 路并发" },
	{ value: "2", label: "2 路并发" },
	{ value: "3", label: "3 路并发" },
	{ value: "4", label: "4 路并发" },
];

export interface EgressBindingControlsProps {
	testIdPrefix: "claude-egress" | "agy-egress";
	enableTitle: string;
	enableDesc: string;
	selectLabel: string;
	syncTzTitle: string;
	syncTzDesc: string;
	concurrencyLabel: string;
	proxies: PublicProxyNode[];
	draft: ChannelEgressBinding;
	selectedProxy: PublicProxyNode | null;
	latestProbe: PoolProbeResult | null;
	busy: boolean;
	probing: boolean;
	saving: boolean;
	hideIp: boolean;
	actionErr: string;
	notice: string;
	onPatchDraft: (patch: Partial<ChannelEgressBinding>) => void;
	onManagePool: () => void;
	onProbe: () => void;
	onSave: (e: FormEvent) => void;
	onUnlockNode?: () => void;
	onLockNodeQuick?: () => void;
}

export function EgressBindingControls({
	testIdPrefix,
	enableTitle,
	enableDesc,
	selectLabel,
	syncTzTitle,
	syncTzDesc,
	concurrencyLabel,
	proxies,
	draft,
	selectedProxy,
	latestProbe,
	busy,
	probing,
	saving,
	hideIp,
	actionErr,
	notice,
	onPatchDraft,
	onManagePool,
	onProbe,
	onSave,
	onUnlockNode,
	onLockNodeQuick,
}: EgressBindingControlsProps) {
	const enabledId = useId();
	const regionId = useId();
	const tzId = useId();
	const lockId = useId();

	const hasProxies = proxies.length > 0;
	const selectOptions = proxies.map((p) => ({
		value: p.id,
		label: formatProxyOptionLabel(p, hideIp),
	}));
	const lockedDisplay = selectedProxy?.lockedIp ? (hideIp ? maskIpAddress(selectedProxy.lockedIp) : selectedProxy.lockedIp) : null;
	const lockedMeta = selectedProxy ? formatLockedLocationSummary(selectedProxy) : "";
	const canToggleLock = Boolean(draft.lockExitIp || selectedProxy?.lockedIp || latestProbe?.exitIp);

	if (!hasProxies) {
		return (
			<div className="space-y-3 rounded-xl border border-dashed border-line bg-hover/20 p-3.5" data-testid={`${testIdPrefix}-empty-pool`}>
				<div className="space-y-1">
					<div className="font-semibold text-fg">固定代理池还没有可用代理</div>
					<p className="text-[11.5px] leading-relaxed text-mut">
						先在设置 › 固定代理中添加一条独享固定代理 IP（配一次后可供 Claude 与反重力共用），再回来下拉选用。
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Button type="button" size="sm" variant="primary" onClick={onManagePool} data-testid={`${testIdPrefix}-goto-pool`}>
						前往「固定代理」添加 <ArrowRight size={13} aria-hidden="true" />
					</Button>
				</div>
			</div>
		);
	}

	return (
		<form className="space-y-3 rounded-xl border border-line bg-hover/20 p-3" onSubmit={onSave}>
			<label htmlFor={enabledId} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-card p-2.5">
				<input
					id={enabledId}
					type="checkbox"
					role="switch"
					className="pa-switch mt-0.5 shrink-0"
					checked={draft.enabled}
					disabled={busy}
					data-testid={`${testIdPrefix}-enabled`}
					onChange={(e) => {
						const next = e.target.checked;
						onPatchDraft({
							enabled: next,
							...(next && !draft.proxyId && proxies[0] ? { proxyId: proxies[0].id } : {}),
						});
					}}
				/>
				<span className="min-w-0 flex-1 space-y-0.5">
					<span className="block text-xs font-semibold text-fg">{enableTitle}</span>
					<span className="block text-[11.5px] text-mut">{enableDesc}</span>
				</span>
			</label>

			<div className="space-y-1.5 rounded-lg border border-line bg-card p-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-[11.5px] font-medium text-fg">{selectLabel}</span>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						className="h-7 px-2 text-[11px] text-accent"
						onClick={onManagePool}
						data-testid={`${testIdPrefix}-manage-pool`}
					>
						管理固定代理 <ArrowRight size={12} aria-hidden="true" />
					</Button>
				</div>
				<Select
					value={draft.proxyId ?? ""}
					placeholder="请选择一条固定代理 IP"
					ariaLabel={selectLabel}
					testId={`${testIdPrefix}-proxy-select`}
					disabled={busy}
					className="w-full"
					menuMinWidth={260}
					options={selectOptions}
					onChange={(v) => onPatchDraft({ proxyId: v || null })}
				/>
				{selectedProxy && (
					<div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-mut">
						<span className="font-mono [overflow-wrap:anywhere]">{formatProxyEndpoint(selectedProxy, hideIp)}</span>
						{selectedProxy.forceIpv4 && <Badge tone="zinc">仅 IPv4</Badge>}
						{lockedDisplay ? <Badge tone="green">锁定 {lockedDisplay}</Badge> : <Badge tone="zinc">未锁出口 IP</Badge>}
					</div>
				)}
			</div>

			<div className="space-y-2 rounded-lg border border-line bg-card p-2.5">
				<div className="text-[11.5px] font-semibold text-fg">防泄露与熔断策略</div>
				<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
					<label htmlFor={regionId} className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/70 p-2">
						<input
							id={regionId}
							type="checkbox"
							role="switch"
							className="pa-switch mt-0.5 shrink-0"
							checked={draft.blockUnsupportedRegion}
							disabled={busy}
							onChange={(e) => onPatchDraft({ blockUnsupportedRegion: e.target.checked })}
							data-testid={`${testIdPrefix}-block-region`}
						/>
						<span className="min-w-0">
							<span className="block font-medium text-fg">拦截不支持地区</span>
							<span className="block text-[11px] text-mut">出口落入受限地区时拒绝启动</span>
						</span>
					</label>

					<label htmlFor={tzId} className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/70 p-2">
						<input
							id={tzId}
							type="checkbox"
							role="switch"
							className="pa-switch mt-0.5 shrink-0"
							checked={draft.syncTimezoneLang}
							disabled={busy}
							onChange={(e) => onPatchDraft({ syncTimezoneLang: e.target.checked })}
							data-testid={`${testIdPrefix}-sync-tz`}
						/>
						<span className="min-w-0">
							<span className="block font-medium text-fg">{syncTzTitle}</span>
							<span className="block text-[11px] text-mut">{syncTzDesc}</span>
						</span>
					</label>

					<div className="flex flex-col justify-between gap-1 rounded-lg border border-line/70 p-2">
						<span className="block font-medium text-fg">{concurrencyLabel}</span>
						<Select
							value={draft.maxConcurrency === null ? "unlimited" : String(draft.maxConcurrency)}
							ariaLabel={concurrencyLabel}
							testId={`${testIdPrefix}-concurrency`}
							disabled={busy}
							className="!h-7 w-full !text-xs"
							options={CONCURRENCY_OPTIONS}
							onChange={(v) => onPatchDraft({ maxConcurrency: (v === "unlimited" ? null : Number(v)) as EgressConcurrency })}
						/>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 p-2">
						<label htmlFor={lockId} className={cx("flex min-w-0 flex-1 items-start gap-2", canToggleLock ? "cursor-pointer" : "opacity-75")}>
							<input
								id={lockId}
								type="checkbox"
								role="switch"
								className="pa-switch mt-0.5 shrink-0"
								checked={draft.lockExitIp}
								disabled={busy || !canToggleLock}
								data-testid={`${testIdPrefix}-lock-toggle`}
								onChange={(e) => onPatchDraft({ lockExitIp: e.target.checked })}
							/>
							<span className="min-w-0">
								<span className="block font-medium text-fg">出口 IP 锁定熔断</span>
								<span className="block text-[11px] text-mut [overflow-wrap:anywhere]">
									{lockedDisplay
										? `节点已锁 ${lockedDisplay}${lockedMeta ? `（${lockedMeta}）` : ""}`
										: latestProbe?.exitIp
											? `已测出 ${hideIp ? maskIpAddress(latestProbe.exitIp) : latestProbe.exitIp}，可点右侧锁定`
											: "请先「一键体检」并锁定节点出口 IP"}
								</span>
							</span>
						</label>
						{!lockedDisplay && latestProbe?.exitIp && onLockNodeQuick && (
							<Button type="button" size="sm" variant="outline" className="h-7 px-2 text-[11px]" disabled={busy} onClick={onLockNodeQuick}>
								锁定当前 IP
							</Button>
						)}
						{lockedDisplay && onUnlockNode && (
							<Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={onUnlockNode}>
								<Unlock size={12} aria-hidden="true" /> 解锁
							</Button>
						)}
					</div>
				</div>
			</div>

			{actionErr && (
				<div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-error`}>
					{actionErr}
				</div>
			)}
			{notice && (
				<div role="status" className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" data-testid={`${testIdPrefix}-notice`}>
					<CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
					<span className="min-w-0 [overflow-wrap:anywhere]">{notice}</span>
				</div>
			)}

			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button type="button" size="sm" variant="outline" disabled={busy || !draft.proxyId} onClick={onProbe} data-testid={`${testIdPrefix}-probe`}>
					{probing ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Sparkles size={13} aria-hidden="true" />}
					{probing ? "体检中…" : "一键体检"}
				</Button>
				<Button type="submit" size="sm" variant="primary" disabled={busy} data-testid={`${testIdPrefix}-save`}>
					{saving ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
					{saving ? "保存中…" : "保存配置"}
				</Button>
			</div>
		</form>
	);
}
