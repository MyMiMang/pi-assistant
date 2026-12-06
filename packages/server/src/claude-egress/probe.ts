import { request } from "node:http";
import { connect } from "node:tls";
import { isIP } from "node:net";
import { getSetting, setSetting } from "../db.ts";
import type { EgressConfig } from "./config.ts";

const defaults = { ip: "https://ipwho.is/", api: "https://api.anthropic.com/", web: "https://claude.ai/" };
const unsupported = new Set("CN HK MO RU BY KP IR SY CU AF SD SS VE".split(" "));
const key = "claudeEgressHistoryV1";

function throughBridge(bridgeUrl: string, raw: string, method: "HEAD" | "GET") {
	const proxy = new URL(bridgeUrl);
	const url = new URL(raw);
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	const address = `${url.hostname}:${port}`;
	const signal = AbortSignal.timeout(8_000);
	return new Promise<string>((resolve, reject) => {
		const tunnel = request({ hostname: proxy.hostname, port: proxy.port, method: "CONNECT", path: address, signal,
			headers: { "Proxy-Authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}` } });
		tunnel.on("error", reject);
		tunnel.on("connect", (reply, socket, head) => {
			if (reply.statusCode !== 200) { socket.destroy(); reject(new Error("代理连接失败")); return; }
			if (head.length) socket.unshift(head);
			const transport = url.protocol === "https:" ? connect({ socket, host: hostname, servername: isIP(hostname) ? undefined : hostname }) : socket;
			transport.on("error", reject);
			const abort = () => transport.destroy();
			signal.addEventListener("abort", abort, { once: true });
			transport.once("close", () => signal.removeEventListener("abort", abort));
			const call = request({ hostname, port, method, path: url.pathname + url.search, signal, createConnection: () => transport }, res => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("error", reject);
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > 32_768) { res.destroy(new Error("体检响应过大")); return; }
					chunks.push(chunk);
				});
				res.on("end", () => {
					transport.destroy();
					if (method === "GET" && res.statusCode !== 200) reject(new Error("体检服务不可用"));
					else resolve(Buffer.concat(chunks).toString());
				});
			});
			call.on("error", error => { transport.destroy(); reject(error); });
			call.end();
		});
		tunnel.end();
	});
}

const boundedText = (value: unknown) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120) || null : null;
export async function probeEgress(config: EgressConfig, bridgeUrl: string, endpoints = defaults) {
	const verify = async (url: string) => {
		const began = Date.now();
		try { await throughBridge(bridgeUrl, url, "HEAD"); return { reachable: true, latencyMs: Date.now() - began }; }
		catch { return { reachable: false, latencyMs: null }; }
	};
	const [geo, api, web] = await Promise.all([
		throughBridge(bridgeUrl, endpoints.ip, "GET").then(body => JSON.parse(body)).catch(() => null),
		verify(endpoints.api), verify(endpoints.web),
	]);
	const bridgeSecret = new URL(bridgeUrl).password;
	const text = (value: unknown) => {
		if (typeof value !== "string") return null;
		for (const secret of [config.password, bridgeSecret]) if (secret) value = (value as string).replaceAll(secret, "[已隐藏]");
		return boundedText(value);
	};
	const candidate = boundedText(geo?.ip);
	const version = candidate ? isIP(candidate) : 0;
	const ip = version ? candidate : null;
	const countryCode = text(geo?.country_code)?.toUpperCase() ?? null;
	const supportedRegion = !!countryCode && /^[A-Z]{2}$/.test(countryCode) && !unsupported.has(countryCode);
	const ipv4Ok = version === 4;
	const canonical = (address: string) => isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;
	const matchesLock = config.lockExitIp && config.lockedIp ? !!ip && canonical(ip) === canonical(config.lockedIp) : null;
	const warnings: string[] = [];
	const blockReasons: string[] = [];
	if (!ip || !api.reachable || !web.reachable) blockReasons.push("Claude 专属代理不可达，或无法核验出口及服务连通性");
	if (ip && config.forceIpv4 && !ipv4Ok) blockReasons.push("Claude 专属代理出口不是 IPv4");
	if (ip && config.blockUnsupportedRegion && !supportedRegion) blockReasons.push("Claude 专属代理出口地区不受支持或无法核验");
	if (ip && matchesLock === false) blockReasons.push(`当前出口 IP ${ip} 与锁定 IP ${config.lockedIp} 不符`);
	if (config.protocol !== "socks5") warnings.push("目标域名交给上游 HTTP 代理，上游的 DNS 行为无法独立核验");
	const org = text(geo?.connection?.org ?? geo?.org);
	const ipKind = /hosting|datacenter|cloud|vps/i.test(org ?? "") ? "datacenter_hint" : /broadband|residential/i.test(org ?? "") ? "residential_hint" : "unknown";
	return { at: Date.now(), ip, ipVersion: version === 4 ? "ipv4" : version === 6 ? "ipv6" : "unknown", countryCode,
		country: text(geo?.country), region: text(geo?.region), city: text(geo?.city), timezone: text(geo?.timezone?.id ?? geo?.timezone),
		asn: text(typeof geo?.connection?.asn === "number" ? String(geo.connection.asn) : geo?.asn), org, ipKind,
		supportedRegion, connectivity: { api, web }, remoteDns: true, tcpOnly: true, ipv4Ok, matchesLock, ok: !blockReasons.length, warnings, blockReasons };
}
export type ProbeResult = Awaited<ReturnType<typeof probeEgress>>;
export const history = () => getSetting<ProbeResult[]>(key, []);
export function recordProbe(result: ProbeResult) { setSetting(key, [result, ...history()].slice(0, 30)); }
export function clearHistory() { setSetting(key, []); }
