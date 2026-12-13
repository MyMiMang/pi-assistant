import { LogIn, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bindAntigravityAccountProxy, fetchEgressPool, formatProxyOptionLabel, friendlyEgressError, type EgressSnapshot } from "../egress-api";
import { useStore } from "../store";
import {
	AGY_IMPORT_UNAVAILABLE,
	AgyAccountRow,
	agyAccountError,
	agyAccountsApi,
	classifyAgyGoogleFailure,
	currentIdentityOf,
	currentSubjectOf,
	displayIdentity,
	isCliUnverifiedError,
	isRtImportDeprecatedError,
	type AgyAccountItem,
	type AgyAccountStatus,
	type AgyCliStatusProps,
	type AgyFailureClassification,
	type AgyFailureKind,
	type AgyGoogleLoginStatus,
} from "./AgyAccountRow";
import {
	AGY_DEFAULT_QUOTA_KEY,
	AgyAccountQuotaCard,
	AgyQuotaSummary,
	agyQuotaUnsupportedMessage,
	isOfficialUnsupportedReason,
	sanitizeAntigravityText,
	type AgyQuotaController,
} from "./AgyQuotaPanel";
import { deleteCachedProviderQuota } from "./ProviderQuotaSection";
import { Badge, Button, Help, Select, useConfirm } from "./ui";

const AGY_GOOGLE_ADD_LABEL = "用 Google 登录添加";
type AgySwitchResponse = { ok?: boolean; refreshing?: boolean; email?: string; subject?: string; profileId?: string; label?: string };
type AgyRenameResponse = { ok?: boolean; subject?: string; label?: string; email?: string };
export { classifyAgyGoogleFailure };
export type { AgyAccountItem, AgyAccountStatus, AgyCliStatusProps, AgyFailureClassification, AgyFailureKind };

export function AgyAccountsSection({ disabled, loggedIn, quota, onChanged, cliInfo, refreshTick = 0 }: {
	disabled: boolean; loggedIn?: boolean; quota: AgyQuotaController; onChanged: () => void; cliInfo?: AgyCliStatusProps | null; refreshTick?: number;
}) {
	const [status, setStatus] = useState<AgyAccountStatus | null>();
	const [probeError, setProbeError] = useState("");
	const [apiRtDeprecated, setApiRtDeprecated] = useState(false);
	const [egress, setEgress] = useState<EgressSnapshot | null>(null);
	const [addProxyId, setAddProxyId] = useState("");
	const [bindingSubject, setBindingSubject] = useState<string | null>(null);
	const [bindingNotice, setBindingNotice] = useState("");
	const [bindingError, setBindingError] = useState("");
	const [busy, setBusy] = useState(false);
	const [bgRefreshing, setBgRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [renamingSubject, setRenamingSubject] = useState<string | null>(null);
	const [renamingBusy, setRenamingBusy] = useState(false);
	const [confirmDialog, confirm] = useConfirm();
	const pending = useRef(false);
	const renamePendingRef = useRef(false);
	const statusRequest = useRef(0);
	const egressRequest = useRef(0);
	const mutateSeq = useRef(0);
	const bgRefreshTimer = useRef<number | null>(null);
	const mounted = useRef(true);
	const googleRunning = status?.googleLogin?.state === "running";
	const prevGoogleState = useRef<string | undefined>(undefined);

	const egressVersion = useStore((s) => s.egressVersion);
	const settingsVersion = useStore((s) => s.settingsVersion);
	const settingsVersionRef = useRef(settingsVersion);
	const prevSettingsVersion = useRef(settingsVersion);
	settingsVersionRef.current = settingsVersion;

	const stopBgRefreshing = useCallback(() => {
		if (bgRefreshTimer.current !== null) {
			window.clearTimeout(bgRefreshTimer.current);
			bgRefreshTimer.current = null;
		}
		setBgRefreshing(false);
	}, []);
	const startBgRefreshing = useCallback(() => {
		if (bgRefreshTimer.current !== null) window.clearTimeout(bgRefreshTimer.current);
		setBgRefreshing(true);
		bgRefreshTimer.current = window.setTimeout(() => {
			bgRefreshTimer.current = null;
			setBgRefreshing(false);
		}, 15_000);
	}, []);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			stopBgRefreshing();
		};
	}, [stopBgRefreshing]);

	useEffect(() => {
		if (settingsVersion === prevSettingsVersion.current) return;
		prevSettingsVersion.current = settingsVersion;
		stopBgRefreshing();
	}, [settingsVersion, stopBgRefreshing]);

	const refresh = useCallback(async (signal?: AbortSignal) => {
		const request = ++statusRequest.current;
		let next: AgyAccountStatus | null = null;
		let nextProbeError = "";
		try {
			const result = await agyAccountsApi<AgyAccountStatus>("", undefined, signal);
			if (typeof result?.available === "boolean" && result.current !== undefined && Array.isArray(result.accounts)) {
				next = result;
				setApiRtDeprecated(false);
			}
		} catch (e) {
			if (isRtImportDeprecatedError(e)) setApiRtDeprecated(true);
			else if (isCliUnverifiedError(e)) nextProbeError = "官方 Antigravity 客户端状态探测失败，请检查安装与网络/代理连接后重试。";
		}
		if (!signal?.aborted && request === statusRequest.current) {
			setProbeError(nextProbeError);
			setStatus(next);
		}
		return next;
	}, []);

	const refreshEgress = useCallback(async (signal?: AbortSignal) => {
		const req = ++egressRequest.current;
		try {
			const snap = await fetchEgressPool(signal);
			if (!signal?.aborted && req === egressRequest.current) setEgress(snap.available ? snap : null);
		} catch {
			if (!signal?.aborted && req === egressRequest.current) setEgress(null);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		if (!pending.current) void refresh(controller.signal);
		return () => controller.abort();
	}, [loggedIn, refreshTick, refresh]);
	useEffect(() => {
		const controller = new AbortController();
		void refreshEgress(controller.signal);
		return () => controller.abort();
	}, [refreshEgress, egressVersion, settingsVersion]);
	useEffect(() => {
		if (status?.available && !loggedIn) void quota.reload();
	}, [status?.available, loggedIn, quota.reload]);
	useEffect(() => {
		if (!googleRunning) return;
		const timer = window.setInterval(() => {
			if (!pending.current) void refresh();
		}, 1200);
		return () => window.clearInterval(timer);
	}, [googleRunning, refresh]);
	useEffect(() => {
		const nextState = status?.googleLogin?.state;
		if (prevGoogleState.current === "running" && nextState === "succeeded") {
			deleteCachedProviderQuota("antigravity");
			void quota.reload();
			void refreshEgress();
			onChanged();
		}
		prevGoogleState.current = nextState;
	}, [status?.googleLogin?.state, quota.reload, refreshEgress, onChanged]);

	const egressActive = Boolean(egress?.available && egress.bindings.antigravity.enabled && egress.proxies.length > 0);
	const proxyOptions = useMemo(() => {
		if (!egressActive || !egress) return [];
		const defNode = egress.proxies.find((p) => p.id === egress.bindings.antigravity.proxyId) ?? null;
		const defLabel = defNode ? (defNode.name.trim() || `${defNode.host}:${defNode.port}`) : "未选默认节点";
		return [
			{ value: "", label: `跟随反重力默认（${defLabel}）` },
			...egress.proxies.map((p) => ({ value: p.id, label: formatProxyOptionLabel(p) })),
		];
	}, [egressActive, egress]);

	useEffect(() => {
		if (addProxyId && egress && !egress.proxies.some((p) => p.id === addProxyId)) setAddProxyId("");
	}, [addProxyId, egress]);

	useEffect(() => {
		if (!renamingSubject) return;
		if (!status?.available || !status.accounts.some((a) => a.subject === renamingSubject && a.source !== "rt")) {
			setRenamingSubject(null);
		}
	}, [renamingSubject, status]);

	const handleAccountProxyChange = async (subject: string, label: string, proxyId: string | null) => {
		if (disabled || busy || googleRunning || bindingSubject !== null || renamePendingRef.current) return;
		stopBgRefreshing();
		setBindingSubject(subject);
		setBindingNotice("");
		setBindingError("");
		try {
			const res = await bindAntigravityAccountProxy(subject, proxyId);
			setEgress((cur) => (cur ? { ...cur, bindings: { ...cur.bindings, antigravity: res.binding } } : cur));
			const targetLabel = proxyId ? (egress?.proxies.find((p) => p.id === proxyId)?.name || "指定固定代理") : "跟随反重力默认";
			setBindingNotice(`已更新 ${label} 的代理绑定为「${targetLabel}」。`);
			void quota.reload();
			onChanged();
			void refreshEgress();
		} catch (e) {
			setBindingError(friendlyEgressError(e, "bindAccount"));
		} finally {
			setBindingSubject(null);
		}
	};

	const handleAccountRename = async (subject: string, label: string): Promise<string | null> => {
		if (disabled || busy || googleRunning || renamePendingRef.current) return "当前状态暂不可修改备注名。";
		renamePendingRef.current = true;
		setRenamingBusy(true);
		try {
			const res = await agyAccountsApi<AgyRenameResponse>("/rename", { subject, label });
			if (!mounted.current) return null;
			const nextLabel = sanitizeAntigravityText(res?.label) || sanitizeAntigravityText(label);
			const nextEmail = sanitizeAntigravityText(res?.email) || nextLabel;
			const targetSub = sanitizeAntigravityText(res?.subject) || subject;
			setStatus((cur) => {
				if (!cur) return cur;
				const accounts = cur.accounts.map((item) => (
					item.subject === subject || item.subject === targetSub || item.profileId === targetSub
						? { ...item, label: nextLabel, email: nextEmail }
						: item
				));
				const curSub = currentSubjectOf(cur.current);
				const isCurrent = curSub === subject || curSub === targetSub;
				const current = isCurrent && typeof cur.current === "object" && cur.current !== null
					? { ...cur.current, label: nextLabel, email: nextEmail }
					: cur.current;
				return { ...cur, current, accounts };
			});
			setRenamingSubject(null);
			onChanged();
			return null;
		} catch (e) {
			return agyAccountError(e, "rename");
		} finally {
			renamePendingRef.current = false;
			if (mounted.current) setRenamingBusy(false);
		}
	};

	const cliAcpRequired = cliInfo?.reason === "acp_required";
	const rtDeprecated = cliInfo?.legacy?.rtImport === "deprecated" || apiRtDeprecated;
	const officialQuotaUnsupported = cliInfo?.quota?.available === false || isOfficialUnsupportedReason(quota.unsupportedReason);
	const quotaServiceUnavailable = quota.unsupportedReason === "import_unavailable";
	const canAdd = status?.available === true && status.canAdd !== false && status.addReason !== "cli_not_installed" && status.addReason !== "protected_storage_unavailable";
	const canGoogleLogin = canAdd && status?.canGoogleLogin !== false && !cliAcpRequired;
	const canSwitch = status?.available === true && status.canSwitch !== false;

	const mutate = async (...[operation, payload]:
		| ["switch-google" | "remove", { subject: string }]
		| ["google-login/cancel", Record<string, never>]
		| ["google-login/start", { proxyId?: string | null }]) => {
		if (pending.current || renamePendingRef.current || disabled || status?.available !== true || (operation === "switch-google" && !canSwitch) || (operation === "google-login/start" && !canGoogleLogin)) return;
		if (operation !== "google-login/cancel") setRenamingSubject(null);
		const fastSwitch = operation === "switch-google";
		const opSeq = ++mutateSeq.current;
		const settingsVerBefore = settingsVersionRef.current;
		stopBgRefreshing();
		pending.current = true;
		setBusy(true);
		setError("");
		let changed = false;
		let switchResult: AgySwitchResponse | null = null;
		try {
			if (fastSwitch) {
				switchResult = await agyAccountsApi<AgySwitchResponse>("/switch-google", payload);
			} else if (operation === "google-login/start") {
				const res = await agyAccountsApi<AgyGoogleLoginStatus | { started?: boolean }>("/google-login/start", payload);
				if (res && "state" in res && res.state === "running") {
					setStatus((cur) => (cur ? { ...cur, googleLogin: { state: "running" } } : cur));
				}
			} else if (operation === "google-login/cancel") {
				const res = await agyAccountsApi<AgyGoogleLoginStatus>("/google-login/cancel", payload);
				if (res?.state === "cancelled") setStatus((cur) => (cur ? { ...cur, googleLogin: { state: "cancelled" } } : cur));
			} else {
				await agyAccountsApi("/remove", payload);
			}
			changed = true;
		} catch (e) {
			if (isRtImportDeprecatedError(e)) setApiRtDeprecated(true);
			setError(agyAccountError(e, operation));
		} finally {
			if (fastSwitch) {
				statusRequest.current++;
				const expectedSubject = typeof switchResult?.subject === "string" && switchResult.subject ? switchResult.subject : payload.subject;
				if (changed) {
					deleteCachedProviderQuota("antigravity");
					setStatus((cur) => {
						if (!cur) return cur;
						const matched = cur.accounts.find((a) => a.subject === expectedSubject || a.profileId === expectedSubject || a.subject === payload.subject);
						const nextEmail = sanitizeAntigravityText(typeof switchResult?.email === "string" && switchResult.email ? switchResult.email : matched?.email ?? "");
						const nextLabel = sanitizeAntigravityText(typeof switchResult?.label === "string" && switchResult.label ? switchResult.label : matched?.label ?? "");
						const fallbackEmail = nextEmail || nextLabel || expectedSubject;
						return typeof cur.current === "string"
							? { ...cur, current: expectedSubject }
							: fallbackEmail
								? { ...cur, current: { subject: expectedSubject, email: fallbackEmail, ...(nextLabel ? { label: nextLabel } : {}) } }
								: cur;
					});
					if (switchResult?.refreshing === true && settingsVersionRef.current === settingsVerBefore) startBgRefreshing();
				}
				pending.current = false;
				setBusy(false);
				void refresh().then((refreshed) => {
					if (!mounted.current || opSeq !== mutateSeq.current) return;
					if (changed && !refreshed) setError("未能刷新账号列表，请重新打开查看。");
					else if (changed && currentSubjectOf(refreshed?.current) !== expectedSubject) setError(agyAccountError(null, operation));
				});
				if (changed) {
					void quota.reload();
					void refreshEgress();
				}
				onChanged();
			} else {
				if (changed) deleteCachedProviderQuota("antigravity");
				const refreshed = await refresh();
				if (changed && !refreshed && !probeError) setError("未能刷新账号列表，请重新打开查看。");
				pending.current = false;
				setBusy(false);
				if (changed && operation === "remove") {
					void quota.reload();
					void refreshEgress();
					onChanged();
				}
			}
		}
	};

	const currentSub = currentSubjectOf(status?.current);
	const currentIdObj = currentIdentityOf(status);
	const officialProfileLabel = sanitizeAntigravityText(cliInfo?.account?.label) || sanitizeAntigravityText(cliInfo?.account?.profileId);
	const currentText = displayIdentity(currentIdObj) || officialProfileLabel || (status?.available ? (loggedIn ? "Google 账号登录" : "未登录") : (loggedIn ? "官方 Google 登录" : "未登录"));
	const defaultQuota = quota.data?.quotas[AGY_DEFAULT_QUOTA_KEY];
	const showDefaultQuota = !officialQuotaUnsupported && !quotaServiceUnavailable && status?.available === true && ((!currentSub && !!loggedIn) || !!defaultQuota);
	const failedInfo = status?.googleLogin?.state === "failed" ? classifyAgyGoogleFailure(status.googleLogin.code) : null;
	const hasCurrentAccountRow = Boolean(status?.available && status.accounts.some((a) => (a.profileId ?? a.subject) === currentSub || a.subject === currentSub));
	return (
		<>
			<section className="space-y-3 border-t border-line pt-4 text-sm" data-testid="agy-accounts-section" aria-label="账号管理" aria-busy={busy}>
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<h3 className="font-medium">账号管理</h3>
							{!!status?.accounts.length && <Badge tone="zinc">{status.accounts.length}</Badge>}
							<Help>在 Pi 私有目录内管理多个 Antigravity 官方 Google 账号并随时切换，不动你电脑上单独打开的 Antigravity。历史 RT 记录只读展示；当前使用中的账号不能移除。</Help>
						</div>
						<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-mut">
							<p className="break-all">当前账号：{currentText}{googleRunning ? "（正在 Google 登录…）" : ""}</p>
							{bgRefreshing && (
								<span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-[11px] text-mut2" data-testid="agy-bg-refreshing">
									<RefreshCw size={11} aria-hidden="true" className="shrink-0 animate-spin opacity-75 [animation-duration:1.8s] motion-reduce:animate-none" />
									<span>正在后台刷新模型与额度…</span>
								</span>
							)}
						</div>
					</div>
					{status?.available === true && <div className="flex flex-wrap items-center gap-1.5">
						{!officialQuotaUnsupported && !quotaServiceUnavailable && (
							<Button size="sm" variant="outline" disabled={disabled || busy || googleRunning || quota.refreshing !== null} onClick={() => void quota.refreshAll()} data-testid="agy-quota-refresh-all">
								<RefreshCw size={12} className={quota.refreshing === "all" ? "animate-spin motion-reduce:animate-none" : undefined} />{quota.refreshing === "all" ? "刷新中…" : "刷新全部额度"}
							</Button>
						)}
						{canGoogleLogin && !googleRunning && (
							<Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void mutate("google-login/start", egressActive ? { proxyId: addProxyId || null } : {})} data-testid="agy-google-login-add">
								<LogIn size={13} /> {AGY_GOOGLE_ADD_LABEL}
							</Button>
						)}
					</div>}
				</div>
				{egressActive && status?.available === true && canGoogleLogin && !googleRunning && (
					<div className="flex flex-wrap items-center gap-2 rounded-lg border border-line/70 bg-hover/25 px-2.5 py-2 text-xs">
						<span className="shrink-0 font-medium text-mut">新增账号代理（可选）</span>
						<Select value={addProxyId} ariaLabel="新增账号绑定代理 IP" testId="agy-add-account-proxy" disabled={disabled || busy} className="!h-7 min-w-[200px] flex-1 !text-[11px]" menuMinWidth={240} options={proxyOptions} onChange={setAddProxyId} />
					</div>
				)}
				{egressActive && status?.available === true && (canGoogleLogin || googleRunning) && (
					<p className="rounded-lg border border-sky-500/25 bg-sky-500/5 px-2.5 py-1.5 text-[11px] leading-relaxed text-sky-900 dark:text-sky-200" data-testid="agy-google-login-egress-tip">
						建议在上方专属隔离浏览器中完成 Google 授权，避免串到日常浏览器和电脑梯子。
					</p>
				)}
				{bindingNotice && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400" data-testid="agy-account-proxy-feedback">{bindingNotice}</p>}
				{bindingError && <p role="alert" className="text-xs text-red-500" data-testid="agy-account-proxy-error">{bindingError}</p>}
				{(officialQuotaUnsupported || quotaServiceUnavailable) && status?.available === true && (
					<p className="text-xs text-mut2" data-testid="agy-accounts-quota-unsupported">{agyQuotaUnsupportedMessage(quotaServiceUnavailable ? "import_unavailable" : (cliInfo?.quota?.reason ?? quota.unsupportedReason ?? "official_unsupported"))}</p>
				)}
				{!officialQuotaUnsupported && !quotaServiceUnavailable && quota.notice && <p role="status" className="text-xs text-mut2">{quota.notice}</p>}
				{!officialQuotaUnsupported && !quotaServiceUnavailable && quota.requestError && <p className="text-xs text-mut2">{quota.requestError}</p>}
				{showDefaultQuota && (
					<div className="rounded-lg border border-line p-2.5" data-testid={!currentSub ? "agy-quota-summary" : undefined}>
						<div className="text-xs text-mut">{!currentSub ? "默认官方登录（当前使用）" : "默认官方登录"}</div>
						<AgyAccountQuotaCard item={defaultQuota} loading={quota.loading} refreshing={quota.refreshing === "current" || quota.refreshing === "all"} disabled={disabled || busy || googleRunning || quota.refreshing !== null} onRefresh={!currentSub ? () => void quota.refreshCurrent() : undefined} />
					</div>
				)}
				{status === undefined ? <p role="status" className="text-mut">正在读取账号…</p> : probeError ? (
					<div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" data-testid="agy-probe-error">
						<span>{probeError}</span>
						<Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>重试读取</Button>
					</div>
				) : status?.available !== true ? (
					status?.addReason === "protected_storage_unavailable" ? (
						<p className="text-mut">安全存储不可用，暂不能管理多账号。原登录不受影响。</p>
					) : (
						<div className="space-y-1 rounded-lg border border-line/80 bg-hover/25 px-3 py-2 text-xs" data-testid="agy-accounts-disabled">
							<div className="text-fg">{officialProfileLabel ? `当前官方档案：${officialProfileLabel}` : AGY_IMPORT_UNAVAILABLE}</div>
							<p className="text-[11px] text-mut2">{cliAcpRequired ? "当前 CLI 版本过旧且无法提供 ACP，请先在上方主卡片完成升级，暂不能发起登录。" : rtDeprecated ? "旧版 RT 导入已停用，旧配置与旧对话保留；请使用官方 Google 登录。" : "多账号档案未启用，可使用上方 Antigravity 主卡片官方登录。"}</p>
						</div>
					)
				) : (
					<>
						{!canAdd && <p className="text-xs text-mut">{status.addReason === "cli_not_installed" ? "请先安装 Antigravity，再添加或切换账号。" : status.addReason === "protected_storage_unavailable" ? "安全存储不可用，暂不能添加账号。" : "当前环境暂不支持新增多账号。"}</p>}
						{status.accounts.length > 0 ? (
							<ul className="grid grid-cols-1 gap-3 @[1080px]:grid-cols-2" aria-label="官方档案与账号列表">
								{status.accounts.map((account) => {
									const accId = account.profileId ?? account.subject;
									const current = currentSub === accId || currentSub === account.subject;
									const accLabel = displayIdentity(account);
									return (
										<AgyAccountRow
											key={account.subject}
											account={account}
											current={current}
											disabled={disabled || busy || googleRunning}
											canSwitch={canSwitch}
											canGoogleLogin={canGoogleLogin}
											egressActive={egressActive}
											boundProxyId={egress?.bindings.antigravity.accountProxyIds?.[account.subject] ?? ""}
											proxyOptions={proxyOptions}
											bindingBusy={bindingSubject !== null}
											renaming={renamingSubject === account.subject}
											renameBusy={renamingBusy}
											quotaItem={quota.data?.quotas[account.subject]}
											quotaLoading={quota.loading}
											quotaRefreshingThis={quota.refreshing === account.subject || quota.refreshing === "all"}
											quotaRefreshingAny={quota.refreshing !== null}
											showQuota={!officialQuotaUnsupported && !quotaServiceUnavailable}
											onReauth={() => void mutate("google-login/start", egressActive ? { proxyId: (egress?.bindings.antigravity.accountProxyIds?.[account.subject] ?? "") || addProxyId || null } : {})}
											onSwitch={() => void mutate("switch-google", { subject: account.subject })}
											onRemove={async () => {
												if (await confirm({ title: "移除账号？", body: <span className="break-all">确定移除 {accLabel}？</span>, ok: "移除", danger: true })) {
													await mutate("remove", { subject: account.subject });
												}
											}}
											onProxyChange={(v) => void handleAccountProxyChange(account.subject, accLabel, v)}
											onRefreshQuota={() => void quota.refreshSubject(account.subject)}
											onStartRename={() => setRenamingSubject(account.subject)}
											onCancelRename={() => setRenamingSubject((cur) => (cur === account.subject ? null : cur))}
											onRename={handleAccountRename}
										/>
									);
								})}
							</ul>
						) : <p className="text-mut">还没有添加的官方账号。</p>}
						{status.googleLogin?.state === "succeeded" && status.googleLogin.email && (
							<p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">已添加账号 {sanitizeAntigravityText(status.googleLogin.email)}，可随时点「改名」设置备注；点击上方「切换到此账号」即可启用。</p>
						)}
						{status.googleLogin?.state === "cancelled" && !error && (
							<p role="status" className="text-xs text-mut">已取消 Google 登录。</p>
						)}
						{failedInfo && !error && (
							<div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-2 text-xs text-red-700 dark:text-red-300" data-testid="agy-google-login-failed" data-failure-kind={failedInfo.kind}>
								<span>{failedInfo.message}</span>
								{failedInfo.needsReauth && canGoogleLogin && !googleRunning && (
									<Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void mutate("google-login/start", egressActive ? { proxyId: addProxyId || null } : {})}>重新授权</Button>
								)}
							</div>
						)}
						{canAdd && googleRunning && (
							<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-hover/40 p-2.5 text-xs">
								<span role="status" className="text-mut">正在通过官方登录添加账号，请在打开的窗口中完成授权…</span>
								<Button size="sm" variant="outline" disabled={busy} onClick={() => void mutate("google-login/cancel", {})}>取消登录</Button>
							</div>
						)}
					</>
				)}
				{busy && <p role="status" className="text-mut">正在处理…</p>}
				{error && <p role="alert" className="text-red-500" data-testid="agy-accounts-error">{error}</p>}
				{loggedIn && !showDefaultQuota && !hasCurrentAccountRow && (
					officialQuotaUnsupported || quotaServiceUnavailable ? (
						<div className="space-y-1 border-t border-line pt-2.5 text-xs" data-testid="agy-quota-summary" data-status="unavailable" data-reason={quotaServiceUnavailable ? "import_unavailable" : (cliInfo?.quota?.reason ?? quota.unsupportedReason ?? "official_unsupported")}>
							<div className="text-[11.5px] font-medium text-mut">实时额度</div>
							<div className="text-[11.5px] text-mut2">{agyQuotaUnsupportedMessage(quotaServiceUnavailable ? "import_unavailable" : (cliInfo?.quota?.reason ?? quota.unsupportedReason ?? "official_unsupported"))}</div>
						</div>
					) : (
						<AgyQuotaSummary quota={quota} disabled={disabled || busy} />
					)
				)}
			</section>
			{confirmDialog}
		</>
	);
}
