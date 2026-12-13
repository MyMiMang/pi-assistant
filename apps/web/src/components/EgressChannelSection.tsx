/**
 * Claude Code / Antigravity 共用固定代理渠道配置面板骨架（彻底消除双渠道重复代码）：
 * - 管理 /api/egress 加载、WS egressVersion / claudeEgressVersion / settingsVersion 实时刷新；
 * - 统一渲染折叠摘要条、防泄露锁死提示、EgressBindingControls、隔离浏览器卡片与 EgressPoolProbeSummary。
 */
import { ChevronDown, Shield } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../api";
import {
	fetchEgressPool,
	friendlyEgressError,
	isBindingDraftDirty,
	lockProxyNode,
	maskIpAddress,
	normalizeIsolatedBrowserStatus,
	probeProxyNode,
	type ChannelEgressBinding,
	type ClaudeLoginBrowserStatus,
	type EgressChannel,
	type EgressSnapshot,
	type IsolatedBrowserStatus,
	type PoolProbeResult,
} from "../egress-api";
import { useSettingsDirtyGuard } from "../settings-dirty";
import { useStore } from "../store";
import { EgressBindingControls } from "./EgressBindingControls";
import { EgressPoolProbeSummary } from "./EgressPoolProbeSummary";
import { Badge, Button, Help, cx } from "./ui";

export interface ChannelBrowserCardRenderProps<T extends string> {
	status?: IsolatedBrowserStatus | ClaudeLoginBrowserStatus;
	proxyEnabled: boolean;
	isDirty: boolean;
	disabled: boolean;
	busy: boolean;
	openingTarget: T | null;
	closing: boolean;
	clearingProfile: boolean;
	error: string;
	notice: string;
	onOpenBrowser: (target: T) => void | Promise<unknown>;
	onCloseBrowser: () => void | Promise<unknown>;
	onClearProfile: () => void | Promise<unknown>;
}

export interface EgressChannelSectionProps<T extends string> {
	channel: EgressChannel;
	testIdPrefix: "claude-egress" | "agy-egress";
	sectionTitle: string;
	sectionHelp: string;
	enableTitle: string;
	enableDesc: string;
	selectLabel: string;
	syncTzTitle: string;
	syncTzDesc: string;
	concurrencyLabel: string;
	emptyProxyError: string;
	savedOnMsg: string;
	savedOffMsg: string;
	probeOkMsg: string;
	probeWarnMsg: string;
	disabled?: boolean;
	onChanged?: () => void | Promise<unknown>;
	renderLockedNotice?: (proxyReady: boolean) => ReactNode;
	saveBinding: (binding: Partial<ChannelEgressBinding>) => Promise<{ ok: boolean; binding: ChannelEgressBinding }>;
	browserOpen: (target: T) => Promise<{ browser?: IsolatedBrowserStatus; loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus }>;
	browserClose: () => Promise<{ browser?: IsolatedBrowserStatus; loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus }>;
	browserClearProfile: () => Promise<{ browser?: IsolatedBrowserStatus; loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus }>;
	formatBrowserError: (err: unknown, op: "openBrowser" | "closeBrowser" | "clearBrowserProfile") => string;
	browserOpenMsg: string;
	browserCloseMsg: string;
	browserClearMsg: string;
	renderBrowserCard: (props: ChannelBrowserCardRenderProps<T>) => ReactNode;
}

function toDraft(b: ChannelEgressBinding): ChannelEgressBinding {
	return {
		enabled: b.enabled,
		proxyId: b.proxyId,
		lockExitIp: b.lockExitIp,
		blockUnsupportedRegion: b.blockUnsupportedRegion,
		syncTimezoneLang: b.syncTimezoneLang,
		maxConcurrency: b.maxConcurrency,
	};
}


export function useEgressPoolSync({
	onLoaded,
	silentNotFound = false,
}: {
	onLoaded?: (data: EgressSnapshot) => void;
	silentNotFound?: boolean;
}) {
	const [snapshot, setSnapshot] = useState<EgressSnapshot | undefined>(undefined);
	const [unavailable, setUnavailable] = useState(false);
	const [loading, setLoading] = useState(true);
	const [loadErr, setLoadErr] = useState("");
	const loadSeqRef = useRef(0);
	const mountedRef = useRef(true);
	const onLoadedRef = useRef(onLoaded);
	onLoadedRef.current = onLoaded;

	const egressVersion = useStore((s) => s.egressVersion);
	const claudeEgressVersion = useStore((s) => s.claudeEgressVersion);
	const settingsVersion = useStore((s) => s.settingsVersion);
	const initialWsRef = useRef({ egress: egressVersion, claude: claudeEgressVersion, settings: settingsVersion });

	const load = useCallback(async (signal?: AbortSignal) => {
		const seq = ++loadSeqRef.current;
		try {
			const data = await fetchEgressPool(signal);
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			setUnavailable(!data.available);
			setLoadErr("");
			setSnapshot(data);
			onLoadedRef.current?.(data);
			return data;
		} catch (err) {
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			if (silentNotFound && err instanceof ApiError && err.status === 404) {
				setUnavailable(true);
				return null;
			}
			if (!(err instanceof DOMException && err.name === "AbortError")) {
				setLoadErr(friendlyEgressError(err, "load"));
			}
			return null;
		} finally {
			if (mountedRef.current && !signal?.aborted && seq === loadSeqRef.current) setLoading(false);
		}
	}, [silentNotFound]);

	useEffect(() => {
		mountedRef.current = true;
		const ctrl = new AbortController();
		void load(ctrl.signal);
		return () => {
			mountedRef.current = false;
			ctrl.abort();
		};
	}, [load]);

	useEffect(() => {
		const prev = initialWsRef.current;
		if (prev.egress === egressVersion && prev.claude === claudeEgressVersion && prev.settings === settingsVersion) return;
		initialWsRef.current = { egress: egressVersion, claude: claudeEgressVersion, settings: settingsVersion };
		void load();
	}, [egressVersion, claudeEgressVersion, settingsVersion, load]);

	return { snapshot, setSnapshot, unavailable, loading, loadErr, loadSeqRef, mountedRef, load };
}

export function EgressChannelSection<T extends string>(props: EgressChannelSectionProps<T>) {
	const [draft, setDraft] = useState<ChannelEgressBinding | null>(null);
	const [open, setOpen] = useState(false);
	const [hideIp, setHideIp] = useState(false);
	const [actionErr, setActionErr] = useState("");
	const [notice, setNotice] = useState("");
	const [saving, setSaving] = useState(false);
	const [probing, setProbing] = useState(false);
	const [locking, setLocking] = useState(false);
	const [openingTarget, setOpeningTarget] = useState<T | null>(null);
	const [closingBrowser, setClosingBrowser] = useState(false);
	const [clearingProfile, setClearingProfile] = useState(false);
	const [browserErr, setBrowserErr] = useState("");
	const [browserNotice, setBrowserNotice] = useState("");

	const dirtyRef = useRef(false);
	const userToggledRef = useRef(false);
	const initOpenRef = useRef(false);
	const propsRef = useRef(props);
	propsRef.current = props;

	const { snapshot, setSnapshot, unavailable, loadErr, loadSeqRef, mountedRef, load } = useEgressPoolSync({
		silentNotFound: true,
		onLoaded: (data) => {
			const binding = data.bindings[propsRef.current.channel];
			if (!dirtyRef.current) setDraft(toDraft(binding));
			if (!initOpenRef.current) {
				initOpenRef.current = true;
				const probe = binding.proxyId ? data.probes[binding.proxyId] : null;
				if (!userToggledRef.current) setOpen(Boolean(binding.enabled || probe));
			}
		},
	});

	const binding = snapshot?.bindings[props.channel];
	const isDirty = Boolean(draft && binding && isBindingDraftDirty(draft, binding));
	useSettingsDirtyGuard(
		`egress-${props.channel}`,
		props.channel === "claude" ? "Claude 固定代理" : "Antigravity 固定代理",
		!unavailable && isDirty,
	);

	if (unavailable) return null;

	const disabled = Boolean(props.disabled);
	const browserKey = props.channel === "claude" ? "claudeBrowser" : "antigravityBrowser";

	const patchDraft = (patch: Partial<ChannelEgressBinding>) => {
		dirtyRef.current = true;
		setActionErr("");
		setNotice("");
		setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
	};

	const handleSave = async (e: FormEvent) => {
		e.preventDefault();
		const p = propsRef.current;
		if (!draft || saving || disabled) return;
		if (draft.enabled && !draft.proxyId) {
			setActionErr(p.emptyProxyError);
			return;
		}
		setSaving(true);
		setActionErr("");
		setNotice("");
		try {
			const res = await p.saveBinding(draft);
			loadSeqRef.current++;
			dirtyRef.current = false;
			if (!mountedRef.current) return;
			setSnapshot((cur) => {
				if (!cur) return cur;
				const prevBrowser = cur[browserKey];
				return {
					...cur,
					bindings: {
						...cur.bindings,
						[p.channel]: p.channel === "antigravity"
							? { ...cur.bindings.antigravity, ...res.binding }
							: res.binding,
					},
					[browserKey]: prevBrowser
						? { ...prevBrowser, active: false, mode: prevBrowser.mode === "unavailable" ? "unavailable" : "idle", purpose: "idle", targetUrl: undefined }
						: prevBrowser,
				};
			});
			setDraft(toDraft(res.binding));
			setBrowserErr("");
			setNotice(res.binding.enabled ? p.savedOnMsg : p.savedOffMsg);
			await Promise.resolve(p.onChanged?.());
			void load();
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyEgressError(err, "saveBinding"));
		} finally {
			if (mountedRef.current) setSaving(false);
		}
	};

	const handleProbe = async () => {
		const p = propsRef.current;
		const targetProxyId = draft?.proxyId ?? snapshot?.bindings[p.channel].proxyId;
		if (!snapshot || !targetProxyId || probing || disabled) return;
		setOpen(true);
		setActionErr("");
		setNotice("");
		setProbing(true);
		try {
			const res = await probeProxyNode(targetProxyId);
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, probes: { ...cur.probes, [targetProxyId]: res.result } } : cur));
			const ok = p.channel === "claude" ? res.result.claudeOk : res.result.antigravityOk;
			setNotice(ok ? p.probeOkMsg : p.probeWarnMsg);
			void load();
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyEgressError(err, "probeProxy"));
		} finally {
			if (mountedRef.current) setProbing(false);
		}
	};

	const handleLock = async (probe: PoolProbeResult | null, enableLock: boolean) => {
		const p = propsRef.current;
		const targetProxyId = draft?.proxyId ?? snapshot?.bindings[p.channel].proxyId;
		if (!snapshot || !targetProxyId || locking || disabled) return;
		setLocking(true);
		setActionErr("");
		setNotice("");
		try {
			const req = enableLock && probe?.exitIp
				? { ip: probe.exitIp, country: probe.country, region: probe.region, timezone: probe.timezone }
				: { ip: null };
			const res = await lockProxyNode(targetProxyId, req);
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, proxies: cur.proxies.map((x) => (x.id === targetProxyId ? res.proxy : x)) } : cur));
			if (enableLock && draft && !draft.lockExitIp) {
				const bRes = await p.saveBinding({ ...draft, lockExitIp: true });
				dirtyRef.current = false;
				setDraft(toDraft(bRes.binding));
			}
			setNotice(req.ip ? "已锁定该代理节点出口 IP，后续发生 IP 漂移将自动熔断拦截。" : "已解除该节点的出口 IP 锁定。");
			void load();
		} catch (err) {
			if (mountedRef.current) setActionErr(friendlyEgressError(err, "lockProxy"));
		} finally {
			if (mountedRef.current) setLocking(false);
		}
	};

	const runBrowser = async (
		fn: () => Promise<{ browser?: IsolatedBrowserStatus; loginBrowser?: ClaudeLoginBrowserStatus | IsolatedBrowserStatus }>,
		op: "openBrowser" | "closeBrowser" | "clearBrowserProfile",
		okMsg: string,
		setBusy: (b: boolean) => void,
	) => {
		if (!snapshot || disabled || openingTarget || closingBrowser || clearingProfile) return;
		setBusy(true);
		setBrowserErr("");
		setBrowserNotice("");
		try {
			const res = await fn();
			if (!mountedRef.current) return;
			const nextBrowser = res.browser ?? res.loginBrowser;
			setSnapshot((cur) => (cur && nextBrowser ? { ...cur, [browserKey]: nextBrowser } : cur));
			setBrowserNotice(okMsg);
			void load();
		} catch (err) {
			if (mountedRef.current) setBrowserErr(propsRef.current.formatBrowserError(err, op));
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	};

	const activeProxyId = draft?.proxyId ?? binding?.proxyId ?? null;
	const selectedProxy = snapshot?.proxies.find((p) => p.id === activeProxyId) ?? null;
	const latestProbe = (activeProxyId ? snapshot?.probes?.[activeProxyId] : null) ?? null;
	const browserStatus = snapshot?.[browserKey];
	const browserNorm = normalizeIsolatedBrowserStatus(browserStatus);
	const proxyReady = Boolean(binding?.enabled && binding?.proxyId);
	const lockedDisplay = selectedProxy?.lockedIp ? (hideIp ? maskIpAddress(selectedProxy.lockedIp) : selectedProxy.lockedIp) : null;
	const bridgeActive = Boolean(binding?.proxyId && snapshot?.activeProxyIds?.includes(binding.proxyId));
	const probeOk = latestProbe ? (props.channel === "claude" ? latestProbe.claudeOk : latestProbe.antigravityOk) : true;

	const browserCard = props.renderBrowserCard({
		status: browserStatus,
		proxyEnabled: proxyReady,
		isDirty,
		disabled,
		busy: saving || probing || locking,
		openingTarget,
		closing: closingBrowser,
		clearingProfile,
		error: browserErr,
		notice: browserNotice,
		onOpenBrowser: (target) => runBrowser(() => propsRef.current.browserOpen(target), "openBrowser", propsRef.current.browserOpenMsg, (b) => setOpeningTarget(b ? target : null)),
		onCloseBrowser: () => runBrowser(() => propsRef.current.browserClose(), "closeBrowser", propsRef.current.browserCloseMsg, setClosingBrowser),
		onClearProfile: () => runBrowser(() => propsRef.current.browserClearProfile(), "clearBrowserProfile", propsRef.current.browserClearMsg, setClearingProfile),
	});

	const lockedBanner = props.renderLockedNotice?.(proxyReady);

	return (
		<div className="border-t border-line pt-2.5 text-xs" data-testid={`${props.testIdPrefix}-section`}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<Shield size={14} className="shrink-0 text-mut" aria-hidden="true" />
					<span className="font-semibold text-fg">{props.sectionTitle}</span>
					<Help>{props.sectionHelp}</Help>
					{binding && (!proxyReady ? <Badge tone="zinc">未启用</Badge> : !binding.lockExitIp || !lockedDisplay ? <Badge tone="sky">已启用 · 未锁定</Badge> : null)}
					{binding?.lockExitIp && lockedDisplay && <Badge tone={proxyReady ? "green" : "amber"}>已锁定 {lockedDisplay}</Badge>}
					{bridgeActive && <Badge tone="green">代理桥运行中</Badge>}
					{latestProbe && !probeOk && proxyReady && <Badge tone="red">存在拦截风险</Badge>}
				</div>
				<button
					type="button"
					aria-expanded={open}
					onClick={() => {
						userToggledRef.current = true;
						setOpen((v) => !v);
					}}
					className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-mut hover:bg-hover hover:text-fg"
					data-testid={`${props.testIdPrefix}-toggle`}
				>
					<span>{open ? "收起" : "展开配置"}</span>
					<ChevronDown size={14} className={cx("transition-transform", open && "rotate-180")} aria-hidden="true" />
				</button>
			</div>

			{!open && snapshot && (proxyReady || browserNorm.isActive || browserNorm.profileExists) && (
				<div className="mt-2 space-y-2">{lockedBanner}{browserCard}</div>
			)}

			{loadErr && !snapshot && (
				<div role="alert" className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
					<span>{loadErr}</span>
					<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button>
				</div>
			)}

			{open && snapshot && draft && (
				<div className="mt-3 space-y-3" data-testid={`${props.testIdPrefix}-body`}>
					{lockedBanner}
					<EgressBindingControls
						testIdPrefix={props.testIdPrefix}
						enableTitle={props.enableTitle}
						enableDesc={props.enableDesc}
						selectLabel={props.selectLabel}
						syncTzTitle={props.syncTzTitle}
						syncTzDesc={props.syncTzDesc}
						concurrencyLabel={props.concurrencyLabel}
						proxies={snapshot.proxies}
						draft={draft}
						selectedProxy={selectedProxy}
						latestProbe={latestProbe}
						busy={disabled || saving || probing || locking}
						probing={probing}
						saving={saving}
						hideIp={hideIp}
						actionErr={actionErr}
						notice={notice}
						onPatchDraft={patchDraft}
						onManagePool={() => useStore.getState().set({ settings: "egress" })}
						onProbe={() => void handleProbe()}
						onSave={(e) => void handleSave(e)}
						onLockNodeQuick={latestProbe?.exitIp ? () => void handleLock(latestProbe, true) : undefined}
						onUnlockNode={selectedProxy?.lockedIp ? () => void handleLock(null, false) : undefined}
					/>

					{browserCard}

					{selectedProxy && (
						<EgressPoolProbeSummary
							scope={props.channel}
							result={latestProbe}
							lockedIp={selectedProxy.lockedIp}
							lockEnabled={draft.lockExitIp}
							probing={probing}
							locking={locking}
							disabled={disabled}
							hideIp={hideIp}
							testId={`${props.testIdPrefix}-probe-card`}
							onToggleHideIp={setHideIp}
							onProbe={() => void handleProbe()}
							onLockIp={(res) => void handleLock(res, true)}
							onUnlockIp={() => void handleLock(null, false)}
						/>
					)}
				</div>
			)}
		</div>
	);
}
