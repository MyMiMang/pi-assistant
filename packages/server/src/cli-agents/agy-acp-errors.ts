/**
 * 反重力失败分类：只有“官方明确认证拒绝”才需要用户重新登录。
 * 网络/代理问题、资格或地区受限都不能被当成掉登录，否则会把可用的账号误标失效。
 */
export type AgyFailureKind = "auth" | "entitlement" | "network" | "proxy" | "unsupported" | "unknown";

const AUTH_RE = /authentication required|not authenticated|please (sign|log) ?in|invalid_grant|unauthenticated|401\b/i;
const ENTITLEMENT_RE = /not available in your (country|region|location)|location is not supported|ineligible|not eligible|permission denied|forbidden|403\b|does not have access|quota exceeded|rate limit/i;
const PROXY_RE = /proxy|egress|tunnel|代理|隔离出口/i;
const NETWORK_RE = /enotfound|eai_again|etimedout|econnrefused|econnreset|enetunreach|socket hang up|network|dns|timed? ?out/i;
const UNSUPPORTED_RE = /不支持 acp|acp.*not supported|unknown command.*acp/i;

/** 按错误文本判定失败类别；参数既可以是 stderr，也可以是 JSON-RPC error 的 message。 */
export function classifyAgyFailure(message: string | undefined | null): AgyFailureKind {
	const text = (message ?? "").trim();
	if (!text) return "unknown";
	if (UNSUPPORTED_RE.test(text)) return "unsupported";
	if (AUTH_RE.test(text)) return "auth";
	if (ENTITLEMENT_RE.test(text)) return "entitlement";
	if (PROXY_RE.test(text)) return "proxy";
	if (NETWORK_RE.test(text)) return "network";
	return "unknown";
}

/** 只有 auth 需要引导用户重新登录；其余类别给对应提示，不动账号状态。 */
export function needsRelogin(kind: AgyFailureKind): boolean {
	return kind === "auth";
}

/** 给前端的稳定 code。 */
export function failureCode(kind: AgyFailureKind): string {
	switch (kind) {
		case "auth": return "auth_required";
		case "entitlement": return "entitlement_restricted";
		case "network": return "network_error";
		case "proxy": return "proxy_error";
		case "unsupported": return "cli_needs_upgrade";
		default: return "unknown_error";
	}
}
