/**
 * Claude 专属隔离浏览器控制卡（供 ClaudeEgressSection 内嵌使用，亦导出兼容别名 ClaudeLoginBrowserNotice）：
 * - 展示运行状态（已就绪 / 隔离登录中 / 专属窗口运行中 / 暂不可用）与 Windows 仅手动可用提示；
 * - 展示浏览器防泄露保护项（远程 DNS、禁本地解析、WebRTC 禁直连 UDP、禁 QUIC、禁定位、独立目录隔离）；
 * - 提供一键打开 Claude 官网 / 账单与充值 / API 控制台账单、关闭窗口、以及行内二次确认清空隔离目录。
 */
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, ShieldCheck, Trash2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type {
	ClaudeBrowserProtections,
	ClaudeLoginBrowserStatus,
	ClaudeManagedBrowserTarget,
} from "../claude-egress-api";
import { Badge, Button, Help, cx } from "./ui";

export interface ClaudeIsolatedBrowserCardProps {
	loginBrowser?: ClaudeLoginBrowserStatus;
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

const DEFAULT_PROTECTIONS: ClaudeBrowserProtections = {
	remoteDns: true,
	disableLocalDns: true,
	disableWebRtcNonProxiedUdp: true,
	disableQuic: true,
	blockGeolocation: true,
};

const QUICK_OPEN_TARGETS: ReadonlyArray<{ target: ClaudeManagedBrowserTarget; label: string; testId: string }> = [
	{ target: "claude", label: "打开 Claude 官网", testId: "claude-egress-browser-open-claude" },
	{ target: "billing", label: "打开账单与充值", testId: "claude-egress-browser-open-billing" },
	{ target: "console", label: "打开 API 控制台账单", testId: "claude-egress-browser-open-console" },
];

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

export function ClaudeIsolatedBrowserCard({
	loginBrowser,
	proxyEnabled = false,
	isDirty = false,
	disabled = false,
	busy = false,
	openingTarget = null,
	closing = false,
	clearingProfile = false,
	error = "",
	notice = "",
	onOpenBrowser,
	onCloseBrowser,
	onClearProfile,
}: ClaudeIsolatedBrowserCardProps) {
	const [confirmClear, setConfirmClear] = useState(false);
	const cardRef = useRef<HTMLElement>(null);
	const prevConfirmRef = useRef(false);
	const titleId = useId();
	const openHintId = useId();

	const isActive = Boolean(loginBrowser?.active || loginBrowser?.mode === "isolated_chrome");
	const chromeAvailable = Boolean(loginBrowser?.chromeAvailable);
	const manualAvailable = loginBrowser
		? (loginBrowser.manualAvailable ?? (loginBrowser.mode !== "unavailable" && loginBrowser.chromeAvailable))
		: false;
	const isUnavailable = !isActive && Boolean(loginBrowser && (loginBrowser.mode === "unavailable" || (!manualAvailable && !chromeAvailable)));
	const canManualOpen = manualAvailable && !isUnavailable;
	const isManualOnly = !isUnavailable && manualAvailable && !chromeAvailable;
	const profileExists = Boolean(loginBrowser?.profileExists);

	const actionBusy = Boolean(openingTarget || closing || clearingProfile);
	const anyBusy = disabled || busy || actionBusy;
	const openDisabled = anyBusy || !proxyEnabled || !canManualOpen || isActive || isDirty;

	const openHint = !isUnavailable && !isActive
		? !proxyEnabled
			? "请先启用并保存上方 Claude 专属代理"
			: isDirty
				? "代理配置有未保存改动，请先保存后再打开"
				: null
		: null;

	const protections = loginBrowser?.protections ?? (!isUnavailable ? DEFAULT_PROTECTIONS : null);
	const protectionItems = protections ? protectionLabels(protections) : [];

	useEffect(() => {
		if (!profileExists && confirmClear) setConfirmClear(false);
	}, [profileExists, confirmClear]);

	useEffect(() => {
		const prev = prevConfirmRef.current;
		prevConfirmRef.current = confirmClear;
		if (!prev && confirmClear) {
			cardRef.current?.querySelector<HTMLButtonElement>('[data-testid="claude-egress-browser-clear-cancel"]')?.focus();
		} else if (prev && !confirmClear && profileExists) {
			cardRef.current?.querySelector<HTMLButtonElement>('[data-testid="claude-egress-browser-clear-profile"]')?.focus();
		}
	}, [confirmClear, profileExists]);

	const statusLabel = isActive
		? loginBrowser?.purpose === "manual"
			? "专属窗口运行中"
			: "隔离登录中"
		: isUnavailable
			? "暂不可用"
			: "已就绪";

	return (
		<section
			ref={cardRef}
			aria-labelledby={titleId}
			data-testid="claude-egress-login-browser"
			className={cx(
				"space-y-2.5 rounded-xl border p-3.5 text-xs",
				isActive
					? "border-sky-500/35 bg-sky-500/5"
					: isUnavailable
						? "border-amber-500/35 bg-amber-500/5"
						: "border-line bg-card",
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					{isActive ? (
						<Loader2 size={14} className="shrink-0 animate-spin text-sky-600 dark:text-sky-400" aria-hidden="true" />
					) : isUnavailable ? (
						<AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
					) : (
						<ShieldCheck size={14} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
					)}
					<h4 id={titleId} className="font-semibold text-fg">Claude 专属隔离浏览器</h4>
					<Badge tone={isActive ? "sky" : isUnavailable ? "amber" : "green"}>{statusLabel}</Badge>
					<Help>
						与电脑日常浏览器完全隔离，启动前会先校验代理出口与锁定 IP；所有浏览、登录和充值流量均通过独立隔离目录走当前专属固定代理。
					</Help>
				</div>

				{isActive && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="h-7 px-2.5 text-[11.5px]"
						disabled={anyBusy}
						onClick={() => void onCloseBrowser?.()}
						data-testid="claude-egress-browser-close"
					>
						{closing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <X size={12} aria-hidden="true" />}
						{closing ? "正在关闭…" : "关闭专属窗口"}
					</Button>
				)}
			</div>

			{isActive ? (
				<div className="space-y-1 rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-sky-900 dark:text-sky-200">
					<p className="leading-relaxed">
						{loginBrowser?.purpose === "manual"
							? "已通过 Claude 专属代理打开独立隔离窗口，官网访问、充值与账单操作均严格走专属固定代理（与电脑日常浏览器隔离）。"
							: "已通过 Claude 专属代理启动独立隔离登录窗口，请在该窗口完成登录（与电脑日常浏览器隔离）。"}
					</p>
					{loginBrowser?.targetUrl && (
						<p className="flex flex-wrap items-center gap-1.5 text-[11px]">
							<span className="text-sky-800/80 dark:text-sky-300/80">当前页面：</span>
							<code className="rounded bg-card/80 px-1.5 py-0.5 font-mono text-[11px] text-fg [overflow-wrap:anywhere]">
								{loginBrowser.targetUrl}
							</code>
						</p>
					)}
				</div>
			) : isUnavailable ? (
				<div role="alert" className="space-y-1 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 leading-relaxed text-amber-900 dark:text-amber-200">
					{loginBrowser?.message && <p className="font-medium text-fg [overflow-wrap:anywhere]">{loginBrowser.message}</p>}
					<p>未检测到可用 Chrome/Edge 或当前系统暂不支持隔离登录，启用专属代理后首次登录将被拦截而不会漏回电脑默认浏览器。</p>
				</div>
			) : (
				<p className="leading-relaxed text-mut">
					{chromeAvailable
						? "启用专属代理后，首次登录 Claude 将自动拉起同代理独立隔离浏览器窗口，不会误走电脑默认浏览器；也可随时在下方手动打开隔离窗口进行充值或看账单。"
						: "可随时在下方手动打开同代理独立隔离浏览器窗口进行官网登录、充值与看账单，全程与电脑日常浏览器隔离。"}
				</p>
			)}

			{isManualOnly && (
				<p className="rounded-lg border border-line/80 bg-hover/35 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-mut">
					当前系统暂不支持自动拦截命令行登录，但可手动打开下方专属隔离浏览器。
				</p>
			)}

			{protectionItems.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5" data-testid="claude-egress-browser-protections">
					{protectionItems.map((label) => (
						<Badge key={label} tone={isActive ? "sky" : "zinc"}>{label}</Badge>
					))}
				</div>
			)}

			<div className="flex flex-wrap items-center gap-2">
				{QUICK_OPEN_TARGETS.map((item) => {
					const isLaunchingThis = openingTarget === item.target;
					return (
						<Button
							key={item.target}
							type="button"
							size="sm"
							variant="outline"
							className="h-8 px-2.5 text-xs"
							disabled={openDisabled}
							aria-describedby={openHint ? openHintId : undefined}
							onClick={() => void onOpenBrowser?.(item.target)}
							data-testid={item.testId}
						>
							{isLaunchingThis ? (
								<Loader2 size={12} className="animate-spin" aria-hidden="true" />
							) : (
								<ExternalLink size={12} aria-hidden="true" />
							)}
							{item.label}
						</Button>
					);
				})}
				{openHint && (
					<span id={openHintId} className="min-w-0 text-[11.5px] text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]">
						{openHint}
					</span>
				)}
			</div>

			{openingTarget && (
				<div
					role="status"
					className="flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-800 dark:text-sky-200"
					data-testid="claude-egress-browser-opening"
				>
					<Loader2 size={13} className="shrink-0 animate-spin" aria-hidden="true" />
					<span>正在体检出口并启动…</span>
				</div>
			)}

			{error && (
				<div
					role="alert"
					className="rounded-lg border border-red-500/35 bg-red-500/10 px-2.5 py-2 text-xs text-red-700 dark:text-red-300 [overflow-wrap:anywhere]"
					data-testid="claude-egress-browser-error"
				>
					{error}
				</div>
			)}

			{notice && !error && !openingTarget && (
				<div
					role="status"
					className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-700 dark:text-emerald-300"
					data-testid="claude-egress-browser-notice"
				>
					<CheckCircle2 size={13} className="shrink-0" aria-hidden="true" />
					<span className="min-w-0 [overflow-wrap:anywhere]">{notice}</span>
				</div>
			)}

			<div className="space-y-2 border-t border-line/70 pt-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="min-w-0 flex-1 text-[11px] leading-relaxed text-mut">
						登录与手动专属窗口共用 Pi 独立隔离目录（与电脑日常浏览器完全分开），保留登录状态方便随时充值和查看账单；换号或想彻底重来时点「清空隔离数据」即可；修改或关闭代理会自动关闭已开窗口。
					</p>
					{!confirmClear && (
						<div className="flex shrink-0 flex-wrap items-center gap-2">
							{!profileExists && <span className="text-[11px] text-mut2">暂无缓存数据</span>}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-7 px-2 text-[11.5px] text-red-600 hover:bg-red-500/10 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
								disabled={anyBusy || !profileExists}
								onClick={() => setConfirmClear(true)}
								data-testid="claude-egress-browser-clear-profile"
							>
								{clearingProfile ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Trash2 size={12} aria-hidden="true" />}
								{clearingProfile ? "清空中…" : "清空隔离数据"}
							</Button>
						</div>
					)}
				</div>

				{confirmClear && (
					<div
						role="group"
						aria-label="确认清空隔离浏览器数据"
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								setConfirmClear(false);
							}
						}}
						className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs"
						data-testid="claude-egress-browser-clear-confirm-bar"
					>
						<span className="min-w-0 flex-1 leading-relaxed text-red-700 dark:text-red-300">
							将关闭专属窗口并清空独立目录中的 Cookie 和登录状态（不影响你日常浏览器），确认清空？
						</span>
						<div className="flex shrink-0 items-center gap-1.5">
							<Button
								type="button"
								size="sm"
								variant="danger"
								className="h-7 px-2.5 text-[11.5px]"
								disabled={anyBusy}
								onClick={() => {
									setConfirmClear(false);
									void onClearProfile?.();
								}}
								data-testid="claude-egress-browser-clear-confirm"
							>
								{clearingProfile ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
								{clearingProfile ? "清空中…" : "确认清空"}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-7 px-2 text-[11.5px]"
								disabled={anyBusy}
								onClick={() => setConfirmClear(false)}
								data-testid="claude-egress-browser-clear-cancel"
							>
								取消
							</Button>
						</div>
					</div>
				)}
			</div>
		</section>
	);
}

export const ClaudeLoginBrowserNotice = ClaudeIsolatedBrowserCard;
