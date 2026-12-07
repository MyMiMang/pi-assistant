/**
 * 统一固定代理池与反重力防泄露客户端 API 与纯逻辑工具（对齐 /api/egress 契约）：
 * - 全部请求经 api.ts 的同源 base() 发出，自动兼容 /peer/:id 远端接管；
 * - 全部写操作带 cache: "no-store"、redirect: "error"，绝不回显或泄露代理密码/URL 凭据；
 * - 复用 claude-egress-api.ts 的快捷拆填、主机校验、IP 脱敏及安全中文错误过滤。
 */
import { ApiError, api, base } from "./api";
import {
	formatLockedLocationSummary,
	isSafeChineseMessage,
	isValidProxyHost,
	maskIpAddress,
	normalizeIpForCompare,
	parseProxyQuickFill,
	writeOpts,
	type ClaudeBrowserProtections,
	type ClaudeLoginBrowserStatus,
	type ClaudeManagedBrowserTarget,
} from "./claude-egress-api";

export {
	formatLockedLocationSummary,
	isSafeChineseMessage,
	isValidProxyHost,
	maskIpAddress,
	normalizeIpForCompare,
	parseProxyQuickFill,
	type ClaudeBrowserProtections,
	type ClaudeLoginBrowserStatus,
	type ClaudeManagedBrowserTarget,
};

export const EGRESS_PATH = "/api/egress";

export type EgressProtocol = "socks5" | "http" | "https";
export type EgressChannel = "claude" | "antigravity";
export type EgressConcurrency = 1 | 2 | 3 | 4 | null;

export interface ProxyUsedBy {
	channel: EgressChannel;
	scope: "default" | "account";
	subject?: string;
	enabled: boolean;
}

export interface PublicProxyNode {
	id: string;
	name: string;
	protocol: EgressProtocol;
	host: string;
	port: number;
	username?: string;
	hasPassword: boolean;
	forceIpv4: boolean;
	lockedIp: string | null;
	lockedCountry: string | null;
	lockedRegion: string | null;
	lockedTimezone: string | null;
	createdAt: number;
	updatedAt: number;
	usedBy: ProxyUsedBy[];
}

export interface ChannelEgressBinding {
	enabled: boolean;
	proxyId: string | null;
	lockExitIp: boolean;
	blockUnsupportedRegion: boolean;
	syncTimezoneLang: boolean;
	maxConcurrency: EgressConcurrency;
}

export interface AntigravityEgressBinding extends ChannelEgressBinding {
	accountProxyIds: Record<string, string>;
}

export interface PoolProbeResult {
	ok: boolean;
	at: number;
	latencyMs: number | null;
	exitIp: string | null;
	ipVersion: 4 | 6 | null | "ipv4" | "ipv6" | "unknown";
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
	lockedMatch: boolean | null;
	blockReasons: string[];
	claudeOk: boolean;
	antigravityOk: boolean;
	warnings?: string[];
}

export interface IsolatedBrowserStatus {
	mode: "idle" | "login" | "manual" | "unavailable" | "isolated_chrome";
	purpose?: "idle" | "login" | "manual";
	active?: boolean;
	browserName?: string;
	chromeAvailable?: boolean;
	manualAvailable?: boolean;
	profileExists?: boolean;
	targetUrl?: string;
	protections?: ClaudeBrowserProtections;
	error?: string;
	message?: string;
	startedAt?: number;
}

export type AntigravityBrowserTarget = "google-login" | "google-account" | "google-billing" | "google-one";

export interface EgressSnapshot {
	available: boolean;
	proxies: PublicProxyNode[];
	bindings: {
		claude: ChannelEgressBinding;
		antigravity: AntigravityEgressBinding;
	};
	probes: Record<string, PoolProbeResult | null>;
	activeProxyIds: string[];
	antigravityBrowser?: IsolatedBrowserStatus;
	claudeBrowser?: IsolatedBrowserStatus;
}

export interface ProxyNodeWriteRequest {
	name?: string;
	rawProxy?: string;
	protocol?: EgressProtocol;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	clearPassword?: boolean;
	forceIpv4?: boolean;
}

export interface ProxyNodeDraftProbeRequest {
	proxyId?: string;
	rawProxy?: string;
	protocol?: EgressProtocol;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	clearPassword?: boolean;
	forceIpv4?: boolean;
	lockedIp?: string | null;
}

export interface ProxyNodeLockRequest {
	ip: string | null;
	country?: string | null;
	region?: string | null;
	timezone?: string | null;
}

export type EgressOperation =
	| "load"
	| "createProxy"
	| "updateProxy"
	| "deleteProxy"
	| "probeProxy"
	| "lockProxy"
	| "saveBinding"
	| "bindAccount"
	| "openBrowser"
	| "closeBrowser"
	| "clearBrowserProfile";

export const egressPath = (suffix = "") => `${EGRESS_PATH}${suffix}`;
export const egressRequestUrl = (suffix = "") => `${base()}${egressPath(suffix)}`;

const ERROR_CODE_TEXT: Record<string, string> = {
	local_only: "仅本机或管理员设备可管理固定代理配置。",
	invalid_input: "提交的参数或请求来源无效，请检查后重试。",
	payload_too_large: "提交的配置内容过大，请精简后重试。",
	proxy_in_use: "该固定代理正在被已启用的渠道使用，请先切换或停用后再删除。",
};

const OPERATION_FALLBACK: Record<EgressOperation, string> = {
	load: "读取固定代理配置失败，请稍后重试。",
	createProxy: "新增固定代理节点失败，请核对主机、端口及格式。",
	updateProxy: "更新固定代理节点失败，请核对填写内容。",
	deleteProxy: "删除固定代理节点失败，请稍后重试。",
	probeProxy: "代理体检未完成，请核对代理地址、认证信息或网络连通性。",
	lockProxy: "更新出口 IP 锁定状态失败，请重试。",
	saveBinding: "保存代理绑定配置失败，请检查所选节点后重试。",
	bindAccount: "更新账号代理绑定失败，请稍后重试。",
	openBrowser: "无法启动专属隔离浏览器，请检查代理状态或本地浏览器环境。",
	closeBrowser: "关闭专属隔离浏览器窗口失败，请重试。",
	clearBrowserProfile: "清空隔离浏览器数据失败，请重试。",
};

export function friendlyEgressError(error: unknown, op: EgressOperation = "load"): string {
	if (error instanceof ApiError) {
		const data = error.data && typeof error.data === "object" ? (error.data as { error?: unknown; message?: unknown }) : null;
		const mapped =
			ERROR_CODE_TEXT[error.message] ??
			(typeof data?.error === "string" ? ERROR_CODE_TEXT[data.error] : undefined);
		if (mapped) return mapped;
		if (typeof data?.message === "string" && isSafeChineseMessage(data.message.trim())) return data.message.trim();
		if (typeof data?.error === "string" && isSafeChineseMessage(data.error.trim())) return data.error.trim();
		if (isSafeChineseMessage(error.message.trim())) return error.message.trim();
		if (error.status === 403) return ERROR_CODE_TEXT.local_only;
		if (error.status === 409 && op === "deleteProxy") return ERROR_CODE_TEXT.proxy_in_use;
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

const getOpts = (signal?: AbortSignal): RequestInit => ({ method: "GET", signal, cache: "no-store", redirect: "error" });
const delOpts = (): RequestInit => ({ method: "DELETE", cache: "no-store", redirect: "error" });

export function fetchEgressPool(signal?: AbortSignal): Promise<EgressSnapshot> {
	return api<EgressSnapshot>(egressPath(), getOpts(signal));
}

export function createProxyNode(req: ProxyNodeWriteRequest): Promise<{ ok: boolean; proxy: PublicProxyNode }> {
	return api(egressPath("/proxies"), writeOpts("POST", req));
}

export function updateProxyNode(id: string, req: ProxyNodeWriteRequest): Promise<{ ok: boolean; proxy: PublicProxyNode }> {
	return api(egressPath(`/proxies/${encodeURIComponent(id)}`), writeOpts("PUT", req));
}

export function deleteProxyNode(id: string): Promise<{ ok: boolean }> {
	return api(egressPath(`/proxies/${encodeURIComponent(id)}`), delOpts());
}

export function probeProxyNode(id: string): Promise<{ ok: boolean; result: PoolProbeResult }> {
	return api(egressPath(`/proxies/${encodeURIComponent(id)}/probe`), writeOpts("POST", {}));
}

export function probeProxyDraft(req: ProxyNodeDraftProbeRequest): Promise<{ ok: boolean; result: PoolProbeResult }> {
	return api(egressPath("/probe-draft"), writeOpts("POST", req));
}

export function lockProxyNode(id: string, req: ProxyNodeLockRequest): Promise<{ ok: boolean; proxy: PublicProxyNode }> {
	return api(egressPath(`/proxies/${encodeURIComponent(id)}/lock`), writeOpts("POST", req));
}

export function saveClaudeEgressBinding(binding: Partial<ChannelEgressBinding>): Promise<{ ok: boolean; binding: ChannelEgressBinding }> {
	return api(egressPath("/bindings/claude"), writeOpts("PUT", binding));
}

export function saveAntigravityEgressBinding(binding: Partial<ChannelEgressBinding>): Promise<{ ok: boolean; binding: AntigravityEgressBinding }> {
	return api(egressPath("/bindings/antigravity"), writeOpts("PUT", binding));
}

export function bindAntigravityAccountProxy(subject: string, proxyId: string | null): Promise<{ ok: boolean; binding: AntigravityEgressBinding }> {
	return api(egressPath(`/bindings/antigravity/accounts/${encodeURIComponent(subject)}`), writeOpts("PUT", { proxyId }));
}

export function openAntigravityIsolatedBrowser(req: {
	target?: AntigravityBrowserTarget;
	subject?: string | null;
	proxyId?: string | null;
} = {}): Promise<{ ok: boolean; browser?: IsolatedBrowserStatus; loginBrowser?: IsolatedBrowserStatus; probe?: PoolProbeResult }> {
	return api(egressPath("/antigravity/browser/open"), writeOpts("POST", { target: req.target ?? "google-login", ...(req.subject !== undefined ? { subject: req.subject } : {}), ...(req.proxyId !== undefined ? { proxyId: req.proxyId } : {}) }));
}

export function closeAntigravityIsolatedBrowser(req: { subject?: string | null } = {}): Promise<{ ok: boolean; browser?: IsolatedBrowserStatus; loginBrowser?: IsolatedBrowserStatus }> {
	return api(egressPath("/antigravity/browser/close"), writeOpts("POST", req));
}

export function clearAntigravityIsolatedBrowserProfile(subject?: string | null): Promise<{ ok: boolean; browser?: IsolatedBrowserStatus; loginBrowser?: IsolatedBrowserStatus }> {
	const q = subject ? `?subject=${encodeURIComponent(subject)}` : "";
	return api(egressPath(`/antigravity/browser/profile${q}`), delOpts());
}

export interface ProxyNodeDraft {
	id?: string;
	name: string;
	protocol: EgressProtocol;
	host: string;
	portStr: string;
	username: string;
	password: string;
	clearPassword: boolean;
	hasPassword: boolean;
	forceIpv4: boolean;
	lockedIp: string | null;
}

export function proxyDraftFromNode(node?: PublicProxyNode | null): ProxyNodeDraft {
	return {
		...(node ? { id: node.id } : {}),
		name: node?.name ?? "",
		protocol: node?.protocol ?? "socks5",
		host: node?.host ?? "",
		portStr: node && node.port > 0 ? String(node.port) : "",
		username: node?.username ?? "",
		password: "",
		clearPassword: false,
		hasPassword: Boolean(node?.hasPassword),
		forceIpv4: node?.forceIpv4 ?? true,
		lockedIp: node?.lockedIp ?? null,
	};
}

export function validateProxyDraft(d: ProxyNodeDraft): { ok: true; payload: ProxyNodeWriteRequest } | { ok: false; error: string } {
	const name = d.name.trim();
	const host = d.host.trim();
	const portRaw = d.portStr.trim();
	const port = portRaw ? Number(portRaw) : 0;
	if (!host || !isValidProxyHost(host)) {
		return { ok: false, error: "请填写有效的代理 IP 或主机名（建议填纯 IP 地址）。" };
	}
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		return { ok: false, error: "端口需为 1–65535 之间的整数。" };
	}
	const username = d.username.trim();
	if (username.includes(":") || /[\x00-\x1f\x7f]/.test(username)) {
		return { ok: false, error: "用户名不能包含冒号或换行符。" };
	}
	if (d.password && /[\x00-\x1f\x7f]/.test(d.password)) {
		return { ok: false, error: "密码不能包含换行等控制字符。" };
	}
	const payload: ProxyNodeWriteRequest = {
		...(name ? { name } : {}),
		protocol: d.protocol,
		host,
		port,
		username,
		forceIpv4: d.forceIpv4,
	};
	if (d.id && d.clearPassword) payload.clearPassword = true;
	else if (d.password) payload.password = d.password;
	return { ok: true, payload };
}

export function isBindingDraftDirty(d: ChannelEgressBinding, b: ChannelEgressBinding): boolean {
	return (
		d.enabled !== b.enabled ||
		(d.proxyId ?? null) !== (b.proxyId ?? null) ||
		d.lockExitIp !== b.lockExitIp ||
		d.blockUnsupportedRegion !== b.blockUnsupportedRegion ||
		d.syncTimezoneLang !== b.syncTimezoneLang ||
		d.maxConcurrency !== b.maxConcurrency
	);
}

export function formatIpVersionLabel(v: PoolProbeResult["ipVersion"] | undefined): "IPv4" | "IPv6" | null {
	if (v === 4 || v === "ipv4") return "IPv4";
	if (v === 6 || v === "ipv6") return "IPv6";
	return null;
}

export function formatPoolProbeLocation(r: Pick<PoolProbeResult, "countryCode" | "country" | "region" | "city">): string {
	const parts: string[] = [];
	if (r.countryCode) parts.push(r.countryCode);
	for (const piece of [r.country, r.region, r.city]) {
		const clean = piece?.trim();
		if (clean && !parts.includes(clean)) parts.push(clean);
	}
	return parts.join(" · ") || "未知地区";
}

export function formatProxyEndpoint(node: Pick<PublicProxyNode, "protocol" | "host" | "port">, hideIp = false): string {
	const host = hideIp ? maskIpAddress(node.host) : node.host;
	return `${node.protocol.toUpperCase()} · ${host}:${node.port}`;
}

export function formatProxyOptionLabel(node: PublicProxyNode, hideIp = false): string {
	const name = node.name.trim() || (hideIp ? maskIpAddress(node.host) : `${node.host}:${node.port}`);
	const endpoint = formatProxyEndpoint(node, hideIp);
	const lock = node.lockedIp ? ` · 锁定 ${hideIp ? maskIpAddress(node.lockedIp) : node.lockedIp}` : "";
	return `${name}（${endpoint}${lock}）`;
}

export function formatUsedByBadge(u: ProxyUsedBy): string {
	const baseLabel = u.channel === "claude" ? "Claude Code" : u.scope === "account" ? "反重力账号" : "反重力默认";
	return u.enabled ? baseLabel : `${baseLabel}（未启用）`;
}

export interface NormalizedBrowserState {
	isActive: boolean;
	purpose: "idle" | "login" | "manual";
	isUnavailable: boolean;
	canManualOpen: boolean;
	isManualOnly: boolean;
	profileExists: boolean;
	browserName?: string;
	targetUrl?: string;
	errorText?: string;
	protections?: ClaudeBrowserProtections;
}

export function normalizeIsolatedBrowserStatus(raw?: IsolatedBrowserStatus | ClaudeLoginBrowserStatus | null): NormalizedBrowserState {
	if (!raw) {
		return { isActive: false, purpose: "idle", isUnavailable: false, canManualOpen: false, isManualOnly: false, profileExists: false };
	}
	const isActive = Boolean(raw.active || raw.mode === "isolated_chrome" || raw.mode === "login" || raw.mode === "manual");
	const purpose: "idle" | "login" | "manual" =
		raw.purpose && raw.purpose !== "idle" ? raw.purpose : raw.mode === "login" || raw.mode === "manual" ? raw.mode : isActive ? "login" : "idle";
	const chromeAvailable = "chromeAvailable" in raw ? Boolean(raw.chromeAvailable) : raw.mode !== "unavailable";
	const manualAvailable = raw.manualAvailable ?? (raw.mode !== "unavailable" && (chromeAvailable || "browserName" in raw));
	const isUnavailable = !isActive && (raw.mode === "unavailable" || (!manualAvailable && !chromeAvailable));
	const canManualOpen = Boolean(manualAvailable) && !isUnavailable;
	const isManualOnly = !isUnavailable && Boolean(manualAvailable) && raw.chromeAvailable === false;
	const errorText = ("error" in raw ? raw.error : undefined) || raw.message;
	return {
		isActive,
		purpose,
		isUnavailable,
		canManualOpen,
		isManualOnly,
		profileExists: Boolean(raw.profileExists),
		browserName: "browserName" in raw ? raw.browserName : undefined,
		targetUrl: raw.targetUrl,
		errorText,
		protections: raw.protections,
	};
}
