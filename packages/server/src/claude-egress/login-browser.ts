import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { bus } from "../bus.ts";
import { findChrome } from "../browser.ts";
import { startLoginProxy } from "./socks-bridge.ts";
import { readConfig, type ProxySettings } from "./config.ts";
import { runEgressProbe } from "./guard.ts";
import { isolatedProfile, syncProfilePrefs } from "./profile-prefs.ts";

export function claudeLoginUrl(raw: string) {
	if (raw.length > 8192 || /[\s\x00-\x1f\x7f]/.test(raw)) return null;
	try {
		const url = new URL(raw);
		const allowed = ["claude.ai", "anthropic.com"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
		return allowed && url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
	} catch { return null; }
}

type SpawnChrome = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export async function launchIsolatedClaudeLoginBrowser(input: {
	url: string; proxyPort: number; profileDir: string; timezone?: string; chromePath: string; spawnChrome?: SpawnChrome;
}) {
	const url = claudeLoginUrl(input.url);
	if (!url) throw new Error("Claude 登录地址无效");
	const env = { ...process.env };
	const args = [
		`--user-data-dir=${input.profileDir}`, `--proxy-server=http://127.0.0.1:${input.proxyPort}`,
		"--proxy-bypass-list=127.0.0.1;localhost;[::1]", "--no-first-run", "--no-default-browser-check",
		"--new-window", "--disable-quic",
		"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-features=AsyncDns,DnsOverHttps",
	];
	if (input.timezone && /^[A-Za-z0-9_+/-]{1,80}$/.test(input.timezone)) {
		try {
			new Intl.DateTimeFormat("en", { timeZone: input.timezone });
			env.TZ = input.timezone;
			args.push("--lang=en-US");
		} catch { /* 无效时区保持默认。 */ }
	}
	await syncProfilePrefs(input.profileDir, args.includes("--lang=en-US"));
	const child = (input.spawnChrome ?? spawn)(input.chromePath, [...args, url.href], { env, stdio: "ignore", windowsHide: true });
	try { await once(child, "spawn"); }
	catch { throw new Error("无法启动 Claude 隔离登录浏览器"); }
	child.on("error", () => {});
	return child;
}

type Mode = "idle" | "isolated_chrome" | "unavailable";
type Purpose = "idle" | "login" | "manual";
let mode: Mode = "idle";
let purpose: Purpose = "idle";
let message: string | undefined;
let targetUrl: string | undefined;
let closeActive: (() => Promise<void>) | undefined;
let clearing: Promise<void> | undefined;
export function isIsolatedLoginBrowserSupported(platform = process.platform, chromePath = findChrome()) {
	return platform !== "win32" && !!chromePath;
}
export function isManualIsolatedBrowserSupported(chromePath = findChrome()) { return !!chromePath; }
export function loginBrowserStatus(dataDir?: string, platform = process.platform, chromePath = findChrome()) {
	const manualAvailable = isManualIsolatedBrowserSupported(chromePath);
	const recovered = mode === "unavailable" && manualAvailable;
	return { active: mode === "isolated_chrome", mode: recovered ? "idle" as const : mode, purpose,
		chromeAvailable: isIsolatedLoginBrowserSupported(platform, chromePath), manualAvailable,
		profileExists: !!dataDir && existsSync(isolatedProfile(dataDir)), targetUrl, message: recovered ? undefined : message,
		protections: { remoteDns: true, disableLocalDns: true, disableWebRtcNonProxiedUdp: true, disableQuic: true, blockGeolocation: true } as const };
}
function status(next: Mode, nextPurpose: Purpose = "idle", detail?: string, url?: string) {
	mode = next;
	purpose = nextPurpose;
	message = detail;
	targetUrl = url;
	bus.emit({ type: "claude-egress.changed" });
}
export function closeClaudeLoginBrowser() {
	const closing = closeActive?.();
	void closing?.catch(() => {});
	return closing;
}

export class ClaudeBrowserError extends Error {
	status: 400 | 409 | 503;
	constructor(message: string, status: 400 | 409 | 503) {
		super(message);
		this.status = status;
	}
}

function reserveWindow(dispose: () => Promise<void>, external?: AbortSignal) {
	if (closeActive || clearing) throw new ClaudeBrowserError("Claude 专属浏览器已打开或正在清理，请关闭后重试", 409);
	external?.throwIfAborted();
	const controller = new AbortController();
	const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
	let ready!: () => void;
	const setup = new Promise<void>(resolve => { ready = resolve; });
	let cleanup: Promise<void> | undefined;
	const close = () => cleanup ??= setup.then(async () => {
		await dispose();
		closeActive = undefined;
		status("idle");
	}).catch(error => {
		cleanup = undefined;
		throw error;
	});
	const abort = () => { void close().catch(() => {}); };
	closeActive = () => {
		signal.removeEventListener("abort", abort);
		controller.abort();
		return close();
	};
	signal.addEventListener("abort", abort, { once: true });
	return { signal, ready, close: closeActive };
}

function childExited(child: ChildProcess) { return child.exitCode !== null || child.signalCode !== null; }
async function stopChrome(child?: ChildProcess) {
	if (!child || childExited(child)) return;
	const wait = async (signal: NodeJS.Signals) => {
		const timeout = AbortSignal.timeout(1500);
		const exit = once(child, "exit", { signal: timeout }).then(() => true, () => childExited(child));
		child.kill(signal);
		return exit;
	};
	if (!await wait("SIGTERM") && !await wait("SIGKILL")) throw new Error("Claude 专属浏览器未退出，请先关闭窗口");
}

const managedTargets = {
	claude: "https://claude.ai",
	billing: "https://claude.ai/settings/billing",
	console: "https://console.anthropic.com/settings/billing",
} as const;
export type ClaudeManagedBrowserTarget = keyof typeof managedTargets;

export async function openClaudeManagedBrowser(input: {
	dataDir: string; target?: unknown; endpoints?: Parameters<typeof runEgressProbe>[1];
	signal?: AbortSignal; chromePath?: string | null; spawnChrome?: SpawnChrome;
}) {
	const target = input.target === undefined ? "claude" : input.target;
	if (typeof target !== "string" || !Object.hasOwn(managedTargets, target)) throw new ClaudeBrowserError("Claude 浏览器目标无效", 400);
	const config = readConfig();
	if (!config.enabled || !config.host || !config.port) throw new ClaudeBrowserError("请先启用并配置 Claude 专属代理", 400);
	if (closeActive || clearing) throw new ClaudeBrowserError("Claude 专属浏览器已打开或正在清理，请关闭后重试", 409);
	const chromePath = input.chromePath === undefined ? findChrome() : input.chromePath;
	if (!chromePath) {
		const detail = "未找到 Chrome 或 Edge，无法打开 Claude 专属浏览器";
		status("unavailable", "idle", detail);
		throw new ClaudeBrowserError(detail, 503);
	}
	let bridge: Awaited<ReturnType<typeof startLoginProxy>> | undefined;
	let child: ChildProcess | undefined;
	const window = reserveWindow(async () => { bridge?.close(); await stopChrome(child); }, input.signal);
	try {
		const probe = await runEgressProbe(undefined, input.endpoints);
		window.signal.throwIfAborted();
		if (!probe.ok) throw new ClaudeBrowserError(probe.blockReasons.join("。"), 400);
		bridge = await startLoginProxy(config);
		window.signal.throwIfAborted();
		const url = managedTargets[target as ClaudeManagedBrowserTarget];
		child = await launchIsolatedClaudeLoginBrowser({ url, chromePath, proxyPort: Number(new URL(bridge.url).port),
			profileDir: isolatedProfile(input.dataDir), timezone: config.syncTimezoneLang ? probe.timezone ?? undefined : undefined, spawnChrome: input.spawnChrome });
		const onExit = () => { void window.close().catch(() => {}); };
		child.once("exit", onExit);
		child.once("close", onExit);
		if (childExited(child)) throw new ClaudeBrowserError("Claude 专属浏览器已退出", 503);
		window.signal.throwIfAborted();
		status("isolated_chrome", "manual", undefined, url);
		return { probe };
	} catch (error) {
		window.ready();
		await window.close();
		if (error instanceof ClaudeBrowserError) throw error;
		throw new ClaudeBrowserError("无法打开 Claude 专属浏览器，请检查代理和浏览器状态", 400);
	} finally { window.ready(); }
}

export function clearClaudeIsolatedBrowserProfile(dataDir: string) {
	return clearing ??= Promise.resolve().then(async () => {
		await closeClaudeLoginBrowser();
		await rm(isolatedProfile(dataDir), { recursive: true, force: true, maxRetries: 3 });
		bus.emit({ type: "claude-egress.changed" });
	}).finally(() => { clearing = undefined; });
}

// The short-lived opener forwards only the URL to the parent. It never receives proxy credentials.
const opener = `const endpoint = process.env.PIA_CLAUDE_LOGIN_OPENER;
const url = process.argv.slice(2).find(value => /^https?:/i.test(value));
if (!endpoint || !url) process.exit(1);
fetch(endpoint, { method: 'POST', body: url, signal: AbortSignal.timeout(10000) })
 .then(response => { if (!response.ok) process.exitCode = 1; }, () => { process.exitCode = 1; });
`;
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export async function prepareClaudeLoginBrowser(input: {
	dataDir: string; env: NodeJS.ProcessEnv; proxy: ProxySettings; timezone?: string; signal: AbortSignal;
	chromePath?: string | null; spawnChrome?: SpawnChrome;
}) {
	if (closeActive || clearing) throw new Error("Claude 登录窗口已打开");
	const chromePath = input.chromePath === undefined ? findChrome() : input.chromePath;
	if (!chromePath) {
		const reason = "当前环境无法启动 Claude 隔离登录浏览器，请安装受支持的 Chrome 或 Edge";
		status("unavailable", "idle", reason);
		throw new Error(reason);
	}
	if (!isIsolatedLoginBrowserSupported(process.platform, chromePath)) {
		throw new Error("当前平台不支持 Claude 自动隔离登录，可手动打开专属浏览器");
	}
	input.signal.throwIfAborted();
	const route = `/${randomBytes(32).toString("hex")}`;
	let launch: ReturnType<typeof launchIsolatedClaudeLoginBrowser> | undefined;
	let bridge: Awaited<ReturnType<typeof startLoginProxy>> | undefined;
	let root: string | undefined;
	const server = createServer(async (req, res) => {
		if (signal.aborted || req.socket.remoteAddress !== "127.0.0.1" || req.method !== "POST" || req.url !== route) {
			res.writeHead(403).end();
			return;
		}
		try {
			let raw = "";
			for await (const chunk of req) {
				raw += chunk.toString();
				if (raw.length > 8192) { req.destroy(); return; }
			}
			signal.throwIfAborted();
			if (!claudeLoginUrl(raw) || !bridge || !root) { res.writeHead(400).end(); return; }
			launch ??= launchIsolatedClaudeLoginBrowser({ url: raw, proxyPort: Number(new URL(bridge.url).port),
				profileDir: isolatedProfile(input.dataDir), timezone: input.timezone, chromePath, spawnChrome: input.spawnChrome });
			await launch;
			res.writeHead(204).end();
		} catch { res.writeHead(502).end(); }
	});
	server.requestTimeout = 10_000;
	server.headersTimeout = 5000;
	const window = reserveWindow(async () => {
		server.close();
		server.closeAllConnections();
		bridge?.close();
		try { await stopChrome(await launch?.catch(() => undefined)); }
		finally { if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
	}, AbortSignal.any([input.signal, AbortSignal.timeout(600_000)]));
	const { signal, close } = window;
	try {
		const profileRoot = join(input.dataDir, "cli-agents", "claude-code", "login-browser-opener");
		await mkdir(profileRoot, { recursive: true, mode: 0o700 });
		root = await mkdtemp(join(profileRoot, "run-"));
		bridge = await startLoginProxy(input.proxy);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		server.unref();
		const address = server.address();
		if (!address || typeof address === "string") throw new Error();
		const js = join(root, "open.cjs");
		await writeFile(js, opener, { mode: 0o600 });
		const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(js)} "$@"\n`;
		for (const name of ["open", "xdg-open", "claude-login-open"]) await writeFile(join(root, name), script, { mode: 0o700 });
		signal.throwIfAborted();
		status("isolated_chrome", "login");
		return { close, signal, env: { ...input.env, BROWSER: join(root, "claude-login-open"),
			PATH: `${root}${delimiter}${input.env.PATH ?? ""}`, PIA_CLAUDE_LOGIN_OPENER: `http://127.0.0.1:${address.port}${route}` } };
	} catch {
		window.ready();
		await close();
		throw new Error("无法准备 Claude 隔离登录浏览器");
	} finally { window.ready(); }
}
