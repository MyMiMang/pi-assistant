import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";

const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const TIERS = new Set(["free", "go", "plus", "pro", "team", "business", "enterprise", "edu", "unknown"]);

/** 只投影额度公开字段，绝不透传账号、服务端文案或异常。 */
export function parseCodexRateLimits(raw: unknown, modelId: string | undefined, fetchedAt: number): ProviderQuotaSnapshot {
	const root = object(raw);
	const byId = object(root.rateLimitsByLimitId);
	const entries = Object.entries(byId);
	const match = modelId ? entries.find(([, v]) => object(v).normalModelSlug === modelId)
		?? entries.find(([id, v]) => id === modelId || object(v).limitId === modelId) : undefined;
	const limits = object(match?.[1] ?? root.rateLimits);
	const tier = typeof limits.planType === "string" && TIERS.has(limits.planType) ? limits.planType : undefined;
	const disabled = root.ordinaryUsageAllowed === false || limits.ordinaryUsageAllowed === false;
	const windows: ProviderQuotaSnapshot["windows"] = [];
	for (const id of ["primary", "secondary"] as const) {
		const w = object(limits[id]);
		if (!Object.keys(w).length) continue;
		const minutes = w.windowDurationMins;
		const label = minutes === 300 ? "5 小时额度" : minutes === 10080 ? "周额度" : id === "primary" ? "短期额度" : "长期额度";
		const remainingFraction = finite(w.usedPercent) ? 1 - Math.min(100, Math.max(0, w.usedPercent)) / 100 : null;
		const reset = finite(w.resetsAt) ? new Date(w.resetsAt * 1000) : undefined;
		const resetTime = reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined;
		windows.push({ id, label, remainingFraction, ...(resetTime ? { resetTime } : {}), ...(disabled ? { disabled: true } : {}) });
	}
	return {
		provider: "codex", mode: "active", status: windows.length ? "ok" : "empty", fetchedAt, cached: false,
		label: "Codex 额度", ...(tier ? { tier } : {}), windows,
		...(disabled ? { message: "当前账号不允许使用普通额度，请检查 Codex 套餐或等待额度恢复。" } : {}),
	};
}

/** 稀疏通知只覆盖存在的键；显式 null 清空，窗口内部也按字段合并。 */
function merge(previous: unknown, update: unknown): unknown {
	if (update === null || typeof update !== "object" || Array.isArray(update)) return update;
	const out = { ...object(previous) };
	for (const [key, value] of Object.entries(object(update))) {
		if (key === "__proto__" || key === "constructor" || key === "prototype" || value === undefined) continue;
		out[key] = merge(out[key], value);
	}
	return out;
}

export interface CodexQuotaHub {
	readonly running: boolean;
	readRateLimits(timeoutMs?: number): Promise<unknown>;
	onGlobalNotification(fn: (method: string, params: unknown) => void): () => void;
	stopIfIdle(): void;
}
export interface CodexQuotaRuntime {
	installed(): boolean;
	revision?(): number;
	quotaObserver?(): (snapshot: ProviderQuotaSnapshot) => void;
	hub(): CodexQuotaHub | undefined;
	probe(): Promise<{ loggedIn: boolean; hub?: CodexQuotaHub }>;
}

/** get({modelId, refresh})；同一账号共用原始缓存，按请求模型投影。dispose 只退订。 */
export function createCodexQuotaService(runtime: CodexQuotaRuntime, options: { now?: () => number; ttlMs?: number; cooldownMs?: number } = {}) {
	const now = options.now ?? Date.now;
	const ttl = options.ttlMs ?? 120_000;
	const cooldown = options.cooldownMs ?? 30_000;
	let raw: unknown;
	let fetchedAt: number | null = null;
	let attemptedAt = -Infinity;
	let pending: Promise<void> | undefined;
	let failure: "expired" | "unavailable" | "error" | undefined;
	let watched: CodexQuotaHub | undefined;
	let unsubscribe: (() => void) | undefined;
	let revision = runtime.revision?.();
	const resetIfChanged = () => {
		const current = runtime.revision?.();
		if (current === revision) return;
		revision = current;
		unsubscribe?.();
		unsubscribe = undefined;
		watched = undefined;
		raw = undefined;
		fetchedAt = null;
		attemptedAt = -Infinity;
		failure = undefined;
		pending = undefined;
	};
	const ingest = (update: unknown) => {
		raw = merge(raw, update);
		// 通知只携带某个 limitId 的 rateLimits，不能让已缓存的按模型桶遮住它。
		const limits = object(object(update).rateLimits);
		if (typeof limits.limitId === "string") raw = merge(raw, { rateLimitsByLimitId: { [limits.limitId]: limits } });
		fetchedAt = now();
		failure = undefined;
	};
	const watch = (hub: CodexQuotaHub) => {
		if (watched === hub) return;
		unsubscribe?.();
		watched = hub;
		const watchingRevision = revision;
		unsubscribe = hub.onGlobalNotification((method, params) => {
			if (watchingRevision !== runtime.revision?.() || method !== "account/rateLimits/updated") return;
			ingest(params);
		});
	};
	async function fetch() {
		const requestRevision = revision;
		const observe = runtime.quotaObserver?.();
		const current = () => requestRevision === runtime.revision?.();
		attemptedAt = now();
		let hub = runtime.hub();
		const temporary = !hub?.running;
		try {
			if (!hub) {
				const probe = await runtime.probe();
				if (!current()) return;
				if (!probe.loggedIn) { failure = "expired"; raw = undefined; fetchedAt = null; return; }
				hub = probe.hub;
			}
			if (!hub) { failure = "unavailable"; return; }
			watch(hub);
			const update = await hub.readRateLimits();
			if (!current()) return;
			ingest(update);
			observe?.(parseCodexRateLimits(raw, undefined, fetchedAt!));
		} catch (error) { if (current()) failure = error instanceof Error && /unauthorized|not.?logged|not.?authenticated|sign.?in|login required|\b401\b|\b403\b/i.test(error.message) ? "expired" : "error"; }
		finally {
			try { if (current() && temporary) hub?.stopIfIdle(); } catch { failure = "error"; }
		}
	}
	return {
		async get({ modelId, refresh = false }: { modelId?: string; refresh?: boolean } = {}): Promise<ProviderQuotaSnapshot> {
			resetIfChanged();
			const requestRevision = revision;
			if (!runtime.installed()) {
				raw = undefined; fetchedAt = null; failure = "unavailable";
				unsubscribe?.(); unsubscribe = undefined; watched = undefined;
				return { provider: "codex", mode: "active", status: "unavailable", fetchedAt: null, cached: false, windows: [], message: "尚未安装 Codex，请到模型服务中安装并登录。" };
			}
			const hub = runtime.hub();
			if (hub) watch(hub);
			let cached = true;
			if (pending) { await pending; cached = false; }
			else if ((refresh || fetchedAt === null || now() - fetchedAt >= ttl) && now() - attemptedAt >= cooldown) {
				const request = fetch().finally(() => { if (pending === request) pending = undefined; });
				pending = request;
				await pending; cached = false;
			}
			if (requestRevision !== runtime.revision?.()) return { provider: "codex", mode: "active", status: "empty", fetchedAt: null, cached: false, windows: [] };
			const result: ProviderQuotaSnapshot = fetchedAt === null
				? { provider: "codex", mode: "active", status: failure ?? "empty", fetchedAt: null, cached, windows: [] }
				: { ...parseCodexRateLimits(raw, modelId, fetchedAt), cached, stale: now() - fetchedAt >= ttl || !!failure };
			if (failure) {
				result.status = failure;
				result.message = failure === "expired" ? "Codex 尚未登录或登录已失效，请到模型服务中登录。" : "暂时无法获取 Codex 额度，请稍后重试。";
			}
			result.cooldownMs = Math.max(0, cooldown - (now() - attemptedAt));
			return result;
		},
		dispose() { unsubscribe?.(); unsubscribe = undefined; watched = undefined; },
	};
}
