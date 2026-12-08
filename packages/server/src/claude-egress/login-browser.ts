import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { bus } from "../bus.ts";
import { findChrome } from "../browser.ts";
import {
	allowedBrowserUrl, isIsolatedBrowserSupported, IsolatedBrowserManager, launchIsolatedBrowser,
	stopIsolatedBrowser, type SpawnBrowser,
} from "../egress/isolated-browser.ts";
import { startLoginProxy } from "./socks-bridge.ts";
import { readConfig, type ProxySettings } from "./config.ts";
import { runEgressProbe } from "./guard.ts";
import { isolatedProfile } from "./profile-prefs.ts";

const CLAUDE_HOSTS = ["claude.ai", "claude.com", "anthropic.com"] as const;

export function claudeLoginUrl(raw: string) {
	return allowedBrowserUrl(raw, CLAUDE_HOSTS);
}

type SpawnChrome = SpawnBrowser;

export async function launchIsolatedClaudeLoginBrowser(input: {
	url: string; proxyPort: number; profileDir: string; timezone?: string; chromePath: string; spawnChrome?: SpawnChrome;
}) {
	try {
		return await launchIsolatedBrowser({ url: input.url, hosts: CLAUDE_HOSTS, label: "Claude", proxyPort: input.proxyPort,
			profileDir: input.profileDir, timezone: input.timezone, chromePath: input.chromePath, spawnChrome: input.spawnChrome });
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		if (message.startsWith("无法启动")) throw new Error("无法启动 Claude 隔离登录浏览器");
		throw error;
	}
}

export const isIsolatedLoginBrowserSupported = isIsolatedBrowserSupported;
export function isManualIsolatedBrowserSupported(chromePath = findChrome()) { return !!chromePath; }

const manager = new IsolatedBrowserManager({
	blocked: () => new ClaudeBrowserError("Claude 专属浏览器已打开或正在清理，请关闭后重试", 409),
	onChange: () => bus.emit({ type: "claude-egress.changed" }),
});

export function loginBrowserStatus(dataDir?: string, platform = process.platform, chromePath = findChrome()) {
	const manualAvailable = isManualIsolatedBrowserSupported(chromePath);
	const { mode, purpose, message, targetUrl } = manager.state;
	const recovered = mode === "unavailable" && manualAvailable;
	return { active: mode === "running", mode: recovered ? "idle" as const : mode === "running" ? "isolated_chrome" as const : mode, purpose,
		chromeAvailable: isIsolatedLoginBrowserSupported(platform, chromePath), manualAvailable,
		profileExists: !!dataDir && existsSync(isolatedProfile(dataDir)), targetUrl, message: recovered ? undefined : message,
		protections: { remoteDns: true, disableLocalDns: true, disableWebRtcNonProxiedUdp: true, disableQuic: true, blockGeolocation: true } as const };
}

export function closeClaudeLoginBrowser() { return manager.close(); }

export class ClaudeBrowserError extends Error {
	status: 400 | 409 | 503;
	constructor(message: string, status: 400 | 409 | 503) {
		super(message);
		this.status = status;
	}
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
	if (manager.busy) throw new ClaudeBrowserError("Claude 专属浏览器已打开或正在清理，请关闭后重试", 409);
	const chromePath = input.chromePath === undefined ? findChrome() : input.chromePath;
	if (!chromePath) {
		const detail = "未找到 Chrome 或 Edge，无法打开 Claude 专属浏览器";
		manager.update({ mode: "unavailable", purpose: "idle", message: detail });
		throw new ClaudeBrowserError(detail, 503);
	}
	let bridge: Awaited<ReturnType<typeof startLoginProxy>> | undefined;
	let child: Awaited<ReturnType<typeof launchIsolatedBrowser>> | undefined;
	const window = manager.reserve(async () => { bridge?.close(); await stopIsolatedBrowser(child, "Claude"); }, input.signal);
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
		if (child.exitCode !== null || child.signalCode !== null) throw new ClaudeBrowserError("Claude 专属浏览器已退出", 503);
		window.signal.throwIfAborted();
		manager.update({ mode: "running", purpose: "manual", targetUrl: url });
		return { probe };
	} catch (error) {
		window.ready();
		await window.close();
		if (error instanceof ClaudeBrowserError) throw error;
		throw new ClaudeBrowserError("无法打开 Claude 专属浏览器，请检查代理和浏览器状态", 400);
	} finally { window.ready(); }
}

export function clearClaudeIsolatedBrowserProfile(dataDir: string) {
	return manager.clear(() => rm(isolatedProfile(dataDir), { recursive: true, force: true, maxRetries: 3 }));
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
	if (manager.busy) throw new Error("Claude 登录窗口已打开");
	const chromePath = input.chromePath === undefined ? findChrome() : input.chromePath;
	if (!chromePath) {
		const reason = "当前环境无法启动 Claude 隔离登录浏览器，请安装受支持的 Chrome 或 Edge";
		manager.update({ mode: "unavailable", purpose: "idle", message: reason });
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
			const parsed = claudeLoginUrl(raw);
			if (!parsed || !bridge || !root) { res.writeHead(400).end(); return; }
			const pending = launch ??= launchIsolatedClaudeLoginBrowser({ url: parsed.href, proxyPort: Number(new URL(bridge.url).port),
				profileDir: isolatedProfile(input.dataDir), timezone: input.timezone, chromePath, spawnChrome: input.spawnChrome });
			try { await pending; }
			catch (error) { if (launch === pending) launch = undefined; throw error; }
			// 真正拉起隔离浏览器之后才对外报「运行中」，否则前端会误报已弹窗。
			signal.throwIfAborted();
			// 只保留脱敏后的路径：OAuth 的 state / code_challenge / 本地回调端口绝不外泄。
			manager.update({ mode: "running", purpose: "login", targetUrl: `${parsed.origin}${parsed.pathname}` });
			res.writeHead(204).end();
		} catch { if (!res.writableEnded) res.writeHead(502).end(); }
	});
	server.requestTimeout = 10_000;
	server.headersTimeout = 5000;
	const window = manager.reserve(async () => {
		server.close();
		server.closeAllConnections();
		bridge?.close();
		try { await stopIsolatedBrowser(await launch?.catch(() => undefined), "Claude"); }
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
		return { close, signal, env: { ...input.env, BROWSER: join(root, "claude-login-open"),
			PATH: `${root}${delimiter}${input.env.PATH ?? ""}`, PIA_CLAUDE_LOGIN_OPENER: `http://127.0.0.1:${address.port}${route}` } };
	} catch {
		window.ready();
		await close();
		throw new Error("无法准备 Claude 隔离登录浏览器");
	} finally { window.ready(); }
}
