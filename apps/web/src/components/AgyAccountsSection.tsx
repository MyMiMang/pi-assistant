import { LogIn, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "../api";
import {
	bindAntigravityAccountProxy,
	fetchEgressPool,
	formatProxyOptionLabel,
	friendlyEgressError,
	type EgressSnapshot,
} from "../egress-api";
import { useStore } from "../store";
import { AGY_ACCOUNTS_URL, AGY_DEFAULT_QUOTA_KEY, AgyAccountQuotaCard, AgyQuotaSummary, isLocalAgyPage, type AgyQuotaController } from "./AgyQuotaPanel";
import { Badge, Button, Help, Input, Select, cx, useConfirm } from "./ui";

const AGY_IMPORT_UNAVAILABLE = "此版本暂不支持多账号管理，请使用原来的登录方式。";
const AGY_IMPORT_LABEL = "用 RT 导入账号";
const AGY_GOOGLE_ADD_LABEL = "用 Google 登录添加";
const AGY_ACCOUNT_STATES = { ready: "可用", invalid: "已失效", unknown: "状态未知" } as const;
type AgyIdentity = { subject: string; email: string };
type AgySwitchResponse = { email?: string; subject?: string; ok?: boolean; refreshing?: boolean };
type AgyGoogleLoginStatus = { state: "running" } | { state: "succeeded"; email?: string } | { state: "failed"; code?: string } | { state: "cancelled" };
type AgyAccountStatus = {
	available: boolean;
	canAdd?: boolean;
	canSwitch?: boolean;
	canGoogleLogin?: boolean;
	googleLogin?: AgyGoogleLoginStatus | null;
	addReason?: string | null;
	current: AgyIdentity | null;
	accounts: (AgyIdentity & { state: keyof typeof AGY_ACCOUNT_STATES; source?: "google" | "rt" })[];
};

function agyAccountsApi<T>(suffix = "", json?: object, signal?: AbortSignal) {
	// 不向配对服务器或重定向目标发送凭据；服务端仍须独立验证请求来自本机。
	if (!isLocalAgyPage()) throw new ApiError(403, "local_only");
	return api<T>(AGY_ACCOUNTS_URL + suffix, { method: json ? "POST" : "GET", json, signal, redirect: "error", cache: "no-store" });
}

function agyAccountError(error: unknown, operation: "add" | "switch" | "switch-google" | "remove" | "google-login/start" | "google-login/cancel") {
	// 只显示固定文案，不回显接口错误、凭据或 CLI 输出。
	if (error instanceof ApiError) {
		if ([403, 404, 501, 503].includes(error.status)) return AGY_IMPORT_UNAVAILABLE;
		if (error.status === 409) return "账号正在使用或处理，请稍后再试。";
	}
	if (operation === "switch") return "未能确认账号已切换，请核对当前账号。";
	if (operation === "switch-google") return "未能切回原 Google 登录，请稍后重试。";
	if (operation === "remove") return "未能确认账号已移除，请核对列表。";
	if (operation === "google-login/start") return "未能启动 Google 登录，请稍后重试。";
	if (operation === "google-login/cancel") return "未能取消 Google 登录，请关闭终端窗口后重试。";
	return "未能验证并添加账号，请核对 RT 是否有效、网络是否正常。";
}

function agyGoogleLoginError(code?: string) {
	if (code === "invalid_account") return "Google 登录未通过账号验证，请重新登录。";
	if (code === "import_unavailable") return AGY_IMPORT_UNAVAILABLE;
	return "未能完成 Google 登录添加，请确认已在打开的终端里完成授权并重试。";
}

export function AgyAccountsSection({ disabled, loggedIn, quota, onChanged }: {
	disabled: boolean; loggedIn?: boolean; quota: AgyQuotaController; onChanged: () => void;
}) {
	const [status, setStatus] = useState<AgyAccountStatus | null>();
	const [egress, setEgress] = useState<EgressSnapshot | null>(null);
	const [addProxyId, setAddProxyId] = useState("");
	const [bindingSubject, setBindingSubject] = useState<string | null>(null);
	const [bindingNotice, setBindingNotice] = useState("");
	const [bindingError, setBindingError] = useState("");
	const [adding, setAdding] = useState(false);
	const [busy, setBusy] = useState(false);
	const [bgRefreshing, setBgRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [confirmDialog, confirm] = useConfirm();
	const tokenInput = useRef<HTMLInputElement>(null);
	const pending = useRef(false);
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
		if (bgRefreshTimer.current !== null) {
			window.clearTimeout(bgRefreshTimer.current);
		}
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
		try {
			const result = await agyAccountsApi<AgyAccountStatus>("", undefined, signal);
			// 老接口只返回 available，不能把旧的「导入并激活」端点当成「只添加」。
			if (typeof result?.available === "boolean" && result.current !== undefined && Array.isArray(result.accounts)) next = result;
		} catch { /* 不显示原始响应 */ }
		if (!signal?.aborted && request === statusRequest.current) setStatus(next);
		return next;
	}, []);

	const refreshEgress = useCallback(async (signal?: AbortSignal) => {
		const req = ++egressRequest.current;
		try {
			const snap = await fetchEgressPool(signal);
			if (!signal?.aborted && req === egressRequest.current) {
				setEgress(snap.available ? snap : null);
			}
		} catch {
			if (!signal?.aborted && req === egressRequest.current) setEgress(null);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		if (!pending.current) void refresh(controller.signal);
		return () => controller.abort();
	}, [loggedIn, refresh]);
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
			void quota.reload();
			void refreshEgress();
		}
		prevGoogleState.current = nextState;
	}, [status?.googleLogin?.state, quota.reload, refreshEgress]);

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
		if (!addProxyId || !egress) return;
		if (!egress.proxies.some((p) => p.id === addProxyId)) setAddProxyId("");
	}, [addProxyId, egress]);

	const handleAccountProxyChange = async (subject: string, email: string, proxyId: string | null) => {
		if (disabled || busy || googleRunning || bindingSubject !== null) return;
		stopBgRefreshing();
		setBindingSubject(subject);
		setBindingNotice("");
		setBindingError("");
		try {
			const res = await bindAntigravityAccountProxy(subject, proxyId);
			setEgress((cur) => (cur ? { ...cur, bindings: { ...cur.bindings, antigravity: res.binding } } : cur));
			const targetLabel = proxyId
				? (egress?.proxies.find((p) => p.id === proxyId)?.name || "指定固定代理")
				: "跟随反重力默认";
			setBindingNotice(`已更新 ${email} 的代理绑定为「${targetLabel}」。`);
			void quota.reload();
			onChanged();
			void refreshEgress();
		} catch (e) {
			setBindingError(friendlyEgressError(e, "bindAccount"));
		} finally {
			setBindingSubject(null);
		}
	};

	const mutate = async (...[operation, payload]:
		| ["add", { refreshToken: string; proxyId?: string | null }]
		| ["switch" | "remove", { subject: string }]
		| ["switch-google" | "google-login/cancel", Record<string, never>]
		| ["google-login/start", { proxyId?: string | null }]) => {
		if (pending.current || disabled || status?.available !== true || (operation === "add" && status.canAdd === false) || (operation === "switch" && status.canSwitch === false) || (operation === "google-login/start" && !status.canGoogleLogin)) return;
		const fastSwitch = operation === "switch" || operation === "switch-google";
		const opSeq = ++mutateSeq.current;
		const settingsVerBefore = settingsVersionRef.current;
		stopBgRefreshing();
		pending.current = true;
		setBusy(true);
		setError("");
		let changed = false;
		let switchResult: AgySwitchResponse | null = null;
		try {
			if (operation === "add") {
				const result = await agyAccountsApi<{ email: string }>("", payload);
				if (typeof result?.email !== "string" || !result.email) throw new Error();
				setAdding(false);
			} else if (fastSwitch) {
				switchResult = await agyAccountsApi<AgySwitchResponse>(`/${operation}`, payload);
			} else {
				await agyAccountsApi(`/${operation}`, payload);
				if (operation === "google-login/start") setAdding(false);
			}
			changed = true;
		} catch (e) {
			setError(agyAccountError(e, operation));
		} finally {
			if (fastSwitch) {
				// 防止之前在途的列表刷新覆盖刚生效的切号状态。
				statusRequest.current++;
				let expectedSubject = operation === "switch" ? payload.subject : "";
				if (changed) {
					if (operation === "switch") {
						expectedSubject = typeof switchResult?.subject === "string" && switchResult.subject ? switchResult.subject : payload.subject;
						setStatus((cur) => {
							if (!cur) return cur;
							const nextEmail = typeof switchResult?.email === "string" && switchResult.email
								? switchResult.email
								: (cur.accounts.find((a) => a.subject === expectedSubject)?.email
									?? cur.accounts.find((a) => a.subject === payload.subject)?.email
									?? "");
							return nextEmail ? { ...cur, current: { subject: expectedSubject, email: nextEmail } } : cur;
						});
					} else {
						setStatus((cur) => (cur ? { ...cur, current: null } : cur));
					}
					if (switchResult?.refreshing === true && settingsVersionRef.current === settingsVerBefore) {
						startBgRefreshing();
					}
				}
				pending.current = false;
				setBusy(false);
				void refresh().then((refreshed) => {
					if (!mounted.current || opSeq !== mutateSeq.current) return;
					if (changed && !refreshed) setError("未能刷新账号列表，请重新打开查看。");
					else if (changed && operation === "switch" && refreshed?.current?.subject !== expectedSubject) setError(agyAccountError(null, operation));
				});
				if (changed) {
					void quota.reload();
					void refreshEgress();
				}
				onChanged();
			} else {
				const refreshed = await refresh();
				if (changed && !refreshed) setError("未能刷新账号列表，请重新打开查看。");
				pending.current = false;
				setBusy(false);
				if (changed && (operation === "add" || operation === "remove")) {
					void quota.reload();
					void refreshEgress();
				}
				if (operation === "remove") onChanged();
			}
		}
	};
	const currentText = status?.current?.email ?? (status?.available ? (loggedIn ? "Google 账号登录" : "未登录") : "未知");
	const defaultQuota = quota.data?.quotas[AGY_DEFAULT_QUOTA_KEY];
	const showDefaultQuota = status?.available === true && ((!status.current && !!loggedIn) || !!defaultQuota);
	return (
		<>
			<section className="space-y-3 border-t border-line pt-4 text-sm" data-testid="agy-accounts-section" aria-label="账号管理" aria-busy={busy}>
					<div className="flex flex-wrap items-start justify-between gap-3">
						<div className="min-w-0">
							<div className="flex items-center gap-2">
								<h3 className="font-medium">账号管理</h3>
								{!!status?.accounts.length && <Badge tone="zinc">{status.accounts.length}</Badge>}
								<Help>支持用 Google 登录或 RT 添加多个账号并随时切换；只影响 Pi 里的反重力，不动你电脑上单独打开的反重力。添加后不会自动切换，当前使用中的账号不能移除。</Help>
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
							<Button size="sm" variant="outline" disabled={disabled || busy || googleRunning || quota.refreshing !== null} onClick={() => void quota.refreshAll()} data-testid="agy-quota-refresh-all">
								<RefreshCw size={12} className={quota.refreshing === "all" ? "animate-spin" : undefined} />{quota.refreshing === "all" ? "刷新中…" : "刷新全部额度"}
							</Button>
							{status.current && <Button size="sm" variant="ghost" disabled={disabled || busy || googleRunning} onClick={() => void mutate("switch-google", {})}>切回原 Google 登录</Button>}
							{status.canAdd !== false && !googleRunning && <>
								{status.canGoogleLogin && <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void mutate("google-login/start", egressActive ? { proxyId: addProxyId || null } : {})}><LogIn size={13} /> {AGY_GOOGLE_ADD_LABEL}</Button>}
								{!adding && <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => { setAdding(true); setError(""); }}>{AGY_IMPORT_LABEL}</Button>}
							</>}
						</div>}
					</div>
					{egressActive && status?.available === true && status.canAdd !== false && !googleRunning && (
						<div className="flex flex-wrap items-center gap-2 rounded-lg border border-line/70 bg-hover/25 px-2.5 py-2 text-xs">
							<span className="shrink-0 font-medium text-mut">新增账号代理（可选）</span>
							<Select
								value={addProxyId}
								ariaLabel="新增账号绑定代理 IP"
								testId="agy-add-account-proxy"
								disabled={disabled || busy}
								className="!h-7 min-w-[200px] flex-1 !text-[11px]"
								menuMinWidth={240}
								options={proxyOptions}
								onChange={setAddProxyId}
							/>
						</div>
					)}
					{egressActive && status?.available === true && (status.canGoogleLogin || googleRunning) && (
						<p className="rounded-lg border border-sky-500/25 bg-sky-500/5 px-2.5 py-1.5 text-[11px] leading-relaxed text-sky-900 dark:text-sky-200" data-testid="agy-google-login-egress-tip">
							建议在上方专属隔离浏览器中打开授权链接，避免串到日常浏览器和电脑梯子。
						</p>
					)}
					{bindingNotice && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400" data-testid="agy-account-proxy-feedback">{bindingNotice}</p>}
					{bindingError && <p role="alert" className="text-xs text-red-500" data-testid="agy-account-proxy-error">{bindingError}</p>}
					{quota.notice && <p role="status" className="text-xs text-mut2">{quota.notice}</p>}
					{quota.requestError && <p className="text-xs text-mut2">{quota.requestError}</p>}
					{showDefaultQuota && (
						<div className="rounded-lg border border-line p-2.5" data-testid={!status?.current ? "agy-quota-summary" : undefined}>
							<div className="text-xs text-mut">{!status?.current ? "原 Google 登录（当前使用）" : "原 Google 登录"}</div>
							<AgyAccountQuotaCard
								item={defaultQuota}
								loading={quota.loading}
								refreshing={quota.refreshing === "current" || quota.refreshing === "all"}
								disabled={disabled || busy || googleRunning || quota.refreshing !== null}
								onRefresh={!status?.current ? () => void quota.refreshCurrent() : undefined}
							/>
						</div>
					)}
					{status === undefined ? <p role="status" className="text-mut">正在读取账号…</p> : status?.available !== true ? (
						<p className="text-mut">{status?.addReason === "protected_storage_unavailable" ? "安全存储不可用，暂不能管理多账号。原登录不受影响。" : AGY_IMPORT_UNAVAILABLE}</p>
					) : (
						<>
							{status.canAdd === false && <p className="text-xs text-mut">{status.addReason === "cli_not_installed" ? "请先安装 Antigravity，再添加或切换账号。" : "当前环境暂不支持添加账号。"}</p>}
							{status.accounts.length > 0 ? (
								<ul className="space-y-3" aria-label="已导入账号">
									{status.accounts.map((account) => {
										const current = status.current?.subject === account.subject;
										const sourceLabel = account.source === "google" ? "Google 登录 · " : account.source === "rt" ? "RT · " : "";
										const boundProxyId = egress?.bindings.antigravity.accountProxyIds?.[account.subject] ?? "";
										return (
											<li key={account.subject} className={cx("rounded-lg border p-3", current ? "border-accent bg-hover/40" : "border-line")} data-testid={current ? "agy-quota-summary" : undefined}>
												<div className="flex flex-wrap items-center gap-2">
													<div className="min-w-0 w-full break-all sm:w-auto sm:flex-1">
														<div className="flex flex-wrap items-center gap-2"><span>{account.email}</span>{current && <Badge tone="green">当前使用</Badge>}</div>
														<div className="text-xs text-mut">{current ? "当前使用 · " : ""}{sourceLabel}{AGY_ACCOUNT_STATES[account.state] ?? "状态未知"}</div>
													</div>
													{!current && status.canSwitch !== false && <Button size="sm" variant="outline" disabled={disabled || busy || googleRunning || account.state === "invalid"} onClick={() => void mutate("switch", { subject: account.subject })}>切换到此账号</Button>}
													<Button size="sm" variant="ghost" disabled={disabled || busy || googleRunning || current} onClick={async () => {
														if (await confirm({ title: "移除账号？", body: <span className="break-all">确定移除 {account.email}？</span>, ok: "移除", danger: true })) {
															await mutate("remove", { subject: account.subject });
														}
													}}>移除</Button>
												</div>
												{egressActive && (
													<div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line/60 pt-2 text-xs">
														<span className="shrink-0 text-[11px] font-medium text-mut">代理 IP</span>
														<Select
															value={boundProxyId}
															ariaLabel={`${account.email} 代理 IP`}
															testId={`agy-account-proxy-${account.subject}`}
															disabled={disabled || busy || googleRunning || bindingSubject !== null}
															className="!h-7 min-w-[200px] flex-1 !text-[11px]"
															menuMinWidth={240}
															options={proxyOptions}
															onChange={(v) => void handleAccountProxyChange(account.subject, account.email, v || null)}
														/>
													</div>
												)}
												<AgyAccountQuotaCard
													item={quota.data?.quotas[account.subject]}
													loading={quota.loading}
													refreshing={quota.refreshing === account.subject || quota.refreshing === "all"}
													disabled={disabled || busy || googleRunning || quota.refreshing !== null}
													onRefresh={() => void quota.refreshSubject(account.subject)}
												/>
											</li>
										);
									})}
								</ul>
							) : <p className="text-mut">还没有添加的账号。</p>}
							{status.googleLogin?.state === "succeeded" && status.googleLogin.email && (
								<p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">已添加账号 {status.googleLogin.email}，点击上方「切换到此账号」即可启用。</p>
							)}
							{status.googleLogin?.state === "cancelled" && !error && (
								<p role="status" className="text-xs text-mut">已取消 Google 登录。</p>
							)}
							{status.googleLogin?.state === "failed" && !error && (
								<p role="alert" className="text-xs text-red-500">{agyGoogleLoginError(status.googleLogin.code)}</p>
							)}
							{status.canAdd === false ? null : googleRunning ? (
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-hover/40 p-2.5 text-xs">
									<span role="status" className="text-mut">正在用 Google 登录添加账号，请在打开的终端里完成授权…</span>
									<Button size="sm" variant="outline" disabled={busy} onClick={() => void mutate("google-login/cancel", {})}>取消登录</Button>
								</div>
							) : adding ? (
								<form autoComplete="off" className="space-y-2 border-t border-line pt-3" onSubmit={(e) => {
									e.preventDefault();
									if (!tokenInput.current) return;
									const refreshToken = tokenInput.current.value.trim();
									e.currentTarget.reset();
									if (refreshToken) {
										void mutate("add", egressActive ? { refreshToken, proxyId: addProxyId || null } : { refreshToken });
									} else setError("请填写 RT。");
								}}>
									<label className="block space-y-1">刷新令牌（RT）<Input ref={tokenInput} className="w-full" type="password" required autoComplete="new-password" spellCheck={false} maxLength={4096} disabled={disabled || busy} /></label>
									<div className="flex justify-end gap-2">
										<Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => { setAdding(false); setError(""); }}>取消添加</Button>
										<Button size="sm" type="submit" variant="primary" disabled={disabled || busy}>添加账号</Button>
									</div>
								</form>
							) : null}
						</>
					)}
					{busy && <p role="status" className="text-mut">正在处理…</p>}
					{error && <p role="alert" className="text-red-500">{error}</p>}
					{loggedIn && !showDefaultQuota && !(status?.available && status.accounts.some((account) => account.subject === status.current?.subject)) && <AgyQuotaSummary quota={quota} disabled={disabled || busy} />}
			</section>
			{confirmDialog}
		</>
	);
}
