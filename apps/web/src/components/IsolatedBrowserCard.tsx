/**
 * 通用专属隔离浏览器控制卡（Claude Code 与 Antigravity 共用，杜绝重复实现）：
 * - 支持四态徽标（已就绪 / 隔离登录中 / 专属窗口运行中 / 暂不可用）与 Windows 仅手动可用提示；
 * - 展示防泄露保护项（远程 DNS、禁本地解析、WebRTC 禁直连 UDP、禁 QUIC、禁定位、独立目录隔离）；
 * - 支持快捷打开目标页面、启动加载态、role="alert" 失败告警、关闭窗口与行内二次确认清空隔离目录（无 window.confirm）。
 */
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, ShieldCheck, Trash2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
	normalizeIsolatedBrowserStatus,
	type ClaudeBrowserProtections,
	type ClaudeLoginBrowserStatus,
	type IsolatedBrowserStatus,
} from "../egress-api";
import { Badge, Button, Help, cx } from "./ui";

export interface IsolatedBrowserTargetItem<T extends string = string> {
	target: T;
	label: string;
	testId: string;
}

export interface IsolatedBrowserCardCopy {
	title: string;
	helpText: string;
	unconfiguredHint: string;
	dirtyHint: string;
	activeManualText: string;
	activeLoginText: string;
	manualOnlyHint: string;
	readyBodyText: string;
	readyActionHint: string;
	unavailableFallbackHint: string;
	unavailableBodyFallback: string;
	clearConfirmText: string;
}

export interface IsolatedBrowserCardProps<T extends string = string> {
	sectionTestId: string;
	testIdPrefix: string;
	status?: IsolatedBrowserStatus | ClaudeLoginBrowserStatus | null;
	proxyEnabled?: boolean;
	isDirty?: boolean;
	disabled?: boolean;
	busy?: boolean;
	openingTarget?: T | null;
	closing?: boolean;
	clearingProfile?: boolean;
	error?: string;
	notice?: string;
	targets: ReadonlyArray<IsolatedBrowserTargetItem<T>>;
	copy: IsolatedBrowserCardCopy;
	onOpenBrowser?: (target: T) => void | Promise<unknown>;
	onCloseBrowser?: () => void | Promise<unknown>;
	onClearProfile?: () => void | Promise<unknown>;
}

const DEFAULT_PROTECTIONS: ClaudeBrowserProtections = {
	remoteDns: true,
	disableLocalDns: true,
	disableWebRtcNonProxiedUdp: true,
	disableQuic: true,
	blockGeolocation: true,
};

function protectionLabels(prot: ClaudeBrowserProtections): string[] {
	const items: string[] = [];
	if (prot.remoteDns && prot.disableLocalDns) items.push("远程 DNS + 禁本地解析");
	else if (prot.remoteDns) items.push("远程 DNS");
	else if (prot.disableLocalDns) items.push("禁本地解析");
	if (prot.disableWebRtcNonProxiedUdp) items.push("WebRTC 禁直连 UDP");
	if (prot.disableQuic) items.push("禁 QUIC/UDP");
	if (prot.blockGeolocation) items.push("默认禁定位");
	items.push("独立目录隔离");
	return items;
}

export function IsolatedBrowserCard<T extends string = string>({
	sectionTestId,
	testIdPrefix,
	status,
	proxyEnabled = false,
	isDirty = false,
	disabled = false,
	busy = false,
	openingTarget = null,
	closing = false,
	clearingProfile = false,
	error = "",
	notice = "",
	targets,
	copy,
	onOpenBrowser,
	onCloseBrowser,
	onClearProfile,
}: IsolatedBrowserCardProps<T>) {
	const [confirmClear, setConfirmClear] = useState(false);
	const cardRef = useRef<HTMLElement>(null);
	const prevConfirmRef = useRef(false);
	const titleId = useId();
	const openHintId = useId();

	const norm = normalizeIsolatedBrowserStatus(status);
	const actionBusy = Boolean(openingTarget || closing || clearingProfile);
	const anyBusy = disabled || busy || actionBusy;
	const openDisabled = anyBusy || !proxyEnabled || !norm.canManualOpen || norm.isActive || isDirty;

	const openHint = !norm.isUnavailable && !norm.isActive
		? !proxyEnabled
			? copy.unconfiguredHint
			: isDirty
				? copy.dirtyHint
				: null
		: null;

	const protections = norm.protections ?? (!norm.isUnavailable ? DEFAULT_PROTECTIONS : null);
	const protectionItems = protections ? protectionLabels(protections) : [];

	useEffect(() => {
		if (!norm.profileExists && confirmClear) setConfirmClear(false);
	}, [norm.profileExists, confirmClear]);

	useEffect(() => {
		const prev = prevConfirmRef.current;
		prevConfirmRef.current = confirmClear;
		if (!prev && confirmClear) {
			cardRef.current?.querySelector<HTMLButtonElement>(`[data-testid="${testIdPrefix}-clear-cancel"]`)?.focus();
		} else if (prev && !confirmClear && norm.profileExists) {
			cardRef.current?.querySelector<HTMLButtonElement>(`[data-testid="${testIdPrefix}-clear-profile"]`)?.focus();
		}
	}, [confirmClear, norm.profileExists, testIdPrefix]);

	const statusLabel = norm.isActive
		? norm.purpose === "manual"
			? "专属窗口运行中"
			: "隔离登录中"
		: norm.isUnavailable
			? "暂不可用"
			: "已就绪";

	return (
		<section
			ref={cardRef}
			aria-labelledby={titleId}
			data-testid={sectionTestId}
			className={cx(
				"space-y-2.5 rounded-xl border p-3.5 text-xs",
				norm.isActive
					? "border-sky-500/35 bg-sky-500/5"
					: norm.isUnavailable
						? "border-amber-500/35 bg-amber-500/5"
						: "border-line bg-card",
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					{norm.isActive ? (
						<Loader2 size={14} className="shrink-0 animate-spin text-sky-600 dark:text-sky-400" aria-hidden="true" />
					) : norm.isUnavailable ? (
						<AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
					) : (
						<ShieldCheck size={14} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
					)}
					<h4 id={titleId} className="font-semibold text-fg">{copy.title}</h4>
					<Badge tone={norm.isActive ? "sky" : norm.isUnavailable ? "amber" : "green"}>{statusLabel}</Badge>
					{norm.browserName && <Badge tone="zinc">{norm.browserName}</Badge>}
					<Help>{copy.helpText}</Help>
				</div>

				{norm.isActive && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="h-7 px-2.5 text-[11.5px]"
						disabled={anyBusy}
						onClick={() => void onCloseBrowser?.()}
						data-testid={`${testIdPrefix}-close`}
					>
						{closing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <X size={12} aria-hidden="true" />}
						{closing ? "正在关闭…" : "关闭专属窗口"}
					</Button>
				)}
			</div>

			{norm.isActive ? (
				<div className="space-y-1 rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-sky-900 dark:text-sky-200">
					<p className="leading-relaxed">
						{norm.purpose === "manual" ? copy.activeManualText : copy.activeLoginText}
					</p>
					{norm.targetUrl && (
						<p className="flex flex-wrap items-center gap-1.5 text-[11px]">
							<span className="text-sky-800/80 dark:text-sky-300/80">当前页面：</span>
							<code className="rounded bg-card/80 px-1.5 py-0.5 font-mono text-[11px] text-fg [overflow-wrap:anywhere]">
								{norm.targetUrl}
							</code>
						</p>
					)}
				</div>
			) : norm.isUnavailable ? (
				<div role="alert" className="space-y-1 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 leading-relaxed text-amber-900 dark:text-amber-200">
					<p>{norm.errorText || copy.unavailableBodyFallback}</p>
					<p className="text-[11px] opacity-90">{copy.unavailableFallbackHint}</p>
				</div>
			) : (
				<p className="leading-relaxed text-mut">
					{norm.isManualOnly
						? copy.manualOnlyHint
						: copy.readyBodyText}
				</p>
			)}

			{protectionItems.length > 0 && (
				<ul className="flex flex-wrap gap-1.5" aria-label="浏览器防泄露保护项">
					{protectionItems.map((label) => (
						<li key={label}>
							<Badge tone="zinc">{label}</Badge>
						</li>
					))}
				</ul>
			)}

			<div className="space-y-1.5">
				<div className="flex flex-wrap gap-1.5">
					{targets.map(({ target, label, testId }) => {
						const openingThis = openingTarget === target;
						return (
							<Button
								key={target}
								type="button"
								size="sm"
								variant="outline"
								className="h-7 px-2.5 text-[11.5px]"
								disabled={openDisabled}
								aria-describedby={openHint ? openHintId : undefined}
								onClick={() => {
									setConfirmClear(false);
									void onOpenBrowser?.(target);
								}}
								data-testid={testId}
							>
								{openingThis ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <ExternalLink size={12} aria-hidden="true" />}
								{openingThis ? "启动中…" : label}
							</Button>
						);
					})}
				</div>
				{openingTarget && (
					<div role="status" className="flex items-center gap-1.5 text-[11px] text-sky-700 dark:text-sky-300" data-testid={`${testIdPrefix}-opening`}>
						<Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />
						<span>正在体检出口并启动…</span>
					</div>
				)}
				{openHint && (
					<p id={openHintId} className="text-[11px] text-mut">{openHint}</p>
				)}
			</div>

			{error && (
				<div
					role="alert"
					className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11.5px] text-red-600 dark:text-red-400 [overflow-wrap:anywhere]"
					data-testid={`${testIdPrefix}-error`}
				>
					{error}
				</div>
			)}
			{notice && (
				<div
					role="status"
					className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11.5px] text-emerald-700 dark:text-emerald-300"
					data-testid={`${testIdPrefix}-notice`}
				>
					<CheckCircle2 size={13} className="shrink-0" aria-hidden="true" />
					<span className="min-w-0 [overflow-wrap:anywhere]">{notice}</span>
				</div>
			)}

			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-2">
				<span className="text-[11px] text-mut">
					{norm.profileExists
						? copy.readyActionHint
						: "暂无缓存数据（首次打开专属窗口后将生成独立 Cookie 与登录态目录）"}
				</span>

				{confirmClear ? (
					<div
						className="flex flex-wrap items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5"
						role="group"
						aria-label="确认清空隔离数据"
						data-testid={`${testIdPrefix}-clear-confirm-bar`}
					>
						<span className="text-[11px] text-fg">{copy.clearConfirmText}</span>
						<Button
							type="button"
							size="sm"
							variant="danger"
							className="h-7 px-2 text-[11px]"
							disabled={anyBusy}
							onClick={() => {
								setConfirmClear(false);
								void onClearProfile?.();
							}}
							data-testid={`${testIdPrefix}-clear-confirm`}
						>
							{clearingProfile ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : null}
							{clearingProfile ? "正在清空…" : "确认清空"}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-7 px-2 text-[11px]"
							disabled={anyBusy}
							onClick={() => setConfirmClear(false)}
							data-testid={`${testIdPrefix}-clear-cancel`}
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
						disabled={anyBusy || !norm.profileExists}
						onClick={() => setConfirmClear(true)}
						data-testid={`${testIdPrefix}-clear-profile`}
					>
						<Trash2 size={12} aria-hidden="true" />
						{clearingProfile ? "正在清空…" : "清空隔离数据"}
					</Button>
				)}
			</div>
		</section>
	);
}
