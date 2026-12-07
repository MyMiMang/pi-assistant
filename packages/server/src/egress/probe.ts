/**
 * 经专属代理的只读出口体检：出口 IP、地区、时区、线路提示，以及 Claude / Google 关键接口可达性。
 * 所有请求都经本地桥发出（远程 DNS + 纯 TCP），绝不直连本机网络；端点可注入，单测零真网依赖。
 */
import { fetchThroughBridge } from "./socks-bridge.ts";

export interface ProbeEndpoints {
	ip: string;
	claudeApi: string;
	claudeWeb: string;
	googleApi: string;
	googleAuth: string;
}

export const defaultEndpoints: ProbeEndpoints = {
	ip: "https://ipwho.is/",
	claudeApi: "https://api.anthropic.com/",
	claudeWeb: "https://claude.ai/",
	googleApi: "https://daily-cloudcode-pa.googleapis.com/",
	googleAuth: "https://accounts.google.com/",
};

/** Claude / Antigravity 官方不支持的国家与地区代码（保守、可维护的固定清单）。 */
export const unsupportedRegions = new Set(["CN", "HK", "MO", "RU", "BY", "KP", "IR", "SY", "CU"]);

export interface PoolProbeResult {
	ok: boolean;
	at: number;
	latencyMs: number;
	exitIp: string | null;
	ipVersion: "ipv4" | "ipv6" | "unknown";
	country: string | null;
	countryCode: string | null;
	region: string | null;
	city: string | null;
	timezone: string | null;
	isp: string | null;
	claudeApiReachable: boolean;
	claudeWebReachable: boolean;
	googleApiReachable: boolean;
	googleAuthReachable: boolean;
	supportedRegion?: boolean;
	ipKind?: "residential_hint" | "datacenter_hint" | "unknown";
	lockedMatch?: boolean | null;
	blockReasons: string[];
	claudeOk: boolean;
	antigravityOk: boolean;
	warnings?: string[];
}

export interface ProbeOptions {
	endpoints?: Partial<ProbeEndpoints>;
	timeoutMs?: number;
	signal?: AbortSignal;
	forceIpv4?: boolean;
	lock?: { ip?: string | null; country?: string | null; region?: string | null; timezone?: string | null; enabled?: boolean };
	blockUnsupportedRegion?: boolean;
	requireClaude?: boolean;
	requireAntigravity?: boolean;
}

const hostHint = (text: string) => /vpn|proxy|hosting|cloud|datacenter|server|digitalocean|linode|vultr|amazon|google llc|microsoft|oracle|hetzner|ovh/i.test(text);

async function json(url: string, bridgeUrl: string, timeoutMs: number, signal?: AbortSignal) {
	const response = await fetchThroughBridge(bridgeUrl, url, { headers: { accept: "application/json" }, timeoutMs, signal });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return await response.json() as Record<string, unknown>;
}

async function reachable(url: string, bridgeUrl: string, timeoutMs: number, signal?: AbortSignal) {
	const started = Date.now();
	try {
		const response = await fetchThroughBridge(bridgeUrl, url, { method: "HEAD", timeoutMs, signal });
		return { ok: response.status < 500 || response.status === 405, ms: Date.now() - started };
	} catch {
		try {
			const response = await fetchThroughBridge(bridgeUrl, url, { method: "GET", timeoutMs, signal });
			return { ok: response.status < 500, ms: Date.now() - started };
		} catch { return { ok: false, ms: Date.now() - started }; }
	}
}

export async function runPoolProbe(bridgeUrl: string, options: ProbeOptions = {}): Promise<PoolProbeResult> {
	const endpoints = { ...defaultEndpoints, ...options.endpoints };
	const timeoutMs = options.timeoutMs ?? 12_000;
	const signal = options.signal;
	const started = Date.now();
	const result: PoolProbeResult = {
		ok: false, at: started, latencyMs: 0, exitIp: null, ipVersion: "unknown", country: null, countryCode: null, region: null,
		city: null, timezone: null, isp: null, claudeApiReachable: false, claudeWebReachable: false, googleApiReachable: false,
		googleAuthReachable: false, blockReasons: [], claudeOk: false, antigravityOk: false,
	};
	let info: Record<string, unknown> | null = null;
	try { info = await json(endpoints.ip, bridgeUrl, timeoutMs, signal); } catch { /* 出口信息拿不到就按不可用处理 */ }
	result.latencyMs = Date.now() - started;
	if (info) {
		const ip = typeof info.ip === "string" ? info.ip : null;
		result.exitIp = ip;
		result.ipVersion = ip ? (ip.includes(":") ? "ipv6" : "ipv4") : "unknown";
		result.country = typeof info.country === "string" ? info.country : null;
		result.countryCode = typeof info.country_code === "string" ? info.country_code.toUpperCase() : null;
		result.region = typeof info.region === "string" ? info.region : null;
		result.city = typeof info.city === "string" ? info.city : null;
		result.timezone = info.timezone && typeof info.timezone === "object" && typeof (info.timezone as { id?: unknown }).id === "string"
			? String((info.timezone as { id: string }).id) : typeof info.timezone === "string" ? info.timezone : null;
		result.isp = typeof info.connection === "object" && info.connection
			? String((info.connection as { isp?: unknown }).isp ?? (info.connection as { org?: unknown }).org ?? "") || null
			: typeof info.org === "string" ? info.org : null;
		const proxy = info.security && typeof info.security === "object" ? !!(info.security as { proxy?: unknown }).proxy : false;
		result.ipKind = proxy || hostHint(`${result.isp ?? ""} ${result.country ?? ""}`) ? "datacenter_hint" : "residential_hint";
		result.supportedRegion = result.countryCode ? !unsupportedRegions.has(result.countryCode) : undefined;
	}
	const [claudeApi, claudeWeb, googleApi, googleAuth] = await Promise.all([
		reachable(endpoints.claudeApi, bridgeUrl, timeoutMs, signal),
		reachable(endpoints.claudeWeb, bridgeUrl, timeoutMs, signal),
		reachable(endpoints.googleApi, bridgeUrl, timeoutMs, signal),
		reachable(endpoints.googleAuth, bridgeUrl, timeoutMs, signal),
	]);
	result.claudeApiReachable = claudeApi.ok;
	result.claudeWebReachable = claudeWeb.ok;
	result.googleApiReachable = googleApi.ok;
	result.googleAuthReachable = googleAuth.ok;
	result.claudeOk = claudeApi.ok || claudeWeb.ok;
	result.antigravityOk = googleApi.ok || googleAuth.ok;
	if (!info) result.blockReasons.push("无法经专属代理获取出口 IP 信息");
	if (info && !result.exitIp) result.blockReasons.push("出口 IP 信息缺失");
	if (options.forceIpv4 && info && result.ipVersion === "ipv6") result.blockReasons.push("已要求 IPv4 出口，但当前实际为 IPv6");
	if (options.blockUnsupportedRegion !== false && info && result.countryCode && unsupportedRegions.has(result.countryCode)) {
		result.blockReasons.push(`出口地区 ${result.countryCode} 不在支持范围内`);
	}
	const lock = options.lock;
	if (lock?.enabled && lock.ip) {
		result.lockedMatch = result.exitIp === lock.ip;
		if (result.exitIp && !result.lockedMatch) result.blockReasons.push(`当前出口 IP ${result.exitIp} 与锁定 IP ${lock.ip} 不符`);
	} else result.lockedMatch = null;
	if (options.requireClaude && !result.claudeOk) result.blockReasons.push("Claude 接口经代理不可达");
	if (options.requireAntigravity && !result.antigravityOk) result.blockReasons.push("Google 接口经代理不可达");
	const warnings: string[] = [];
	if (result.ipKind === "datacenter_hint") warnings.push("出口更像机房线路，住宅代理体验可能更稳");
	result.warnings = warnings;
	result.ok = result.blockReasons.length === 0;
	return result;
}
