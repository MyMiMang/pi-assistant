/**
 * OpenAI Codex 直连与本机 Codex CLI 共用多账号库面板：
 * - 在线追加 OAuth 登录、内嵌万能 JSON 导入、切号、解除冷却、续期校验、行内重命名、二次确认移除、限流自动切号开关与额度展示；
 * - 监听 store 的 codexAccountsVersion / settingsVersion，保证直连、CLI 与自动切号实时同步。
 */
import { CheckCircle2, Copy, ExternalLink, Loader2, LogIn, RefreshCw, Upload, XCircle } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
	CODEX_SOURCE_LABEL, answerCodexLogin, cancelCodexLogin, clearCodexAccountCooldown, deleteCodexAccount,
	fetchCodexAccounts, formatCodexCooldownUntil, formatCodexPlan, friendlyCodexAccountError, getCodexLoginStatus,
	mergeCodexLoginEvents, refreshCodexAccount, renameCodexAccount, setCodexAutoFailover, startCodexLogin,
	switchCodexAccount, type CodexAccountPublic, type CodexAccountsSnapshot, type CodexImportResult,
} from "../codex-accounts-api";
import { copyText } from "../clipboard";
import { useStore } from "../store";
import { formatQuotaUpdatedAt, TierTag } from "./AgyQuotaPanel";
import { CodexAccountImportPanel } from "./CodexAccountImportPanel";
import { QuotaWindowRow, deleteCachedProviderQuota, sortProviderQuotaWindows } from "./ProviderQuotaSection";
import { Badge, Button, Help, Input, cx, fmtTime } from "./ui";

export interface CodexAccountsSectionProps {
	context: "direct" | "cli";
	disabled?: boolean;
	onChanged?: () => void | Promise<unknown>;
}

const EMPTY_EVENTS: any[] = [];

function CodexInlineLoginPanel({ onSuccess, onClose }: { onSuccess: (account?: CodexAccountPublic) => void | Promise<unknown>; onClose: () => void }) {
	const [flowId, setFlowId] = useState<string | null>(null);
	const [pollState, setPollState] = useState<{ done: boolean; ok: boolean; error?: string; events: any[]; account?: CodexAccountPublic } | null>(null);
	const [startError, setStartError] = useState("");
	const [value, setValue] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [answerError, setAnswerError] = useState("");
	const [copiedUrl, setCopiedUrl] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const finishedRef = useRef(false);
	const reportedSuccessRef = useRef(false);
	const wsEvents = useStore((s) => (flowId ? s.loginEvents[flowId] : undefined)) ?? EMPTY_EVENTS;

	useEffect(() => {
		let cancelled = false;
		let activeId: string | null = null;
		finishedRef.current = false;
		reportedSuccessRef.current = false;
		setFlowId(null); setPollState(null); setStartError(""); setAnswerError(""); setValue("");
		void startCodexLogin().then(
			(res) => (cancelled ? void cancelCodexLogin(res.flowId).catch(() => {}) : (activeId = res.flowId, setFlowId(res.flowId))),
			(err) => { if (!cancelled) setStartError(friendlyCodexAccountError(err, "loginStart")); },
		);
		return () => { cancelled = true; if (activeId && !finishedRef.current) void cancelCodexLogin(activeId).catch(() => {}); };
	}, [attempt]);

	useEffect(() => {
		if (!flowId) return;
		let stopped = false;
		const ctrl = new AbortController();
		const poll = async () => {
			try {
				const st = await getCodexLoginStatus(flowId, ctrl.signal);
				if (stopped) return;
				setPollState(st);
				if (st.done) finishedRef.current = true;
			} catch { /* 由下次轮询或 WS 兜底 */ }
		};
		void poll();
		const timer = window.setInterval(() => { if (!finishedRef.current) void poll(); }, 1000);
		return () => { stopped = true; ctrl.abort(); window.clearInterval(timer); };
	}, [flowId]);

	const events = mergeCodexLoginEvents(wsEvents, pollState?.events ?? EMPTY_EVENTS);
	const doneEvent = events.find((e) => e.kind === "done");
	const doneOk = pollState?.done ? pollState.ok : doneEvent?.ok === true;
	const isDone = Boolean(pollState?.done || doneEvent);
	const doneError = pollState?.error ?? (typeof doneEvent?.error === "string" ? doneEvent.error : undefined);

	useEffect(() => {
		if (!isDone || !doneOk || reportedSuccessRef.current) return;
		reportedSuccessRef.current = true;
		finishedRef.current = true;
		void Promise.resolve(onSuccess(pollState?.account));
	}, [isDone, doneOk, pollState?.account, onSuccess]);

	const prompts = events.filter((e) => e.kind === "prompt");
	const answered = new Set(events.filter((e) => e.kind === "answered").map((e) => e.promptId));
	const prompt = isDone ? null : [...prompts].reverse().find((p) => !answered.has(p.promptId));

	const submitAnswer = async (answerVal: string) => {
		if (!flowId || !prompt || submitting) return;
		setSubmitting(true);
		setAnswerError("");
		useStore.getState().handle({ type: "login.event", flowId, event: { kind: "answered", promptId: prompt.promptId } });
		setValue("");
		try {
			await answerCodexLogin(flowId, prompt.promptId, answerVal);
		} catch (err) {
			setAnswerError(friendlyCodexAccountError(err, "loginAnswer"));
		} finally {
			setSubmitting(false);
		}
	};

	const handleCancel = () => {
		if (flowId && !finishedRef.current) {
			finishedRef.current = true;
			void cancelCodexLogin(flowId).catch(() => {});
		}
		onClose();
	};

	return (
		<div className="space-y-3 rounded-xl border border-line bg-hover/25 p-3.5" data-testid="codex-inline-login">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h4 className="text-xs font-semibold text-fg">在线追加 Codex 账号</h4>
					<p className="mt-0.5 text-[11.5px] text-mut">登录后会新增到共用账号库并设为当前使用，不会覆盖已有账号。</p>
				</div>
				<Button type="button" size="sm" variant="ghost" onClick={handleCancel} data-testid="codex-login-cancel">取消登录</Button>
			</div>

			{!flowId && !startError && (
				<div className="flex items-center gap-2 text-xs text-mut" role="status">
					<Loader2 size={14} className="animate-spin" /> 正在准备 Codex 登录授权…
				</div>
			)}

			{startError && (
				<div className="space-y-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-600 dark:text-red-400" role="alert">
					<div>{startError}</div>
					<div className="flex gap-2">
						<Button type="button" size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>重试</Button>
						<Button type="button" size="sm" variant="ghost" onClick={onClose}>关闭</Button>
					</div>
				</div>
			)}

			{events.filter((e) => e.kind === "notify").map((e, i) => {
				const ev = e.event ?? {};
				if (ev.type === "auth_url" && ev.url) {
					return (
						<div key={i} className="space-y-2 rounded-xl border border-line bg-card p-3 text-xs">
							<div className="text-fg">{ev.instructions ?? "在浏览器中完成 OpenAI 登录授权："}</div>
							<div className="flex flex-wrap items-center gap-2">
								<a href={ev.url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-accent-fg">
									<ExternalLink size={13} /> 打开登录页面
								</a>
								<Button type="button" size="sm" variant="outline" onClick={() => void copyText(ev.url).then((ok) => ok && (setCopiedUrl(true), setTimeout(() => setCopiedUrl(false), 1800)))}>
									<Copy size={13} /> {copiedUrl ? "已复制" : "复制链接"}
								</Button>
							</div>
						</div>
					);
				}
				if (ev.type === "device_code") {
					return (
						<div key={i} className="space-y-1.5 rounded-xl border border-line bg-card p-3 text-xs">
							<div>打开 <a className="text-accent underline" href={ev.verificationUri} target="_blank" rel="noreferrer">{ev.verificationUri}</a> 并输入设备码：</div>
							<div className="font-mono text-xl font-bold tracking-widest text-fg">{ev.userCode}</div>
						</div>
					);
				}
				return (
					<div key={i} className="text-xs text-mut">
						{ev.message}
						{ev.links?.map((l: { url: string; label?: string }) => (
							<a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="ml-2 text-accent underline">{l.label ?? l.url}</a>
						))}
					</div>
				);
			})}

			{prompt && (
				<div className="space-y-2 rounded-xl border border-line bg-card p-3">
					<div className="text-xs font-medium text-fg">{prompt.prompt?.message}</div>
					{prompt.prompt?.type === "select" ? (
						<div className="flex flex-col gap-1.5">
							{(prompt.prompt.options ?? []).map((o: { id: string; label: string; description?: string }) => (
								<button key={o.id} type="button" disabled={submitting} onClick={() => void submitAnswer(o.id)} className="rounded-lg border border-line px-3 py-2 text-left text-xs transition hover:border-accent hover:bg-hover/40">
									<div className="font-medium text-fg">{o.label}</div>
									{o.description && <div className="mt-0.5 text-[11px] text-mut">{o.description}</div>}
								</button>
							))}
						</div>
					) : (
						<form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (value.trim()) void submitAnswer(value.trim()); }}>
							<Input autoFocus type={prompt.prompt?.type === "secret" ? "password" : "text"} placeholder={prompt.prompt?.placeholder ?? "粘贴浏览器回调地址或授权码"} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" className="min-w-[200px] flex-1" data-testid="codex-login-prompt-input" />
							<Button type="submit" size="sm" variant="primary" disabled={submitting || !value.trim()}>提交</Button>
						</form>
					)}
				</div>
			)}

			{answerError && <div role="alert" className="text-xs text-red-600 dark:text-red-400">{answerError}</div>}

			{isDone && !doneOk && (
				<div className="space-y-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-600 dark:text-red-400" role="alert">
					<div className="flex items-center gap-1.5"><XCircle size={14} className="shrink-0" /><span>{doneError || "Codex 登录未完成，请重试。"}</span></div>
					<div className="flex gap-2">
						<Button type="button" size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>重新登录</Button>
						<Button type="button" size="sm" variant="ghost" onClick={onClose}>关闭</Button>
					</div>
				</div>
			)}
		</div>
	);
}

export function CodexAccountRow({
	account, disabled, busyAction, renaming, renameValue, confirmRemove,
	onStartRename, onRenameValueChange, onCancelRename, onSubmitRename,
	onSwitch, onClearCooldown, onRefresh, onRequestRemove, onCancelRemove, onConfirmRemove,
}: {
	account: CodexAccountPublic; disabled?: boolean; busyAction: string | null;
	renaming: boolean; renameValue: string; confirmRemove: boolean;
	onStartRename: () => void; onRenameValueChange: (val: string) => void;
	onCancelRename: () => void; onSubmitRename: (e: FormEvent) => void;
	onSwitch: () => void; onClearCooldown: () => void; onRefresh: () => void;
	onRequestRemove: () => void; onCancelRemove: () => void; onConfirmRemove: () => void;
}) {
	const renameId = useId();
	const rowBusy = busyAction !== null;
	const controlsDisabled = Boolean(disabled || rowBusy);
	const planLabel = formatCodexPlan(account.planType);
	const cooldownLabel = account.status === "cooldown" ? formatCodexCooldownUntil(account.cooldownUntil) : "";
	const sortedWindows = sortProviderQuotaWindows(account.quota?.windows);
	const quotaUpdated = account.quota ? formatQuotaUpdatedAt(account.quota.fetchedAt) : "";

	const onRenameKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.nativeEvent?.isComposing || e.nativeEvent?.keyCode === 229) return;
		if (e.key === "Escape") { e.preventDefault(); onCancelRename(); }
	};

	return (
		<li
			className={cx("space-y-2.5 rounded-xl border p-3 transition", account.active ? "border-accent bg-hover/40" : "border-line bg-card")}
			data-testid="codex-account-row"
			data-account-id={account.id}
			data-active={String(account.active)}
		>
			<div className="space-y-2">
				<div className="min-w-0 space-y-1.5">
					{renaming ? (
						<form className="flex flex-wrap items-center gap-1.5" onSubmit={onSubmitRename} data-testid={`codex-rename-form-${account.id}`}>
							<label htmlFor={renameId} className="sr-only">账号备注名</label>
							<Input id={renameId} autoFocus maxLength={120} value={renameValue} disabled={rowBusy} onChange={(e) => onRenameValueChange(e.target.value)} onKeyDown={onRenameKeyDown} placeholder="输入备注名" className="!h-8 min-w-[160px] flex-1 !text-xs" data-testid={`codex-rename-input-${account.id}`} />
							<Button type="submit" size="sm" variant="primary" disabled={rowBusy || !renameValue.trim()} data-testid={`codex-rename-save-${account.id}`}>
								{busyAction === "rename" ? <Loader2 size={12} className="animate-spin" /> : null} 保存
							</Button>
							<Button type="button" size="sm" variant="ghost" disabled={rowBusy} onClick={onCancelRename}>取消</Button>
						</form>
					) : (
						<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
							<span className="min-w-0 text-sm font-medium text-fg [overflow-wrap:anywhere]">{account.label}</span>
							{account.email && account.email !== account.label && (
								<span className="min-w-0 text-xs text-mut [overflow-wrap:anywhere]">{account.email}</span>
							)}
						</div>
					)}

					<div className="flex flex-wrap items-center gap-1.5">
						{account.active && <Badge tone="green">当前使用</Badge>}
						{planLabel && <Badge tone="sky">{planLabel}</Badge>}
						<Badge tone="zinc">{CODEX_SOURCE_LABEL[account.source]}</Badge>
						{!account.hasRefreshToken && <Badge tone="amber">无刷新令牌</Badge>}
						{account.hasIdToken === false && <Badge tone="amber">缺命令行令牌</Badge>}
						{account.status === "ready" && <Badge tone="green">可用</Badge>}
						{account.status === "cooldown" && <Badge tone="amber">冷却中{cooldownLabel ? ` · 至 ${cooldownLabel}` : ""}</Badge>}
						{account.status === "invalid" && <Badge tone="red">认证失效</Badge>}
					</div>

					{account.status === "invalid" && account.lastError && (
						<div className="text-[11.5px] text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">{account.lastError}</div>
					)}
					{account.status === "cooldown" && account.cooldownReason && (
						<div className="text-[11.5px] text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]">{account.cooldownReason}</div>
					)}
					{!account.hasRefreshToken && account.expiresAt && (
						<div className="text-[11px] text-mut2">未包含 refresh_token，到期后需重新导入或登录（当前有效期至 {fmtTime(account.expiresAt)}）</div>
					)}
					{account.hasIdToken === false && (
						<div className="text-[11.5px] text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]">
							缺少命令行身份令牌，点「续期校验」或重新登录后即可同步到 Codex 命令行
						</div>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
					{confirmRemove ? (
						<div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs" role="group" aria-label="确认移除账号">
							<span className="text-red-700 dark:text-red-300">确认移除「{account.label}」{account.active ? "（将切换至其他可用账号）" : ""}？</span>
							<Button type="button" size="sm" variant="danger" disabled={rowBusy} onClick={onConfirmRemove} data-testid={`codex-remove-confirm-${account.id}`}>
								{busyAction === "remove" ? <Loader2 size={12} className="animate-spin" /> : null} 确认移除
							</Button>
							<Button type="button" size="sm" variant="ghost" disabled={rowBusy} onClick={onCancelRemove} data-testid={`codex-remove-cancel-${account.id}`}>取消</Button>
						</div>
					) : (
						<>
							{!account.active && (
								<Button type="button" size="sm" variant="primary" disabled={controlsDisabled} onClick={onSwitch} data-testid={`codex-switch-${account.id}`}>
									{busyAction === "switch" ? <Loader2 size={12} className="animate-spin" /> : null} 设为当前
								</Button>
							)}
							{account.status === "cooldown" && (
								<Button type="button" size="sm" variant="outline" disabled={controlsDisabled} onClick={onClearCooldown} data-testid={`codex-clear-cooldown-${account.id}`}>
									{busyAction === "clearCooldown" ? <Loader2 size={12} className="animate-spin" /> : null} 解除冷却
								</Button>
							)}
							{account.hasRefreshToken && (
								<Button type="button" size="sm" variant="outline" disabled={controlsDisabled} onClick={onRefresh} data-testid={`codex-refresh-account-${account.id}`}>
									<RefreshCw size={12} className={busyAction === "refresh" ? "animate-spin" : undefined} />
									{busyAction === "refresh" ? "校验中…" : "续期校验"}
								</Button>
							)}
							{!renaming && (
								<Button type="button" size="sm" variant="ghost" disabled={controlsDisabled} onClick={onStartRename} data-testid={`codex-rename-${account.id}`}>重命名</Button>
							)}
							<Button type="button" size="sm" variant="ghost" className="text-red-600 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400" disabled={controlsDisabled} onClick={onRequestRemove} data-testid={`codex-remove-${account.id}`}>
								移除
							</Button>
						</>
					)}
				</div>
			</div>

			{sortedWindows.length > 0 && account.quota && (
				<div className="space-y-1.5 border-t border-line/70 pt-2 text-xs" data-testid={`codex-account-quota-${account.id}`}>
					<div className="flex flex-wrap items-center justify-between gap-1.5">
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="text-[11px] font-medium text-mut">额度余量</span>
							<TierTag tier={account.quota.tier} />
						</div>
						{quotaUpdated && <span className="text-[10.5px] text-mut2 tabular-nums">{quotaUpdated}</span>}
					</div>
					<div className="space-y-1.5">
						{sortedWindows.map((w) => <QuotaWindowRow key={w.id} w={w} showCurrentBadge={sortedWindows.length > 1} />)}
					</div>
				</div>
			)}
		</li>
	);
}

export function CodexAccountsSection({ context, disabled, onChanged }: CodexAccountsSectionProps) {
	const [snapshot, setSnapshot] = useState<CodexAccountsSnapshot | undefined>(undefined);
	const [refreshingList, setRefreshingList] = useState(false);
	const [loadError, setLoadError] = useState("");
	const [actionError, setActionError] = useState("");
	const [notice, setNotice] = useState("");
	const [loginOpen, setLoginOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);
	const [savingFailover, setSavingFailover] = useState(false);
	const [rowBusy, setRowBusy] = useState<{ id: string; action: string } | null>(null);
	const [renameState, setRenameState] = useState<{ id: string; value: string } | null>(null);
	const [removingId, setRemovingId] = useState<string | null>(null);

	const loadSeqRef = useRef(0);
	const mountedRef = useRef(true);
	const onChangedRef = useRef(onChanged);
	onChangedRef.current = onChanged;
	const wsCodexVer = useStore((s) => s.codexAccountsVersion);
	const wsSettingsVer = useStore((s) => s.settingsVersion);
	const initialWsRef = useRef({ codex: wsCodexVer, settings: wsSettingsVer });

	const load = useCallback(async (showSpinner = false, signal?: AbortSignal) => {
		const seq = ++loadSeqRef.current;
		if (showSpinner) setRefreshingList(true);
		try {
			const data = await fetchCodexAccounts(signal);
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			setSnapshot(data);
			setLoadError("");
			return data;
		} catch (err) {
			if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return null;
			if (!(err instanceof DOMException && err.name === "AbortError")) setLoadError(friendlyCodexAccountError(err, "load"));
			return null;
		} finally {
			if (mountedRef.current && showSpinner && seq === loadSeqRef.current) setRefreshingList(false);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		const ctrl = new AbortController();
		void load(false, ctrl.signal);
		return () => { mountedRef.current = false; ctrl.abort(); };
	}, [load]);

	useEffect(() => {
		if (wsCodexVer === initialWsRef.current.codex && wsSettingsVer === initialWsRef.current.settings) return;
		initialWsRef.current = { codex: wsCodexVer, settings: wsSettingsVer };
		deleteCachedProviderQuota("codex");
		deleteCachedProviderQuota("openai-codex");
		void load(false);
	}, [wsCodexVer, wsSettingsVer, load]);

	const notifyParent = useCallback(async () => {
		deleteCachedProviderQuota("codex");
		deleteCachedProviderQuota("openai-codex");
		await Promise.resolve(onChangedRef.current?.());
	}, []);

	const toggleFailover = async (next: boolean) => {
		if (!snapshot || savingFailover || disabled) return;
		const prev = snapshot.autoFailoverOnRateLimit;
		setActionError("");
		setSavingFailover(true);
		setSnapshot({ ...snapshot, autoFailoverOnRateLimit: next });
		try {
			const res = await setCodexAutoFailover(next);
			loadSeqRef.current++;
			if (mountedRef.current) setSnapshot((cur) => (cur ? { ...cur, autoFailoverOnRateLimit: res.autoFailoverOnRateLimit } : cur));
		} catch (err) {
			if (mountedRef.current) {
				setSnapshot((cur) => (cur ? { ...cur, autoFailoverOnRateLimit: prev } : cur));
				setActionError(friendlyCodexAccountError(err, "settings"));
			}
		} finally {
			if (mountedRef.current) setSavingFailover(false);
		}
	};

	const runRowAction = async (
		id: string,
		action: "switch" | "rename" | "clearCooldown" | "remove" | "refresh",
		fn: () => Promise<void>,
		options?: { notifyParent?: boolean; successText?: string },
	) => {
		if (rowBusy || disabled) return;
		setActionError("");
		setNotice("");
		setRowBusy({ id, action });
		try {
			await fn();
			loadSeqRef.current++;
			await load(false);
			if (options?.notifyParent) await notifyParent();
			if (mountedRef.current && options?.successText) setNotice(options.successText);
		} catch (err) {
			if (mountedRef.current) setActionError(friendlyCodexAccountError(err, action));
		} finally {
			if (mountedRef.current) setRowBusy(null);
		}
	};

	const handleImported = async (res: CodexImportResult) => {
		loadSeqRef.current++;
		await load(false);
		if (res.created > 0 || res.updated > 0) {
			await notifyParent();
			if (mountedRef.current) setNotice(`已导入账号：新增 ${res.created} 个，更新 ${res.updated} 个。`);
		}
	};

	const handleLoginSuccess = useCallback(async (account?: CodexAccountPublic) => {
		loadSeqRef.current++;
		await load(false);
		await notifyParent();
		if (mountedRef.current) {
			setLoginOpen(false);
			setNotice(account?.label ? `已追加并切换到账号：${account.label}` : "已追加并切换到新登录的 Codex 账号。");
		}
	}, [load, notifyParent]);

	const accounts = snapshot?.accounts ?? [];
	const switchId = useId();

	return (
		<section className={cx("space-y-3 text-sm", context === "cli" && "border-t border-line pt-3")} data-testid="codex-accounts-section" data-context={context} aria-label="Codex 共用账号库">
			<div className="flex flex-wrap items-start justify-between gap-2.5">
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-1.5">
						<h3 className="text-sm font-semibold text-fg">多账号管理</h3>
						{accounts.length > 0 && <Badge tone="zinc">{accounts.length}</Badge>}
						<Help>与 Codex 命令行和 OpenAI Codex 直连共用同一份账号库。支持在线追加登录、万能 JSON 批量导入、随时切号以及遇到限流时自动切到下一个可用号。</Help>
					</div>
					<p className="mt-0.5 text-xs text-mut">与 Codex 命令行 / OpenAI Codex 直连共用账号库</p>
					{context === "cli" && snapshot?.available && !snapshot.cliInstalled && (
						<p className="mt-0.5 text-[11px] text-mut2">本机 Codex 安装完成后，当前激活账号会自动同步到命令行。</p>
					)}
				</div>

				{snapshot?.available !== false && (
					<div className="flex flex-wrap items-center gap-1.5">
						<Button type="button" size="sm" variant={accounts.length === 0 ? "primary" : "outline"} disabled={disabled || loginOpen} onClick={() => { setActionError(""); setNotice(""); setLoginOpen(true); }} data-testid="codex-add-login">
							<LogIn size={13} /> 添加账号（在线登录）
						</Button>
						<Button type="button" size="sm" variant={importOpen ? "primary" : "outline"} disabled={disabled} onClick={() => { setActionError(""); setImportOpen((v) => !v); }} data-testid="codex-open-import">
							<Upload size={13} /> 导入 JSON
						</Button>
						<Button type="button" size="sm" variant="ghost" disabled={disabled || refreshingList} onClick={() => void load(true)} data-testid="codex-refresh-list">
							<RefreshCw size={13} className={refreshingList ? "animate-spin" : undefined} /> 刷新列表
						</Button>
					</div>
				)}
			</div>

			{snapshot?.available && (
				<label htmlFor={switchId} className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-card px-3 py-2.5" data-testid="codex-failover-setting">
					<input id={switchId} type="checkbox" role="switch" className="pa-switch mt-0.5 shrink-0" checked={snapshot.autoFailoverOnRateLimit} disabled={disabled || savingFailover} onChange={(e) => void toggleFailover(e.target.checked)} data-testid="codex-auto-failover" />
					<span className="min-w-0 flex-1 space-y-0.5">
						<span className="block text-xs font-medium text-fg">限流时自动切换下一个可用账号</span>
						<span className="block text-[11.5px] text-mut">请求刚开始遇到限流或额度用尽时自动切到下一个可用号并重试</span>
					</span>
				</label>
			)}

			{loginOpen && <CodexInlineLoginPanel onSuccess={handleLoginSuccess} onClose={() => setLoginOpen(false)} />}
			{importOpen && <CodexAccountImportPanel disabled={disabled} onClose={() => setImportOpen(false)} onImported={handleImported} />}

			{notice && (
				<div role="status" className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" data-testid="codex-accounts-notice">
					<CheckCircle2 size={14} className="shrink-0" /><span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{notice}</span>
				</div>
			)}

			{(actionError || loadError) && (
				<div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400" data-testid="codex-accounts-error">
					<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{actionError || loadError}</span>
					{loadError && !snapshot && <Button type="button" size="sm" variant="outline" onClick={() => void load(true)}>重试</Button>}
				</div>
			)}

			{snapshot === undefined ? (
				!loadError && <p role="status" className="text-xs text-mut">正在读取 Codex 账号…</p>
			) : !snapshot.available ? (
				<div className="rounded-xl border border-dashed border-line p-3 text-xs text-mut" data-testid="codex-accounts-unavailable">
					当前环境暂不支持 Codex 多账号库（加密凭据存储不可用）。
				</div>
			) : accounts.length === 0 ? (
				<div className="space-y-2 rounded-xl border border-dashed border-line bg-card/50 p-4 text-center" data-testid="codex-accounts-empty">
					<div className="text-xs font-medium text-fg">还没有保存的 Codex 账号</div>
					<p className="mx-auto max-w-md text-[11.5px] text-mut">可点击「添加账号（在线登录）」绑定 ChatGPT 订阅账号，或点击「导入 JSON」批量导入现有 auth.json / CPA / sub2api 账号。</p>
				</div>
			) : (
				<ul className="space-y-2.5" aria-label="Codex 账号列表" data-testid="codex-accounts-list">
					{accounts.map((account) => {
						const isBusy = rowBusy?.id === account.id ? rowBusy.action : null;
						return (
							<CodexAccountRow
								key={account.id}
								account={account}
								disabled={disabled || (rowBusy !== null && rowBusy.id !== account.id)}
								busyAction={isBusy}
								renaming={renameState?.id === account.id}
								renameValue={renameState?.id === account.id ? renameState.value : account.label}
								confirmRemove={removingId === account.id}
								onStartRename={() => { setRemovingId(null); setRenameState({ id: account.id, value: account.label }); }}
								onRenameValueChange={(v) => setRenameState((cur) => (cur ? { ...cur, value: v } : cur))}
								onCancelRename={() => { setRenameState(null); }}
								onSubmitRename={(e) => {
									e.preventDefault();
									const next = (renameState?.value ?? "").trim();
									if (!next) return;
									if (next === account.label) return setRenameState(null);
									void runRowAction(account.id, "rename", async () => { await renameCodexAccount(account.id, next); if (mountedRef.current) setRenameState(null); });
								}}
								onSwitch={() => void runRowAction(account.id, "switch", async () => { await switchCodexAccount(account.id); }, { notifyParent: true, successText: `已切换至「${account.label}」` })}
								onClearCooldown={() => void runRowAction(account.id, "clearCooldown", async () => { await clearCodexAccountCooldown(account.id); }, { successText: `已解除「${account.label}」的冷却状态` })}
								onRefresh={() => void runRowAction(account.id, "refresh", async () => { await refreshCodexAccount(account.id); }, { notifyParent: account.active, successText: `「${account.label}」续期校验成功` })}
								onRequestRemove={() => { setRenameState(null); setRemovingId(account.id); }}
								onCancelRemove={() => setRemovingId(null)}
								onConfirmRemove={() => void runRowAction(account.id, "remove", async () => { await deleteCodexAccount(account.id); if (mountedRef.current) setRemovingId(null); }, { notifyParent: true, successText: `已移除「${account.label}」` })}
							/>
						);
					})}
				</ul>
			)}
		</section>
	);
}
