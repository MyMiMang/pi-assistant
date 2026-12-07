import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { acceptLanguages, syncProfilePrefs, type ProfilePrefsOptions } from "./profile-prefs.ts";

export type SpawnBrowser = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const UNSAFE_URL = /[\s\x00-\x1f\x7f]/;
const TIMEZONE = /^[A-Za-z0-9_+/-]{1,80}$/;
const LOCAL_BYPASS = "127.0.0.1;localhost;[::1]";

/** 只放行指定域名下的官方 HTTPS 地址，拒绝凭据、端口与控制字符。 */
export function allowedBrowserUrl(raw: string, hosts: readonly string[]) {
	if (raw.length > 8192 || UNSAFE_URL.test(raw)) return null;
	try {
		const url = new URL(raw);
		const allowed = hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
		return allowed && url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
	} catch { return null; }
}

/** 本地桥接代理地址：只允许环回主机上的 http/https/socks5，拒绝凭据、路径与查询。 */
export function validEgressProxy(raw?: string) {
	if (!raw || raw.length > 512 || UNSAFE_URL.test(raw)) return undefined;
	try {
		const url = new URL(raw);
		const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
		if (!loopback || !url.port || url.username || url.password || url.search || url.hash || !["/", ""].includes(url.pathname)) return undefined;
		const protocol = url.protocol.slice(0, -1);
		return ["http", "https", "socks5"].includes(protocol) ? `${protocol}://${url.hostname}:${url.port}` : undefined;
	} catch { return undefined; }
}

export function validTimezone(raw?: string) {
	if (!raw || !TIMEZONE.test(raw)) return undefined;
	try { new Intl.DateTimeFormat("en", { timeZone: raw }); return raw; } catch { return undefined; }
}

/** 统一出网环境：清掉脏代理变量，只留本地桥接；时区由出口地区决定。 */
export function isolatedEgressEnv(base: NodeJS.ProcessEnv, egress: { proxy: string; timezone?: string }) {
	const env = { ...base };
	for (const key of Object.keys(env)) if (/^(?:http|https|all|no)_proxy$/i.test(key)) delete env[key];
	for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) env[key] = env[key.toLowerCase()] = egress.proxy;
	env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,::1";
	if (egress.timezone) env.TZ = egress.timezone;
	return env;
}

export interface IsolatedBrowserArgsInput {
	proxyPort: number;
	profileDir: string;
	language?: string;
}

/** 隔离浏览器的固定启动参数：仅走本地代理、禁 QUIC 与远程 DNS、限制 WebRTC。 */
export function isolatedBrowserArgs(input: IsolatedBrowserArgsInput) {
	const args = [
		`--user-data-dir=${input.profileDir}`, `--proxy-server=http://127.0.0.1:${input.proxyPort}`,
		`--proxy-bypass-list=${LOCAL_BYPASS}`, "--no-first-run", "--no-default-browser-check",
		"--new-window", "--disable-quic",
		"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-features=AsyncDns,DnsOverHttps",
	];
	if (input.language) args.push(`--lang=${input.language}`);
	return args;
}

export interface IsolatedBrowserLaunchInput {
	url: string;
	/** 该 agent 允许访问的官方域名。 */
	hosts: readonly string[];
	/** 用于错误信息，例如 "Claude"。 */
	label: string;
	proxyPort: number;
	profileDir: string;
	chromePath: string;
	timezone?: string;
	prefs?: ProfilePrefsOptions;
	spawnChrome?: SpawnBrowser;
}

export async function launchIsolatedBrowser(input: IsolatedBrowserLaunchInput) {
	const url = allowedBrowserUrl(input.url, input.hosts);
	if (!url) throw new Error(`${input.label} 浏览器地址无效`);
	const timezone = validTimezone(input.timezone);
	const prefs = input.prefs ?? {};
	const syncLanguage = prefs.syncLanguage ?? Boolean(timezone);
	const language = acceptLanguages({ ...prefs, syncLanguage });
	const env = { ...process.env };
	if (timezone) env.TZ = timezone;
	const args = isolatedBrowserArgs({ proxyPort: input.proxyPort, profileDir: input.profileDir, language: language?.split(",")[0] });
	await syncProfilePrefs(input.profileDir, { syncLanguage, ...(language ? { language } : {}) });
	const child = (input.spawnChrome ?? spawn)(input.chromePath, [...args, url.href], { env, stdio: "ignore", windowsHide: true });
	try { await once(child, "spawn"); }
	catch { throw new Error(`无法启动 ${input.label} 隔离浏览器`); }
	child.on("error", () => {});
	return child;
}

export function isolatedBrowserExited(child: ChildProcess) {
	return child.exitCode !== null || child.signalCode !== null;
}

export async function stopIsolatedBrowser(child: ChildProcess | undefined, label: string) {
	if (!child || isolatedBrowserExited(child)) return;
	const wait = async (signal: NodeJS.Signals) => {
		const timeout = AbortSignal.timeout(1500);
		const exit = once(child, "exit", { signal: timeout }).then(() => true, () => isolatedBrowserExited(child));
		child.kill(signal);
		return exit;
	};
	if (!await wait("SIGTERM") && !await wait("SIGKILL")) throw new Error(`${label} 专属浏览器未退出，请先关闭窗口`);
}

export function isIsolatedBrowserSupported(platform: NodeJS.Platform = process.platform, chromePath: string | null = null) {
	return platform !== "win32" && Boolean(chromePath);
}

export interface IsolatedBrowserState {
	mode: "idle" | "running" | "unavailable";
	purpose: "idle" | "login" | "manual";
	message?: string;
	targetUrl?: string;
}

export interface IsolatedBrowserWindow {
	signal: AbortSignal;
	/** 资源就绪后调用，之后 close 才会真正执行清理。 */
	ready: () => void;
	close: () => Promise<void>;
}

export interface IsolatedBrowserGuardOptions {
	/** 已有窗口或正在清理时抛出的错误。 */
	blocked: () => Error;
	isBusy?: () => boolean;
	onRelease?: () => void;
}

/** 保证同一 agent 只有一个隔离浏览器窗口，关闭时统一释放资源。 */
export class IsolatedBrowserWindowGuard {
	#active: (() => Promise<void>) | undefined;
	readonly #options: IsolatedBrowserGuardOptions;
	constructor(options: IsolatedBrowserGuardOptions) { this.#options = options; }
	get busy() { return Boolean(this.#active) || Boolean(this.#options.isBusy?.()); }
	reserve(dispose: () => Promise<void>, external?: AbortSignal): IsolatedBrowserWindow {
		if (this.busy) throw this.#options.blocked();
		external?.throwIfAborted();
		const controller = new AbortController();
		const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
		let ready!: () => void;
		const setup = new Promise<void>(resolve => { ready = resolve; });
		let cleanup: Promise<void> | undefined;
		const close = () => cleanup ??= setup.then(async () => {
			await dispose();
			this.#active = undefined;
			this.#options.onRelease?.();
		}).catch(error => {
			cleanup = undefined;
			throw error;
		});
		const abort = () => { void close().catch(() => {}); };
		const active = () => {
			signal.removeEventListener("abort", abort);
			controller.abort();
			return close();
		};
		this.#active = active;
		signal.addEventListener("abort", abort, { once: true });
		return { signal, ready, close: active };
	}
	close() { return this.#active?.(); }
}

export interface IsolatedBrowserManagerOptions {
	blocked: () => Error;
	onChange?: () => void;
}

/** 每个 agent 一个实例：共享状态、并发保护与 profile 清理。 */
export class IsolatedBrowserManager {
	#state: IsolatedBrowserState = { mode: "idle", purpose: "idle" };
	#clearing: Promise<void> | undefined;
	#guard: IsolatedBrowserWindowGuard;
	readonly #onChange: (() => void) | undefined;
	constructor(options: IsolatedBrowserManagerOptions) {
		this.#onChange = options.onChange;
		this.#guard = new IsolatedBrowserWindowGuard({ blocked: options.blocked, isBusy: () => Boolean(this.#clearing),
			onRelease: () => this.update({ mode: "idle", purpose: "idle" }) });
	}
	get state(): IsolatedBrowserState { return { ...this.#state }; }
	get busy() { return this.#guard.busy; }
	update(state: IsolatedBrowserState) {
		this.#state = { ...state };
		this.#onChange?.();
	}
	reserve(dispose: () => Promise<void>, external?: AbortSignal) { return this.#guard.reserve(dispose, external); }
	close() {
		const closing = this.#guard.close();
		void closing?.catch(() => {});
		return closing;
	}
	/** 关闭窗口后执行清理（例如删除 profile），并发调用复用同一次清理。 */
	clear(work: () => Promise<void>) {
		this.#clearing ??= Promise.resolve().then(async () => {
			await this.close();
			await work();
		}).finally(() => {
			this.#clearing = undefined;
			this.#onChange?.();
		});
		return this.#clearing;
	}
}

/** Antigravity 自己的出网配置（与 Claude 出网配置互不影响）。 */
export interface AntigravityEgressSettings {
	enabled: boolean;
	/** 本地桥接代理地址，例如 `http://127.0.0.1:7891`。 */
	proxy?: string;
	/** 出口地区时区，例如 `Asia/Tokyo`。 */
	timezone?: string;
}

export interface AntigravityProbeResult {
	ok: boolean;
	/** 不可用原因，直接拼进错误信息。 */
	reasons?: readonly string[];
}

export interface AntigravityEgressOptions {
	/** 读取 Antigravity 出网配置；未接入时返回 undefined，运行时即保持直连。 */
	read?: () => AntigravityEgressSettings | undefined;
	/** 出网并发许可，拿到后返回释放函数。 */
	acquire?: (signal?: AbortSignal) => Promise<() => void>;
	/** 出口探针：校验出口可用性与地区；返回 `{ ok: false, reasons }` 视为不可用。 */
	probe?: (egress: { proxy: string; timezone?: string }, signal?: AbortSignal) => Promise<AntigravityProbeResult>;
	signal?: AbortSignal;
}

export interface AntigravityEgress {
	enabled: boolean;
	proxy?: string;
	timezone?: string;
	/** 释放出网许可；关闭或未启用时是空操作。 */
	release: () => void;
	probe?: AntigravityProbeResult;
}

const noopRelease = () => {};

/** 注入式作用域出网准备（供单测与旧调用方）：只认入参与回调，不读数据库。 */
export async function prepareScopedEgress(options: AntigravityEgressOptions = {}): Promise<AntigravityEgress> {
	const settings = options.read?.();
	// 只有明确关闭才直通；已开启却拿不到代理，必须硬拦截，绝不静默回落本机网络。
	if (!settings?.enabled) return { enabled: false, release: noopRelease };
	if (!settings.proxy) throw new Error("Antigravity 专属出网已开启但没有可用代理，已拦截以免走漏本机网络");
	const proxy = validEgressProxy(settings.proxy);
	if (!proxy) throw new Error("Antigravity 出网代理地址无效");
	const timezone = validTimezone(settings.timezone);
	const release = options.acquire ? await options.acquire(options.signal) : noopRelease;
	try {
		options.signal?.throwIfAborted();
		const probe = options.probe ? await options.probe({ proxy, ...(timezone ? { timezone } : {}) }, options.signal) : undefined;
		options.signal?.throwIfAborted();
		if (probe && !probe.ok) throw new Error(`Antigravity 专属出网不可用：${(probe.reasons ?? []).join("。") || "出口核验未通过"}`);
		return { enabled: true, proxy, ...(timezone ? { timezone } : {}), release, ...(probe ? { probe } : {}) };
	} catch (error) {
		release();
		throw error;
	}
}
