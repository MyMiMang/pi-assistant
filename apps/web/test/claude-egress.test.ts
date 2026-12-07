/**
 * Claude Code 专属固定代理与防泄露体检前端单测：
 * - parseProxyQuickFill 多格式拆填与校验
 * - maskIpAddress IPv4 / IPv6 打码脱敏
 * - API 路径前缀兼容 /peer/:id、写操作请求头、不泄露与不误清密码
 * - ClaudeEgressProbeCard 通过/漂移/受限地区/隐藏 IP/历史记录渲染
 * - CliAgentCard 接入与 store 监听 claude-egress.changed
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const memStorage = new Map<string, string>();
const stubStorage = {
	getItem: (k: string) => memStorage.get(k) ?? null,
	setItem: (k: string, v: string) => void memStorage.set(k, String(v)),
	removeItem: (k: string) => void memStorage.delete(k),
	clear: () => memStorage.clear(),
};

Object.assign(globalThis, {
	React,
	localStorage: stubStorage,
	location: new URL("http://127.0.0.1:8787/"),
	matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
	window: {
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		addEventListener: () => {},
		removeEventListener: () => {},
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: stubStorage,
	},
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null,
		addEventListener: () => {},
		removeEventListener: () => {},
	},
});

const apiMod = await import("../src/api.ts");
const egressApi = await import("../src/claude-egress-api.ts");
const { ClaudeEgressProbeCard } = await import("../src/components/ClaudeEgressProbeCard.tsx");
const { ClaudeEgressSection, ClaudeIsolatedBrowserCard, ClaudeLoginBrowserNotice } = await import("../src/components/ClaudeEgressSection.tsx");
const { EgressBindingControls } = await import("../src/components/EgressBindingControls.tsx");
const { useStore } = await import("../src/store.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	apiMod.setActivePeer(null);
	apiMod.saveConn(null);
	memStorage.clear();
});

const jsonResponse = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json" },
	});

const baseConfig: egressApi.ClaudeEgressPublicConfig = {
	enabled: true,
	protocol: "socks5",
	host: "127.0.0.1",
	port: 1080,
	username: "sample",
	hasPassword: true,
	forceIpv4: true,
	lockExitIp: true,
	lockedIp: "203.0.113.42",
	lockedCountry: "United States",
	lockedRegion: "California",
	lockedTimezone: "America/Los_Angeles",
	blockUnsupportedRegion: true,
	syncTimezoneLang: true,
	maxConcurrency: 2,
};

const baseProbe: egressApi.ClaudeEgressProbeResult = {
	at: new Date(2026, 11, 6, 12, 30).getTime(),
	ip: "203.0.113.42",
	ipVersion: "ipv4",
	countryCode: "US",
	country: "United States",
	region: "California",
	city: "Los Angeles",
	timezone: "America/Los_Angeles",
	asn: "7922",
	org: "Comcast Residential Broadband",
	ipKind: "residential_hint",
	supportedRegion: true,
	connectivity: {
		api: { reachable: true, latencyMs: 142 },
		web: { reachable: true, latencyMs: 185 },
	},
	remoteDns: true,
	tcpOnly: true,
	ipv4Ok: true,
	matchesLock: true,
	ok: true,
	warnings: [],
	blockReasons: [],
};

test("parseProxyQuickFill 支持标准 URL 与简写多格式并校验非法输入", () => {
	const r1 = egressApi.parseProxyQuickFill("socks5://user1:pass%401@proxy.example.com:1080");
	assert.equal(r1.ok, true);
	if (r1.ok) assert.deepEqual(r1.proxy, { protocol: "socks5", host: "proxy.example.com", port: 1080, username: "user1", password: "pass@1" });

	const r2 = egressApi.parseProxyQuickFill("socks5h://u2:p2@198.51.100.8:10808/");
	assert.equal(r2.ok, true);
	if (r2.ok) assert.equal(r2.proxy.protocol, "socks5");

	const r3 = egressApi.parseProxyQuickFill("http://127.0.0.1:8080");
	assert.equal(r3.ok, true);
	if (r3.ok) assert.deepEqual(r3.proxy, { protocol: "http", host: "127.0.0.1", port: 8080 });

	const r4 = egressApi.parseProxyQuickFill("https://admin:secret@[2001:db8::1]:443");
	assert.equal(r4.ok, true);
	if (r4.ok) assert.deepEqual(r4.proxy, { protocol: "https", host: "2001:db8::1", port: 443, username: "admin", password: "secret" });

	const r5 = egressApi.parseProxyQuickFill("proxy.example.com:1080:myuser:pa:ss:word");
	assert.equal(r5.ok, true);
	if (r5.ok) assert.deepEqual(r5.proxy, { protocol: "socks5", host: "proxy.example.com", port: 1080, username: "myuser", password: "pa:ss:word" });

	const r6 = egressApi.parseProxyQuickFill("127.0.0.1:7890");
	assert.equal(r6.ok, true);
	if (r6.ok) assert.deepEqual(r6.proxy, { protocol: "socks5", host: "127.0.0.1", port: 7890 });

	for (const bad of ["", "http://x:0", "http://x:99999", "http://x:80/path", "socks5://u:secret-pw@x:80\nbad", "ftp://x:21"]) {
		const res = egressApi.parseProxyQuickFill(bad);
		assert.equal(res.ok, false, `${bad} 应校验失败`);
		if (!res.ok) assert.ok(!res.error.includes("secret-pw"), "错误提示不得回显密码");
	}
});

test("maskIpAddress 正确对 IPv4 与 IPv6 打码脱敏", () => {
	assert.equal(egressApi.maskIpAddress("203.0.113.42"), "203.0.*.*");
	assert.equal(egressApi.maskIpAddress("2001:db8:85a3::8a2e:370:7334"), "2001:db8:*:*");
	assert.equal(egressApi.maskIpAddress("[fe80::1]"), "fe80::*");
	assert.equal(egressApi.maskIpAddress("::1"), "::*");
	assert.equal(egressApi.maskIpAddress(null), "未检测到");
});

test("API 路径前缀兼容 /peer/:id，写操作带 Content-Type: application/json 且不泄露或误覆盖密码", async () => {
	const calls: Array<{ url: string; method: string; contentType: string | null; body: BodyInit | null | undefined; cache: RequestCache | undefined }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		calls.push({ url: String(input), method: init?.method ?? "GET", contentType: headers.get("content-type"), body: init?.body, cache: init?.cache });
		return jsonResponse({ ok: true, available: true, config: baseConfig, lastProbe: null, history: [], bridgeActive: false, result: baseProbe });
	}) as typeof fetch;

	assert.equal(egressApi.claudeEgressRequestUrl(), "/api/claude-egress");
	await egressApi.fetchClaudeEgress();

	apiMod.setActivePeer("peer/mac-2");
	assert.equal(egressApi.claudeEgressRequestUrl("/probe"), "/peer/peer%2Fmac-2/api/claude-egress/probe");

	const draft = egressApi.egressDraftFromConfig(baseConfig);
	assert.equal(draft.password, "", "草稿中绝不回显密码");
	const vKeep = egressApi.validateEgressDraftForSave(draft);
	assert.equal(vKeep.ok, true);
	if (vKeep.ok) {
		assert.equal("password" in vKeep.patch, false, "未改密码时不传 password 字段");
		assert.equal("clearPassword" in vKeep.patch, false);
		await egressApi.saveClaudeEgressConfig(vKeep.patch);
	}

	await egressApi.probeClaudeEgress();
	await egressApi.lockClaudeEgressIp({ ip: "203.0.113.42", country: "United States" });
	await egressApi.clearClaudeEgressHistory();

	assert.equal(calls[0].url, "/api/claude-egress");
	assert.equal(calls[0].cache, "no-store");
	for (const c of calls.slice(1, 4)) {
		assert.ok(c.url.startsWith("/peer/peer%2Fmac-2/api/claude-egress"));
		assert.equal(c.contentType, "application/json");
		assert.equal(c.cache, "no-store");
	}
	assert.equal(calls[4].method, "DELETE");
	assert.equal(calls[4].body, undefined);

	const clearRes = egressApi.validateEgressDraftForSave({ ...draft, clearPassword: true });
	assert.equal(clearRes.ok, true);
	if (clearRes.ok) assert.equal(clearRes.patch.clearPassword, true);

	const leaked = egressApi.friendlyClaudeEgressError(new apiMod.ApiError(500, "Error: socks5h://u:my-secret@1.2.3.4:1080\n at run"), "probe");
	assert.ok(!leaked.includes("my-secret"));
});

test("ClaudeEgressProbeCard 正常通过、漂移/受限拦截、隐藏 IP 打码及历史记录渲染", () => {
	const okHtml = renderToStaticMarkup(
		React.createElement(ClaudeEgressProbeCard, {
			config: baseConfig,
			result: baseProbe,
			history: [baseProbe],
			hideIp: false,
			onProbe: () => {},
			onLockIp: () => {},
			onUnlockIp: () => {},
			onClearHistory: () => {},
		}),
	);
	assert.match(okHtml, /体检通过/);
	assert.match(okHtml, /203\.0\.113\.42/);
	assert.match(okHtml, /与锁定 IP 一致/);
	assert.match(okHtml, /Claude 支持区/);
	assert.match(okHtml, /住宅倾向/);
	assert.match(okHtml, /AS7922/);
	assert.match(okHtml, /142 ms/);
	assert.match(okHtml, /185 ms/);
	assert.match(okHtml, /解除 IP 锁定/);

	const alertResult: egressApi.ClaudeEgressProbeResult = {
		...baseProbe,
		ip: "198.51.100.77",
		countryCode: "CN",
		country: "China",
		region: "Beijing",
		city: "Beijing",
		org: "Cloud Datacenter VPS",
		ipKind: "datacenter_hint",
		supportedRegion: false,
		matchesLock: false,
		ok: false,
		warnings: ["目标域名交给上游 HTTP 代理，上游的 DNS 行为无法独立核验"],
		blockReasons: [
			"Claude 专属代理出口地区不受支持或无法核验",
			"当前出口 IP 198.51.100.77 与锁定 IP 203.0.113.42 不符",
		],
	};

	const maskedAlertHtml = renderToStaticMarkup(
		React.createElement(ClaudeEgressProbeCard, {
			config: { ...baseConfig, protocol: "http" },
			result: alertResult,
			history: [alertResult, baseProbe],
			hideIp: true,
			onProbe: () => {},
			onLockIp: () => {},
			onUnlockIp: () => {},
			onClearHistory: () => {},
		}),
	);
	assert.match(maskedAlertHtml, /存在拦截风险/);
	assert.match(maskedAlertHtml, /IP 已漂移/);
	assert.match(maskedAlertHtml, /受限地区/);
	assert.match(maskedAlertHtml, /机房倾向/);
	assert.match(maskedAlertHtml, /198\.51\.\*\.\*/);
	assert.match(maskedAlertHtml, /203\.0\.\*\.\*/);
	assert.doesNotMatch(maskedAlertHtml, /198\.51\.100\.77/, "打开隐藏 IP 时不得泄露原始漂移 IP");
	assert.doesNotMatch(maskedAlertHtml, /203\.0\.113\.42/, "打开隐藏 IP 时不得泄露原始锁定 IP");
	assert.match(maskedAlertHtml, /锁定此新 IP/);
	assert.match(maskedAlertHtml, /清空历史/);
});

test("CliAgentCard 接入 ClaudeEgressSection，store 监听 claude-egress.changed", () => {
	const cliSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	assert.match(cliSrc, /kind === "claude-code" && <ClaudeEgressSection/);
	assert.match(cliSrc, /claudeEgressVersion/);

	const sectionHtml = renderToStaticMarkup(React.createElement(ClaudeEgressSection, { disabled: false }));
	assert.match(sectionHtml, /专属固定代理与防泄露/);
	assert.match(sectionHtml, /展开配置/);

	const before = useStore.getState().claudeEgressVersion;
	useStore.getState().handle({ type: "claude-egress.changed" });
	assert.equal(useStore.getState().claudeEgressVersion, before + 1);
	const beforeEgress = useStore.getState().egressVersion;
	useStore.getState().handle({ type: "egress.changed" });
	assert.equal(useStore.getState().egressVersion, beforeEgress + 1);
	assert.equal(useStore.getState().claudeEgressVersion, before + 2);
});

test("ClaudeEgressSection 的 loginBrowser 三态渲染与状态提示", () => {
	const activeHtml = renderToStaticMarkup(
		React.createElement(ClaudeLoginBrowserNotice, {
			loginBrowser: { active: true, mode: "isolated_chrome", chromeAvailable: true },
		}),
	);
	assert.match(activeHtml, /claude-egress-login-browser/);
	assert.match(activeHtml, /隔离登录中/);
	assert.match(activeHtml, /已通过 Claude 专属代理启动独立隔离登录窗口/);

	const unavailHtml = renderToStaticMarkup(
		React.createElement(ClaudeLoginBrowserNotice, {
			loginBrowser: {
				active: false,
				mode: "unavailable",
				chromeAvailable: false,
				message: "当前环境无法启动 Claude 隔离登录浏览器，请安装受支持的 Chrome 或 Edge",
			},
		}),
	);
	assert.match(unavailHtml, /暂不可用/);
	assert.match(unavailHtml, /当前环境无法启动 Claude 隔离登录浏览器，请安装受支持的 Chrome 或 Edge/);
	assert.match(unavailHtml, /启用专属代理后首次登录将被拦截而不会漏回电脑默认浏览器/);

	const readyHtml = renderToStaticMarkup(
		React.createElement(ClaudeLoginBrowserNotice, {
			loginBrowser: { active: false, mode: "idle", chromeAvailable: true },
		}),
	);
	assert.match(readyHtml, /已就绪/);
	assert.match(readyHtml, /首次登录 Claude 将自动拉起同代理独立隔离浏览器窗口/);
});

test("隔离浏览器 open/close/clearProfile API 路径、payload 与错误透传", async () => {
	const calls: Array<{ url: string; method: string; contentType: string | null; body: BodyInit | null | undefined; cache: RequestCache | undefined }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		calls.push({ url: String(input), method: init?.method ?? "GET", contentType: headers.get("content-type"), body: init?.body, cache: init?.cache });
		return jsonResponse({ ok: true, loginBrowser: { active: false, mode: "idle", chromeAvailable: true, manualAvailable: true, profileExists: false } });
	}) as typeof fetch;

	await egressApi.openClaudeIsolatedBrowser("billing");
	apiMod.setActivePeer("peer/win-1");
	await egressApi.openClaudeIsolatedBrowser();
	await egressApi.closeClaudeIsolatedBrowser();
	await egressApi.clearClaudeIsolatedBrowserProfile();

	assert.equal(calls[0].url, "/api/claude-egress/browser/open");
	assert.equal(calls[0].method, "POST");
	assert.equal(calls[0].contentType, "application/json");
	assert.equal(calls[0].body, JSON.stringify({ target: "billing" }));
	assert.equal(calls[0].cache, "no-store");

	assert.equal(calls[1].url, "/peer/peer%2Fwin-1/api/claude-egress/browser/open");
	assert.equal(calls[1].body, JSON.stringify({ target: "claude" }));

	assert.equal(calls[2].url, "/peer/peer%2Fwin-1/api/claude-egress/browser/close");
	assert.equal(calls[2].method, "POST");
	assert.equal(calls[2].body, JSON.stringify({}));

	assert.equal(calls[3].url, "/peer/peer%2Fwin-1/api/claude-egress/browser/profile");
	assert.equal(calls[3].method, "DELETE");
	assert.equal(calls[3].body, undefined);

	globalThis.fetch = (async () => jsonResponse({ error: "代理体检未通过：当前出口 IP 与锁定 IP 不符，已熔断拦截" }, 409)) as typeof fetch;
	await assert.rejects(
		() => egressApi.openClaudeIsolatedBrowser("console"),
		(err: unknown) => {
			assert.equal(egressApi.friendlyClaudeEgressError(err, "openBrowser"), "代理体检未通过：当前出口 IP 与锁定 IP 不符，已熔断拦截");
			return true;
		},
	);

	assert.equal(
		egressApi.friendlyClaudeEgressError(new apiMod.ApiError(502, "Bad Gateway"), "openBrowser"),
		"无法启动 Claude 专属隔离浏览器，请检查代理状态或本地浏览器环境。",
	);
});


function isBtnDisabled(html: string, testId: string): boolean {
	const tag = html.match(new RegExp(`<button\\b[^>]*data-testid="${testId}"[^>]*>`))?.[0]
		?? html.match(new RegExp(`<button\\b[^>]*disabled[^>]*data-testid="${testId}"[^>]*>`))?.[0]
		?? "";
	assert.ok(tag, `未找到按钮 ${testId}`);
	const withoutClass = tag.replace(/\sclass="[^"]*"/g, "");
	return /\sdisabled(?:=""|\s|>)/.test(withoutClass);
}

test("ClaudeIsolatedBrowserCard 覆盖就绪、运行中、Windows 仅手动、不可用、禁用提示、保护项与加载错误态", () => {
	const readyHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			loginBrowser: { active: false, mode: "idle", chromeAvailable: true, manualAvailable: true, profileExists: true },
		}),
	);
	assert.match(readyHtml, /Claude 专属隔离浏览器/);
	assert.match(readyHtml, /已就绪/);
	assert.match(readyHtml, /远程 DNS \+ 禁本地解析/);
	assert.match(readyHtml, /WebRTC 禁直连 UDP/);
	assert.match(readyHtml, /禁 QUIC\/UDP/);
	assert.match(readyHtml, /默认禁定位/);
	assert.match(readyHtml, /独立目录隔离/);
	assert.match(readyHtml, /claude-egress-browser-open-claude/);
	assert.match(readyHtml, /claude-egress-browser-open-billing/);
	assert.match(readyHtml, /claude-egress-browser-open-console/);
	assert.equal(isBtnDisabled(readyHtml, "claude-egress-browser-open-claude"), false);
	assert.equal(isBtnDisabled(readyHtml, "claude-egress-browser-clear-profile"), false);
	assert.match(readyHtml, /修改或关闭代理会自动关闭已开窗口/);

	const manualRunHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			loginBrowser: {
				active: true, mode: "isolated_chrome", purpose: "manual",
				chromeAvailable: true, manualAvailable: true, profileExists: true,
				targetUrl: "https://claude.ai/settings/billing",
				protections: { remoteDns: true, disableLocalDns: true, disableWebRtcNonProxiedUdp: true, disableQuic: true, blockGeolocation: false },
			},
		}),
	);
	assert.match(manualRunHtml, /专属窗口运行中/);
	assert.match(manualRunHtml, /https:\/\/claude\.ai\/settings\/billing/);
	assert.match(manualRunHtml, /claude-egress-browser-close/);
	assert.equal(isBtnDisabled(manualRunHtml, "claude-egress-browser-open-billing"), true);
	assert.doesNotMatch(manualRunHtml, /默认禁定位/);

	const winOnlyHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			loginBrowser: { active: false, mode: "idle", chromeAvailable: false, manualAvailable: true, profileExists: false },
		}),
	);
	assert.match(winOnlyHtml, /已就绪/);
	assert.match(winOnlyHtml, /当前系统暂不支持自动拦截命令行登录，但可手动打开下方专属隔离浏览器/);
	assert.equal(isBtnDisabled(winOnlyHtml, "claude-egress-browser-open-claude"), false);
	assert.match(winOnlyHtml, /暂无缓存数据/);
	assert.equal(isBtnDisabled(winOnlyHtml, "claude-egress-browser-clear-profile"), true);

	const noProxyHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: false,
			loginBrowser: { active: false, mode: "idle", chromeAvailable: true, manualAvailable: true },
		}),
	);
	assert.match(noProxyHtml, /请先启用并保存上方 Claude 专属代理/);
	assert.equal(isBtnDisabled(noProxyHtml, "claude-egress-browser-open-claude"), true);

	const dirtyHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			isDirty: true,
			loginBrowser: { active: false, mode: "idle", chromeAvailable: true, manualAvailable: true },
		}),
	);
	assert.match(dirtyHtml, /代理配置有未保存改动，请先保存后再打开/);
	assert.equal(isBtnDisabled(dirtyHtml, "claude-egress-browser-open-console"), true);

	const loadingErrHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			openingTarget: "billing",
			error: "专属隔离窗口已打开，请先关闭后重试",
			loginBrowser: { active: false, mode: "idle", chromeAvailable: true, manualAvailable: true },
		}),
	);
	assert.match(loadingErrHtml, /正在体检出口并启动…/);
	assert.match(loadingErrHtml, /role="alert"[^>]*data-testid="claude-egress-browser-error"[^>]*>专属隔离窗口已打开，请先关闭后重试/);

	const loginRunHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			loginBrowser: { active: true, mode: "isolated_chrome", purpose: "login", chromeAvailable: true, manualAvailable: true },
		}),
	);
	assert.match(loginRunHtml, /隔离登录中/);
	assert.match(loginRunHtml, /claude-egress-browser-close/);

	const fullUnavailHtml = renderToStaticMarkup(
		React.createElement(ClaudeIsolatedBrowserCard, {
			proxyEnabled: true,
			loginBrowser: { active: false, mode: "unavailable", chromeAvailable: false, manualAvailable: false, message: "未检测到 Chrome 或 Edge 浏览器" },
		}),
	);
	assert.match(fullUnavailHtml, /暂不可用/);
	assert.match(fullUnavailHtml, /未检测到 Chrome 或 Edge 浏览器/);
	assert.equal(isBtnDisabled(fullUnavailHtml, "claude-egress-browser-open-claude"), true);
});

test("EgressBindingControls 支持空代理池跳转与代理池下拉选 IP", () => {
	const emptyHtml = renderToStaticMarkup(
		React.createElement(EgressBindingControls, {
			testIdPrefix: "claude-egress",
			enableTitle: "启用 Claude 专属固定代理",
			enableDesc: "说明",
			selectLabel: "从固定代理池选择 IP",
			syncTzTitle: "同步",
			syncTzDesc: "同步说明",
			concurrencyLabel: "并发",
			proxies: [],
			draft: { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: true, syncTimezoneLang: true, maxConcurrency: null },
			selectedProxy: null,
			latestProbe: null,
			busy: false,
			probing: false,
			saving: false,
			hideIp: false,
			actionErr: "",
			notice: "",
			onPatchDraft: () => {},
			onManagePool: () => {},
			onProbe: () => {},
			onSave: () => {},
		}),
	);
	assert.match(emptyHtml, /claude-egress-goto-pool/);
	assert.match(emptyHtml, /前往「固定代理」添加/);

	const poolHtml = renderToStaticMarkup(
		React.createElement(EgressBindingControls, {
			testIdPrefix: "claude-egress",
			enableTitle: "启用 Claude 专属固定代理",
			enableDesc: "说明",
			selectLabel: "从固定代理池选择 IP",
			syncTzTitle: "同步",
			syncTzDesc: "同步说明",
			concurrencyLabel: "并发",
			proxies: [{
				id: "px_1", name: "日本住宅", protocol: "socks5", host: "203.0.113.10", port: 1080,
				hasPassword: true, forceIpv4: true, lockedIp: "203.0.113.10", lockedCountry: "Japan",
				lockedRegion: "Tokyo", lockedTimezone: "Asia/Tokyo", createdAt: 1, updatedAt: 1, usedBy: [],
			}],
			draft: { enabled: true, proxyId: "px_1", lockExitIp: true, blockUnsupportedRegion: true, syncTimezoneLang: true, maxConcurrency: 2 },
			selectedProxy: {
				id: "px_1", name: "日本住宅", protocol: "socks5", host: "203.0.113.10", port: 1080,
				hasPassword: true, forceIpv4: true, lockedIp: "203.0.113.10", lockedCountry: "Japan",
				lockedRegion: "Tokyo", lockedTimezone: "Asia/Tokyo", createdAt: 1, updatedAt: 1, usedBy: [],
			},
			latestProbe: null,
			busy: false,
			probing: false,
			saving: false,
			hideIp: false,
			actionErr: "",
			notice: "",
			onPatchDraft: () => {},
			onManagePool: () => {},
			onProbe: () => {},
			onSave: () => {},
		}),
	);
	assert.match(poolHtml, /claude-egress-proxy-select/);
	assert.match(poolHtml, /claude-egress-manage-pool/);
	assert.match(poolHtml, /日本住宅/);
});
