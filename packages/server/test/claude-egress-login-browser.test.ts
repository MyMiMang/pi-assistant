import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, access, rm, mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { claudeLoginUrl, isIsolatedLoginBrowserSupported, loginBrowserStatus, launchIsolatedClaudeLoginBrowser, prepareClaudeLoginBrowser } from "../src/claude-egress/login-browser.ts";
import type { SpawnBrowser } from "../src/egress/isolated-browser.ts";
import { parseProxyInput, patchConfig, saveConfig } from "../src/claude-egress/config.ts";
import { resetEgress } from "../src/claude-egress/guard.ts";
import { initModels } from "../src/models.ts";
import { runManagedLogin } from "../src/cli-agents/managed-auth.ts";
import { egressFixture } from "./claude-egress-fixture.ts";

test("隔离登录浏览器可用状态与平台支持一致", () => {
	assert.equal(isIsolatedLoginBrowserSupported("win32", "/fixture/chrome"), false);
	const windows = loginBrowserStatus(undefined, "win32", "/fixture/chrome");
	assert.equal(windows.chromeAvailable, false);
	assert.equal(windows.manualAvailable, true);
	for (const platform of ["darwin", "linux"] as const) {
		assert.equal(isIsolatedLoginBrowserSupported(platform, "/fixture/chrome"), true);
		assert.equal(isIsolatedLoginBrowserSupported(platform, null), false);
	}
});

const official = "https://claude.ai/oauth/authorize";

test("claude.com 与 platform.claude.com 官方授权地址通过白名单", () => {
	for (const url of ["https://claude.com/cai/oauth/authorize?client_id=x", "https://platform.claude.com/oauth/authorize", "https://claude.com", "https://claude.ai"]) {
		assert.ok(claudeLoginUrl(url), url);
	}
	for (const url of ["http://claude.com", "https://evilclaude.com", "https://claude.com.invalid", "https://claude.ai.evil.com"]) {
		assert.equal(claudeLoginUrl(url), null, url);
	}
});

test("回调前不标运行中，失败不缓存并可重试，成功后进入登录状态", { skip: process.platform === "win32", timeout: 30_000 }, async t => {
	const dataDir = await mkdtemp(join(tmpdir(), "claude-login-state-"));
	const controller = new AbortController();
	let attempt: "fail" | "ok" = "fail";
	const spawnChrome: SpawnBrowser = () => {
		if (attempt === "fail") throw new Error("fixture launch failed");
		return spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"]);
	};
	const browser = await prepareClaudeLoginBrowser({ dataDir, env: process.env, proxy: { ...parseProxyInput("http://127.0.0.1:9"), forceIpv4: true },
		signal: controller.signal, chromePath: process.execPath, spawnChrome });
	t.after(async () => { controller.abort(); await browser.close().catch(() => {}); await rm(dataDir, { recursive: true, force: true }); });
	// 尚未收到官方回调：不能对外报「已启动」。
	assert.equal(loginBrowserStatus(dataDir).active, false);
	assert.equal(loginBrowserStatus(dataDir).mode, "idle");
	const opener = browser.env.PIA_CLAUDE_LOGIN_OPENER!;
	assert.equal((await fetch(opener, { method: "POST", body: "https://evilclaude.com" })).status, 400);
	assert.equal(loginBrowserStatus(dataDir).mode, "idle");
	assert.equal((await fetch(opener, { method: "POST", body: "https://claude.com/cai/oauth/authorize?client_id=1" })).status, 502);
	assert.equal(loginBrowserStatus(dataDir).mode, "idle");
	attempt = "ok";
	assert.equal((await fetch(opener, { method: "POST", body: "https://claude.com/cai/oauth/authorize?client_id=1&state=secret_token" })).status, 204);
	const running = loginBrowserStatus(dataDir);
	assert.equal(running.active, true);
	assert.equal(running.mode, "isolated_chrome");
	assert.equal(running.purpose, "login");
	// targetUrl 必须脱敏：不得带 query（state / code_challenge）或本地回调端口。
	assert.equal(running.targetUrl, "https://claude.com/cai/oauth/authorize");
	assert.ok(!(running.targetUrl ?? "").includes("state"));
	assert.ok(!(running.targetUrl ?? "").includes("?"));
	await browser.close();
	assert.equal(loginBrowserStatus(dataDir).active, false);
	assert.equal(loginBrowserStatus(dataDir).mode, "idle");
});

test("仅允许官方 HTTPS 登录域，隔离启动参数与时区正确", async t => {
	for (const url of ["http://claude.ai", "https://claude.ai.invalid", "https://evilclaude.ai", "https://a@claude.ai", "--user-data-dir=x", "https://claude.ai/\nfoo"]) assert.equal(claudeLoginUrl(url), null);
	assert.ok(claudeLoginUrl("https://console.anthropic.com/oauth"));
	const dir = await mkdtemp(join(tmpdir(), "claude-prefs-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "Default"));
	const prefs = join(dir, "Default", "Preferences");
	const state = join(dir, "Local State");
	const cookie = join(dir, "Default", "Cookies");
	await writeFile(prefs, JSON.stringify({ intl: { other: 1 }, profile: { keep: true, default_content_setting_values: { images: 1 } }, webrtc: { keep: true } }));
	await writeFile(state, JSON.stringify({ async_dns: { keep: true }, dns_over_https: { templates: "old" } }));
	await writeFile(cookie, "fixture-cookie");
	for (const timezone of ["America/New_York", undefined]) {
		const child = await launchIsolatedClaudeLoginBrowser({ url: official, chromePath: "/fixture/chrome", proxyPort: 3128,
			profileDir: dir, timezone, spawnChrome: (_command, args, options) => {
				for (const arg of [`--user-data-dir=${dir}`, "--proxy-server=http://127.0.0.1:3128", "--proxy-bypass-list=127.0.0.1;localhost;[::1]",
					"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
					"--disable-quic", "--disable-features=AsyncDns,DnsOverHttps", "--no-first-run", "--no-default-browser-check", "--new-window", official]) assert.ok(args.includes(arg), arg);
				assert.equal(args.includes("--lang=en-US"), !!timezone);
				if (timezone) assert.equal(options.env?.TZ, timezone);
				assert.ok(!args.some(arg => arg.includes("remote-debugging")));
				return spawn(process.execPath, ["-e", ""]);
			} });
		await once(child, "close");
		assert.deepEqual(JSON.parse(await readFile(prefs, "utf8")), {
			intl: { other: 1, ...(timezone ? { accept_languages: "en-US,en" } : {}) },
			profile: { keep: true, default_content_setting_values: { images: 1, geolocation: 2 } },
			webrtc: { keep: true, ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false },
			net: { network_prediction_options: 2 }, dns_prefetching: { enabled: false }, dns_over_https: { mode: "off" },
		});
		assert.deepEqual(JSON.parse(await readFile(state, "utf8")), { async_dns: { keep: true, enabled: false }, dns_over_https: { templates: "old", mode: "off" } });
	}
	assert.equal(await readFile(cookie, "utf8"), "fixture-cookie");
	if (process.platform !== "win32") {
		for (const path of [dir, join(dir, "Default")]) assert.equal((await stat(path)).mode & 0o777, 0o700);
		for (const path of [prefs, state]) assert.equal((await stat(path)).mode & 0o777, 0o600);
	}
});

test("检测到浏览器后恢复手动打开状态，包括 Windows", async () => {
	await assert.rejects(prepareClaudeLoginBrowser({
		dataDir: tmpdir(), env: {}, proxy: { ...parseProxyInput("http://127.0.0.1:9"), forceIpv4: true },
		signal: new AbortController().signal, chromePath: null,
	}), /无法启动 Claude 隔离登录浏览器/);
	assert.equal(loginBrowserStatus(undefined, "win32", null).mode, "unavailable");
	for (const platform of ["win32", "darwin", "linux"] as const) {
		const recovered = loginBrowserStatus(undefined, platform, "/fixture/chrome");
		assert.equal(recovered.mode, "idle");
		assert.equal(recovered.manualAvailable, true);
		assert.equal(recovered.chromeAvailable, platform !== "win32");
		assert.equal(recovered.message, undefined);
	}
});

test("缺少浏览器时拒绝，取消则关闭临时监听并删除拦截器", { skip: process.platform === "win32" }, async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "claude-login-"));
	const controller = new AbortController();
	const input = { dataDir, env: process.env, proxy: { ...parseProxyInput("http://127.0.0.1:9"), forceIpv4: true }, signal: controller.signal };
	await assert.rejects(prepareClaudeLoginBrowser({ ...input, chromePath: null }), /无法启动 Claude 隔离登录浏览器/);
	const browser = await prepareClaudeLoginBrowser({ ...input, chromePath: process.execPath });
	const url = browser.env.PIA_CLAUDE_LOGIN_OPENER!;
	assert.equal(new URL(url).hostname, "127.0.0.1");
	assert.equal((await fetch(url, { method: "POST", body: "https://example.invalid" })).status, 400);
	controller.abort();
	await browser.close();
	await assert.rejects(fetch(url, { method: "POST", body: official }));
	await assert.rejects(access(browser.env.BROWSER!));
});

test("受管 Claude 通过 PATH open 与 BROWSER 打开隔离窗口，退出后释放临时代理", { skip: process.platform === "win32", timeout: 20_000 }, async t => {
	await initModels();
	const fixture = await egressFixture();
	t.after(() => { resetEgress(); fixture.close(); });
	saveConfig(patchConfig({ enabled: true, rawProxy: fixture.rawProxy, syncTimezoneLang: true }));
	resetEgress();
	const dataDir = await mkdtemp(join(tmpdir(), "claude-login-flow-"));
	const chrome = join(dataDir, "chrome-fixture");
	const log = join(dataDir, "args");
	await writeFile(chrome, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`, { mode: 0o700 });
	const claudeCom = "https://claude.com/cai/oauth/authorize?client_id=fixture";
	for (const [opener, url] of [["open", official], ["BROWSER", official], ["BROWSER", claudeCom]] as const) {
		await rm(log, { force: true });
		await runManagedLogin({ id: "claude-code", command: process.execPath, args: ["-e", `const { execFileSync } = require('node:child_process'); execFileSync(${opener === "open" ? '"open"' : 'process.env.BROWSER'}, [${JSON.stringify(url)}]); const fs = require("node:fs"); const deadline = Date.now() + 3000; const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(log)})) clearInterval(poll); else if (Date.now() > deadline) process.exit(1); }, 10);`],
			dataDir, signal: new AbortController().signal, claudeLoginOptions: { chromePath: chrome, endpoints: fixture.endpoints } });
		const args = await readFile(log, "utf8");
		assert.ok(args.includes(url));
		assert.match(args, /isolated-browser-profile/);
		assert.deepEqual(await readdir(join(dataDir, "cli-agents", "claude-code", "login-browser-opener")), []);
		assert.ok(loginBrowserStatus(dataDir).profileExists);
		const port = /--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(args)?.[1];
		assert.ok(port);
		await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
	}
});
