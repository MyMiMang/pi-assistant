/**
 * Antigravity（反重力）账号实时额度展示与按需刷新：
 * - 严禁定时轮询；仅在启用、账号变更及用户手动点刷新时按需请求，且仅限本机页面调用；
 * - 兼容服务端返回 { available: false, reason: "official-unsupported" } 与旧接口 410/404 降级，不残留旧缓存。
 */
import type { AgyAccountQuota, AgyQuotaBucket, AgyQuotaGroup, AgyQuotaMapResponse } from "@pi-assistant/shared";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, base, getActivePeerId } from "../api";
import { useStore } from "../store";
import { Button, cx } from "./ui";

export const AGY_ACCOUNTS_URL = "/api/agy-rt-import";
export const AGY_DEFAULT_QUOTA_KEY = "__default__";
export const OFFICIAL_QUOTA_UNSUPPORTED_TEXT = "官方暂未提供额度查询";

export function isOfficialUnsupportedReason(reason?: string | null): boolean {
	return reason === "official_unsupported" || reason === "official-unsupported";
}

export function agyQuotaUnsupportedMessage(reason?: string | null): string {
	if (isOfficialUnsupportedReason(reason)) return OFFICIAL_QUOTA_UNSUPPORTED_TEXT;
	if (reason === "import_unavailable") return "额度服务未启用，暂无法查询额度。";
	if (reason === "needs-login" || reason === "not-logged-in") return "账号需要重新登录。";
	if (reason === "proxy-blocked" || reason === "network-blocked") return "网络或固定代理阻塞，暂无法读取额度。";
	return "当前暂不支持查询实时额度。";
}

export function isImportUnavailableApiError(error: unknown): boolean {
	if (!(error instanceof ApiError)) return false;
	const code = error.data && typeof error.data === "object" ? (error.data as { error?: unknown }).error : undefined;
	return error.status === 503 || code === "import_unavailable" || error.message === "import_unavailable";
}

/** 清理 Antigravity 文本中的登录 URL、OAuth 回调参数与令牌，避免进入界面或日志。 */
export function sanitizeAntigravityText(raw?: string | null): string {
	if (!raw) return "";
	let text = String(raw);
	text = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[已隐藏链接]");
	text = text.replace(/([?&])(code|state|scope|id_token|access_token|refresh_token|token)=[^&\s"'<>]+/gi, "$1$2=[已隐藏]");
	text = text.replace(/"(?:refresh_?token|access_?token|id_?token)"\s*:\s*"[^"]*"/gi, "[已隐藏凭证]");
	text = text.replace(/\b(?:refresh_?token|access_?token|id_?token)\s*[:=]\s*[^\s,;]+/gi, "[已隐藏凭证]");
	text = text.replace(/\brt:[A-Za-z0-9._:/-]{4,}/gi, "[已隐藏凭证]");
	text = text.replace(/\b(?:1\/\/|ya29\.|AIza)[A-Za-z0-9._-]{8,}/g, "[已隐藏凭证]");
	text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+/g, "[已隐藏凭证]");
	return text.trim();
}

export function isLocalAgyPage() {
	return (getActivePeerId() ? !!useStore.getState().system?.local : !base()) && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
}

async function agyQuotaApi<T>(suffix: "/quota" | "/quota/refresh", json?: object, signal?: AbortSignal) {
	if (!isLocalAgyPage()) throw new ApiError(403, "local_only");
	return api<T>(AGY_ACCOUNTS_URL + suffix, {
		method: json ? "POST" : "GET",
		json,
		signal,
		redirect: "error",
		cache: "no-store",
	});
}

function pad2(n: number) {
	return String(n).padStart(2, "0");
}

/** 将 ISO 重置时间格式化为「今天 HH:mm 重置」「明天 HH:mm 重置」或「M月D日 HH:mm 重置」（过滤 1970 占位时间戳）。 */
export function formatQuotaResetTime(iso?: string | null, now = new Date()): string {
	if (!iso) return "";
	const d = new Date(iso);
	const ms = d.getTime();
	if (Number.isNaN(ms) || ms <= 86_400_000) return "";
	const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(d, now)) return `今天 ${hm} 重置`;
	const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
	if (sameDay(d, tomorrow)) return `明天 ${hm} 重置`;
	return `${d.getMonth() + 1}月${d.getDate()}日 ${hm} 重置`;
}

/** 将毫秒时间戳格式化为「更新于 HH:mm」。 */
export function formatQuotaUpdatedAt(ts?: number | null): string {
	if (ts == null || !Number.isFinite(ts)) return "";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	return `更新于 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function toQuotaPercent(fraction: number): number {
	if (!Number.isFinite(fraction)) return 0;
	return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

/** 进度条统一语义配色：绿色 >= 50%、琥珀 20%–49%、红色 < 20%。 */
export function quotaBarColor(pct: number): string {
	if (pct >= 50) return "var(--ok, #16a34a)";
	if (pct >= 20) return "var(--warn, #d97706)";
	return "var(--danger, #dc2626)";
}

/** 统一排序：确保「5 小时额度」始终排在「周额度」之前（兼容历史缓存或不同顺序返回）。 */
export function quotaPeriodRank(labelOrWindow: string): number {
	if (/5\s*(?:小时|h\b|hours?\b)/i.test(labelOrWindow)) return 0;
	if (/周|7\s*天|weekly|\bweek\b/i.test(labelOrWindow)) return 2;
	return 1;
}

function sortAgyBuckets(buckets: AgyQuotaBucket[]): AgyQuotaBucket[] {
	if (buckets.length <= 1) return buckets;
	return [...buckets].sort((a, b) => quotaPeriodRank(`${a.window ?? ""} ${a.label}`) - quotaPeriodRank(`${b.window ?? ""} ${b.label}`));
}

function fallbackQuotaError(quota?: AgyAccountQuota): string {
	if (quota?.errorMessage) return quota.errorMessage;
	if (quota?.status === "expired") return "账号登录已过期，请重新登录或切换账号。";
	if (quota?.status === "unavailable") return "当前账号暂不支持查询实时额度。";
	return "暂未获取到额度信息，可稍后点击刷新重试。";
}

export interface AgyQuotaController {
	data: AgyQuotaMapResponse | null;
	loading: boolean;
	refreshing: string | null;
	notice: string;
	requestError: string;
	unsupportedReason: string | null;
	reload: () => Promise<void>;
	refreshCurrent: () => Promise<void>;
	refreshSubject: (subject: string) => Promise<void>;
	refreshAll: () => Promise<void>;
}

function isQuotaUnavailablePayload(x: unknown): x is { available: false; reason?: string | null } {
	return Boolean(x && typeof x === "object" && (x as { available?: unknown }).available === false);
}

/** 按需读取并手动刷新 Antigravity 额度（无任何自动轮询定时器）。 */
export function useAgyQuota(enabled: boolean, refreshTick = 0): AgyQuotaController {
	const [data, setData] = useState<AgyQuotaMapResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [refreshing, setRefreshing] = useState<string | null>(null);
	const [notice, setNotice] = useState("");
	const [requestError, setRequestError] = useState("");
	const [unsupportedReason, setUnsupportedReason] = useState<string | null>(null);
	const dataSeq = useRef(0);
	const readSeq = useRef(0);
	const refreshSeq = useRef(0);
	const refreshingRef = useRef<string | null>(null);
	const noticeTimer = useRef<number | null>(null);

	const showNotice = useCallback((text: string) => {
		setNotice(text);
		if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
		noticeTimer.current = window.setTimeout(() => setNotice(""), 3200);
	}, []);

	useEffect(() => () => {
		if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
	}, []);

	const fetchReadonly = useCallback(async (signal?: AbortSignal) => {
		if (!isLocalAgyPage()) return;
		const dId = ++dataSeq.current;
		const rId = ++readSeq.current;
		setLoading(true);
		try {
			const res = await agyQuotaApi<AgyQuotaMapResponse | { available: false; reason?: string | null }>("/quota", undefined, signal);
			if (!signal?.aborted && dId === dataSeq.current) {
				if (isQuotaUnavailablePayload(res) || !res || typeof res !== "object" || !("quotas" in res)) {
					setData(null);
					setRequestError("");
					setUnsupportedReason(isQuotaUnavailablePayload(res) ? (res.reason || "official-unsupported") : null);
					return;
				}
				setUnsupportedReason(null);
				setData(res);
				setRequestError("");
			}
		} catch (e) {
			if (!signal?.aborted && dId === dataSeq.current) {
				if (isImportUnavailableApiError(e)) {
					setData(null);
					setRequestError("");
					setUnsupportedReason("import_unavailable");
				} else if (e instanceof ApiError && [403, 404, 410, 501].includes(e.status)) {
					setData(null);
					setRequestError("");
					setUnsupportedReason(e.status === 410 ? "official_unsupported" : null);
				} else {
					setRequestError("暂未能读取实时额度，请稍后重试。");
				}
			}
		} finally {
			if (!signal?.aborted && rId === readSeq.current) setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!enabled) {
			// 关闭或切为官方不支持额度时立即清空旧数据，避免残留上个账号的额度缓存
			dataSeq.current++;
			setData(null);
			setLoading(false);
			setRequestError("");
			setUnsupportedReason(null);
			return;
		}
		const controller = new AbortController();
		void fetchReadonly(controller.signal);
		return () => controller.abort();
	}, [enabled, refreshTick, fetchReadonly]);

	const runRefresh = useCallback(async (tag: string, payload: Record<string, unknown>, targetKey?: string) => {
		if (!isLocalAgyPage() || refreshingRef.current) return;
		const dId = ++dataSeq.current;
		const fId = ++refreshSeq.current;
		refreshingRef.current = tag;
		setRefreshing(tag);
		setRequestError("");
		try {
			const res = await agyQuotaApi<AgyQuotaMapResponse | { available: false; reason?: string | null }>("/quota/refresh", payload);
			if (dId !== dataSeq.current) return;
			if (isQuotaUnavailablePayload(res) || !res || typeof res !== "object" || !("quotas" in res)) {
				setData(null);
				setUnsupportedReason(isQuotaUnavailablePayload(res) ? (res.reason || "official-unsupported") : "official-unsupported");
				return;
			}
			setUnsupportedReason(null);
			setData(res);
			const key = targetKey ?? res.activeKey ?? AGY_DEFAULT_QUOTA_KEY;
			if (tag === "all") {
				const vals = Object.values(res.quotas);
				if (vals.length > 0 && vals.every((q) => q.cached)) showNotice("刚刚已刷新");
			} else if (res.quotas[key]?.cached) {
				showNotice("刚刚已刷新");
			}
		} catch (e) {
			if (dId === dataSeq.current) {
				if (isImportUnavailableApiError(e)) {
					setData(null);
					setUnsupportedReason("import_unavailable");
				} else if (e instanceof ApiError && [403, 404, 410, 501].includes(e.status)) {
					setData(null);
					setUnsupportedReason("official_unsupported");
				} else {
					setRequestError("刷新额度失败，请检查网络后重试。");
				}
			}
		} finally {
			if (fId === refreshSeq.current) {
				refreshingRef.current = null;
				setRefreshing(null);
			}
		}
	}, [showNotice]);

	const reload = useCallback(() => (enabled ? fetchReadonly() : Promise.resolve()), [enabled, fetchReadonly]);
	const refreshCurrent = useCallback(() => (enabled ? runRefresh("current", {}) : Promise.resolve()), [enabled, runRefresh]);
	const refreshSubject = useCallback((subject: string) => (enabled ? runRefresh(subject, { subject }, subject) : Promise.resolve()), [enabled, runRefresh]);
	const refreshAll = useCallback(() => (enabled ? runRefresh("all", { all: true }) : Promise.resolve()), [enabled, runRefresh]);

	return useMemo(
		() => ({ data, loading, refreshing, notice, requestError, unsupportedReason, reload, refreshCurrent, refreshSubject, refreshAll }),
		[data, loading, refreshing, notice, requestError, unsupportedReason, reload, refreshCurrent, refreshSubject, refreshAll],
	);
}

export function QuotaGroupsList({ groups, compact }: { groups: AgyQuotaGroup[]; compact?: boolean }) {
	if (!groups.length) return <div className="text-[11px] text-mut2">暂无模型分组额度数据</div>;
	return (
		<div className={cx("space-y-2", compact && "space-y-1.5")}>
			{groups.map((g) => {
				const pct = toQuotaPercent(g.remainingFraction);
				const bucketItems = sortAgyBuckets(g.buckets).map((b) => ({
					bucket: b,
					pct: toQuotaPercent(b.remainingFraction),
					reset: formatQuotaResetTime(b.resetTime),
				}));
				const anyBucketReset = bucketItems.some((item) => Boolean(item.reset));
				const groupReset = formatQuotaResetTime(g.resetTime);
				const showGroupReset = Boolean(groupReset) && !anyBucketReset;
				return (
					<div key={g.id} className="space-y-1">
						<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11.5px]">
							<span className="font-medium text-fg">{g.label}</span>
							<div className="flex items-baseline gap-2 tabular-nums">
								<span className="font-medium text-fg">{pct}%</span>
								{showGroupReset && <span className="text-[11px] text-mut2">{groupReset}</span>}
							</div>
						</div>
						<div className="h-[3px] w-full overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${g.label} 剩余 ${pct}%`}>
							<div className="h-full rounded-full transition-[width] duration-200" data-quota-bar="" style={{ width: `${pct}%`, backgroundColor: quotaBarColor(pct) }} />
						</div>
						{bucketItems.length > 0 && (
							<div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-mut2 tabular-nums">
								{bucketItems.map(({ bucket: b, pct: bucketPct, reset: bucketReset }) => (
									<span key={b.id} className="break-words">
										{b.label} {bucketPct}%{b.disabled ? "（已停用）" : ""}{bucketReset ? ` · ${bucketReset}` : ""}
									</span>
								))}
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}

export function TierTag({ tier }: { tier?: string | null }) {
	if (!tier) return null;
	return <span className="rounded-md border border-line bg-hover/70 px-1.5 py-0.5 text-[10.5px] font-normal text-mut">{tier}</span>;
}

/** Antigravity 卡片本体上的当前激活账号实时额度摘要。 */
export function AgyQuotaSummary({ quota, currentSubject, disabled }: { quota: AgyQuotaController; currentSubject?: string | null; disabled?: boolean }) {
	if (quota.unsupportedReason) {
		return (
			<div className="space-y-1 border-t border-line pt-2.5 text-xs" data-testid="agy-quota-summary" data-status="unavailable" data-reason={quota.unsupportedReason}>
				<div className="text-[11.5px] font-medium text-mut">实时额度</div>
				<div className="text-[11.5px] text-mut2">{agyQuotaUnsupportedMessage(quota.unsupportedReason)}</div>
			</div>
		);
	}
	const key = quota.data?.activeKey ?? currentSubject ?? AGY_DEFAULT_QUOTA_KEY;
	const item = quota.data?.quotas[key];
	const busy = quota.refreshing !== null;
	return (
		<div className="space-y-2 border-t border-line pt-2.5 text-xs" data-testid="agy-quota-summary">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="text-[11.5px] font-medium text-mut">实时额度</span>
					<TierTag tier={item?.tier} />
					{quota.notice && <span role="status" className="text-[11px] text-mut2">{quota.notice}</span>}
				</div>
				<Button size="sm" variant="ghost" className="h-6 px-2 text-[11.5px]" disabled={disabled || busy} onClick={() => void quota.refreshCurrent()} data-testid="agy-quota-refresh">
					<RefreshCw size={12} className={quota.refreshing === "current" ? "animate-spin motion-reduce:animate-none" : undefined} />
					<span>{quota.refreshing === "current" ? "刷新中…" : "刷新额度"}</span>
				</Button>
			</div>
			{quota.loading && !item ? (
				<div className="text-[11.5px] text-mut2">正在读取实时额度…</div>
			) : quota.requestError && !item ? (
				<div className="text-[11.5px] text-mut2">{quota.requestError}</div>
			) : !item ? (
				<div className="text-[11.5px] text-mut2">暂未读取到额度，点右侧「刷新额度」获取。</div>
			) : item.status === "ok" ? (
				<QuotaGroupsList groups={item.groups} />
			) : (
				<div className="text-[11.5px] text-mut2">{fallbackQuotaError(item)}</div>
			)}
			{quota.requestError && item && <div className="text-[11px] text-mut2">{quota.requestError}</div>}
		</div>
	);
}

/** 内联账号管理中，单个账号下的紧凑实时额度区块。 */
export function AgyAccountQuotaCard({
	item,
	loading,
	refreshing,
	disabled,
	onRefresh,
	label,
	unsupportedReason,
}: {
	item?: AgyAccountQuota;
	loading?: boolean;
	refreshing?: boolean;
	disabled?: boolean;
	onRefresh?: () => void;
	label?: string;
	unsupportedReason?: string | null;
}) {
	if (unsupportedReason) {
		return (
			<div className="mt-2 w-full border-t border-line/70 pt-2 text-[11px] text-mut2" data-testid="agy-account-quota" data-status="unavailable" data-reason={unsupportedReason}>
				{agyQuotaUnsupportedMessage(unsupportedReason)}
			</div>
		);
	}
	return (
		<div className="mt-2 w-full space-y-1.5 border-t border-line/70 pt-2 text-xs" data-testid="agy-account-quota">
			<div className="flex flex-wrap items-center justify-between gap-1.5">
				<div className="flex flex-wrap items-center gap-1.5">
					{label && <span className="text-[11px] text-mut">{label}</span>}
					<TierTag tier={item?.tier} />
					{item?.stale && <span className="text-[10.5px] text-mut2">缓存</span>}
				</div>
				{onRefresh ? (
					<button
						type="button"
						disabled={disabled || refreshing}
						onClick={onRefresh}
						className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-mut hover:bg-hover hover:text-fg disabled:opacity-50"
					>
						<RefreshCw size={11} className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} />
						<span>{refreshing ? "刷新中…" : "刷新"}</span>
					</button>
				) : (
					<span className="text-[10.5px] text-mut2">可点上方「刷新全部额度」更新</span>
				)}
			</div>
			{loading && !item ? (
				<div className="text-[11px] text-mut2">正在读取额度…</div>
			) : !item ? (
				<div className="text-[11px] text-mut2">暂未读取额度，点右侧「刷新」查看。</div>
			) : item.status === "ok" ? (
				<QuotaGroupsList groups={item.groups} compact />
			) : (
				<div className="text-[11px] text-mut2">{fallbackQuotaError(item)}</div>
			)}
		</div>
	);
}
