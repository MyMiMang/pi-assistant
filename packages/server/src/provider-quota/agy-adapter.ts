import type { AgyQuotaMapResponse, ProviderQuotaSnapshot, ProviderQuotaWindow } from "@pi-assistant/shared";
import type { createAgyQuotaService } from "../cli-agents/agy-quota.ts";

import { agyQuotaPeriod, agyQuotaPeriodLabel, agyQuotaPeriodRank } from "../cli-agents/agy-quota-period.ts";

type AgyService = Pick<ReturnType<typeof createAgyQuotaService>, "get" | "refresh">;
const names: Record<string, string> = { "claude-gpt": "Claude & GPT", gemini: "Gemini", "gemini-pro": "Gemini Pro", "gemini-flash": "Gemini Flash" };
const tiers = new Set(["Google AI Pro", "Google AI Ultra", "Antigravity", "Free", "Pro", "Ultra", "Google AI Plus"]);

/** 仅投影当前账号，不返回 subject、邮箱或其他账号信息。沿用现有服务的缓存和冷却。 */
export function adaptAgyQuota(data: AgyQuotaMapResponse, modelId = ""): ProviderQuotaSnapshot {
	const quota = data.activeKey ? data.quotas[data.activeKey] : undefined;
	const base: ProviderQuotaSnapshot = { provider: "antigravity", mode: "active", status: "unavailable", fetchedAt: null, cached: false, cooldownMs: data.cooldownMs, windows: [] };
	if (!quota) return { ...base, message: "尚无当前账号的额度，请登录后刷新" };
	const model = modelId.toLowerCase().split("/").at(-1) ?? "";
	const isCurrent = (id: string) => model.startsWith("gemini") ? (id === "gemini" || id === (model.includes("pro") ? "gemini-pro" : "gemini-flash")) : /^(claude|gpt)/.test(model) && id === "claude-gpt";
	const windows: ProviderQuotaWindow[] = [];
	for (const [index, group] of quota.groups.entries()) {
		const label = names[group.id] ?? "其他模型额度", id = names[group.id] ? group.id : `group-${index}`;
		const common = { current: isCurrent(group.id) };
		// 有官方周期桶则只展示桶，避免把相同分组额度重复呈现一次。
		if (group.buckets.length) for (const { bucket, i, period } of group.buckets.map((bucket, i) => ({ bucket, i, period: agyQuotaPeriod(bucket.window, bucket.label, bucket.id) }))
			.sort((a, b) => agyQuotaPeriodRank(a.period) - agyQuotaPeriodRank(b.period))) {
			windows.push({ ...common, id: `${id}-${i}`, label: `${label} · ${agyQuotaPeriodLabel(period)}`, remainingFraction: fraction(bucket.remainingFraction), resetTime: bucket.resetTime === null ? null : iso(bucket.resetTime) ?? (bucket.resetTime === undefined && period === "5h" ? iso(group.resetTime) : null), disabled: bucket.disabled });
		} else windows.push({ ...common, id, label, remainingFraction: fraction(group.remainingFraction), resetTime: iso(group.resetTime) });
	}
	windows.sort((a, b) => Number(!!b.current) - Number(!!a.current));
	return { ...base, status: quota.status, fetchedAt: quota.fetchedAt, cached: quota.cached, stale: quota.stale, tier: tiers.has(quota.tier ?? "") ? quota.tier : null, windows,
		...(quota.status !== "ok" ? { message: quota.errorCode === "unsupported" ? "当前官方 Antigravity 版本不支持查询额度，请升级后再试" : quota.errorMessage === "固定代理不可用，已拦截额度查询，未回落直连" ? quota.errorMessage : quota.status === "expired" ? "登录已过期，请重新登录后刷新" : quota.errorCode === "rate_limited" ? "查询过于频繁，请稍后再试" : "暂时无法获取额度，请稍后刷新" } : {}) };
}
function fraction(n: number): number | null { return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null; }
function iso(s?: string | null): string | null { const n = s ? Date.parse(s) : NaN; return Number.isFinite(n) && n > 86_400_000 ? new Date(n).toISOString() : null; }
export function createAgyQuotaAdapter(service: AgyService) {
	return async (model?: string, refresh = false, signal?: AbortSignal) => adaptAgyQuota(await (refresh ? service.refresh({}, signal) : service.get(signal)), model);
}
