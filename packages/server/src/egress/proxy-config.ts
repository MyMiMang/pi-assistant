import { isIP } from "node:net";

export interface ProxySettings {
 protocol: "socks5" | "http" | "https";
 host: string;
 port: number;
 username?: string;
 password?: string;
 forceIpv4: boolean;
}

export const invalid = () => new Error("Claude 专属代理配置无效");
export const validHost = (host: string) => isIP(host) !== 0 || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(host);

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

export function validateProxy<T extends Omit<ProxySettings, "forceIpv4">>(proxy: T): T {
 if (!["socks5", "http", "https"].includes(proxy.protocol) || !validHost(proxy.host) || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) throw invalid();
 for (const value of [proxy.username, proxy.password]) if (value !== undefined && (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value) > 255)) throw invalid();
 if (proxy.username?.includes(":")) throw invalid();
 return proxy;
}
