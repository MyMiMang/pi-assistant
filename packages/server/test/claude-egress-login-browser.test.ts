import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { claudeLoginUrl, isIsolatedLoginBrowserSupported, launchIsolatedClaudeLoginBrowser, prepareClaudeLoginBrowser } from "../src/claude-egress/login-browser.ts";
import { parseProxyInput, patchConfig, saveConfig } from "../src/claude-egress/config.ts";
import { resetEgress } from "../src/claude-egress/guard.ts";
import { initModels } from "../src/models.ts";
import { runManagedLogin } from "../src/cli-agents/managed-auth.ts";
import { egressFixture } from "./claude-egress-fixture.ts";

test("隔离登录浏览器可用状态与平台支持一致", () => {
	assert.equal(isIsolatedLoginBrowserSupported("win32", "/fixture/chrome"), false);
	for (const platform of ["darwin", "linux"] as const) {
		assert.equal(isIsolatedLoginBrowserSupported(platform, "/fixture/chrome"), true);
		assert.equal(isIsolatedLoginBrowserSupported(platform, null), false);
	}
});

const official = "https://claude.ai/oauth/authorize";

test("仅允许官方 HTTPS 登录域，隔离启动参数与时区正确", async () => {
	for (const url of ["http://claude.ai", "https://claude.ai.invalid", "https://evilclaude.ai", "https://a@claude.ai", "--user-data-dir=x", "https://claude.ai/\nfoo"]) assert.equal(claudeLoginUrl(url), null);
	assert.ok(claudeLoginUrl("https://console.anthropic.com/oauth"));
	const child = await launchIsolatedClaudeLoginBrowser({ url: official, chromePath: "/fixture/chrome", proxyPort: 3128,
		profileDir: "/fixture/profile", timezone: "America/New_York", spawnChrome: (_command, args, options) => {
			for (const arg of ["--user-data-dir=/fixture/profile", "--proxy-server=http://127.0.0.1:3128", "--proxy-bypass-list=127.0.0.1;localhost;[::1]", "--lang=en-US", official]) assert.ok(args?.includes(arg), arg);
			assert.equal(options?.env?.TZ, "America/New_York");
			assert.ok(!args?.some(arg => arg.includes("remote-debugging")));
			return spawn(process.execPath, ["-e", ""]);
		} });
	await once(child, "close");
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
	for (const opener of ["open", "BROWSER"]) {
		await rm(log, { force: true });
		await runManagedLogin({ id: "claude-code", command: process.execPath, args: ["-e", `const { execFileSync } = require('node:child_process'); execFileSync(${opener === "open" ? '"open"' : 'process.env.BROWSER'}, [${JSON.stringify(official)}]); const fs = require("node:fs"); const deadline = Date.now() + 3000; const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(log)})) clearInterval(poll); else if (Date.now() > deadline) process.exit(1); }, 10);`],
			dataDir, signal: new AbortController().signal, claudeLoginOptions: { chromePath: chrome, endpoints: fixture.endpoints } });
		const args = await readFile(log, "utf8");
		assert.ok(args.includes(official));
		assert.match(args, /login-browser-profile/);
		const port = /--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(args)?.[1];
		assert.ok(port);
		await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
	}
});
