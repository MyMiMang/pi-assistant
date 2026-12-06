import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { bus } from "../bus.ts";
import { findChrome } from "../browser.ts";
import { startLoginProxy } from "./socks-bridge.ts";
import type { ProxySettings } from "./config.ts";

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
	];
	if (input.timezone && /^[A-Za-z0-9_+/-]{1,80}$/.test(input.timezone)) {
		try {
			new Intl.DateTimeFormat("en", { timeZone: input.timezone });
			env.TZ = input.timezone;
			args.push("--lang=en-US");
		} catch { /* 无效时区保持默认。 */ }
	}
	const child = (input.spawnChrome ?? spawn)(input.chromePath, [...args, url.href], { env, stdio: "ignore", windowsHide: true });
	try { await once(child, "spawn"); }
	catch { throw new Error("无法启动 Claude 隔离登录浏览器"); }
	child.on("error", () => {});
	return child;
}

type Mode = "idle" | "isolated_chrome" | "unavailable";
let mode: Mode = "idle";
let message: string | undefined;
let closeActive: (() => Promise<void>) | undefined;
export function isIsolatedLoginBrowserSupported(platform = process.platform, chromePath = findChrome()) {
	return platform !== "win32" && !!chromePath;
}
export function loginBrowserStatus() {
	return { active: mode === "isolated_chrome", mode, chromeAvailable: isIsolatedLoginBrowserSupported(), message };
}
const status = (next: Mode, detail?: string) => {
	mode = next;
	message = detail;
	bus.emit({ type: "claude-egress.changed" });
};
export const closeClaudeLoginBrowser = () => closeActive?.();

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
	if (closeActive) throw new Error("Claude 登录窗口已打开");
	const chromePath = input.chromePath === undefined ? findChrome() : input.chromePath;
	if (!chromePath || !isIsolatedLoginBrowserSupported(process.platform, chromePath)) {
		const reason = "当前环境无法启动 Claude 隔离登录浏览器，请安装受支持的 Chrome 或 Edge";
		status("unavailable", reason);
		throw new Error(reason);
	}
	input.signal.throwIfAborted();
	const lifetime = new AbortController();
	const signal = AbortSignal.any([input.signal, lifetime.signal, AbortSignal.timeout(600_000)]);
	const route = `/${randomBytes(32).toString("hex")}`;
	let launch: ReturnType<typeof launchIsolatedClaudeLoginBrowser> | undefined;
	let bridge: Awaited<ReturnType<typeof startLoginProxy>> | undefined;
	let root: string | undefined;
	let opened = false;
	let cleanup: Promise<void> | undefined;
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
				profileDir: join(root, "profile"), timezone: input.timezone, chromePath, spawnChrome: input.spawnChrome });
			await launch;
			res.writeHead(204).end();
		} catch { res.writeHead(502).end(); }
	});
	server.requestTimeout = 10_000;
	server.headersTimeout = 5000;
	const close = () => cleanup ??= Promise.resolve().then(async () => {
		signal.removeEventListener("abort", abort);
		lifetime.abort();
		server.close();
		server.closeAllConnections();
		bridge?.close();
		const child = await launch?.catch(() => undefined);
		if (child && child.exitCode === null && child.signalCode === null) child.kill();
		if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
		if (closeActive === close) closeActive = undefined;
		if (opened) status("idle");
	});
	const abort = () => { void close(); };
	closeActive = close;
	try {
		const profileRoot = join(input.dataDir, "cli-agents", "claude-code", "login-browser-profile");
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
		signal.addEventListener("abort", abort, { once: true });
		opened = true;
		status("isolated_chrome");
		return { close, signal, env: { ...input.env, BROWSER: join(root, "claude-login-open"),
			PATH: `${root}${delimiter}${input.env.PATH ?? ""}`, PIA_CLAUDE_LOGIN_OPENER: `http://127.0.0.1:${address.port}${route}` } };
	} catch {
		await close();
		throw new Error("无法准备 Claude 隔离登录浏览器");
	}
}
