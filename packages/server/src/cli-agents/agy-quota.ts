/** 官方只读额度：复用官方档案隔离目录与固定出口，不接触凭据。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EgressBlocked, type prepareAntigravityEgress } from "../egress/runtime.ts";
import { classifyAgyFailure } from "./agy-acp-errors.ts";
import { agyAcpEnv } from "./agy-acp-profile.ts";
import { officialProfileDirs, officialProfileOf } from "./agy-official-store.ts";

import type { AgyAccountQuota, AgyQuotaBucket, AgyQuotaErrorCode, AgyQuotaGroup, AgyQuotaMapResponse } from "@pi-assistant/shared";

import { agyQuotaPeriod, agyQuotaPeriodLabel, agyQuotaPeriodRank } from "./agy-quota-period.ts";

const TTL = 120_000;
const cooldownMs = 30_000;
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const fraction = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined;
const reset = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && Date.parse(v) > 86_400_000 ? new Date(v).toISOString() : null;
const messages: Record<AgyQuotaErrorCode, string> = {
	network: "暂时无法连接额度服务", auth_expired: "登录已过期，请切换或重新登录该账号后刷新", unsupported: "当前官方 Antigravity 版本不支持查询额度，请升级后再试",
	rate_limited: "查询过于频繁，请稍后再试", busy: "正在切换账号，请稍后再试", cli_not_installed: "未安装反重力命令行工具",
};
export class AgyQuotaFailure extends Error {
	constructor(readonly code: AgyQuotaErrorCode, readonly proxyBlocked = false) { super(messages[code]); }
}
const failure = (code: AgyQuotaErrorCode, fetchedAt: number): AgyAccountQuota => ({
	status: code === "auth_expired" ? "expired" : code === "unsupported" || code === "cli_not_installed" ? "unavailable" : "error",
	fetchedAt, cached: false, groups: [], errorCode: code, errorMessage: messages[code],
});

export function parseOfficialAgyUsageJson(stdout: string, fetchedAt = Date.now()): AgyAccountQuota {
	const root = record(JSON.parse(stdout));
	const groups = record(record(root.command).data).groups ?? record(root.data).groups;
	if ((root.status !== undefined && root.status !== "SUCCESS") || !Array.isArray(groups)) throw new AgyQuotaFailure("network");
	const result: AgyQuotaGroup[] = [];
	for (const raw of groups) {
		const group = record(raw);
		const name = typeof group.name === "string" ? group.name : "";
		const id = /claude|gpt/i.test(name) ? "claude-gpt" : /gemini/i.test(name)
			? (/\bpro\b/i.test(name) ? "gemini-pro" : /\bflash\b/i.test(name) ? "gemini-flash" : "gemini") : null;
		if (!id || !Array.isArray(group.buckets)) continue;
		const buckets: AgyQuotaBucket[] = [];
		for (const rawBucket of group.buckets) {
			const b = record(rawBucket);
			const period = agyQuotaPeriod(b.window, b.name, b.id);
			const remainingFraction = fraction(b.remaining_fraction ?? b.remainingFraction);
			if (remainingFraction === undefined) continue;
			buckets.push({ id: `${id}-${period ?? buckets.length}`, label: agyQuotaPeriodLabel(period), window: period,
				remainingFraction, resetTime: reset(b.reset_time ?? b.resetTime) });
		}
		if (!buckets.length) continue;
		buckets.sort((a, b) => agyQuotaPeriodRank(agyQuotaPeriod(a.window)) - agyQuotaPeriodRank(agyQuotaPeriod(b.window)));
		const candidates = Array.isArray(group.models) ? group.models : typeof group.description === "string"
			? (group.description.match(/^Models within this group: ([^\r\n]*)$/i)?.[1] ?? "").split(",") : [];
		const models = [...new Set(candidates.filter((v): v is string => typeof v === "string").map(v => v.trim())
			.filter(v => /^(?:gemini|claude|gpt)[ -][0-9a-z .-]{1,56}$/i.test(v) && v.length <= 64
				&& !/token|bearer|secret|password|https?|eyJ|ya29|[a-z0-9]{21}/i.test(v)))].slice(0, 8);
		const label = id === "claude-gpt" ? "Claude & GPT" : id === "gemini-pro" ? "Gemini Pro" : id === "gemini-flash" ? "Gemini Flash" : "Gemini";
		result.push({ id, label, models, buckets, remainingFraction: Math.min(...buckets.map(b => b.remainingFraction)),
			resetTime: buckets.flatMap(b => b.resetTime ? [b.resetTime] : []).sort()[0] ?? null });
	}
	if (!result.length) throw new AgyQuotaFailure("network");
	return { status: "ok", fetchedAt, cached: false, groups: result };
}

type Targets = { keys: string[]; activeKey: string | null };
export function createAgyQuotaService({ targets, collect, now = Date.now }: {
	targets: () => Promise<Targets>;
	collect: (key: string, signal: AbortSignal) => Promise<string>;
	now?: () => number;
}) {
	const cache = new Map<string, AgyAccountQuota>();
	const pending = new Map<string, { promise: Promise<AgyAccountQuota>; controller: AbortController; clients: number; refresh: boolean }>();
	const queue: (() => void)[] = [];
	let running = 0;
	function pump() { while (running < 2 && queue.length) { running++; queue.shift()!(); } }
	async function query(key: string, parent: AbortSignal): Promise<AgyAccountQuota> {
		const signal = AbortSignal.any([parent, AbortSignal.timeout(45_000)]);
		try {
			signal.throwIfAborted();
			return parseOfficialAgyUsageJson(await collect(key, signal), now());
		} catch (err) {
			const result = failure(err instanceof AgyQuotaFailure ? err.code : "network", now());
			return err instanceof AgyQuotaFailure && err.proxyBlocked ? { ...result, errorMessage: "固定代理不可用，已拦截额度查询，未回落直连" } : result;
		}
	}
	async function fetchKey(key: string, refresh: boolean, signal?: AbortSignal): Promise<AgyAccountQuota> {
		signal?.throwIfAborted();
		let job = pending.get(key);
		if (!job || job.controller.signal.aborted) {
			const prior = cache.get(key);
			if (prior && now() - prior.fetchedAt < (refresh || prior.status !== "ok" ? cooldownMs : TTL)) return { ...prior, cached: true };
			const controller = new AbortController();
			const promise = new Promise<AgyAccountQuota>(resolve => {
				queue.push(() => { void query(key, controller.signal).then(result => {
					if (!controller.signal.aborted) cache.set(key, result);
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
			const value = results.get(key), saved = cache.get(key);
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

const run = promisify(execFile);

export function createOfficialAgyQuotaCollector(options: {
	dataDir: string;
	command: () => string | null;
	commandArgs: () => readonly string[];
	prepareEgress: typeof prepareAntigravityEgress;
}) {
	return async (subject: string, signal: AbortSignal): Promise<string> => {
		signal.throwIfAborted();
		if (!officialProfileOf(options.dataDir, subject)) throw new AgyQuotaFailure("unsupported");
		const command = options.command();
		if (!command) throw new AgyQuotaFailure("cli_not_installed");
		let egress: Awaited<ReturnType<typeof prepareAntigravityEgress>> | undefined;
		try {
			egress = await options.prepareEgress({ purpose: "quota", subject, signal, endpoints: { googleApi: "https://antigravity.google/" } });
			signal.throwIfAborted();
			if (egress.enabled && !(egress.env?.HTTPS_PROXY || egress.env?.https_proxy || egress.env?.ALL_PROXY || egress.env?.all_proxy)) throw new EgressBlocked();
			const profile = officialProfileDirs(options.dataDir, subject);
			const env = agyAcpEnv({ profile, baseEnv: process.env, egressEnv: egress.env, command });
			const { stdout } = await run(command, [...options.commandArgs(), "usage", "--json"], {
				cwd: profile.home, env, signal, timeout: 25_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true,
			});
			return stdout;
		} catch (error) {
			if (error instanceof EgressBlocked) throw new AgyQuotaFailure("network", true);
			const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
			if (err.code === "ENOENT") throw new AgyQuotaFailure("cli_not_installed");
			const output = String(err.stderr ?? "") + "\n" + String(err.stdout ?? "");
			if (/unknown command|unrecognized/i.test(output)) throw new AgyQuotaFailure("unsupported");
			const kind = classifyAgyFailure(output);
			if (kind === "auth") throw new AgyQuotaFailure("auth_expired");
			throw new AgyQuotaFailure("network", kind === "proxy");
		} finally { egress?.release(); }
	};
}
