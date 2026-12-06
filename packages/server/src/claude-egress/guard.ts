import { patchConfig, readConfig, type EgressConfig } from "./config.ts";
import { probeEgress, recordProbe, type ProbeResult } from "./probe.ts";
import { startBridge, type Bridge } from "./socks-bridge.ts";

let generation = 0;
let bridge: Bridge | undefined;
let pending: Promise<Bridge> | undefined;
let checked: Promise<ProbeResult> | undefined;
let last: ProbeResult | null = null;
let active = 0;
const queued = new Set<() => void>();
const wake = () => { for (const waiter of queued) waiter(); };
export const lastProbe = () => last;
export const bridgeActive = () => !!bridge;
export function resetEgress() {
	generation++;
	bridge?.close();
	bridge = pending = checked = undefined;
	last = null;
	wake();
}
function bridgeFor(config: EgressConfig) {
	const revision = generation;
	return pending ??= startBridge(config).then(result => {
		if (revision !== generation) { result.close(); throw new Error("Claude 专属代理配置已变更"); }
		return bridge = result;
	}).catch(error => { if (revision === generation) pending = undefined; throw error; });
}
export async function runEgressProbe(draft?: Record<string, unknown>, endpoints?: Parameters<typeof probeEgress>[2]) {
	const config = draft ? patchConfig(draft) : readConfig();
	if (!config.host || !config.port) throw new Error("请先填写 Claude 专属代理地址");
	const selected = await startBridge(config);
	try {
		const result = await probeEgress(config, selected.url, endpoints);
		recordProbe(result);
		if (!draft) last = result;
		return result;
	} finally { selected.close(); }
}
async function acquire(signal?: AbortSignal): Promise<() => void> {
	while (true) {
		signal?.throwIfAborted();
		const config = readConfig();
		if (!config.enabled) return () => {};
		if (config.maxConcurrency === null || active < config.maxConcurrency) break;
		await new Promise<void>(resolve => {
			const done = () => { queued.delete(done); signal?.removeEventListener("abort", done); resolve(); };
			queued.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}
	active++;
	let released = false;
	return () => { if (!released) { released = true; active--; wake(); } };
}
export async function prepareClaudeEnv(base: NodeJS.ProcessEnv, opts: { login?: boolean; conversation?: boolean; signal?: AbortSignal; endpoints?: Parameters<typeof probeEgress>[2] } = {}) {
	const release = opts.conversation ? await acquire(opts.signal) : () => {};
	try {
		opts.signal?.throwIfAborted();
		const config = readConfig();
		if (!config.enabled) return { env: base, release };
		const revision = generation;
		const selected = await bridgeFor(config);
		const probe = () => probeEgress(config, selected.url, opts.endpoints).then(result => {
			if (revision === generation) last = result;
			return result;
		});
		if (opts.login || !checked || last && Date.now() - last.at >= (last.ok ? 60_000 : 5_000)) {
			const current = probe().finally(() => { if (checked === current && !last) checked = undefined; });
			checked = current;
		}
		const result = await checked;
		opts.signal?.throwIfAborted();
		if (revision !== generation) throw new Error("Claude 专属代理配置已变更，请重试");
		if (!result.ok) throw new Error(result.blockReasons.join("。"));
		const env = { ...base };
		for (const key of Object.keys(env)) if (/^(?:http|https|all|no)_proxy$/i.test(key)) delete env[key];
		for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) env[key] = env[key.toLowerCase()] = selected.url;
		env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,::1";
		if (config.forceIpv4) env.NODE_OPTIONS = `${(env.NODE_OPTIONS ?? "").replace(/--dns-result-order(?:=| +)\S+/g, "").trim()} --dns-result-order=ipv4first`.trim();
		if (config.syncTimezoneLang && result.timezone && /^[A-Za-z0-9_+/-]{1,80}$/.test(result.timezone)) {
			env.TZ = result.timezone;
			env.LANG = env.LC_ALL = "en_US.UTF-8";
		}
		return { env, release, loginProxy: opts.login ? config : undefined, loginTimezone: config.syncTimezoneLang ? result.timezone ?? undefined : undefined };
	} catch (error) { release(); throw error; }
}
