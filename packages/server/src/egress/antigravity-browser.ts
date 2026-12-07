/**
 * 反重力专属隔离浏览器：每个 scope（账号 subject 或 default）独立资料目录，
 * 只经该账号绑定的代理出网，并复用统一 6 项防泄露配置。
 *
 * 注意：浏览器窗口必须用**无鉴权**的短生命周期回环端口（startLoginProxy）。
 * Chrome 不会发送 Proxy-Authorization，复用池里带鉴权的共享桥会全 407；
 * 因此这里的端口只属于本窗口，关闭/异常时只关它自己，绝不关共享池桥。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { bus } from "../bus.ts";
import { findChrome } from "../browser.ts";
import { launchIsolatedBrowser, IsolatedBrowserManager, isIsolatedBrowserSupported, stopIsolatedBrowser, type SpawnBrowser } from "./isolated-browser.ts";
import { prepareAntigravityEgress, lastProbe, onEgressInvalidated, type AntigravityEgress } from "./runtime.ts";
import { startLoginProxy } from "./socks-bridge.ts";
import type { ProbeEndpoints } from "./probe.ts";
import type { PoolProbeResult } from "./probe.ts";
import type { ProxyNode } from "./pool-store.ts";

export const AGY_BROWSER_TARGETS = {
	"google-login": "https://accounts.google.com/",
	"google-account": "https://myaccount.google.com/",
	"google-billing": "https://payments.google.com/",
	"google-one": "https://one.google.com/",
} as const;
export type AgyBrowserTarget = keyof typeof AGY_BROWSER_TARGETS;
const HOSTS = ["google.com", "google.co", "anthropic.com"] as const;
const PROTECTIONS = { remoteDns: true, disableLocalDns: true, disableWebRtcNonProxiedUdp: true, disableQuic: true, blockGeolocation: true } as const;
/** 反重力专属浏览器错误：状态码随原因，路由据此给前端准确中文提示。 */
export class AntigravityBrowserError extends Error {
	status: 400 | 409 | 503;
	constructor(message: string, status: 400 | 409 | 503) {
		super(message);
		this.name = "AntigravityBrowserError";
		this.status = status;
	}
}

const scopeKey = (subject?: string | null) => subject?.trim() || "default";
export const antigravityProfileDir = (dataDir: string, subject?: string | null) =>
	join(dataDir, "egress-browser", "antigravity", createHash("sha256").update(scopeKey(subject)).digest("hex").slice(0, 16));

interface Running { subject: string; proxyId: string; target: AgyBrowserTarget; url: string; child: ChildProcess; proxy: { close(): void } }
let running: Running | undefined;
const manager = new IsolatedBrowserManager({
	blocked: () => new AntigravityBrowserError("反重力专属浏览器已打开，请先关闭后再重新打开", 409),
	onChange: () => bus.emit({ type: "egress.changed", reason: "antigravity-browser" }),
});
// 代理失效（改绑定/删节点/切换账号）时立刻关掉窗口，避免旧出口继续用下去。
const onInvalidated = () => { void closeAntigravityBrowser(); };
onEgressInvalidated(onInvalidated);

export interface AntigravityBrowserStatus {
	active: boolean;
	mode: "idle" | "isolated_chrome" | "unavailable";
	purpose: "idle" | "manual";
	chromeAvailable: boolean;
	manualAvailable: boolean;
	profileExists: boolean;
	targetUrl?: string;
	message?: string;
	protections: typeof PROTECTIONS;
	scope: string | null;
	target: AgyBrowserTarget | null;
}

export function antigravityBrowserStatus(dataDir?: string, subject?: string | null): AntigravityBrowserStatus {
	const chromePath = findChrome();
	const chromeAvailable = isIsolatedBrowserSupported(process.platform, chromePath);
	const manualAvailable = !!chromePath;
	const scope = running?.subject ?? scopeKey(subject);
	const mode = running ? "isolated_chrome" as const : manualAvailable ? "idle" as const : "unavailable" as const;
	return {
		active: !!running, mode, purpose: running ? "manual" as const : "idle" as const,
		chromeAvailable, manualAvailable,
		profileExists: !!dataDir && existsSync(antigravityProfileDir(dataDir, subject)),
		...(running?.url ? { targetUrl: running.url } : {}),
		...(manualAvailable ? {} : { message: "没有找到 Chrome 或 Edge，无法打开反重力专属浏览器" }),
		protections: PROTECTIONS, scope, target: running?.target ?? null,
	};
}

export function targetUrl(target: unknown): string {
	if (typeof target !== "string" || !(target in AGY_BROWSER_TARGETS)) throw new AntigravityBrowserError("不支持的打开目标", 400);
	return AGY_BROWSER_TARGETS[target as AgyBrowserTarget];
}

export interface OpenAgyBrowserInput {
	dataDir: string;
	target?: unknown;
	subject?: string | null;
	proxyId?: string | null;
	signal?: AbortSignal;
	endpoints?: Partial<ProbeEndpoints>;
	chromePath?: string;
	spawnChrome?: SpawnBrowser;
}

export interface OpenAgyBrowserResult { browser: AntigravityBrowserStatus; probe: PoolProbeResult | null }

export async function openAntigravityBrowser(input: OpenAgyBrowserInput): Promise<OpenAgyBrowserResult> {
	// 测试或热重载会清空失效监听器，这里按需重挂（Set 去重，重复注册无副作用）。
	onEgressInvalidated(onInvalidated);
	const url = targetUrl(input.target ?? "google-account");
	const target = (input.target ?? "google-account") as AgyBrowserTarget;
	const subject = scopeKey(input.subject);
	if (manager.busy || running) throw new AntigravityBrowserError("反重力专属浏览器已打开，请先关闭后再重新打开", 409);
	const chromePath = input.chromePath ?? findChrome();
	if (!chromePath) throw new AntigravityBrowserError("没有找到 Chrome 或 Edge，无法打开反重力专属浏览器", 503);
	let egress: AntigravityEgress;
	try {
		egress = await prepareAntigravityEgress({ subject: input.subject, proxyId: input.proxyId, purpose: "browser",
			...(input.signal ? { signal: input.signal } : {}), ...(input.endpoints ? { endpoints: input.endpoints } : {}) });
	} catch (error) { throw error; }
	if (!egress.enabled || !egress.proxy) throw new AntigravityBrowserError("反重力专属代理未开启，已拦截以免走漏本机网络", 400);
	const node: ProxyNode = egress.proxy;
	const profileDir = antigravityProfileDir(input.dataDir, subject);
	const window = manager.reserve(async () => { await stopIsolatedBrowser(running?.child, "反重力"); running = undefined; });
	let loginProxy: { url: string; close(): void } | undefined;
	try {
		// 专供本窗口的无鉴权回环端口：Chrome 只接受 --proxy-server，不会带上游账密。
		loginProxy = await startLoginProxy(node);
		const proxyPort = Number(new URL(loginProxy.url).port);
		const child = await launchIsolatedBrowser({ url, hosts: HOSTS, label: "反重力", proxyPort, profileDir, chromePath,
			...(egress.timezone ? { timezone: egress.timezone } : {}), ...(input.spawnChrome ? { spawnChrome: input.spawnChrome } : {}) });
		running = { subject, proxyId: node.id, target, url, child, proxy: loginProxy };
		manager.update({ mode: "running", purpose: "manual", targetUrl: url });
		const settle = () => { loginProxy?.close(); void manager.close(); };
		child.once("exit", settle);
		child.once("error", settle);
		window.ready();
		return { browser: antigravityBrowserStatus(input.dataDir, subject), probe: lastProbe(node.id) };
	} catch (error) {
		loginProxy?.close();
		window.ready();
		await window.close().catch(() => {});
		throw error;
	}
}

export function closeAntigravityBrowser() {
	const closing = manager.close();
	void closing?.finally(() => { running?.proxy.close(); running = undefined; });
	return closing ?? Promise.resolve();
}

export async function clearAntigravityBrowserProfile(dataDir: string, subject?: string | null) {
	await manager.clear(async () => {
		const { rm } = await import("node:fs/promises");
		await rm(antigravityProfileDir(dataDir, subject), { recursive: true, force: true });
	});
	return antigravityBrowserStatus(dataDir, subject);
}

export function resetAntigravityBrowserForTests() { running = undefined; }
