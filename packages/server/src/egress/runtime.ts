/**
 * 出网运行时：按代理节点维护本地纯 TCP 桥、缓存体检结果，并给反重力准备代理环境。
 * 渠道关闭专属代理时直通；一旦开启但节点不可用/体检不通过，一律抛错熔断，绝不回落本机网络。
 */
import { bus } from "../bus.ts";
import { bindingFor, findProxy, readBindings, type EgressChannel, type ProxyNode } from "./pool-store.ts";
import { startBridge, fetchThroughBridge, type Bridge } from "./socks-bridge.ts";
import { runPoolProbe, type PoolProbeResult, type ProbeEndpoints } from "./probe.ts";

interface Entry { proxy: ProxyNode; bridge: Bridge }
const entries = new Map<string, Entry>();
const probes = new Map<string, { at: number; ok: boolean; result: PoolProbeResult }>();
const disposers = new Set<() => void>();
let closed = false;

export class EgressBlocked extends Error {}

export async function bridgeUrlFor(node: ProxyNode): Promise<string> {
	const existing = entries.get(node.id);
	if (existing) {
		const j = existing.proxy;
		if (j.host === node.host && j.port === node.port && j.protocol === node.protocol && j.username === node.username &&
			j.password === node.password && j.forceIpv4 === node.forceIpv4) return existing.bridge.url;
		existing.bridge.close();
		entries.delete(node.id);
	}
	const bridge = await startBridge(node);
	entries.set(node.id, { proxy: node, bridge });
	return bridge.url;
}

export function closeBridge(id: string) {
	const entry = entries.get(id);
	if (!entry) return;
	entry.bridge.close();
	entries.delete(id);
	probes.delete(id);
}

/** 代理失效（改配置、删节点、切绑定）时让长驻进程与隔离浏览器自行收尾。 */
export function onEgressInvalidated(fn: () => void) {
	disposers.add(fn);
	return () => disposers.delete(fn);
}

export function invalidateEgress(reason = "专属代理配置已变更") {
	const ids = [...entries.keys()];
	for (const id of ids) closeBridge(id);
	for (const fn of [...disposers]) { try { fn(); } catch { /* 单个收尾失败不影响其他 */ } }
	bus.emit({ type: "egress.changed", reason });
}

export async function probeProxy(node: ProxyNode, endpoints?: Partial<ProbeEndpoints>, force = true): Promise<PoolProbeResult> {
	const cached = probes.get(node.id);
	// 成功的体检结果缓存 2 分钟：切号 / 身份探测会反复过门禁，不能让每次切换都重新体检（失败仍 5s，closeBridge 立即清空）。
	if (!force && cached && (cached.ok ? Date.now() - cached.at < 120_000 : Date.now() - cached.at < 5_000)) return cached.result;
	const url = await bridgeUrlFor(node);
	const result = await runPoolProbe(url, { endpoints, forceIpv4: node.forceIpv4, lock: {
		enabled: !!node.lockedIp,
		ip: node.lockedIp, country: node.lockedCountry, region: node.lockedRegion, timezone: node.lockedTimezone } });
	probes.set(node.id, { at: Date.now(), ok: result.ok, result });
	return result;
}

export interface AntigravityEgress {
	enabled: boolean;
	env?: Record<string, string>;
	transport?: typeof fetch;
	bridgeUrl?: string;
	proxy?: ProxyNode;
	timezone?: string;
	release: () => void;
}

export interface AntigravityEgressInput {
	subject?: string | null;
	proxyId?: string | null;
	purpose: "cli" | "quota" | "identity" | "login" | "browser";
	signal?: AbortSignal;
	endpoints?: Partial<ProbeEndpoints>;
	baseEnv?: Record<string, string | undefined>;
	force?: boolean;
}

const proxyVars = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

/** 反重力出网环境：清掉宿主代理变量，只指向本地桥；回环直连。 */
export function egressEnv(bridgeUrl: string, baseEnv: Record<string, string | undefined> = process.env, timezone?: string) {
	const env: Record<string, string | undefined> = { ...baseEnv };
	for (const key of Object.keys(env)) if (/^(?:http|https|all|no)_proxy$/i.test(key)) delete env[key];
	// 大小写各写一份，Node/undici/curl 都能识别。
	const url = bridgeUrl;
	for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) env[key] = url;
	for (const key of ["NO_PROXY", "no_proxy"]) env[key] = "127.0.0.1,localhost,::1";
	if (timezone) { env.TZ = timezone; env.LANG = "en_US.UTF-8"; env.LC_ALL = "en_US.UTF-8"; }
	return env as Record<string, string>;
}

function resolveNode(input: AntigravityEgressInput): ProxyNode {
	const bindings = readBindings();
	if (!bindings.antigravity.enabled) throw new EgressBlocked("反重力专属代理未开启");
	const id = input.proxyId || (input.subject ? bindings.antigravity.accountProxyIds[input.subject] : undefined) || bindings.antigravity.proxyId;
	if (!id) throw new EgressBlocked("反重力专属代理已开启，但没有指定可用代理节点");
	const node = findProxy(id);
	if (!node || !node.host || !node.port) throw new EgressBlocked("反重力绑定的代理节点不存在或无效，已拦截以免走漏本机网络");
	return node;
}

export async function prepareAntigravityEgress(input: AntigravityEgressInput): Promise<AntigravityEgress> {
	const bindings = readBindings();
	if (!bindings.antigravity.enabled) return { enabled: false, release: () => {} };
	if (closed) throw new EgressBlocked("服务正在退出，已停止新的反重力出网连接");
	const node = resolveNode(input);
	const binding = bindings.antigravity;
	const realtime = input.purpose === "login" || input.purpose === "browser";
	const probe = await probeProxy(node, input.endpoints, realtime);
	const reasons = [...probe.blockReasons];
	if (!binding.blockUnsupportedRegion) {
		const regionIndex = reasons.findIndex(reason => reason.startsWith("出口地区"));
		if (regionIndex >= 0) reasons.splice(regionIndex, 1);
	}
	if (!binding.lockExitIp) {
		const lockIndex = reasons.findIndex(reason => reason.includes("锁定 IP"));
		if (lockIndex >= 0) reasons.splice(lockIndex, 1);
	}
	if (!probe.ok && reasons.length === 0) reasons.push("经专属代理的出口体检未通过");
	if (reasons.length) throw new EgressBlocked(`${reasons.join("。")}。已拦截，不会改用本机网络。`);
	const bridgeUrl = await bridgeUrlFor(node);
	let released = false;
	return {
		enabled: true,
		env: egressEnv(bridgeUrl, input.baseEnv ?? process.env, binding.syncTimezoneLang ? node.lockedTimezone ?? probe.timezone ?? undefined : undefined),
		transport: ((url: string | URL | Request, init?: RequestInit) => fetchThroughBridge(bridgeUrl, typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url, {
			...init, signal: init?.signal ?? input.signal, timeoutMs: 30_000 })) as typeof fetch,
		bridgeUrl,
		proxy: node,
		timezone: node.lockedTimezone ?? probe.timezone ?? undefined,
		release: () => { if (!released) { released = true; /* 桥按节点复用，不随单次调用关闭 */ } },
	};
}

export function closeEgressRuntime() {
	closed = true;
	for (const id of [...entries.keys()]) closeBridge(id);
	for (const fn of [...disposers]) { try { fn(); } catch { /* 退出清理不阻塞 */ } }
	disposers.clear();
}

/** 仅测试使用：重置运行时状态。 */
export function resetEgressRuntimeForTests() {
	closed = false;
	for (const id of [...entries.keys()]) closeBridge(id);
	probes.clear();
	disposers.clear();
}

export function lastProbe(id: string) { return probes.get(id)?.result ?? null; }

/** 渠道并发门控：按绑定里的 maxConcurrency 限制同时存活的长驻进程数，排队可取消。 */
const channelSlots = new Map<string, { active: number; waiters: Array<() => void> }>();
export async function acquireEgressSlot(channel: EgressChannel, signal?: AbortSignal): Promise<() => void> {
	const limit = bindingFor(channel).maxConcurrency;
	let released = false;
	const state = () => {
		let st = channelSlots.get(channel);
		if (!st) { st = { active: 0, waiters: [] }; channelSlots.set(channel, st); }
		return st;
	};
	const release = () => {
		if (released) return;
		released = true;
		const st = state();
		st.active = Math.max(0, st.active - 1);
		st.waiters.shift()?.();
	};
	if (!limit || limit < 1) return release;
	const st = state();
	while (st.active >= limit) {
		await new Promise<void>((resolve, reject) => {
			const waiter = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
			const onAbort = () => {
				st.waiters = st.waiters.filter(w => w !== waiter);
				reject(signal?.reason instanceof Error ? signal.reason : new Error("排队等待专属代理并发额度时已取消"));
			};
			if (signal?.aborted) { onAbort(); return; }
			signal?.addEventListener("abort", onAbort, { once: true });
			st.waiters.push(waiter);
		});
	}
	st.active++;
	return release;
}
