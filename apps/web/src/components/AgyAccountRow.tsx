import type { AgyAccountQuota } from "@pi-assistant/shared";
import { LogIn, Pencil } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, api } from "../api";
import { isImeComposing, useImeEnter } from "../composer";
import { AGY_ACCOUNTS_URL, AgyAccountQuotaCard, isImportUnavailableApiError, isLocalAgyPage, sanitizeAntigravityText } from "./AgyQuotaPanel";
import { Badge, Button, Input, Select, cx, type SelectOption } from "./ui";

export const AGY_IMPORT_UNAVAILABLE = "此版本暂不支持多账号管理，请使用官方登录方式。";
export const AGY_ACCOUNT_STATES = { ready: "可用", invalid: "已失效", unknown: "状态未知" } as const;

export type AgyIdentity = { subject: string; email: string; profileId?: string; label?: string };
export type RawCurrentIdentity = string | AgyIdentity | null;
export type AgyGoogleLoginStatus = { state: "running" } | { state: "succeeded"; email?: string } | { state: "failed"; code?: string } | { state: "cancelled" };
export interface AgyAccountItem extends AgyIdentity {
	state: keyof typeof AGY_ACCOUNT_STATES;
	source?: "google" | "rt" | "official";
}
export interface AgyAccountStatus {
	available: boolean;
	canAdd?: boolean;
	canSwitch?: boolean;
	canGoogleLogin?: boolean;
	googleLogin?: AgyGoogleLoginStatus | null;
	addReason?: string | null;
	current: RawCurrentIdentity;
	accounts: AgyAccountItem[];
}
export interface AgyCliStatusProps {
	installed?: boolean;
	loggedIn?: boolean;
	authMode?: string | null;
	needsLogin?: boolean;
	reason?: string | null;
	reasonMessage?: string | null;
	account?: { profileId?: string | null; label?: string | null } | null;
	proxy?: { enabled?: boolean; ready?: boolean; reason?: string | null } | null;
	quota?: { available?: boolean; reason?: string | null } | null;
	legacy?: { rtImport?: string | null } | null;
}

export type AgyFailureKind = "auth" | "proxy" | "service" | "unknown";
export interface AgyFailureClassification { kind: AgyFailureKind; needsReauth: boolean; message: string }

/** 根据后端 error/code 精确区分「明确认证拒绝」与「网络/代理故障/服务异常」，避免 failed 一律要求重登。 */
export function classifyAgyGoogleFailure(code?: string | null): AgyFailureClassification {
	const raw = (code ?? "").trim();
	if (/^(invalid|invalid_account|auth_rejected|auth_failed|unauthorized|unauthenticated|token_revoked|invalid_grant|login_required|access_denied|expired|reauth_required)$/i.test(raw)
		|| /invalid_account|auth_rejected|invalid_grant|access_denied|unauthorized/i.test(raw)) {
		return { kind: "auth", needsReauth: true, message: "认证未通过或登录已失效，请通过官方登录重新授权。" };
	}
	if (/proxy|egress|network|timeout|timed_out|econn|enotfound|dns|tls|ssl|socket|unreachable|isolated/i.test(raw)) {
		return { kind: "proxy", needsReauth: false, message: "网络或固定代理连接异常（不会回落直连），请检查代理配置与出口体检后重试。" };
	}
	if (/^(cli_unverified|cli_not_installed)$/i.test(raw)) {
		return { kind: "service", needsReauth: false, message: "官方 Antigravity 客户端状态探测失败或未安装，请先点击「重新检测」。" };
	}
	if (/^protected_storage_unavailable$/i.test(raw)) {
		return { kind: "service", needsReauth: false, message: "安全存储不可用，暂不能保存或更新账号档案。" };
	}
	if (/^import_unavailable$/i.test(raw)) {
		return { kind: "service", needsReauth: false, message: AGY_IMPORT_UNAVAILABLE };
	}
	if (/^occupied$/i.test(raw)) {
		return { kind: "service", needsReauth: false, message: "当前已有登录或刷新操作正在进行，请稍后重试。" };
	}
	return { kind: "unknown", needsReauth: false, message: "未能完成 Google 登录，请检查官方程序窗口及网络/代理状态后重试。" };
}

export function errorCodeOf(error: unknown): string {
	if (!(error instanceof ApiError)) return "";
	const code = error.data && typeof error.data === "object" ? (error.data as { error?: unknown }).error : undefined;
	return typeof code === "string" ? code : error.message;
}
export function isRtImportDeprecatedError(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 410 || errorCodeOf(error) === "rt_import_deprecated");
}
export function isCliUnverifiedError(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 502 || errorCodeOf(error) === "cli_unverified");
}
export function agyAccountsApi<T>(suffix = "", json?: object, signal?: AbortSignal) {
	// 不向配对服务器或重定向目标发送凭据；服务端仍须独立验证请求来自本机。
	if (!isLocalAgyPage()) throw new ApiError(403, "local_only");
	return api<T>(AGY_ACCOUNTS_URL + suffix, { method: json ? "POST" : "GET", json, signal, redirect: "error", cache: "no-store" });
}
export function agyAccountError(error: unknown, operation: "switch-google" | "remove" | "google-login/start" | "google-login/cancel" | "rename") {
	// 只显示固定文案，不回显接口错误、URL、回调或凭据输出。
	if (operation === "rename") {
		if (isImportUnavailableApiError(error)) return "多账号改名服务暂不可用，请稍后重试。";
		if (error instanceof ApiError) {
			const code = errorCodeOf(error);
			if (error.status === 403) return code === "invalid_input" ? "请求校验未通过，请刷新页面后重试。" : AGY_IMPORT_UNAVAILABLE;
			if (error.status === 404 || error.status === 501) return AGY_IMPORT_UNAVAILABLE;
			if (error.status === 409 || code === "occupied") return "账号正在使用或刷新操作进行中，请稍后再试。";
			if (error.status === 400) return code === "invalid_account" ? "未找到该官方账号档案，请刷新后重试。" : "备注名格式无效，请填写 1–64 个有效字符。";
		}
		return "未能保存账号备注名，请稍后重试。";
	}
	if (isRtImportDeprecatedError(error)) return "旧版 RT 导入与旧切号接口已停用，请改用官方 Google 登录档案。";
	if (isCliUnverifiedError(error)) return "官方 Antigravity 客户端状态探测失败，请检查安装与代理连接后重试。";
	if (isImportUnavailableApiError(error)) return AGY_IMPORT_UNAVAILABLE;
	if (error instanceof ApiError) {
		if ([403, 404, 501].includes(error.status)) return error.status === 403 && errorCodeOf(error) === "invalid_input" ? "请求校验未通过，请刷新页面后重试。" : AGY_IMPORT_UNAVAILABLE;
		if (error.status === 409) return "账号正在使用或刷新操作进行中，请稍后再试。";
	}
	if (operation === "switch-google") return "未能确认官方账号已切换，请核对当前账号。";
	if (operation === "remove") return "未能确认账号已移除，请核对列表。";
	if (operation === "google-login/start") return "未能启动 Google 登录，请稍后重试。";
	return "未能取消 Google 登录，请关闭官方登录窗口后重试。";
}

export function currentSubjectOf(current?: RawCurrentIdentity): string | null {
	if (!current) return null;
	if (typeof current === "string") return current || null;
	return current.profileId || current.subject || null;
}
export function currentIdentityOf(status?: AgyAccountStatus | null): AgyIdentity | null {
	if (!status?.current) return null;
	if (typeof status.current === "object") return status.current;
	const matched = status.accounts.find((a) => a.subject === status.current || a.profileId === status.current);
	return matched ? { subject: matched.subject, email: matched.email, ...(matched.profileId ? { profileId: matched.profileId } : {}), ...(matched.label ? { label: matched.label } : {}) } : { subject: status.current, email: status.current };
}
export function displayIdentity(id?: { label?: string | null; email?: string | null; profileId?: string | null; subject?: string | null } | null): string {
	if (!id) return "";
	return sanitizeAntigravityText(id.label) || sanitizeAntigravityText(id.email) || sanitizeAntigravityText(id.profileId) || sanitizeAntigravityText(id.subject);
}
export function validateAgyAccountLabel(raw: string, currentName: string): { ok: true; value: string } | { ok: false; reason: "empty" | "unchanged" | "invalid"; message?: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, reason: "empty", message: "备注名不能为空。" };
	if (/[\x00-\x1f\x7f]/.test(raw) || trimmed.length > 64) {
		return { ok: false, reason: "invalid", message: "备注名需为 1–64 个有效字符，且不能包含控制字符。" };
	}
	if (trimmed === currentName) return { ok: false, reason: "unchanged" };
	return { ok: true, value: trimmed };
}

export interface AgyAccountRowProps {
	account: AgyAccountItem;
	current: boolean;
	disabled: boolean;
	canSwitch: boolean;
	canGoogleLogin: boolean;
	egressActive: boolean;
	boundProxyId: string;
	proxyOptions: SelectOption[];
	bindingBusy: boolean;
	renaming: boolean;
	renameBusy: boolean;
	quotaItem?: AgyAccountQuota;
	quotaLoading: boolean;
	quotaRefreshingThis: boolean;
	quotaRefreshingAny: boolean;
	showQuota: boolean;
	onReauth: () => void;
	onSwitch: () => void;
	onRemove: () => void;
	onProxyChange: (proxyId: string | null) => void;
	onRefreshQuota: () => void;
	onStartRename: () => void;
	onCancelRename: () => void;
	onRename: (subject: string, label: string) => Promise<string | null>;
}

/** 单个 Antigravity 账号行：承载官方档案展示、行内备注改名、隔离代理绑定与额度摘要。 */
export function AgyAccountRow({
	account,
	current,
	disabled,
	canSwitch,
	canGoogleLogin,
	egressActive,
	boundProxyId,
	proxyOptions,
	bindingBusy,
	renaming,
	renameBusy,
	quotaItem,
	quotaLoading,
	quotaRefreshingThis,
	quotaRefreshingAny,
	showQuota,
	onReauth,
	onSwitch,
	onRemove,
	onProxyChange,
	onRefreshQuota,
	onStartRename,
	onCancelRename,
	onRename,
}: AgyAccountRowProps) {
	const renameId = useId();
	const renameErrId = useId();
	const inputRef = useRef<HTMLInputElement>(null);
	const submittingRef = useRef(false);
	const isLegacyRtRow = account.source === "rt";
	const isInvalid = account.state === "invalid";
	const accLabel = displayIdentity(account);
	const sourceLabel = account.source === "official" ? "官方档案 · " : account.source === "google" ? "官方登录 · " : isLegacyRtRow ? "历史 RT（只读） · " : "";

	const [draft, setDraft] = useState(accLabel);
	const [saving, setSaving] = useState(false);
	const [renameError, setRenameError] = useState("");

	useEffect(() => {
		if (!renaming) return;
		setDraft(accLabel);
		setRenameError("");
		inputRef.current?.focus();
	}, [renaming]); // 仅在进入编辑态时重置草稿与聚焦，避免列表局部刷新重置输入

	const submitRename = async () => {
		if (disabled || saving || submittingRef.current || isLegacyRtRow || !renaming) return;
		const validation = validateAgyAccountLabel(draft, accLabel);
		if (!validation.ok) {
			if (validation.reason === "unchanged") return onCancelRename();
			setRenameError(validation.message ?? "备注名格式无效。");
			return;
		}
		submittingRef.current = true;
		setSaving(true);
		setRenameError("");
		try {
			const err = await onRename(account.subject, validation.value);
			if (err) setRenameError(err);
		} finally {
			submittingRef.current = false;
			setSaving(false);
		}
	};

	const renameEnter = useImeEnter(() => void submitRename(), { resetKey: renaming ? account.subject : null });
	const controlsDisabled = disabled || saving || renameBusy;
	const trimmedDraft = draft.trim();
	const saveDisabled = saving || !trimmedDraft || trimmedDraft === accLabel;

	return (
		<li
			className={cx("rounded-lg border p-3", current ? "border-accent bg-hover/40" : "border-line")}
			data-testid={current ? "agy-quota-summary" : isLegacyRtRow ? `agy-rt-readonly-${account.subject}` : undefined}
		>
			<div className="flex flex-wrap items-center gap-2">
				<div className="min-w-0 w-full break-all sm:w-auto sm:flex-1">
					{renaming && !isLegacyRtRow ? (
						<div className="mb-1">
							<form
								className="flex flex-wrap items-center gap-1.5"
								onSubmit={(e) => {
									e.preventDefault();
									void submitRename();
								}}
								onKeyDown={(e) => {
									if (e.key === "Escape" && !isImeComposing(e)) {
										e.preventDefault();
										e.stopPropagation();
										if (!saving) onCancelRename();
									}
								}}
								data-testid={`agy-account-rename-form-${account.subject}`}
							>
								<label htmlFor={renameId} className="sr-only">账号备注名</label>
								<Input
									ref={inputRef}
									id={renameId}
									autoFocus
									maxLength={64}
									value={draft}
									disabled={saving}
									aria-invalid={renameError ? true : undefined}
									aria-describedby={renameError ? renameErrId : undefined}
									onChange={(e) => {
										setRenameError("");
										setDraft(e.target.value);
									}}
									onKeyDown={(e) => {
										const composing = isImeComposing(e);
										renameEnter.onKeyDown(e);
										// 避免 WebKit 在 compositionend 后由原生 form 隐式触发误提交
										if (e.key === "Enter" && !composing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
											e.preventDefault();
										}
									}}
									onCompositionStart={renameEnter.onCompositionStart}
									onCompositionEnd={renameEnter.onCompositionEnd}
									placeholder="输入备注名"
									className="!h-8 min-w-[140px] flex-1 !text-xs"
									data-testid={`agy-account-rename-input-${account.subject}`}
								/>
								<Button type="submit" size="sm" variant="primary" disabled={saveDisabled} data-testid="agy-account-rename-save">
									{saving ? "保存中…" : "保存"}
								</Button>
								<Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancelRename} data-testid="agy-account-rename-cancel">
									取消
								</Button>
							</form>
							{renameError && (
								<div id={renameErrId} role="alert" className="mt-1 text-[11px] text-red-500 [overflow-wrap:anywhere]" data-testid="agy-account-rename-error">
									{renameError}
								</div>
							)}
						</div>
					) : (
						<div className="flex flex-wrap items-center gap-2">
							<span>{accLabel}</span>
							{current && <Badge tone="green">当前使用</Badge>}
							{isLegacyRtRow && <Badge tone="zinc">旧 RT（只读）</Badge>}
							{isInvalid && <Badge tone="amber">已失效</Badge>}
						</div>
					)}
					{renaming && !isLegacyRtRow && (current || isInvalid) && (
						<div className="mb-0.5 flex flex-wrap items-center gap-2">
							{current && <Badge tone="green">当前使用</Badge>}
							{isInvalid && <Badge tone="amber">已失效</Badge>}
						</div>
					)}
					<div className="text-xs text-mut">{current ? "当前使用 · " : ""}{sourceLabel}{AGY_ACCOUNT_STATES[account.state] ?? "状态未知"}</div>
					{isInvalid && !isLegacyRtRow && (
						<div className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-300" data-testid={`agy-account-invalid-${account.subject}`}>登录状态已失效，请通过官方登录重新授权。</div>
					)}
					{isLegacyRtRow && (
						<div className="mt-0.5 text-[11px] text-mut2">历史 RT 记录仅保留只读展示，不支持切换，请改用官方 Google 登录。</div>
					)}
				</div>
				{!isLegacyRtRow && isInvalid && canGoogleLogin && (
					<Button type="button" size="sm" variant="outline" disabled={controlsDisabled} onClick={onReauth}>
						<LogIn size={13} /> 重新授权
					</Button>
				)}
				{!isLegacyRtRow && !current && canSwitch && (
					<Button type="button" size="sm" variant="outline" disabled={controlsDisabled || isInvalid} onClick={onSwitch}>
						切换到此账号
					</Button>
				)}
				{!isLegacyRtRow && !renaming && (
					<Button type="button" size="sm" variant="ghost" disabled={controlsDisabled} onClick={onStartRename} data-testid={`agy-account-rename-${account.subject}`}>
						<Pencil size={12} /> 改名
					</Button>
				)}
				<Button type="button" size="sm" variant="ghost" disabled={controlsDisabled || current} onClick={onRemove}>移除</Button>
			</div>
			{egressActive && !isLegacyRtRow && (
				<div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line/60 pt-2 text-xs">
					<span className="shrink-0 text-[11px] font-medium text-mut">代理 IP</span>
					<Select value={boundProxyId} ariaLabel={`${accLabel} 代理 IP`} testId={`agy-account-proxy-${account.subject}`} disabled={controlsDisabled || bindingBusy} className="!h-7 min-w-[200px] flex-1 !text-[11px]" menuMinWidth={240} options={proxyOptions} onChange={(v) => onProxyChange(v || null)} />
				</div>
			)}
			{showQuota && !isLegacyRtRow && (
				<AgyAccountQuotaCard item={quotaItem} loading={quotaLoading} refreshing={quotaRefreshingThis} disabled={controlsDisabled || quotaRefreshingAny} onRefresh={onRefreshQuota} />
			)}
		</li>
	);
}
