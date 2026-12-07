import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acceptLanguages, DEFAULT_ACCEPT_LANGUAGES, isolatedBrowserProfile, syncProfilePrefs,
} from "../src/egress/profile-prefs.ts";
import {
	allowedBrowserUrl, isIsolatedBrowserSupported, isolatedBrowserArgs, isolatedBrowserExited, isolatedEgressEnv,
	IsolatedBrowserManager, IsolatedBrowserWindowGuard, launchIsolatedBrowser, prepareScopedEgress, stopIsolatedBrowser,
	validEgressProxy, validTimezone,
} from "../src/egress/isolated-browser.ts";

const privateDir = async (t: { after: (fn: () => Promise<void>) => void }) => {
	const dir = await mkdtemp(join(tmpdir(), "egress-browser-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

const fakeBrowser = (event: "spawn" | "error") => {
	const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: () => {} }) as unknown as ChildProcess;
	queueMicrotask(() => child.emit(event, event === "error" ? new Error("spawn ENOENT") : undefined));
	return child;
};

test("accept-language 计算与校验", () => {
	assert.equal(acceptLanguages(), undefined);
	assert.equal(acceptLanguages({ syncLanguage: false, language: "ja-JP" }), undefined);
	assert.equal(acceptLanguages({ syncLanguage: true }), DEFAULT_ACCEPT_LANGUAGES);
	assert.equal(acceptLanguages({ language: " ja-JP , en " }), "ja-JP,en");
	assert.equal(acceptLanguages({ language: "zh-Hans" }), "zh-Hans");
	for (const raw of ["ja_JP", "漢字", "en;q=0.9", "a", "ja-JP,"]) {
		assert.equal(acceptLanguages({ syncLanguage: true, language: raw }), DEFAULT_ACCEPT_LANGUAGES, raw);
	}
});

test("隔离 profile 写入隐私与语言偏好，保留既有配置且权限收紧", async t => {
	const dir = await privateDir(t);
	await mkdir(join(dir, "Default"));
	await writeFile(join(dir, "Default", "Preferences"), JSON.stringify({
		intl: { other: 1, accept_languages: "zh-CN" }, profile: { keep: true, default_content_setting_values: { images: 1 } },
		webrtc: { keep: true }, net: { keep: true },
	}));
	await writeFile(join(dir, "Local State"), "{ not json");
	await syncProfilePrefs(dir, { syncLanguage: true, language: "ja-JP,en" });
	const prefs = JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8"));
	assert.equal(prefs.intl.other, 1);
	assert.equal(prefs.intl.accept_languages, "ja-JP,en");
	assert.equal(prefs.profile.keep, true);
	assert.equal(prefs.profile.default_content_setting_values.images, 1);
	assert.equal(prefs.profile.default_content_setting_values.geolocation, 2);
	assert.equal(prefs.webrtc.keep, true);
	assert.equal(prefs.webrtc.ip_handling_policy, "disable_non_proxied_udp");
	assert.equal(prefs.webrtc.nonproxied_udp_enabled, false);
	assert.equal(prefs.net.keep, true);
	assert.equal(prefs.net.network_prediction_options, 2);
	assert.equal(prefs.dns_prefetching.enabled, false);
	assert.equal(prefs.dns_over_https.mode, "off");
	const state = JSON.parse(await readFile(join(dir, "Local State"), "utf8"));
	assert.equal(state.dns_over_https.mode, "off");
	assert.equal(state.async_dns.enabled, false);
	assert.equal((await stat(join(dir, "Default", "Preferences"))).mode & 0o777, 0o600);
	assert.equal((await stat(dir)).mode & 0o777, 0o700);
	assert.deepEqual((await readdir(join(dir, "Default"))).filter(name => name.endsWith(".tmp")), []);
	await chmod(join(dir, "Default", "Preferences"), 0o644);
	await syncProfilePrefs(dir, { syncLanguage: false });
	const cleared = JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8"));
	assert.equal(cleared.intl.accept_languages, undefined);
	assert.equal(cleared.intl.other, 1);
	assert.equal((await stat(join(dir, "Default", "Preferences"))).mode & 0o777, 0o600);
	await writeFile(join(dir, "Default", "Preferences"), "[]");
	await syncProfilePrefs(dir, { language: "en-US" });
	assert.equal(JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8")).intl.accept_languages, "en-US");
});

test("隔离 profile 目录按 agent 分开，拒绝路径穿越", () => {
	assert.equal(isolatedBrowserProfile("/data", "claude-code"), join("/data", "cli-agents", "claude-code", "isolated-browser-profile"));
	assert.equal(isolatedBrowserProfile("/data", "antigravity", "custom"), join("/data", "cli-agents", "antigravity", "custom"));
	for (const agent of ["../claude-code", "Claude", "a/b", "", "-x", "x".repeat(65)]) {
		assert.throws(() => isolatedBrowserProfile("/data", agent), /隔离 profile 目录名无效/, agent);
	}
	assert.throws(() => isolatedBrowserProfile("/data", "agy", "../.."), /隔离 profile 目录名无效/);
});

test("出网代理只允许本地桥接地址", () => {
	for (const raw of ["http://127.0.0.1:7891", "https://127.0.0.1:7891", "socks5://127.0.0.2:1080", "http://localhost:7891/", "socks5://[::1]:1080"]) {
		assert.ok(validEgressProxy(raw), raw);
	}
	assert.equal(validEgressProxy("http://localhost:7891/"), "http://localhost:7891");
	assert.equal(validEgressProxy("socks5://[::1]:1080"), "socks5://[::1]:1080");
	for (const raw of ["", "http://127.0.0.1", "http://1.2.3.4:7891", "http://u:p@127.0.0.1:7891", "http://127.0.0.1:7891/path",
		"http://127.0.0.1:7891?a=1", "ftp://127.0.0.1:21", "http://127.0.0.1:7891\n", `http://127.0.0.1:7891${" ".repeat(600)}`]) {
		assert.equal(validEgressProxy(raw), undefined, raw.slice(0, 40));
	}
	assert.equal(validEgressProxy(undefined), undefined);
});

test("统一出网环境只留本地桥接变量", () => {
	const env = isolatedEgressEnv({ HtTp_PrOxY: "dirty", ALL_PROXY: "dirty", NO_PROXY: "*", TZ: "UTC", KEEP: "1" }, { proxy: "http://127.0.0.1:7891", timezone: "Asia/Tokyo" });
	assert.equal(env.HtTp_PrOxY, undefined);
	assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7891");
	assert.equal(env.http_proxy, "http://127.0.0.1:7891");
	assert.equal(env.ALL_PROXY, "http://127.0.0.1:7891");
	assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
	assert.equal(env.TZ, "Asia/Tokyo");
	assert.equal(env.KEEP, "1");
	assert.equal(isolatedEgressEnv({ TZ: "UTC" }, { proxy: "socks5://127.0.0.1:1080" }).TZ, "UTC");
});

test("隔离浏览器只放行官方域名，启动参数与时区固定", () => {
	assert.ok(allowedBrowserUrl("https://antigravity.google/start", ["antigravity.google"]));
	for (const raw of ["http://antigravity.google", "https://antigravity.google:8443", "https://antigravity.google.invalid",
		"https://a@antigravity.google", "https://evilantigravity.google", "--user-data-dir=x", "https://antigravity.google/\nx"]) {
		assert.equal(allowedBrowserUrl(raw, ["antigravity.google"]), null, raw);
	}
	assert.equal(validTimezone("Asia/Tokyo"), "Asia/Tokyo");
	assert.equal(validTimezone("Not/AZone"), undefined);
	assert.equal(validTimezone("../etc/passwd"), undefined);
	const args = isolatedBrowserArgs({ proxyPort: 7891, profileDir: "/p", language: "ja-JP" });
	for (const arg of ["--user-data-dir=/p", "--proxy-server=http://127.0.0.1:7891", "--proxy-bypass-list=127.0.0.1;localhost;[::1]",
		"--disable-quic", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-features=AsyncDns,DnsOverHttps", "--lang=ja-JP"]) {
		assert.ok(args.includes(arg), arg);
	}
	assert.ok(!isolatedBrowserArgs({ proxyPort: 1, profileDir: "/p" }).some(arg => arg.startsWith("--lang=")));
});

test("隔离浏览器启动：校验地址、注入环境与启动失败", async t => {
	const dir = await privateDir(t);
	await assert.rejects(launchIsolatedBrowser({ url: "https://evil.test/", hosts: ["antigravity.google"], label: "Antigravity",
		proxyPort: 7891, profileDir: dir, chromePath: "/fixture/chrome", spawnChrome: () => fakeBrowser("spawn") }), /Antigravity 浏览器地址无效/);
	let spawned: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
	const child = await launchIsolatedBrowser({ url: "https://antigravity.google/login", hosts: ["antigravity.google"], label: "Antigravity",
		proxyPort: 7891, profileDir: dir, chromePath: "/fixture/chrome", timezone: "Asia/Tokyo",
		spawnChrome: (_command, args, options) => {
			spawned = { args, env: options.env as NodeJS.ProcessEnv };
			return fakeBrowser("spawn");
		} });
	assert.ok(child);
	assert.equal(spawned?.args.at(-1), "https://antigravity.google/login");
	assert.equal(spawned?.env.TZ, "Asia/Tokyo");
	assert.ok(spawned?.args.includes("--lang=en-US"));
	const prefs = JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8"));
	assert.equal(prefs.intl.accept_languages, DEFAULT_ACCEPT_LANGUAGES);
	await assert.rejects(launchIsolatedBrowser({ url: "https://antigravity.google/", hosts: ["antigravity.google"], label: "Antigravity",
		proxyPort: 7891, profileDir: dir, chromePath: "/fixture/chrome", spawnChrome: () => fakeBrowser("error") }), /无法启动 Antigravity 隔离浏览器/);
	assert.equal(isIsolatedBrowserSupported("darwin", "/fixture/chrome"), true);
	assert.equal(isIsolatedBrowserSupported("win32", "/fixture/chrome"), false);
});

const waitingChild = (ignoreTerm: boolean) => spawn(process.execPath, ["-e", `${ignoreTerm ? "process.on('SIGTERM',()=>{});console.log('ready');" : "process.on('SIGTERM',()=>process.exit(0));"}setInterval(()=>{},1000)`], { stdio: ignoreTerm ? ["ignore", "pipe", "ignore"] : "ignore" });

const spawned = (child: ChildProcess) => new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });

const ready = (child: ChildProcess) => new Promise<void>((resolve, reject) => {
	if (!child.stdout) return resolve();
	child.stdout.once("data", () => resolve());
	child.once("error", reject);
});

test("隔离浏览器退出状态与强制关闭", { timeout: 20000 }, async () => {
	const child = waitingChild(false);
	await spawned(child);
	assert.equal(isolatedBrowserExited(child), false);
	await stopIsolatedBrowser(child, "Antigravity");
	assert.equal(isolatedBrowserExited(child), true);
	await stopIsolatedBrowser(child, "Antigravity");
	const stubborn = waitingChild(true);
	await spawned(stubborn);
	await ready(stubborn);
	const started = Date.now();
	await stopIsolatedBrowser(stubborn, "Antigravity");
	assert.equal(isolatedBrowserExited(stubborn), true);
	assert.equal(stubborn.signalCode, "SIGKILL");
	assert.equal(Date.now() - started >= 1000, true);
	await stopIsolatedBrowser(undefined, "Antigravity");
});

test("窗口守卫与 manager 的单窗口、清理与状态", async t => {
	const dir = await privateDir(t);
	const profile = join(dir, "profile");
	await mkdir(profile);
	let changes = 0;
	const manager = new IsolatedBrowserManager({ blocked: () => new Error("窗口已打开"), onChange: () => { changes += 1; } });
	assert.equal(manager.busy, false);
	const window = manager.reserve(async () => {});
	assert.equal(manager.busy, true);
	assert.throws(() => manager.reserve(async () => {}), /窗口已打开/);
	window.ready();
	manager.update({ mode: "running", purpose: "login", targetUrl: "https://antigravity.google/" });
	assert.deepEqual(manager.state, { mode: "running", purpose: "login", targetUrl: "https://antigravity.google/" });
	await manager.clear(() => rm(profile, { recursive: true, force: true }));
	assert.equal(manager.busy, false);
	assert.deepEqual(manager.state, { mode: "idle", purpose: "idle" });
	assert.equal(changes >= 2, true);
	await assert.rejects(stat(profile));
	const guard = new IsolatedBrowserWindowGuard({ blocked: () => new Error("忙碌"), isBusy: () => false });
	const external = new AbortController();
	let disposed = 0;
	const injected = guard.reserve(async () => { disposed += 1; }, external.signal);
	injected.ready();
	external.abort();
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(disposed, 1);
	assert.equal(guard.busy, false);
	await assert.rejects(async () => guard.reserve(async () => {}, AbortSignal.abort()), /aborted/);
	await guard.close();
});

test("Antigravity 专属出网：默认关闭、校验、探针与释放", async () => {
	const disabled = await prepareScopedEgress();
	assert.equal(disabled.enabled, false);
	assert.equal(typeof disabled.release, "function");
	const released: string[] = [];
	const options = {
		read: () => ({ enabled: true, proxy: "http://127.0.0.1:7891/", timezone: "Asia/Tokyo" }),
		acquire: async () => () => { released.push("permit"); },
		probe: async () => ({ ok: true, reasons: [] }),
	};
	const egress = await prepareScopedEgress(options);
	assert.equal(egress.enabled, true);
	assert.equal(egress.proxy, "http://127.0.0.1:7891");
	assert.equal(egress.timezone, "Asia/Tokyo");
	assert.deepEqual(egress.probe, { ok: true, reasons: [] });
	egress.release();
	assert.deepEqual(released, ["permit"]);
	assert.equal((await prepareScopedEgress({ ...options, read: () => undefined })).enabled, false);
	await assert.rejects(prepareScopedEgress({ ...options, read: () => ({ enabled: true, proxy: "http://1.2.3.4:7891" }) }), /Antigravity 出网代理地址无效/);
	await assert.rejects(prepareScopedEgress({ ...options, probe: async () => ({ ok: false, reasons: ["出口地区不符"] }) }), /Antigravity 专属出网不可用：出口地区不符/);
	await assert.rejects(prepareScopedEgress({ ...options, read: () => ({ enabled: true, proxy: "http://127.0.0.1:7891" }),
		acquire: async () => () => { released.push("rolled-back"); }, probe: async () => ({ ok: false }) }), /出口核验未通过/);
	assert.deepEqual(released, ["permit", "permit", "rolled-back"]);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(prepareScopedEgress({ ...options, signal: controller.signal }), /aborted/);
	assert.deepEqual(released, ["permit", "permit", "rolled-back", "permit"]);
});
