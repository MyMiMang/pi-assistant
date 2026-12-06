/**
 * 统一多渠道额度 / 限额展示组件（消费 /api/quota 与 /api/quota/refresh）：
 * - mode="unsupported" 直接返回 null（不占版面）；
 * - mode="active"（反重力、本机 Codex 等）支持按需读取、手动刷新与冷却提示、超过 3 条折叠；
 * - mode="passive"（订阅直连、Claude Code 等）仅展示最近对话被动限额与更新时间，不放刷新按钮；
 * - 严禁关闭后轮询，切换模型或卸载时用 AbortController 取消旧请求。
 */
import { ChevronDown, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, getActivePeerId } from "../api";
import type { ProviderQuotaSnapshot, ProviderQuotaWindow } from "../types";
import { formatQuotaResetTime, formatQuotaUpdatedAt, quotaBarColor, quotaPeriodRank, TierTag, toQuotaPercent } from "./AgyQuotaPanel";
import { Button, cx } from "./ui";

export interface ProviderQuotaSectionProps {
	provider: string;
	modelId?: string | null;
	active?: boolean;
	compact?: boolean;
}

const QUOTA_CACHE_LIMIT = 32;
const ACTIVE_QUOTA_PROVIDERS = new Set(["antigravity", "codex"]);
const PASSIVE_QUOTA_PROVIDERS = new Set(["openai-codex", "anthropic", "claude-code"]);
const quotaCache = new Map<string, ProviderQuotaSnapshot>();

export function knownQuotaMode(provider: string): "active" | "passive" | null {
	if (ACTIVE_QUOTA_PROVIDERS.has(provider)) return "active";
	if (PASSIVE_QUOTA_PROVIDERS.has(provider)) return "passive";
	return null;
}

function quotaCacheKey(provider: string, modelId?: string | null): string {
	return `${getActivePeerId() ?? "local"}\0${provider}\0${modelId ?? ""}`;
}

export function readCachedProviderQuota(provider: string, modelId?: string | null): ProviderQuotaSnapshot | null {
	if (!provider) return null;
	return quotaCache.get(quotaCacheKey(provider, modelId)) ?? null;
}

function touchCachedProviderQuota(provider: string, modelId?: string | null): void {
	const key = quotaCacheKey(provider, modelId);
	const cached = quotaCache.get(key);
	if (!cached) return;
	quotaCache.delete(key);
	quotaCache.set(key, cached);
}

export function writeCachedProviderQuota(provider: string, modelId: string | null | undefined, snapshot: ProviderQuotaSnapshot): void {
	if (!provider || snapshot.mode === "unsupported") return;
	const key = quotaCacheKey(provider, modelId);
	if (quotaCache.has(key)) quotaCache.delete(key);
	quotaCache.set(key, snapshot);
	while (quotaCache.size > QUOTA_CACHE_LIMIT) {
		const oldest = quotaCache.keys().next().value;
		if (oldest === undefined) break;
		quotaCache.delete(oldest);
	}
}

export function deleteCachedProviderQuota(provider: string, modelId?: string | null): void {
	if (!provider) return;
	if (modelId !== undefined) {
		quotaCache.delete(quotaCacheKey(provider, modelId));
		return;
	}
	const prefix = `${getActivePeerId() ?? "local"}\0${provider}\0`;
	for (const key of quotaCache.keys()) {
		if (key.startsWith(prefix)) quotaCache.delete(key);
	}
}

export function clearProviderQuotaCache(): void {
	quotaCache.clear();
}

function windowGroupPrefix(label: string): string | null {
	const idx = label.indexOf(" · ");
	if (idx <= 0) return null;
	return label.slice(0, idx).trim() || null;
}

function defaultVisibleCount(windows: ProviderQuotaWindow[]): number {
	if (windows.length <= 3) return windows.length;
	const p3 = windowGroupPrefix(windows[2].label);
	const p4 = windowGroupPrefix(windows[3].label);
	if (p3 && p4 && p3 === p4) return 4;
	return 3;
}

export function sortProviderQuotaWindows(windows?: readonly ProviderQuotaWindow[] | null): ProviderQuotaWindow[] {
	if (!windows?.length) return [];
	return [...windows].sort((a, b) => {
		const curDiff = Number(Boolean(b.current)) - Number(Boolean(a.current));
		if (curDiff !== 0) return curDiff;
		const pa = windowGroupPrefix(a.label);
		const pb = windowGroupPrefix(b.label);
		if (pa === pb) {
			const ra = quotaPeriodRank(a.label);
			const rb = quotaPeriodRank(b.label);
			if (ra !== 1 || rb !== 1) return ra - rb;
		}
		return 0;
	});
}

function isValidSnapshot(x: unknown): x is ProviderQuotaSnapshot {
	if (!x || typeof x !== "object") return false;
	const o = x as Partial<ProviderQuotaSnapshot>;
	return (o.mode === "active" || o.mode === "passive" || o.mode === "unsupported") && typeof o.status === "string" && Array.isArray(o.windows);
}

function statusFallbackMessage(s: ProviderQuotaSnapshot): string {
	if (s.message?.trim()) return s.message.trim();
	if (s.mode === "passive") {
		if (s.status === "expired") return "账号登录已过期，请前往设置重新登录。";
		if (s.status === "unavailable") return "当前渠道暂不支持限额显示。";
		if (s.status === "error") return "暂未能读取最近限额。";
		return "发送消息后会自动显示最近一次限额";
	}
	if (s.status === "expired") return "账号登录已过期，请前往设置重新登录或切换账号。";
	if (s.status === "unavailable") return "当前账号暂不支持查询实时额度。";
	if (s.status === "empty") return "暂未读取到额度，点右侧「刷新」获取。";
	return "暂未获取到额度信息，可稍后点击刷新重试。";
}

export function QuotaWindowRow({ w, showCurrentBadge }: { w: ProviderQuotaWindow; showCurrentBadge: boolean }) {
	const pct = w.remainingFraction == null ? null : toQuotaPercent(w.remainingFraction);
	const reset = formatQuotaResetTime(w.resetTime);
	return (
		<div className="space-y-1" data-testid={`context-quota-window-${w.id}`}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11.5px]">
				<span className="flex min-w-0 items-center gap-1 font-medium text-fg">
					<span className="truncate">{w.label}</span>
					{showCurrentBadge && w.current && (
						<span className="shrink-0 rounded bg-accent-soft px-1 py-px text-[10px] font-medium text-accent">当前</span>
					)}
					{w.disabled && <span className="shrink-0 text-[10.5px] font-normal text-mut2">（已停用）</span>}
				</span>
				<span className="shrink-0 font-medium text-fg tabular-nums">{pct == null ? "—" : `${pct}%`}</span>
			</div>
			<div
				className="h-1 w-full overflow-hidden rounded-full bg-hover"
				role="progressbar"
				aria-valuenow={pct ?? undefined}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-label={`${w.label}${pct != null ? ` 剩余 ${pct}%` : ""}`}
			>
				{pct != null && (
					<div
						className="h-full rounded-full transition-[width] duration-200"
						data-quota-bar=""
						style={{ width: `${pct}%`, backgroundColor: quotaBarColor(pct) }}
					/>
				)}
			</div>
			{(reset || w.detail) && (
				<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[10.5px] text-mut2 tabular-nums">
					{w.detail ? <span className="min-w-0 truncate" title={w.detail}>{w.detail}</span> : <span />}
					{reset && <span className="shrink-0">{reset}</span>}
				</div>
			)}
		</div>
	);
}

export function ProviderQuotaSection({ provider, modelId, active = true, compact = true }: ProviderQuotaSectionProps) {
	const knownMode = active && provider ? knownQuotaMode(provider) : null;
	const requestKey = active && provider ? quotaCacheKey(provider, modelId) : "";
	const [prevKey, setPrevKey] = useState(requestKey);
	const [snapshot, setSnapshot] = useState<ProviderQuotaSnapshot | null>(() =>
		active && provider ? readCachedProviderQuota(provider, modelId) : null,
	);
	const [loading, setLoading] = useState<boolean>(() =>
		Boolean(active && provider && !readCachedProviderQuota(provider, modelId) && knownMode),
	);
	const [refreshing, setRefreshing] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [notice, setNotice] = useState("");
	const [reqErr, setReqErr] = useState("");
	const seqRef = useRef(0);
	const refreshCtrlRef = useRef<AbortController | null>(null);
	const noticeTimerRef = useRef<number | null>(null);

	if (prevKey !== requestKey) {
		const nextCached = active && provider ? readCachedProviderQuota(provider, modelId) : null;
		setPrevKey(requestKey);
		setSnapshot(nextCached);
		setLoading(Boolean(active && provider && !nextCached && knownMode));
		setExpanded(false);
		setRefreshing(false);
		setNotice("");
		setReqErr("");
	}

	const showNotice = useCallback((text: string) => {
		setNotice(text);
		if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
		noticeTimerRef.current = window.setTimeout(() => setNotice(""), 3200);
	}, []);

	useEffect(() => () => {
		if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
		refreshCtrlRef.current?.abort();
	}, []);

	useEffect(() => {
		refreshCtrlRef.current?.abort();
		if (!active || !provider) return;
		const id = ++seqRef.current;
		const ctrl = new AbortController();
		const cachedAtStart = readCachedProviderQuota(provider, modelId);
		if (cachedAtStart) touchCachedProviderQuota(provider, modelId);
		const q = new URLSearchParams({ provider });
		if (modelId) q.set("model", modelId);
		void api<ProviderQuotaSnapshot>(`/api/quota?${q.toString()}`, { signal: ctrl.signal, cache: "no-store" })
			.then((res) => {
				if (ctrl.signal.aborted || id !== seqRef.current) return;
				setLoading(false);
				if (!isValidSnapshot(res) || res.mode === "unsupported") {
					deleteCachedProviderQuota(provider);
					setSnapshot(null);
					return;
				}
				if (res.status !== "error") writeCachedProviderQuota(provider, modelId, res);
				else deleteCachedProviderQuota(provider, modelId ?? null);
				setSnapshot(res);
			})
			.catch((e) => {
				if (ctrl.signal.aborted || id !== seqRef.current) return;
				setLoading(false);
				if (e instanceof ApiError && [403, 404, 501].includes(e.status)) {
					deleteCachedProviderQuota(provider);
					setSnapshot(null);
					return;
				}
				if (cachedAtStart) return;
				setSnapshot({
					provider,
					mode: knownMode ?? "active",
					status: "error",
					fetchedAt: null,
					cached: false,
					windows: [],
					message: knownMode === "passive" ? "暂未能读取渠道限额，请稍后再试。" : "暂未能读取渠道额度，可稍后点击刷新重试。",
				});
			});
		return () => ctrl.abort();
	}, [active, provider, modelId, knownMode]);

	const handleRefresh = useCallback(async () => {
		if (!active || !provider || refreshing) return;
		refreshCtrlRef.current?.abort();
		const ctrl = new AbortController();
		refreshCtrlRef.current = ctrl;
		const id = ++seqRef.current;
		setRefreshing(true);
		setReqErr("");
		setNotice("");
		try {
			const res = await api<ProviderQuotaSnapshot>("/api/quota/refresh", {
				method: "POST",
				json: modelId ? { provider, model: modelId } : { provider },
				signal: ctrl.signal,
				cache: "no-store",
			});
			if (ctrl.signal.aborted || id !== seqRef.current) return;
			if (isValidSnapshot(res)) {
				if (res.mode === "unsupported") {
					deleteCachedProviderQuota(provider);
					setSnapshot(null);
					return;
				}
				if (res.status !== "error") writeCachedProviderQuota(provider, modelId, res);
				else deleteCachedProviderQuota(provider, modelId ?? null);
				setSnapshot(res);
				if (res.cached) showNotice("刚刚刷新过");
			}
		} catch (e) {
			if (!ctrl.signal.aborted && id === seqRef.current) {
				if (e instanceof ApiError && [403, 404, 501].includes(e.status)) {
					deleteCachedProviderQuota(provider);
					setSnapshot(null);
					return;
				}
				setReqErr("刷新额度失败，请稍后重试。");
			}
		} finally {
			if (!ctrl.signal.aborted && id === seqRef.current) setRefreshing(false);
		}
	}, [active, provider, modelId, refreshing, showNotice]);

	const sortedWindows = useMemo(() => sortProviderQuotaWindows(snapshot?.windows), [snapshot?.windows]);

	if (!active || !provider) return null;

	if (!snapshot) {
		if (!loading || !knownMode) return null;
		return (
			<div
				className={cx("space-y-2 border-t border-line pt-2.5 text-xs", !compact && "pt-2.5")}
				data-testid="context-quota-section"
				data-mode={knownMode}
				data-status="loading"
				data-provider={provider}
				aria-busy="true"
			>
				<div className="flex flex-wrap items-center justify-between gap-1.5">
					<div className="flex min-w-0 flex-wrap items-center gap-1.5">
						<span className="font-semibold text-fg">{knownMode === "active" ? "渠道额度" : "渠道限额"}</span>
						{knownMode === "passive" && <span className="text-[11px] text-mut2">最近对话</span>}
					</div>
				</div>
				<div className="text-[11.5px] leading-relaxed text-mut2" data-testid="context-quota-message">
					{knownMode === "active" ? "正在读取额度…" : "正在读取限额…"}
				</div>
			</div>
		);
	}

	if (snapshot.mode === "unsupported") return null;

	const collapseAt = defaultVisibleCount(sortedWindows);
	const hiddenCount = Math.max(0, sortedWindows.length - collapseAt);
	const hasOverflow = hiddenCount > 0;
	const visibleWindows = hasOverflow && !expanded ? sortedWindows.slice(0, collapseAt) : sortedWindows;
	const updatedLabel = formatQuotaUpdatedAt(snapshot.fetchedAt);

	return (
		<div
			className={cx("space-y-2 border-t border-line pt-2.5 text-xs", !compact && "pt-2.5")}
			data-testid="context-quota-section"
			data-mode={snapshot.mode}
			data-status={snapshot.status}
			data-provider={provider}
		>
			<div className="flex flex-wrap items-center justify-between gap-1.5">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="font-semibold text-fg">{snapshot.mode === "active" ? "渠道额度" : "渠道限额"}</span>
					<TierTag tier={snapshot.tier} />
					{snapshot.mode === "passive" && <span className="text-[11px] text-mut2">最近对话</span>}
					{snapshot.mode === "active" && notice && (
						<span role="status" className="text-[11px] text-mut2" data-testid="context-quota-notice">{notice}</span>
					)}
					{snapshot.mode === "active" && !notice && snapshot.stale && (
						<span className="text-[11px] text-mut2">缓存</span>
					)}
				</div>
				{snapshot.mode === "active" ? (
					<Button
						size="sm"
						variant="ghost"
						className="h-6 px-2 text-[11.5px]"
						disabled={refreshing}
						onClick={() => void handleRefresh()}
						data-testid="context-quota-refresh"
					>
						<RefreshCw size={12} className={refreshing ? "animate-spin" : undefined} />
						<span>{refreshing ? "刷新中…" : "刷新"}</span>
					</Button>
				) : (
					snapshot.status === "ok" && updatedLabel && (
						<span className="text-[11px] text-mut2 tabular-nums" data-testid="context-quota-updated">{updatedLabel}</span>
					)
				)}
			</div>

			{snapshot.status === "ok" && visibleWindows.length > 0 ? (
				<div className={cx("space-y-2", compact && "space-y-1.5")}>
					{visibleWindows.map((w) => (
						<QuotaWindowRow key={w.id} w={w} showCurrentBadge={sortedWindows.length > 1} />
					))}
					{hasOverflow && (
						<button
							type="button"
							onClick={() => setExpanded((v) => !v)}
							className="inline-flex items-center gap-1 text-[11px] text-mut hover:text-fg"
							data-testid="context-quota-expand"
						>
							<ChevronDown size={12} className={cx("transition-transform", expanded && "rotate-180")} />
							<span>{expanded ? "收起" : `展开其余 ${hiddenCount} 项`}</span>
						</button>
					)}
				</div>
			) : (
				<div className="text-[11.5px] leading-relaxed text-mut2" data-testid="context-quota-message">
					{statusFallbackMessage(snapshot)}
				</div>
			)}

			{reqErr && <div className="text-[11px] text-mut2" role="status">{reqErr}</div>}
		</div>
	);
}
