import { isIP } from "node:net";
import { getSetting, setSetting, db } from "../db.ts";
import type { EncryptedCredentialStore } from "../secrets.ts";

export interface ProxySettings {
 protocol: "socks5" | "http" | "https";
 host: string;
 port: number;
 username?: string;
 password?: string;
 forceIpv4: boolean;
}
const defaults = { enabled: false, protocol: "socks5" as ProxySettings["protocol"], host: "", port: 0,
 forceIpv4: true, lockExitIp: false, lockedIp: null as string | null, lockedCountry: null as string | null,
 lockedRegion: null as string | null, lockedTimezone: null as string | null, blockUnsupportedRegion: true,
 syncTimezoneLang: false, maxConcurrency: null as number | null, username: undefined as string | undefined };
const configKey = "claudeEgressConfigV1";
const sealedStorageKey = "claudeEgressSecretV1";
let egressStore: EncryptedCredentialStore | undefined;
export function setEgressCredentialStore(store: EncryptedCredentialStore | undefined) {
 egressStore = store;
}
let memoryPassword: string | undefined;
export const invalid = () => new Error("Claude 专属代理配置无效");
const validHost = (host: string) => isIP(host) !== 0 || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(host);
export function parseProxyInput(raw: string): Omit<ProxySettings, "forceIpv4"> {
 try {
  if (/[\x00-\x20\x7f]/.test(raw)) throw invalid();
  const shorthand = /^(\[[^\]]+\]|[^:]+):(\d+)(?::([^:]*):(.*))?$/.exec(raw);
  if (shorthand && !raw.includes("://")) {
   const [, host, port, username, password] = shorthand;
   return validateProxy({ protocol: "socks5", host: host.replace(/^\[|\]$/g, ""), port: Number(port), username, password });
  }
  const url = new URL(raw);
  const protocol = url.protocol === "socks5h:" ? "socks5" : url.protocol.slice(0, -1);
  const port = /:(\d+)\/?$/.exec(raw)?.[1];
  if (!port || !["", "/"].includes(url.pathname) || url.search || url.hash) throw invalid();
  return validateProxy({ protocol: protocol as ProxySettings["protocol"], host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(port), username: decodeURIComponent(url.username) || undefined, password: decodeURIComponent(url.password) || undefined });
 } catch { throw invalid(); }
}
function validateProxy<T extends Omit<ProxySettings, "forceIpv4">>(proxy: T): T {
 if (!["socks5", "http", "https"].includes(proxy.protocol) || !validHost(proxy.host) || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) throw invalid();
 for (const value of [proxy.username, proxy.password]) if (value !== undefined && (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value) > 255)) throw invalid();
 if (proxy.username?.includes(":")) throw invalid();
 return proxy;
}
export type EgressConfig = typeof defaults & { password?: string };
export function readConfig(): EgressConfig {
 const config = getSetting(configKey, defaults);
 const sealed = getSetting<string | null>(sealedStorageKey, null);
 const store = egressStore;
 if (sealed && !store) throw new Error("无法读取 Claude 代理凭据");
 return { ...defaults, ...config, password: sealed && store ? store.openPrivateJson<{ password: string }>(sealed).password : memoryPassword };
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
 const { password, ...rest } = config;
 const store = egressStore;
 const sealed = password && store ? store.sealPrivateJson({ password }) : null;
 db.exec("BEGIN");
 try {
  setSetting(configKey, rest);
  setSetting(sealedStorageKey, sealed);
  db.exec("COMMIT");
 } catch (error) { db.exec("ROLLBACK"); throw error; }
 memoryPassword = sealed ? undefined : password;
}
