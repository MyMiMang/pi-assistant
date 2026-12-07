/**
 * Claude Code 专属固定代理与防泄露体检客户端 API 与纯工具函数（对齐 packages/server/src/routes/claude-egress.ts）：
 * - 全部经 api.ts 的同源 base() 请求，自动兼容桌面远端接管代理 /peer/:id/api/...；
 * - 全部写操作带 Content-Type: application/json（DELETE 无 body）、cache: "no-store"、redirect: "error"；
 * - 绝不回显、保存或拼接代理密码原文。
 */
import { ApiError, api, base } from "./api";

export const CLAUDE_EGRESS_PATH = "/api/claude-egress";

export type ClaudeEgressProtocol = "socks5" | "http" | "https";
export type ClaudeEgressIpKind = "residential_hint" | "datacenter_hint" | "unknown";

export interface ClaudeEgressPublicConfig {
	enabled: boolean;
	protocol: ClaudeEgressProtocol;
	host: string;
	port: number;
	username?: string;
	hasPassword: boolean;
	forceIpv4: boolean;
	lockExitIp: boolean;
	lockedIp: string | null;
	lockedCountry: string | null;
	lockedRegion: string | null;
	lockedTimezone: string | null;
	blockUnsupportedRegion: boolean;
	syncTimezoneLang: boolean;
	maxConcurrency: number | null;
}

export interface ClaudeEgressEndpointCheck {
	reachable: boolean;
	latencyMs: number | null;
}

export interface ClaudeEgressProbeResult {
	at: number;
	ip: string | null;
	ipVersion: "ipv4" | "ipv6" | "unknown";
	countryCode: string | null;
	country: string | null;
	region: string | null;
	city: string | null;
	timezone: string | null;
	asn: string | null;
	org: string | null;
	ipKind: ClaudeEgressIpKind;
	supportedRegion: boolean;
	connectivity: {
		api: ClaudeEgressEndpointCheck;
		web: ClaudeEgressEndpointCheck;
	};
	remoteDns: boolean;
	tcpOnly: boolean;
	ipv4Ok: boolean;
	matchesLock: boolean | null;
	ok: boolean;
	warnings: string[];
	blockReasons: string[];
}

export type ClaudeManagedBrowserTarget = "claude" | "billing" | "console";

export interface ClaudeBrowserProtections {
	remoteDns: boolean;
	disableLocalDns: boolean;
	disableWebRtcNonProxiedUdp: boolean;
	disableQuic: boolean;
	blockGeolocation: boolean;
}

export interface ClaudeLoginBrowserStatus {
	active: boolean;
	mode: "idle" | "isolated_chrome" | "unavailable";
	purpose?: "idle" | "login" | "manual";
	chromeAvailable: boolean;
	manualAvailable?: boolean;
	profileExists?: boolean;
	targetUrl?: string;
	protections?: ClaudeBrowserProtections;
	message?: string;
}

export interface ClaudeEgressSnapshot {
	available: boolean;
	config: ClaudeEgressPublicConfig;
	lastProbe: ClaudeEgressProbeResult | null;
	history: ClaudeEgressProbeResult[];
	bridgeActive: boolean;
	loginBrowser?: ClaudeLoginBrowserStatus;
}

export interface ClaudeEgressPatchRequest {
	rawProxy?: string;
	enabled?: boolean;
	protocol?: ClaudeEgressProtocol;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	clearPassword?: boolean;
	forceIpv4?: boolean;
	lockExitIp?: boolean;
	lockedIp?: string | null;
	lockedCountry?: string | null;
	lockedRegion?: string | null;
	lockedTimezone?: string | null;
	blockUnsupportedRegion?: boolean;
	syncTimezoneLang?: boolean;
	maxConcurrency?: number | null;
}

export interface ClaudeEgressProbeRequest {
	rawProxy?: string;
	protocol?: ClaudeEgressProtocol;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	clearPassword?: boolean;
	forceIpv4?: boolean;
	lockExitIp?: boolean;
	lockedIp?: string | null;
	blockUnsupportedRegion?: boolean;
}

export interface ClaudeEgressLockRequest {
	ip: string | null;
	country?: string | null;
	region?: string | null;
	timezone?: string | null;
}

export interface ParsedProxyQuickFill {
	protocol: ClaudeEgressProtocol;
	host: string;
	port: number;
	username?: string;
	password?: string;
}

export type ClaudeEgressOperation =
	| "load"
	| "save"
	| "probe"
	| "lock"
	| "clearHistory"
	| "openBrowser"
	| "closeBrowser"
	| "clearBrowserProfile";

export const claudeEgressPath = (suffix = "") => `${CLAUDE_EGRESS_PATH}${suffix}`;
export const claudeEgressRequestUrl = (suffix = "") => `${base()}${claudeEgressPath(suffix)}`;

const ERROR_CODE_TEXT: Record<string, string> = {
	local_only: "仅本机或管理员设备可管理 Claude 专属代理。",
	invalid_input: "提交的参数或请求来源无效，请检查后重试。",
	payload_too_large: "提交的配置内容过大，请精简后重试。",
};

const OPERATION_FALLBACK: Record<ClaudeEgressOperation, string> = {
	load: "读取 Claude 专属代理配置失败，请稍后重试。",
	save: "保存 Claude 专属代理配置失败，请核对主机、端口及格式。",
	probe: "代理体检未完成，请核对代理地址、认证信息或网络连通性。",
	lock: "更新出口 IP 锁定状态失败，请重试。",
	clearHistory: "清空体检历史失败，请稍后重试。",
	openBrowser: "无法启动 Claude 专属隔离浏览器，请检查代理状态或本地浏览器环境。",
	closeBrowser: "关闭 Claude 专属隔离浏览器窗口失败，请重试。",
	clearBrowserProfile: "清空 Claude 隔离浏览器数据失败，请重试。",
};

export function isSafeChineseMessage(message: string): boolean {
	if (!message || message.length > 240) return false;
	if (/^error:|^(?:type|syntax|reference)error\b|[\r\n<>]|at\s+\S+\s*\(|https?:\/\/|socks5h?:\/\/|eyJ[A-Za-z0-9_-]{8,}|Bearer\s+|sk-[A-Za-z0-9_-]{8,}/i.test(message)) {
		return false;
	}
	return /[\u4e00-\u9fa5]/.test(message);
}

export function friendlyClaudeEgressError(error: unknown, op: ClaudeEgressOperation = "load"): string {
	if (error instanceof ApiError) {
		const data = error.data && typeof error.data === "object" ? (error.data as { error?: unknown; message?: unknown }) : null;
		const mapped =
			ERROR_CODE_TEXT[error.message] ??
			(typeof data?.error === "string" ? ERROR_CODE_TEXT[data.error] : undefined);
		if (mapped) return mapped;
		if (typeof data?.error === "string" && isSafeChineseMessage(data.error.trim())) return data.error.trim();
		if (typeof data?.message === "string" && isSafeChineseMessage(data.message.trim())) return data.message.trim();
		if (isSafeChineseMessage(error.message.trim())) return error.message.trim();
		if (error.status === 403) return ERROR_CODE_TEXT.local_only;
		if (error.status === 413) return ERROR_CODE_TEXT.payload_too_large;
		return OPERATION_FALLBACK[op];
	}
	if (error instanceof DOMException && error.name === "AbortError") {
		return "目标电脑已切换或请求已取消。";
	}
	if (error instanceof TypeError) {
		return "无法连接 Pi 服务，请检查服务是否正常运行。";
	}
	if (error instanceof Error && isSafeChineseMessage(error.message)) {
		return error.message;
	}
	return OPERATION_FALLBACK[op];
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export function isValidProxyHost(host: string): boolean {
	if (!host) return false;
	if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) {
		return host.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
	}
	if (host.includes(":")) {
		try {
			const u = new URL(`http://[${host}]`);
			return u.hostname === `[${host.toLowerCase()}]` || u.hostname.startsWith("[");
		} catch {
			return false;
		}
	}
	return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(host);
}

function validateParsedProxy(proxy: ParsedProxyQuickFill): { ok: true; proxy: ParsedProxyQuickFill } | { ok: false; error: string } {
	if (!["socks5", "http", "https"].includes(proxy.protocol)) {
		return { ok: false, error: "仅支持 socks5 / http / https 代理协议。" };
	}
	if (!isValidProxyHost(proxy.host)) {
		return { ok: false, error: "代理主机格式无效，请填域名或 IP 地址。" };
	}
	if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) {
		return { ok: false, error: "端口需为 1–65535 之间的整数。" };
	}
	if (proxy.username !== undefined) {
		if (/[\x00-\x1f\x7f:]/.test(proxy.username) || utf8Bytes(proxy.username) > 255) {
			return { ok: false, error: "用户名格式无效（不能包含冒号或换行，且不超过 255 字节）。" };
		}
	}
	if (proxy.password !== undefined) {
		if (/[\x00-\x1f\x7f]/.test(proxy.password) || utf8Bytes(proxy.password) > 255) {
			return { ok: false, error: "密码格式无效（不能包含换行等控制字符，且不超过 255 字节）。" };
		}
	}
	return { ok: true, proxy };
}

/**
 * 解析快捷粘贴代理字符串（对齐后端 parseProxyInput）：
 * - URL 格式：`socks5://user:pass@host:port`、`socks5h://...`、`http://...`、`https://...`
 * - 简写格式：`host:port` 或 `host:port:user:pass`（支持 `[ipv6]:port`），默认按 SOCKS5 解析
 */
export function parseProxyQuickFill(rawInput: string): { ok: true; proxy: ParsedProxyQuickFill } | { ok: false; error: string } {
	const raw = rawInput.trim();
	if (!raw) return { ok: false, error: "请粘贴代理地址后再识别。" };
	if (/[\x00-\x20\x7f]/.test(raw)) {
		return { ok: false, error: "代理地址不能包含空格或换行符。" };
	}
	if (!raw.includes("://")) {
		const shorthand = /^(\[[^\]]+\]|[^:]+):(\d+)(?::([^:]*):(.*))?$/.exec(raw);
		if (!shorthand) {
			return { ok: false, error: "无法识别该格式，请使用 协议://用户:密码@主机:端口 或 主机:端口:用户:密码。" };
		}
		const [, rawHost, rawPort, rawUser, rawPass] = shorthand;
		return validateParsedProxy({
			protocol: "socks5",
			host: rawHost.replace(/^\[|\]$/g, ""),
			port: Number(rawPort),
			...(rawUser !== undefined && rawUser !== "" ? { username: rawUser } : {}),
			...(rawPass !== undefined && rawPass !== "" ? { password: rawPass } : {}),
		});
	}
	try {
		const url = new URL(raw);
		const scheme = url.protocol.toLowerCase();
		const protocol = (scheme === "socks5h:" ? "socks5" : scheme.slice(0, -1)) as ClaudeEgressProtocol;
		const portMatch = /:(\d+)\/?$/.exec(raw);
		if (!portMatch || !["", "/"].includes(url.pathname) || url.search || url.hash) {
			return { ok: false, error: "代理地址需明确包含端口，且不能附带路径或查询参数。" };
		}
		const username = url.username ? decodeURIComponent(url.username) : undefined;
		const password = url.password ? decodeURIComponent(url.password) : undefined;
		return validateParsedProxy({
			protocol,
			host: url.hostname.replace(/^\[|\]$/g, ""),
			port: Number(portMatch[1]),
			...(username ? { username } : {}),
			...(password ? { password } : {}),
		});
	} catch {
		return { ok: false, error: "无法识别该代理地址，请检查协议、端口或特殊字符编码。" };
	}
}

/** 脱敏出口 IP，便于安全截屏分享（IPv4 保留前两段，IPv6 隐去后段）。 */
export function maskIpAddress(ip: string | null | undefined): string {
	const raw = ip?.trim();
	if (!raw) return "未检测到";
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(raw);
	if (ipv4) return `${ipv4[1]}.${ipv4[2]}.*.*`;
	const clean = raw.replace(/^\[|\]$/g, "");
	if (clean.includes(":")) {
		const parts = clean.split(":");
		if (clean.startsWith("::")) return "::*";
		if (parts.length >= 2 && parts[0] && parts[1]) return `${parts[0]}:${parts[1]}:*:*`;
		if (parts[0]) return `${parts[0]}::*`;
		return "*:*:*";
	}
	const cut = Math.max(1, Math.floor(raw.length / 2));
	return `${raw.slice(0, cut)}***`;
}

export function normalizeIpForCompare(ip: string | null | undefined): string {
	const raw = ip?.trim();
	if (!raw) return "";
	if (raw.includes(":")) {
		try {
			return new URL(`http://[${raw.replace(/^\[|\]$/g, "")}]`).hostname.toLowerCase();
		} catch {
			return raw.toLowerCase();
		}
	}
	return raw;
}

export function formatEgressLocation(r: Pick<ClaudeEgressProbeResult, "countryCode" | "country" | "region" | "city">): string {
	const parts: string[] = [];
	if (r.countryCode) parts.push(r.countryCode);
	for (const piece of [r.country, r.region, r.city]) {
		const clean = piece?.trim();
		if (clean && !parts.includes(clean)) parts.push(clean);
	}
	return parts.join(" · ") || "未知地区";
}

export function formatLockedLocationSummary(c: Pick<ClaudeEgressPublicConfig, "lockedCountry" | "lockedRegion" | "lockedTimezone">): string {
	const parts = [c.lockedCountry, c.lockedRegion, c.lockedTimezone].map((v) => v?.trim()).filter(Boolean) as string[];
	return parts.join(" · ");
}

export function formatIpKindLabel(ipKind: ClaudeEgressIpKind): { label: string; tone: "green" | "amber" | "zinc" } {
	if (ipKind === "residential_hint") return { label: "住宅倾向（仅供参考）", tone: "green" };
	if (ipKind === "datacenter_hint") return { label: "机房倾向（仅供参考）", tone: "amber" };
	return { label: "属性未知（仅供参考）", tone: "zinc" };
}

const getOpts = (signal?: AbortSignal): RequestInit => ({ method: "GET", signal, cache: "no-store", redirect: "error" });
export const writeOpts = (method: "PUT" | "POST", json: unknown = {}, signal?: AbortSignal) => ({
	method,
	json,
	signal,
	cache: "no-store" as RequestCache,
	redirect: "error" as RequestRedirect,
});

export function fetchClaudeEgress(signal?: AbortSignal): Promise<ClaudeEgressSnapshot> {
	return api<ClaudeEgressSnapshot>(claudeEgressPath(), getOpts(signal));
}

export function saveClaudeEgressConfig(patch: ClaudeEgressPatchRequest): Promise<{ ok: true; config: ClaudeEgressPublicConfig }> {
	return api(claudeEgressPath(), writeOpts("PUT", patch));
}

export function probeClaudeEgress(draft?: ClaudeEgressProbeRequest): Promise<{ ok: true; result: ClaudeEgressProbeResult; history: ClaudeEgressProbeResult[] }> {
	return api(claudeEgressPath("/probe"), writeOpts("POST", draft ?? {}));
}

export function lockClaudeEgressIp(body: ClaudeEgressLockRequest): Promise<{ ok: true; config: ClaudeEgressPublicConfig }> {
	return api(claudeEgressPath("/lock"), writeOpts("POST", body));
}

export function clearClaudeEgressHistory(): Promise<{ ok: true }> {
	return api(claudeEgressPath("/history"), { method: "DELETE", cache: "no-store", redirect: "error" });
}

export function openClaudeIsolatedBrowser(
	target: ClaudeManagedBrowserTarget = "claude",
): Promise<{ ok: boolean; loginBrowser: ClaudeLoginBrowserStatus; probe?: ClaudeEgressProbeResult }> {
	return api(claudeEgressPath("/browser/open"), writeOpts("POST", { target }));
}

export function closeClaudeIsolatedBrowser(): Promise<{ ok: boolean; loginBrowser: ClaudeLoginBrowserStatus }> {
	return api(claudeEgressPath("/browser/close"), writeOpts("POST", {}));
}

export function clearClaudeIsolatedBrowserProfile(): Promise<{ ok: boolean; loginBrowser: ClaudeLoginBrowserStatus }> {
	return api(claudeEgressPath("/browser/profile"), { method: "DELETE", cache: "no-store", redirect: "error" });
}

export interface ClaudeEgressDraft {
	enabled: boolean;
	protocol: ClaudeEgressProtocol;
	host: string;
	portStr: string;
	username: string;
	password: string;
	clearPassword: boolean;
	forceIpv4: boolean;
	lockExitIp: boolean;
	lockedIp: string | null;
	lockedCountry: string | null;
	lockedRegion: string | null;
	lockedTimezone: string | null;
	blockUnsupportedRegion: boolean;
	syncTimezoneLang: boolean;
	maxConcurrency: number | null;
}

export function egressDraftFromConfig(c: ClaudeEgressPublicConfig): ClaudeEgressDraft {
	return {
		enabled: c.enabled,
		protocol: c.protocol,
		host: c.host,
		portStr: c.port > 0 ? String(c.port) : "",
		username: c.username ?? "",
		password: "",
		clearPassword: false,
		forceIpv4: c.forceIpv4,
		lockExitIp: c.lockExitIp,
		lockedIp: c.lockedIp,
		lockedCountry: c.lockedCountry,
		lockedRegion: c.lockedRegion,
		lockedTimezone: c.lockedTimezone,
		blockUnsupportedRegion: c.blockUnsupportedRegion,
		syncTimezoneLang: c.syncTimezoneLang,
		maxConcurrency: c.maxConcurrency,
	};
}

export function isEgressDraftDirty(d: ClaudeEgressDraft, c: ClaudeEgressPublicConfig): boolean {
	return (
		d.enabled !== c.enabled ||
		d.protocol !== c.protocol ||
		d.host.trim() !== c.host ||
		(d.portStr.trim() ? Number(d.portStr.trim()) : 0) !== c.port ||
		d.username.trim() !== (c.username ?? "") ||
		d.password !== "" ||
		d.clearPassword ||
		d.forceIpv4 !== c.forceIpv4 ||
		d.lockExitIp !== c.lockExitIp ||
		d.lockedIp !== c.lockedIp ||
		d.blockUnsupportedRegion !== c.blockUnsupportedRegion ||
		d.syncTimezoneLang !== c.syncTimezoneLang ||
		d.maxConcurrency !== c.maxConcurrency
	);
}

export function validateEgressDraftForSave(d: ClaudeEgressDraft): { ok: true; patch: ClaudeEgressPatchRequest } | { ok: false; error: string } {
	const host = d.host.trim();
	const portRaw = d.portStr.trim();
	const port = portRaw ? Number(portRaw) : 0;
	if (d.enabled) {
		if (!host || !isValidProxyHost(host)) return { ok: false, error: "启用专属代理前请先填写有效的主机名或 IP。" };
		if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "启用专属代理前请填写 1–65535 之间的端口。" };
	} else {
		if (host && !isValidProxyHost(host)) return { ok: false, error: "代理主机格式无效，请检查后保存。" };
		if (portRaw && (!Number.isInteger(port) || port < 1 || port > 65535)) return { ok: false, error: "端口需为 1–65535 之间的整数。" };
	}
	const username = d.username.trim();
	if (username.includes(":") || /[\x00-\x1f\x7f]/.test(username)) {
		return { ok: false, error: "用户名不能包含冒号或换行符。" };
	}
	if (d.password && /[\x00-\x1f\x7f]/.test(d.password)) {
		return { ok: false, error: "密码不能包含换行等控制字符。" };
	}
	const patch: ClaudeEgressPatchRequest = {
		enabled: d.enabled,
		protocol: d.protocol,
		host,
		port,
		username,
		forceIpv4: d.forceIpv4,
		lockExitIp: d.lockExitIp,
		lockedIp: d.lockedIp,
		lockedCountry: d.lockedCountry,
		lockedRegion: d.lockedRegion,
		lockedTimezone: d.lockedTimezone,
		blockUnsupportedRegion: d.blockUnsupportedRegion,
		syncTimezoneLang: d.syncTimezoneLang,
		maxConcurrency: d.maxConcurrency,
	};
	if (d.clearPassword) patch.clearPassword = true;
	else if (d.password) patch.password = d.password;
	return { ok: true, patch };
}
