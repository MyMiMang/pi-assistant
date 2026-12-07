/**
 * Claude 出网配置：对外形状保持不变（/api/claude-egress/* 与 guard 都只认这里），
 * 读写统一落到共享代理池 + claude 绑定；旧 settings 键作为镜像同步写回，便于平滑降级。
 */
import { isIP } from "node:net";
import { invalid, parseProxyInput, validateProxy, validHost, type ProxySettings } from "../egress/proxy-config.ts";
import { applyClaudeConfig, claudeProxyConfig, migrateLegacyClaude } from "../egress/pool-store.ts";
import { getEgressCredentialStore } from "./legacy-config.ts";

export { invalid, parseProxyInput, type ProxySettings };
export { setEgressCredentialStore } from "./legacy-config.ts";

const defaults = { enabled: false, protocol: "socks5" as ProxySettings["protocol"], host: "", port: 0,
	forceIpv4: true, lockExitIp: false, lockedIp: null as string | null, lockedCountry: null as string | null,
	lockedRegion: null as string | null, lockedTimezone: null as string | null, blockUnsupportedRegion: true,
	syncTimezoneLang: false, maxConcurrency: null as number | null, username: undefined as string | undefined };
export type EgressConfig = typeof defaults & { password?: string; proxyId?: string | null };

export function readConfig(): EgressConfig {
	const store = getEgressCredentialStore();
	if (!store) {
		// 没接凭据库时仍能读：代理池会用内存回落，避免单测与首次启动直接抛错。
		try { migrateLegacyClaude(); } catch { /* 迁移失败时保持旧配置可用 */ }
	}
	try {
		return { ...defaults, ...(claudeProxyConfig() as Omit<EgressConfig, "proxyId">), };
	} catch {
		return { ...defaults };
	}
}

export function publicConfig(config: EgressConfig) {
	const { password, ...rest } = config;
	return { ...rest, hasPassword: !!password };
}

export function patchConfig(input: Record<string, unknown>, base = readConfig()): EgressConfig {
	const config = { ...base };
	if (input.rawProxy !== undefined) {
		if (typeof input.rawProxy !== "string") throw invalid();
		const { password, ...proxy } = parseProxyInput(input.rawProxy.trim());
		Object.assign(config, proxy);
		if (password !== undefined) config.password = password;
	}
	for (const key of ["enabled", "forceIpv4", "lockExitIp", "blockUnsupportedRegion", "syncTimezoneLang"] as const) {
		const value = input[key];
		if (value === undefined) continue;
		if (typeof value !== "boolean") throw invalid();
		config[key] = value;
	}
	for (const key of ["host", "username", "password", "protocol", "port", "maxConcurrency", "lockedIp", "lockedCountry", "lockedRegion", "lockedTimezone"] as const) {
		if (input[key] !== undefined) Object.assign(config, { [key]: input[key] });
	}
	if (typeof config.host !== "string" || (config.host && !validHost(config.host)) || !["socks5", "http", "https"].includes(config.protocol) ||
		!Number.isInteger(config.port) || config.port < 0 || config.port > 65535 || ![null, 1, 2, 3, 4].includes(config.maxConcurrency)) throw invalid();
	if (config.lockedIp !== null && (typeof config.lockedIp !== "string" || !isIP(config.lockedIp))) throw invalid();
	for (const value of [config.lockedCountry, config.lockedRegion, config.lockedTimezone]) if (value !== null && (typeof value !== "string" || value.length > 120 || /[\x00-\x1f\x7f]/.test(value))) throw invalid();
	if (input.clearPassword !== undefined && typeof input.clearPassword !== "boolean") throw invalid();
	if (input.clearPassword === true) config.password = undefined;
	validateProxy({ ...config, host: config.enabled ? config.host : config.host || "localhost", port: config.enabled ? config.port : config.port || 1 });
	return config;
}

export function saveConfig(config: EgressConfig) {
	applyClaudeConfig(config as Parameters<typeof applyClaudeConfig>[0]);
}
