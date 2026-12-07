import type { AgyAccountQuota, AgyQuotaBucket, AgyQuotaErrorCode, AgyQuotaGroup, AgyQuotaMapResponse } from "@pi-assistant/shared";

import { agyQuotaPeriod, agyQuotaPeriodLabel, agyQuotaPeriodRank } from "./agy-quota-period.ts";

export const AGY_QUOTA_DEFAULT = "__default__";
const TTL = 120_000;
const cooldownMs = 30_000;
const endpoint = "https://daily-cloudcode-pa.googleapis.com";
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown) => typeof v === "string" && v.trim() && v.length <= 160 && !/bearer|access.token|refresh.token|[\x00-\x1f]/i.test(v) ? v.trim() : undefined;
const fraction = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined;
const reset = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && Date.parse(v) > 0 ? new Date(v).toISOString() : null;
const earliest = (a?: string | null, b?: string | null) => a && b ? (a < b ? a : b) : a || b || null;
const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const messages: Record<AgyQuotaErrorCode, string> = {
	network: "暂时无法连接额度服务", auth_expired: "登录令牌已过期，请切换或重新登录该账号后刷新", unsupported: "当前账号没有可用的额度数据",
	rate_limited: "查询过于频繁，请稍后再试", busy: "正在切换账号，请稍后再试", cli_not_installed: "未安装反重力命令行工具",
};
export class AgyQuotaFailure extends Error {
	constructor(readonly code: AgyQuotaErrorCode) { super(messages[code]); }
}
const failure = (code: AgyQuotaErrorCode, fetchedAt: number): AgyAccountQuota => ({
	status: code === "auth_expired" ? "expired" : code === "unsupported" || code === "cli_not_installed" ? "unavailable" : "error",
	fetchedAt, cached: false, groups: [], errorCode: code, errorMessage: messages[code],
});

type ModelQuota = { name: string; value: number | undefined; time: string | null };

export function parseAgyQuotaResponses({ loadCodeAssist, quotaSummary, availableModels }: { loadCodeAssist: unknown; quotaSummary: unknown; availableModels: unknown }, fetchedAt = Date.now()): AgyAccountQuota {
	const load = record(loadCodeAssist);
	const tier = text(record(load.paidTier).name) ?? text(record(load.currentTier).name) ?? null;
	const groups = new Map<string, AgyQuotaGroup>();
	const group = (id: string, label: string) => {
		const existing = groups.get(id);
		if (existing) return existing;
		const next: AgyQuotaGroup = { id, label, models: [], remainingFraction: Infinity, resetTime: null, buckets: [] };
		groups.set(id, next);
		return next;
	};
	const add = (g: AgyQuotaGroup, value: number | undefined, time: string | null) => {
		if (value !== undefined) g.remainingFraction = Math.min(g.remainingFraction, value);
		g.resetTime = earliest(g.resetTime, time);
	};
	const official = record(quotaSummary).groups;
	if (Array.isArray(official)) for (const raw of official) {
		const row = record(raw), label = text(row.displayName);
		if (!label || !Array.isArray(row.buckets)) continue;
		const id = /claude|gpt/i.test(label) ? "claude-gpt" : /gemini/i.test(label) ? (/pro/i.test(label) ? "gemini-pro" : /flash/i.test(label) ? "gemini-flash" : "gemini") : slug(label);
		if (!id) continue;
		for (const rawBucket of row.buckets) {
			const b = record(rawBucket), key = text(b.bucketId), name = text(b.displayName), window = text(b.window);
			const value = fraction(b.remainingFraction), disabled = b.disabled === true;
			if (!key || (value === undefined && !disabled && reset(b.resetTime) === null && agyQuotaPeriod(window, name, key) === undefined)) continue;
			const g = group(id, id === "claude-gpt" ? "Claude & GPT" : id === "gemini" ? "Gemini" : id === "gemini-pro" ? "Gemini Pro" : id === "gemini-flash" ? "Gemini Flash" : label);
			const period = agyQuotaPeriod(window, name, key);
			const bucket: AgyQuotaBucket = { id: key, label: agyQuotaPeriodLabel(period), window: period ?? window, remainingFraction: value ?? 0, resetTime: reset(b.resetTime), ...(disabled ? { disabled } : {}) };
			g.buckets.push(bucket);
			if (!disabled) add(g, bucket.remainingFraction, bucket.resetTime ?? null);
		}
	}
	const gemini = { pro: [] as ModelQuota[], flash: [] as ModelQuota[] };
	function addModel(g: AgyQuotaGroup, { name, value, time }: ModelQuota) {
		if (g.models.length < 6 && !g.models.includes(name)) g.models.push(name);
		add(g, value, time);
	}
	for (const [modelId, raw] of Object.entries(record(record(availableModels).models))) {
		const model = record(raw), name = text(model.displayName)?.replace(/\s*\((?:low|medium|high|minimal|max)\)\s*$/i, ""), info = record(model.quotaInfo);
		const value = fraction(info.remainingFraction), time = reset(info.resetTime);
		if (!name || !/^[a-z0-9._-]{1,100}$/i.test(modelId) || (value === undefined && !time)) continue;
		if (/^gemini[-_.]/i.test(modelId)) {
			gemini[/(?:^|[^a-z])pro(?:$|[^a-z])/i.test(`${modelId} ${name}`) ? "pro" : "flash"].push({ name, value, time });
			continue;
		}
		const id = /^(claude|gpt)[-_.]/i.test(modelId) ? "claude-gpt" : slug(modelId.split(/[-_.]/)[0]);
		if (!id || (value === undefined && !groups.has(id))) continue;
		addModel(group(id, id === "claude-gpt" ? "Claude & GPT" : id), { name, value, time });
	}
	const summarize = (models: ModelQuota[]) => models.reduce(({ value, time }, model) => ({
		value: Math.min(value, model.value ?? Infinity), time: earliest(time, model.time),
	}), { value: Infinity, time: null as string | null });
	const pro = summarize(gemini.pro), flash = summarize(gemini.flash);
	if (groups.has("gemini-pro") || groups.has("gemini-flash") || (!groups.has("gemini") && gemini.pro.length && gemini.flash.length && (pro.value !== flash.value || pro.time !== flash.time))) {
		for (const model of gemini.pro) addModel(group("gemini-pro", "Gemini Pro"), model);
		for (const model of gemini.flash) addModel(group("gemini-flash", "Gemini Flash"), model);
	} else {
		for (const model of [...gemini.pro, ...gemini.flash]) addModel(group("gemini", "Gemini"), model);
	}
	for (const g of groups.values()) g.buckets.sort((a, b) => agyQuotaPeriodRank(agyQuotaPeriod(a.window, a.label, a.id)) - agyQuotaPeriodRank(agyQuotaPeriod(b.window, b.label, b.id)));
	const result = [...groups.values()].map(g => ({ ...g, remainingFraction: Number.isFinite(g.remainingFraction) ? g.remainingFraction : 0 }));
	return result.length ? { status: "ok", tier, fetchedAt, cached: false, groups: result } : { ...failure("unsupported", fetchedAt), tier };
}

type Targets = { keys: string[]; activeKey: string | null };
export function createAgyQuotaService({ targets, token, transport = fetch, resolveTransport, now = Date.now, userAgentVersion }: {
	targets: () => Promise<Targets>;
	token: (key: string, refresh: boolean, signal: AbortSignal) => Promise<string | null>;
	transport?: typeof fetch;
	/** 开启专属代理时按账号解析代理 transport；解析失败直接失败，绝不回落宿主机 fetch。 */
	resolveTransport?: (key: string, signal: AbortSignal) => Promise<typeof fetch>;
	now?: () => number;
	userAgentVersion?: () => string | null | undefined;
}) {
	const cache = new Map<string, { quota: AgyAccountQuota; mayRefresh: boolean }>();
	const pending = new Map<string, { promise: Promise<AgyAccountQuota>; controller: AbortController; clients: number; refresh: boolean }>();
	const queue: (() => void)[] = [];
	let running = 0;
	function pump() { while (running < 2 && queue.length) { running++; queue.shift()!(); } }
	async function query(key: string, refresh: boolean, parent: AbortSignal, permitRefresh: () => void): Promise<AgyAccountQuota> {
		const signal = AbortSignal.any([parent, AbortSignal.timeout(45_000)]);
		try {
			signal.throwIfAborted();
			const access = await token(key, refresh, signal);
			if (!access) {
				if (!refresh) permitRefresh(); // A read-only local miss did not contact Google or start the CLI.
				return failure("auth_expired", now());
			}
			const ver = userAgentVersion?.()?.match(/^\d+\.\d+\.\d+/)?.[0] ?? "1.5.23";
			const headers = { Authorization: `Bearer ${access}`, "Content-Type": "application/json", "User-Agent": `antigravity/${ver} ${process.platform}/${process.arch}` };
			const send = resolveTransport ? await resolveTransport(key, signal) : transport;
			const call = async (method: string, payload: object) => {
				signal.throwIfAborted();
				const r = await send(`${endpoint}/v1internal:${method}`, { method: "POST", headers, body: JSON.stringify(payload), signal, cache: "no-store", redirect: "error" });
				if (r.status === 401 || r.status === 403) throw new AgyQuotaFailure("auth_expired");
				if (r.status === 429) throw new AgyQuotaFailure("rate_limited");
				if (r.status === 400 || r.status === 404) return null;
				if (!r.ok) throw new AgyQuotaFailure("network");
				return r.json().catch(() => null);
			};
			const loadCodeAssist = await call("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } });
			const project = text(record(loadCodeAssist).cloudaicompanionProject);
			const body = project ? { project } : {};
			const [quotaSummary, availableModels] = await Promise.all([
				call("retrieveUserQuotaSummary", body),
				call("fetchAvailableModels", body),
			]);
			const result = parseAgyQuotaResponses({ loadCodeAssist, quotaSummary, availableModels }, now());
			// Never echo actual credentials even if the upstream puts them in an otherwise valid metadata field.
			return JSON.stringify(result).includes(access) ? failure("unsupported", now()) : result;
		} catch (err) {
			return failure(err instanceof AgyQuotaFailure ? err.code : "network", now());
		}
	}
	async function fetchKey(key: string, refresh: boolean, signal?: AbortSignal): Promise<AgyAccountQuota> {
		signal?.throwIfAborted();
		let job = pending.get(key);
		if (!job || job.controller.signal.aborted) {
			const prior = cache.get(key);
			if (prior && !(refresh && prior.mayRefresh) && now() - prior.quota.fetchedAt < (refresh || prior.quota.status !== "ok" ? cooldownMs : TTL)) return { ...prior.quota, cached: true };
			const controller = new AbortController();
			const promise = new Promise<AgyAccountQuota>(resolve => {
				let mayRefresh = false;
				queue.push(() => { void query(key, refresh, controller.signal, () => { mayRefresh = true; }).then(result => {
					if (!controller.signal.aborted) cache.set(key, { quota: result, mayRefresh });
					running--;
					if (pending.get(key)?.controller === controller) pending.delete(key);
					pump();
					resolve(result);
				}); });
			});
			job = { promise, controller, clients: 0, refresh };
			pending.set(key, job);
			pump();
		}
		const current = job;
		current.clients++;
		let abort: (() => void) | undefined;
		let result: AgyAccountQuota;
		try {
			result = signal ? await Promise.race([current.promise, new Promise<never>((_, reject) => {
				abort = () => reject(signal.reason);
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
			})]) : await current.promise;
		} finally {
			if (abort) signal?.removeEventListener("abort", abort);
			if (--current.clients === 0 && signal?.aborted) current.controller.abort();
		}
		return refresh && !current.refresh ? fetchKey(key, true, signal) : result;
	}
	async function request(input: { subject?: string; all?: boolean } | null, signal?: AbortSignal): Promise<AgyQuotaMapResponse> {
		const initial = await targets();
		const selected = input?.all ? initial.keys : [input?.subject ?? initial.activeKey].filter((key): key is string => key !== null && initial.keys.includes(key));
		const results = new Map(await Promise.all([...new Set(selected)].map(async key => [key, await fetchKey(key, !!input, signal)] as const)));
		const current = await targets();
		const quotas: AgyQuotaMapResponse["quotas"] = Object.create(null);
		for (const key of current.keys) {
			const value = results.get(key), saved = cache.get(key)?.quota;
			if (value && saved?.fetchedAt === value.fetchedAt) quotas[key] = value;
			else if (saved) quotas[key] = { ...saved, cached: true, stale: now() - saved.fetchedAt >= TTL };
		}
		return { quotas, activeKey: current.activeKey, cooldownMs };
	}
	return {
		get: (signal?: AbortSignal) => request(null, signal),
		refresh: (input: { subject?: string; all?: boolean }, signal?: AbortSignal) => request(input, signal),
		invalidate(key: string) { cache.delete(key); pending.get(key)?.controller.abort(); pending.delete(key); },
	};
}
