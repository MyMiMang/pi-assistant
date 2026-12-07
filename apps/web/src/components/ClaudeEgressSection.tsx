/**
 * Claude Code 专属固定代理与防泄露主配置面板（挂在 CliAgentCard kind="claude-code" 中）：
 * - 摘要条：未启用时简洁收起，已启用或刚体检时默认展开；
 * - 快捷粘贴拆填、分栏表单（密码只加密保存绝不回显）、防泄露熔断策略开关及内嵌体检卡。
 */
import { CheckCircle2, ChevronDown, Loader2, Shield, Sparkles, Unlock } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../api";
import {
	clearClaudeEgressHistory, clearClaudeIsolatedBrowserProfile, closeClaudeIsolatedBrowser, egressDraftFromConfig,
	fetchClaudeEgress, formatLockedLocationSummary, friendlyClaudeEgressError, isEgressDraftDirty, isValidProxyHost,
	lockClaudeEgressIp, maskIpAddress, openClaudeIsolatedBrowser, parseProxyQuickFill, probeClaudeEgress,
	saveClaudeEgressConfig, validateEgressDraftForSave,
	type ClaudeEgressDraft, type ClaudeEgressProbeRequest, type ClaudeEgressProbeResult,
	type ClaudeEgressProtocol, type ClaudeEgressSnapshot, type ClaudeManagedBrowserTarget,
} from "../claude-egress-api";
import { useStore } from "../store";
import { ClaudeEgressProbeCard } from "./ClaudeEgressProbeCard";
import { ClaudeIsolatedBrowserCard, ClaudeLoginBrowserNotice } from "./ClaudeIsolatedBrowserCard";
import { Badge, Button, Help, Input, Select, cx } from "./ui";

export { ClaudeIsolatedBrowserCard, ClaudeLoginBrowserNotice };

export interface ClaudeEgressSectionProps {
	disabled?: boolean;
	onChanged?: () => void | Promise<unknown>;
}

const PROTOCOL_OPTIONS = [
	{ value: "socks5", label: "SOCKS5（推荐，远程解析域名）" },
	{ value: "http", label: "HTTP" },
	{ value: "https", label: "HTTPS" },
];
const CONCURRENCY_OPTIONS = [
	{ value: "unlimited", label: "不限并发" },
	{ value: "1", label: "1 路并发" },
	{ value: "2", label: "2 路并发" },
	{ value: "3", label: "3 路并发" },
	{ value: "4", label: "4 路并发" },
];

export function ClaudeEgressSection({ disabled = false, onChanged }: ClaudeEgressSectionProps) {
	const [snapshot, setSnapshot] = useState<ClaudeEgressSnapshot | undefined>(undefined);
	const [draft, setDraft] = useState<ClaudeEgressDraft | null>(null);
	const [open, setOpen] = useState(false);
	const [hideIp, setHideIp] = useState(false);
	const [quickRaw, setQuickRaw] = useState("");
	const [quickMsg, setQuickMsg] = useState("");
	const [quickErr, setQuickErr] = useState("");
	const [loadErr, setLoadErr] = useState("");
	const [actionErr, setActionErr] = useState("");
	const [notice, setNotice] = useState("");
	const [saving, setSaving] = useState(false);
	const [probing, setProbing] = useState(false);
	const [locking, setLocking] = useState(false);
	const [clearingHistory, setClearingHistory] = useState(false);
	const [openingBrowserTarget, setOpeningBrowserTarget] = useState<ClaudeManagedBrowserTarget | null>(null);
	const [closingBrowser, setClosingBrowser] = useState(false);
	const [clearingBrowserProfile, setClearingBrowserProfile] = useState(false);
	const [browserErr, setBrowserErr] = useState("");
	const [browserNotice, setBrowserNotice] = useState("");
	const [latestProbe, setLatestProbe] = useState<ClaudeEgressProbeResult | null>(null);

	const loadSeqRef = useRef(0);
	const mountedRef = useRef(true);
	const dirtyRef = useRef(false);
	const userToggledRef = useRef(false);
	const initOpenRef = useRef(false);
	const onChangedRef = useRef(onChanged);
	onChangedRef.current = onChanged;

	const wsEgressVer = useStore((s) => s.claudeEgressVersion);
	const wsSettingsVer = useStore((s) => s.settingsVersion);
	const initialWsRef = useRef({ egress: wsEgressVer, settings: wsSettingsVer });

	const quickId = useId(), hostId = useId(), portId = useId(), userId = useId(), passId = useId();
	const enabledId = useId(), ipv4Id = useId(), regionId = useId(), lockId = useId(), tzId = useId();

	const applySnapshot = useCallback((data: ClaudeEgressSnapshot) => {
		setSnapshot(data);
		setLatestProbe(data.lastProbe ?? data.history[0] ?? null);
		if (!dirtyRef.current) setDraft(egressDraftFromConfig(data.config));
		if (!initOpenRef.current) {
			initOpenRef.current = true;
			if (!userToggledRef.current) setOpen(Boolean(data.config.enabled || data.lastProbe));
		}
	}, []);

	const load = useCallback(async (signal?: AbortSignal) => {
		const seq = ++loadSeqRef.current;
		try {
			const data = await fetchClaudeEgress(signal);
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			setLoadErr("");
			applySnapshot(data);
			return data;
		} catch (err) {
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			if (!(err instanceof DOMException && err.name === "AbortError")) setLoadErr(friendlyClaudeEgressError(err, "load"));
			return null;
		}
	}, [applySnapshot]);

	useEffect(() => {
		mountedRef.current = true;
		const ctrl = new AbortController();
		void load(ctrl.signal);
		return () => { mountedRef.current = false; ctrl.abort(); };
	}, [load]);

	useEffect(() => {
		if (wsEgressVer === initialWsRef.current.egress && wsSettingsVer === initialWsRef.current.settings) return;
		initialWsRef.current = { egress: wsEgressVer, settings: wsSettingsVer };
		void load();
	}, [wsEgressVer, wsSettingsVer, load]);

	const patchDraft = (patch: Partial<ClaudeEgressDraft>) => {
		dirtyRef.current = true;
		setActionErr("");
		setNotice("");
		setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
	};

	const applyQuickFill = (explicit: boolean) => {
		const raw = quickRaw.trim();
		if (!raw) return explicit ? setQuickErr("请先粘贴代理地址后再识别。") : undefined;
		const parsed = parseProxyQuickFill(raw);
		if (!parsed.ok) { setQuickErr(parsed.error); setQuickRaw(""); setQuickErr(""); setQuickMsg(""); return; }
		setQuickErr("");
		const p = parsed.proxy;
		patchDraft({
			protocol: p.protocol, host: p.host, portStr: String(p.port), username: p.username ?? "",
			...(p.password !== undefined ? { password: p.password, clearPassword: false } : {}),
		});
		setQuickRaw("");
		setQuickMsg(p.password !== undefined
			? "已自动识别填入下方表单，密码已放入密文框，可直接点「一键体检」或「保存配置」。"
			: "已自动填入下方表单，可直接点「一键体检」或「保存配置」。");
	};

	const handleSave = async (e?: FormEvent) => {
		e?.preventDefault();
		if (!draft || saving || disabled) return;
		const validated = validateEgressDraftForSave(draft);
		if (!validated.ok) return setActionErr(validated.error);
		setSaving(true); setActionErr(""); setNotice("");
		try {
			const res = await saveClaudeEgressConfig(validated.patch);
			loadSeqRef.current++; dirtyRef.current = false;
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? {
				...cur,
				config: res.config,
				bridgeActive: false,
				loginBrowser: cur.loginBrowser ? { ...cur.loginBrowser, active: false, mode: cur.loginBrowser.mode === "isolated_chrome" ? "idle" : cur.loginBrowser.mode, purpose: "idle", targetUrl: undefined } : cur.loginBrowser,
			} : cur));
			setDraft(egressDraftFromConfig(res.config));
			setQuickMsg("");
			setBrowserErr("");
			setNotice(res.config.enabled ? "已保存 Claude 专属代理配置，后续启动将严格走该出口。" : "已保存配置（专属固定代理当前为关闭状态）。");
			await Promise.resolve(onChangedRef.current?.());
			void load();
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyClaudeEgressError(err, "save"));
		} finally {
			if (mountedRef.current) setSaving(false);
		}
	};

	const handleProbe = async () => {
		if (!snapshot || !draft || probing || disabled) return;
		setOpen(true); setActionErr(""); setNotice("");
		const host = draft.host.trim();
		const port = draft.portStr.trim() ? Number(draft.portStr.trim()) : 0;
		if (!host || !isValidProxyHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
			return setActionErr("请先填写有效的代理主机和端口（1–65535），再开始体检。");
		}
		setProbing(true);
		try {
			let payload: ClaudeEgressProbeRequest | undefined;
			if (isEgressDraftDirty(draft, snapshot.config)) {
				payload = {
					protocol: draft.protocol, host, port, username: draft.username.trim(),
					forceIpv4: draft.forceIpv4, lockExitIp: draft.lockExitIp, lockedIp: draft.lockedIp,
					blockUnsupportedRegion: draft.blockUnsupportedRegion,
					...(draft.clearPassword ? { clearPassword: true } : draft.password ? { password: draft.password } : {}),
				};
			}
			const res = await probeClaudeEgress(payload);
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			setLatestProbe(res.result);
			setSnapshot((cur) => (cur ? { ...cur, lastProbe: res.result, history: res.history } : cur));
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyClaudeEgressError(err, "probe"));
		} finally {
			if (mountedRef.current) setProbing(false);
		}
	};

	const handleLock = async (probe: ClaudeEgressProbeResult | null, lock: boolean) => {
		if (locking || disabled || (lock && !probe?.ip)) return;
		setLocking(true); setActionErr(""); setNotice("");
		try {
			const res = await lockClaudeEgressIp(
				lock && probe?.ip
					? { ip: probe.ip, country: probe.country ?? probe.countryCode ?? null, region: probe.region ?? null, timezone: probe.timezone ?? null }
					: { ip: null },
			);
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, config: res.config } : cur));
			setDraft((cur) => (cur ? {
				...cur, lockExitIp: res.config.lockExitIp, lockedIp: res.config.lockedIp,
				lockedCountry: res.config.lockedCountry, lockedRegion: res.config.lockedRegion, lockedTimezone: res.config.lockedTimezone,
			} : egressDraftFromConfig(res.config)));
			setNotice(res.config.lockExitIp && res.config.lockedIp
				? `已锁定出口 IP（${hideIp ? maskIpAddress(res.config.lockedIp) : res.config.lockedIp}），后续 IP 漂移将立刻熔断。`
				: "已解除出口 IP 锁定。");
			await Promise.resolve(onChangedRef.current?.());
			void load();
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyClaudeEgressError(err, "lock"));
		} finally {
			if (mountedRef.current) setLocking(false);
		}
	};

	const handleClearHistory = async () => {
		if (clearingHistory || disabled) return;
		setClearingHistory(true); setActionErr("");
		try {
			await clearClaudeEgressHistory();
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, history: [] } : cur));
			setNotice("已清空出口 IP 体检历史记录。");
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyClaudeEgressError(err, "clearHistory"));
		} finally {
			if (mountedRef.current) setClearingHistory(false);
		}
	};

	const sectionBusy = saving || probing || locking || clearingHistory;
	const browserBusy = openingBrowserTarget !== null || closingBrowser || clearingBrowserProfile;

	const handleOpenBrowser = async (target: ClaudeManagedBrowserTarget) => {
		if (!snapshot || disabled || sectionBusy || browserBusy) return;
		if (!snapshot.config.enabled || (draft && isEgressDraftDirty(draft, snapshot.config))) return;
		setOpeningBrowserTarget(target);
		setBrowserErr("");
		setBrowserNotice("");
		try {
			const res = await openClaudeIsolatedBrowser(target);
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			if (res.probe) setLatestProbe(res.probe);
			setSnapshot((cur) => (cur ? {
				...cur,
				loginBrowser: res.loginBrowser,
				...(res.probe ? { lastProbe: res.probe } : {}),
			} : cur));
			if (!res.ok) {
				setBrowserErr(res.loginBrowser.message || "无法启动 Claude 专属隔离浏览器，请检查代理与出口状态。");
			} else {
				setBrowserNotice("已通过 Claude 专属代理打开独立隔离浏览器窗口，完成后可随时关闭或保留登录态。");
			}
			void load();
		} catch (err) {
			if (!mountedRef.current) return;
			setBrowserErr(friendlyClaudeEgressError(err, "openBrowser"));
			if (err instanceof ApiError && err.data && typeof err.data === "object") {
				const extra = err.data as { probe?: ClaudeEgressProbeResult; loginBrowser?: ClaudeEgressSnapshot["loginBrowser"] };
				if (extra.probe) setLatestProbe(extra.probe);
				if (extra.probe || extra.loginBrowser) {
					setSnapshot((cur) => (cur ? {
						...cur,
						...(extra.probe ? { lastProbe: extra.probe } : {}),
						...(extra.loginBrowser ? { loginBrowser: extra.loginBrowser } : {}),
					} : cur));
				}
			}
			void load();
		} finally {
			if (mountedRef.current) setOpeningBrowserTarget(null);
		}
	};

	const handleCloseBrowser = async () => {
		if (!snapshot || disabled || sectionBusy || browserBusy) return;
		setClosingBrowser(true);
		setBrowserErr("");
		setBrowserNotice("");
		try {
			const res = await closeClaudeIsolatedBrowser();
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, loginBrowser: res.loginBrowser } : cur));
			setBrowserNotice("已关闭 Claude 专属隔离浏览器窗口。");
			void load();
		} catch (err) {
			if (mountedRef.current) setBrowserErr(friendlyClaudeEgressError(err, "closeBrowser"));
		} finally {
			if (mountedRef.current) setClosingBrowser(false);
		}
	};

	const handleClearBrowserProfile = async () => {
		if (!snapshot || disabled || sectionBusy || browserBusy) return;
		setClearingBrowserProfile(true);
		setBrowserErr("");
		setBrowserNotice("");
		try {
			const res = await clearClaudeIsolatedBrowserProfile();
			loadSeqRef.current++;
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, loginBrowser: res.loginBrowser } : cur));
			setBrowserNotice("已关闭专属窗口并清空独立目录中的 Cookie 与登录状态。");
			void load();
		} catch (err) {
			if (mountedRef.current) setBrowserErr(friendlyClaudeEgressError(err, "clearBrowserProfile"));
		} finally {
			if (mountedRef.current) setClearingBrowserProfile(false);
		}
	};

	const cfg = snapshot?.config;
	const busy = disabled || sectionBusy || browserBusy;
	const isDraftDirty = Boolean(draft && cfg && isEgressDraftDirty(draft, cfg));
	const browserActive = Boolean(snapshot?.loginBrowser?.active || snapshot?.loginBrowser?.mode === "isolated_chrome");
	const isolatedBrowserCard = snapshot ? (
		<ClaudeIsolatedBrowserCard
			loginBrowser={snapshot.loginBrowser}
			proxyEnabled={Boolean(cfg?.enabled)}
			isDirty={isDraftDirty}
			disabled={disabled}
			busy={sectionBusy}
			openingTarget={openingBrowserTarget}
			closing={closingBrowser}
			clearingProfile={clearingBrowserProfile}
			error={browserErr}
			notice={browserNotice}
			onOpenBrowser={handleOpenBrowser}
			onCloseBrowser={handleCloseBrowser}
			onClearProfile={handleClearBrowserProfile}
		/>
	) : null;
	const lockedDisplay = cfg?.lockedIp ? (hideIp ? maskIpAddress(cfg.lockedIp) : cfg.lockedIp) : null;
	const lockedMeta = draft ? formatLockedLocationSummary(draft) : "";
	const canToggleLock = Boolean(draft?.lockExitIp || draft?.lockedIp || latestProbe?.ip);

	return (
		<div className="border-t border-line pt-2.5 text-xs" data-testid="claude-egress-section">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<Shield size={14} className="shrink-0 text-mut" />
					<span className="font-semibold text-fg">专属固定代理与防泄露</span>
					<Help>为 Pi 内的 Claude Code 单独指定 SOCKS5/HTTP/HTTPS 固定出口代理，强制覆盖系统代理环境。支持远程 DNS 解析、纯 TCP 无 UDP 泄露、一键体检及出口 IP 锁定熔断。</Help>
					{cfg && (!cfg.enabled ? <Badge tone="zinc">未启用</Badge> : !cfg.lockExitIp || !lockedDisplay ? <Badge tone="sky">已启用 · 未锁定</Badge> : null)}
						{cfg?.lockExitIp && lockedDisplay && <Badge tone={cfg.enabled ? "green" : "amber"}>已锁定 {lockedDisplay}</Badge>}
					{snapshot?.bridgeActive && <Badge tone="green">本机桥运行中</Badge>}
					{latestProbe && !latestProbe.ok && cfg?.enabled && <Badge tone="red">存在拦截风险</Badge>}
				</div>
				<button type="button" aria-expanded={open} onClick={() => { userToggledRef.current = true; setOpen((v) => !v); }} className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-mut hover:bg-hover hover:text-fg" data-testid="claude-egress-toggle">
					<span>{open ? "收起" : "展开配置"}</span>
					<ChevronDown size={14} className={cx("transition-transform", open && "rotate-180")} />
				</button>
			</div>

			{!open && snapshot && (cfg?.enabled || browserActive || snapshot.loginBrowser?.profileExists) && (
				<div className="mt-2">{isolatedBrowserCard}</div>
			)}

			{loadErr && !snapshot && (
				<div role="alert" className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
					<span>{loadErr}</span>
					<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button>
				</div>
			)}

			{open && snapshot && draft && (
				<div className="mt-3 space-y-3" data-testid="claude-egress-body">
					<form className="space-y-3 rounded-xl border border-line bg-hover/20 p-3" onSubmit={(e) => void handleSave(e)}>
						<label htmlFor={enabledId} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-card p-2.5">
							<input id={enabledId} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={draft.enabled} disabled={busy} onChange={(e) => patchDraft({ enabled: e.target.checked })} data-testid="claude-egress-enabled" />
							<span className="min-w-0 flex-1 space-y-0.5">
								<span className="block text-xs font-semibold text-fg">启用 Claude 专属固定代理</span>
								<span className="block text-[11.5px] text-mut">覆盖系统代理；代理断线、地区受限或 IP 漂移时立刻熔断，绝不回退本机直连</span>
							</span>
						</label>

						<div className="space-y-1.5">
							<label htmlFor={quickId} className="block text-[11px] font-medium text-fg">快捷粘贴代理（自动识别拆填）</label>
							<div className="flex flex-wrap gap-1.5">
								<Input id={quickId} value={quickRaw} disabled={busy} onChange={(e) => { setQuickRaw(e.target.value); if (quickErr) setQuickErr(""); }} onBlur={(e) => { if ((e.relatedTarget as HTMLElement | null)?.dataset?.testid === "claude-egress-quick-apply") return; if (quickRaw.trim()) applyQuickFill(false); }} autoComplete="off" spellCheck={false} placeholder="socks5://user:pass@host:port 或 host:port:user:pass" className="!h-8 min-w-[200px] flex-1 font-mono !text-xs" data-testid="claude-egress-quick-input" />
								<Button type="button" size="sm" variant="outline" disabled={busy || !quickRaw.trim()} onClick={() => applyQuickFill(true)} data-testid="claude-egress-quick-apply">
									<Sparkles size={12} /> 自动识别填入
								</Button>
							</div>
							{quickErr && <div role="alert" className="text-[11px] text-red-600 dark:text-red-400" data-testid="claude-egress-quick-error">{quickErr}</div>}
							{quickMsg && <div role="status" className="text-[11px] text-emerald-600 dark:text-emerald-400">{quickMsg}</div>}
						</div>

						<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
							<div className="space-y-1">
								<span className="block text-[11.5px] font-medium text-mut">代理协议</span>
								<Select value={draft.protocol} ariaLabel="代理协议" testId="claude-egress-protocol" disabled={busy} className="!h-8 w-full !text-xs" options={PROTOCOL_OPTIONS} onChange={(v) => patchDraft({ protocol: v as ClaudeEgressProtocol })} />
							</div>
							<div className="space-y-1">
								<label htmlFor={hostId} className="block text-[11.5px] font-medium text-mut">代理主机</label>
								<Input id={hostId} value={draft.host} disabled={busy} onChange={(e) => patchDraft({ host: e.target.value })} placeholder="例如 127.0.0.1 或 proxy.example.com" className="!h-8 font-mono !text-xs" data-testid="claude-egress-host" />
							</div>
							<div className="space-y-1">
								<label htmlFor={portId} className="block text-[11.5px] font-medium text-mut">端口</label>
								<Input id={portId} type="number" min={1} max={65535} value={draft.portStr} disabled={busy} onChange={(e) => patchDraft({ portStr: e.target.value })} placeholder="1–65535，例如 1080" className="!h-8 font-mono !text-xs" data-testid="claude-egress-port" />
							</div>
							<div className="space-y-1">
								<label htmlFor={userId} className="block text-[11.5px] font-medium text-mut">用户名（可选）</label>
								<Input id={userId} value={draft.username} disabled={busy} onChange={(e) => patchDraft({ username: e.target.value })} autoComplete="off" placeholder="无认证可留空" className="!h-8 !text-xs" data-testid="claude-egress-username" />
							</div>
							<div className="space-y-1 sm:col-span-2">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<label htmlFor={passId} className="text-[11.5px] font-medium text-mut">密码（可选，加密保存且永不回显）</label>
									{snapshot.config.hasPassword && (
										draft.clearPassword
											? <button type="button" disabled={busy} onClick={() => patchDraft({ clearPassword: false })} className="text-[11px] text-accent hover:underline" data-testid="claude-egress-undo-clear-password">撤销清除密码</button>
											: <button type="button" disabled={busy} onClick={() => patchDraft({ clearPassword: true, password: "" })} className="text-[11px] text-red-600 hover:underline dark:text-red-400" data-testid="claude-egress-clear-password">清除已存密码</button>
									)}
								</div>
								<Input id={passId} type="password" autoComplete="new-password" value={draft.password} disabled={busy || draft.clearPassword} onChange={(e) => patchDraft({ password: e.target.value })} placeholder={draft.clearPassword ? "保存后将清除已存密码" : snapshot.config.hasPassword ? "已加密保存，留空保持不变" : "无认证可留空"} className="!h-8 !text-xs" data-testid="claude-egress-password" />
							</div>
						</div>

						<div className="space-y-2 rounded-lg border border-line bg-card p-2.5">
							<div className="text-[11.5px] font-semibold text-fg">防泄露与熔断策略</div>
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								<label htmlFor={ipv4Id} className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/70 p-2">
									<input id={ipv4Id} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={draft.forceIpv4} disabled={busy} onChange={(e) => patchDraft({ forceIpv4: e.target.checked })} data-testid="claude-egress-force-ipv4" />
									<span className="min-w-0"><span className="block font-medium text-fg">强制 IPv4</span><span className="block text-[11px] text-mut">避免双栈代理意外飘到 IPv6</span></span>
								</label>
								<label htmlFor={regionId} className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/70 p-2">
									<input id={regionId} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={draft.blockUnsupportedRegion} disabled={busy} onChange={(e) => patchDraft({ blockUnsupportedRegion: e.target.checked })} data-testid="claude-egress-block-region" />
									<span className="min-w-0"><span className="block font-medium text-fg">拦截不支持地区</span><span className="block text-[11px] text-mut">出口落入受限地区时拒绝启动</span></span>
								</label>
								<label htmlFor={tzId} className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/70 p-2">
									<input id={tzId} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={draft.syncTimezoneLang} disabled={busy} onChange={(e) => patchDraft({ syncTimezoneLang: e.target.checked })} data-testid="claude-egress-sync-tz" />
									<span className="min-w-0"><span className="block font-medium text-fg">同步 Claude 进程时区与语言</span><span className="block text-[11px] text-mut">仅对 Claude 子进程生效，不改本机设置</span></span>
								</label>
								<div className="flex flex-col justify-between gap-1 rounded-lg border border-line/70 p-2">
									<span className="block font-medium text-fg">最大并发对话数</span>
									<Select value={draft.maxConcurrency === null ? "unlimited" : String(draft.maxConcurrency)} ariaLabel="最大并发对话数" testId="claude-egress-concurrency" disabled={busy} className="!h-7 w-full !text-xs" options={CONCURRENCY_OPTIONS} onChange={(v) => patchDraft({ maxConcurrency: v === "unlimited" ? null : Number(v) })} />
								</div>
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 p-2 sm:col-span-2">
									<label htmlFor={lockId} className={cx("flex min-w-0 flex-1 items-start gap-2", canToggleLock ? "cursor-pointer" : "opacity-75")}>
										<input
											id={lockId} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={draft.lockExitIp} disabled={busy || !canToggleLock} data-testid="claude-egress-lock-toggle"
											onChange={(e) => {
												const next = e.target.checked;
												if (next && !draft.lockedIp && latestProbe?.ip) {
													patchDraft({ lockExitIp: true, lockedIp: latestProbe.ip, lockedCountry: latestProbe.country ?? latestProbe.countryCode ?? null, lockedRegion: latestProbe.region ?? null, lockedTimezone: latestProbe.timezone ?? null });
												} else patchDraft({ lockExitIp: next });
											}}
										/>
										<span className="min-w-0">
											<span className="block font-medium text-fg">锁定出口 IP</span>
											<span className="block text-[11px] text-mut [overflow-wrap:anywhere]">
												{draft.lockExitIp && draft.lockedIp
													? `已绑定 ${hideIp ? maskIpAddress(draft.lockedIp) : draft.lockedIp}${lockedMeta ? `（${lockedMeta}）` : ""}`
													: latestProbe?.ip
														? `可开启或点下方「一键锁定此 IP」绑定 ${hideIp ? maskIpAddress(latestProbe.ip) : latestProbe.ip}`
														: "请先点下方「一键体检」测出出口 IP 后锁定"}
											</span>
										</span>
									</label>
									{snapshot.config.lockExitIp && (
										<Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={() => void handleLock(null, false)}><Unlock size={12} /> 解锁</Button>
									)}
								</div>
							</div>
						</div>

						{actionErr && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400" data-testid="claude-egress-error">{actionErr}</div>}
						{notice && <div role="status" className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" data-testid="claude-egress-notice"><CheckCircle2 size={14} className="shrink-0" /><span className="min-w-0 [overflow-wrap:anywhere]">{notice}</span></div>}

						<div className="flex flex-wrap items-center justify-end gap-2">
							<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void handleProbe()} data-testid="claude-egress-probe">
								{probing ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} {probing ? "体检中…" : "一键体检"}
							</Button>
							<Button type="submit" size="sm" variant="primary" disabled={busy} data-testid="claude-egress-save">
								{saving ? <Loader2 size={13} className="animate-spin" /> : null} {saving ? "保存中…" : "保存配置"}
							</Button>
						</div>
					</form>

					{isolatedBrowserCard}

					<ClaudeEgressProbeCard
						config={snapshot.config} result={latestProbe} history={snapshot.history}
						probing={probing} locking={locking} clearingHistory={clearingHistory} disabled={disabled}
						hideIp={hideIp} onToggleHideIp={setHideIp}
						onProbe={() => void handleProbe()}
						onLockIp={(res) => void handleLock(res, true)}
						onUnlockIp={() => void handleLock(null, false)}
						onClearHistory={() => void handleClearHistory()}
					/>
				</div>
			)}
		</div>
	);
}
