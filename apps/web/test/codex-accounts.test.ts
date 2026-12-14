/**
 * Codex 共用多账号库前端单测（路径前缀、错误处理、导入校验与汇总、账号状态渲染、组件接入与无 token 泄露）。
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
const codexApi = await import("../src/codex-accounts-api.ts");
const { CodexAccountImportPanel, CodexImportResultSummary } = await import("../src/components/CodexAccountImportPanel.tsx");
const { CodexAccountRow, CodexAccountsSection } = await import("../src/components/CodexAccountsSection.tsx");
const { ProviderSetup } = await import("../src/components/Models.tsx");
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

test("API 路径前缀兼容本机与桌面远端接管 /peer/:id，写操作带 Content-Type: application/json 且 DELETE 无 body", async () => {
	const calls: Array<{ url: string; method: string; contentType: string | null; body: BodyInit | null | undefined; cache: RequestCache | undefined }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			contentType: headers.get("content-type"),
			body: init?.body,
			cache: init?.cache,
		});
		return jsonResponse({ ok: true, available: true, activeId: null, autoFailoverOnRateLimit: true, cliInstalled: false, cliLoggedIn: false, accounts: [] });
	}) as typeof fetch;

	assert.equal(codexApi.codexAccountsRequestUrl(), "/api/codex-accounts");
	await codexApi.fetchCodexAccounts();
	apiMod.setActivePeer("peer/mac-1");
	assert.equal(codexApi.codexAccountsRequestUrl("/import"), "/peer/peer%2Fmac-1/api/codex-accounts/import");

	await codexApi.switchCodexAccount("acc_1");
	await codexApi.refreshCodexAccount("acc_1");
	await codexApi.setCodexAutoFailover(false);
	await codexApi.renameCodexAccount("acc_1", "工作主号");
	await codexApi.startCodexLogin();
	await codexApi.deleteCodexAccount("acc_1");

	assert.equal(calls[0].url, "/api/codex-accounts");
	assert.equal(calls[0].cache, "no-store");
	for (const call of calls.slice(1, 6)) {
		assert.ok(call.url.startsWith("/peer/peer%2Fmac-1/api/codex-accounts"), `应走远端代理前缀：${call.url}`);
		assert.equal(call.contentType, "application/json");
		assert.equal(call.cache, "no-store");
	}
	const del = calls[6];
	assert.equal(del.method, "DELETE");
	assert.equal(del.url, "/peer/peer%2Fmac-1/api/codex-accounts/acc_1");
	assert.equal(del.body, undefined);
});

test("错误处理：后端错误码转友好中文且绝不泄漏堆栈或 token 原文", () => {
	const secret = "eyJhbGciOiJIUzI1NiJ9.synthetic-payload-token.signature";
	assert.match(codexApi.friendlyCodexAccountError(new apiMod.ApiError(403, "local_only"), "load"), /仅本机或管理员/);
	assert.match(codexApi.friendlyCodexAccountError(new apiMod.ApiError(413, "payload_too_large"), "import"), /2 MB/);
	assert.match(codexApi.friendlyCodexAccountError(new apiMod.ApiError(503, "codex_accounts_unavailable"), "load"), /不可用/);
	assert.equal(codexApi.friendlyCodexAccountError(new apiMod.ApiError(404, "Codex 账号不存在"), "switch"), "Codex 账号不存在");

	const leakAttempt = new apiMod.ApiError(500, `Error: bad ${secret}\n    at parse (/srv/secret.ts:12:4)`);
	const safe = codexApi.friendlyCodexAccountError(leakAttempt, "import");
	assert.ok(!safe.includes(secret), "不得包含 token 原文");
	assert.ok(!safe.includes("at parse"), "不得包含堆栈");
	assert.match(safe, /导入失败/);

	const netErr = codexApi.friendlyCodexAccountError(new TypeError("Failed to fetch"), "refresh");
	assert.match(netErr, /无法连接 Pi 服务/);
});

test("导入校验与结果汇总：限制 100 文件与 2MB，准确渲染统计计数、告警明细且无 token 泄露", () => {
	assert.equal(codexApi.validateCodexImportPayload({ content: "   " }).ok, false);
	const tooManyFiles = Array.from({ length: 101 }, (_, i) => ({ name: `f-${i}.json`, content: "{}" }));
	const countCheck = codexApi.validateCodexImportPayload({ contents: tooManyFiles });
	assert.equal(countCheck.ok, false);
	if (!countCheck.ok) assert.match(countCheck.error, /100/);

	const hugeCheck = codexApi.validateCodexImportPayload({ content: "x".repeat(codexApi.CODEX_IMPORT_MAX_BYTES + 64) });
	assert.equal(hugeCheck.ok, false);
	if (!hugeCheck.ok) assert.match(hugeCheck.error, /2 MB/);

	const panelHtml = renderToStaticMarkup(
		React.createElement(CodexAccountImportPanel, {
			onClose: () => {},
			onImported: () => {},
		}),
	);
	assert.match(panelHtml, /支持官方 Codex、CPA、sub2api 导出备份或批量 JSON；同一份刷新令牌文件请勿在 CPA\/sub2api 与 Pi 中同时运行/);
	assert.match(panelHtml, /选择 \.json 文件/);
	assert.match(panelHtml, /粘贴 JSON 或令牌文本/);

	const summaryHtml = renderToStaticMarkup(
		React.createElement(CodexImportResultSummary, {
			result: {
				total: 4,
				created: 1,
				updated: 1,
				skipped: 1,
				failed: 1,
				activeId: "acc_1",
				items: [
					{ index: 0, name: "plus.json", email: "plus@example.test", action: "created", accountId: "acc_1" },
					{ index: 1, name: "at-only.json", email: "at@example.test", action: "updated", accountId: "acc_2" },
					{ index: 2, name: "bundle.json", action: "skipped", message: "非 openai/codex OAuth 条目" },
					{ index: 3, name: "broken.json", action: "failed", message: "未找到 access_token" },
				],
				warnings: [
					{ index: 0, name: "plus.json", message: "未包含 refresh_token，过期后无法自动续期" },
					{ index: 1, name: "at-only.json", message: "本次未包含 refresh_token，已保留旧凭据" },
				],
				errors: [{ index: 3, name: "broken.json", message: "未找到 access_token" }],
			},
		}),
	);
	assert.match(summaryHtml, /新增 1/);
	assert.match(summaryHtml, /更新 1/);
	assert.match(summaryHtml, /跳过 1/);
	assert.match(summaryHtml, /失败 1/);
	assert.match(summaryHtml, /plus@example\.test/);
	assert.match(summaryHtml, /未包含 refresh_token，过期后无法自动续期/);
	assert.match(summaryHtml, /本次未包含 refresh_token，已保留旧凭据/);
	assert.match(summaryHtml, /未找到 access_token/);
});

test("账号状态渲染：当前使用、套餐、来源、无刷新令牌、冷却时间、失效、额度条、行内重命名与行内确认移除", () => {
	assert.equal(codexApi.formatCodexPlan("plus"), "Plus");
	assert.equal(codexApi.formatCodexPlan("pro"), "Pro");
	assert.equal(codexApi.formatCodexPlan("prolite"), "Pro Lite");
	assert.equal(codexApi.formatCodexPlan("pro_lite"), "Pro Lite");
	assert.equal(codexApi.formatCodexPlan("self_serve_business"), "Business");
	assert.equal(codexApi.formatCodexPlan("self_serve_business_prolite"), "Business Pro Lite");
	assert.equal(codexApi.formatCodexPlan("business_prolite"), "Business Pro Lite");
	assert.equal(codexApi.formatCodexPlan("self_serve_team_prolite"), "Team Pro Lite");
	assert.equal(codexApi.formatCodexPlan("self_serve_custom_tier"), "Custom Tier");
	const todayTs = new Date(2026, 11, 6, 18, 45).getTime();
	const nowTs = new Date(2026, 11, 6, 10, 0).getTime();
	assert.equal(codexApi.formatCodexCooldownUntil(todayTs, nowTs), "18:45");

	const activeAccount: codexApi.CodexAccountPublic = {
		id: "acc_active",
		label: "主力 Plus",
		email: "main-plus@example.test",
		planType: "plus",
		source: "oauth",
		hasRefreshToken: true,
		addedAt: nowTs,
		updatedAt: nowTs,
		status: "ready",
		active: true,
		quota: {
			provider: "codex",
			mode: "active",
			status: "ok",
			tier: "plus",
			fetchedAt: nowTs,
			cached: false,
			windows: [
				{ id: "primary", label: "5 小时额度", remainingFraction: 0.78, resetTime: new Date(todayTs).toISOString() },
				{ id: "secondary", label: "周额度", remainingFraction: 0.42 },
			],
		},
	};
	const cooldownAccount: codexApi.CodexAccountPublic = {
		id: "acc_cool",
		label: "pro-backup@example.test",
		email: "pro-backup@example.test",
		planType: "pro",
		source: "imported",
		hasRefreshToken: false,
		expiresAt: todayTs,
		addedAt: nowTs,
		updatedAt: nowTs,
		status: "cooldown",
		cooldownUntil: todayTs,
		cooldownReason: "Codex 账号触及限额",
		active: false,
	};
	const invalidAccount: codexApi.CodexAccountPublic = {
		id: "acc_bad",
		label: "失效账号",
		source: "synced",
		hasRefreshToken: true,
		addedAt: nowTs,
		updatedAt: nowTs,
		status: "invalid",
		lastError: "Codex 账号认证已失效",
		active: false,
	};

	const noop = () => {};
	const activeHtml = renderToStaticMarkup(
		React.createElement(CodexAccountRow, {
			account: activeAccount,
			busyAction: null,
			renaming: false,
			renameValue: "",
			confirmRemove: false,
			onStartRename: noop, onRenameValueChange: noop, onCancelRename: noop, onSubmitRename: noop,
			onSwitch: noop, onClearCooldown: noop, onRefresh: noop, onRequestRemove: noop, onCancelRemove: noop, onConfirmRemove: noop,
		}),
	);
	assert.match(activeHtml, /当前使用/);
	assert.match(activeHtml, /Plus/);
	assert.match(activeHtml, /在线登录/);
	assert.match(activeHtml, /可用/);
	assert.match(activeHtml, /续期校验/);
	assert.doesNotMatch(activeHtml, /设为当前/);
	assert.match(activeHtml, /5 小时额度/);
	assert.match(activeHtml, /78%/);
	assert.doesNotMatch(activeHtml, /缺命令行令牌/, "未标明 hasIdToken: false 时不应误显缺命令行令牌");

	const missingIdTokenHtml = renderToStaticMarkup(
		React.createElement(CodexAccountRow, {
			account: { ...activeAccount, id: "acc_no_id", planType: "self_serve_business_prolite", hasIdToken: false },
			busyAction: null,
			renaming: false,
			renameValue: "",
			confirmRemove: false,
			onStartRename: noop, onRenameValueChange: noop, onCancelRename: noop, onSubmitRename: noop,
			onSwitch: noop, onClearCooldown: noop, onRefresh: noop, onRequestRemove: noop, onCancelRemove: noop, onConfirmRemove: noop,
		}),
	);
	assert.match(missingIdTokenHtml, /Business Pro Lite/);
	assert.match(missingIdTokenHtml, /缺命令行令牌/);
	assert.match(missingIdTokenHtml, /缺少命令行身份令牌，点「续期校验」或重新登录后即可同步到 Codex 命令行/);

	const hasIdTokenHtml = renderToStaticMarkup(
		React.createElement(CodexAccountRow, {
			account: { ...activeAccount, id: "acc_with_id", hasIdToken: true },
			busyAction: null,
			renaming: false,
			renameValue: "",
			confirmRemove: false,
			onStartRename: noop, onRenameValueChange: noop, onCancelRename: noop, onSubmitRename: noop,
			onSwitch: noop, onClearCooldown: noop, onRefresh: noop, onRequestRemove: noop, onCancelRemove: noop, onConfirmRemove: noop,
		}),
	);
	assert.doesNotMatch(hasIdTokenHtml, /缺命令行令牌/);

	const cooldownHtml = renderToStaticMarkup(
		React.createElement(CodexAccountRow, {
			account: cooldownAccount,
			busyAction: null,
			renaming: true,
			renameValue: "备用 Pro",
			confirmRemove: true,
			onStartRename: noop, onRenameValueChange: noop, onCancelRename: noop, onSubmitRename: noop,
			onSwitch: noop, onClearCooldown: noop, onRefresh: noop, onRequestRemove: noop, onCancelRemove: noop, onConfirmRemove: noop,
		}),
	);
	assert.match(cooldownHtml, /Pro/);
	assert.match(cooldownHtml, /JSON 导入/);
	assert.match(cooldownHtml, /无刷新令牌/);
	assert.match(cooldownHtml, /冷却中/);
	assert.match(cooldownHtml, /确认移除/);
	assert.match(cooldownHtml, /codex-rename-form-acc_cool/);

	const invalidHtml = renderToStaticMarkup(
		React.createElement(CodexAccountRow, {
			account: invalidAccount,
			busyAction: null,
			renaming: false,
			renameValue: "",
			confirmRemove: false,
			onStartRename: noop, onRenameValueChange: noop, onCancelRename: noop, onSubmitRename: noop,
			onSwitch: noop, onClearCooldown: noop, onRefresh: noop, onRequestRemove: noop, onCancelRemove: noop, onConfirmRemove: noop,
		}),
	);
	assert.match(invalidHtml, /已同步/);
	assert.match(invalidHtml, /认证失效/);
	assert.match(invalidHtml, /Codex 账号认证已失效/);
	assert.match(invalidHtml, /设为当前/);
});

test("登录事件合并保留已回答状态，store 监听 codex-accounts.changed 实时同步", () => {
	const merged = codexApi.mergeCodexLoginEvents(
		[{ kind: "prompt", promptId: "p1", prompt: { type: "text", message: "paste" } }, { kind: "answered", promptId: "p1" }],
		[{ kind: "prompt", promptId: "p1", prompt: { type: "text", message: "paste" } }, { kind: "done", ok: true }],
	);
	assert.equal(merged.some((e) => e.kind === "answered" && e.promptId === "p1"), true);
	assert.equal(merged.some((e) => e.kind === "done" && e.ok === true), true);

	const before = useStore.getState().codexAccountsVersion;
	useStore.getState().handle({ type: "codex-accounts.changed" });
	assert.equal(useStore.getState().codexAccountsVersion, before + 1);
});

test("两处入口接入且不泄露凭据：Models ProviderSetup(openai-codex) 承接多账号库、CliAgentCard(codex) 接入并联动刷新", () => {
	const directHtml = renderToStaticMarkup(
		React.createElement(ProviderSetup, {
			provider: {
				id: "openai-codex",
				name: "ChatGPT Plus/Pro (Codex Subscription)",
				configured: true,
				source: "stored",
				modelCount: 4,
				oauth: { name: "OpenAI Codex", isSubscription: true, loginLabel: "使用 OpenAI Codex 登录" },
			},
			onConfigured: () => {},
		}),
	);
	assert.match(directHtml, /data-testid="codex-accounts-section"/);
	assert.match(directHtml, /data-context="direct"/);
	assert.match(directHtml, /与 Codex 命令行 \/ OpenAI Codex 直连共用账号库/);
	assert.doesNotMatch(directHtml, /使用 OpenAI Codex 登录/, "不应与旧单账号 OAuth 登录按钮重复打架");
	assert.doesNotMatch(directHtml, /退出登录/, "不应保留会与多账号池冲突的旧单账号退出登录按钮");
	assert.doesNotMatch(directHtml, /accessToken|refreshToken|idToken/);

	const cliCardSrc = readFileSync(new URL("../src/components/CliAgentCard.tsx", import.meta.url), "utf8");
	assert.match(cliCardSrc, /<CodexAccountsSection[\s\S]*context="cli"/);
	assert.match(cliCardSrc, /deleteCachedProviderQuota\("codex"\)/);
	assert.match(cliCardSrc, /setCodexQuotaNonce/);
	assert.match(cliCardSrc, /if \(kind !== "codex" \|\| codexAccountsVersion === initialCodexVerRef\.current\) return;[\s\S]*?void check\(true\);/, "codexAccountsVersion 变更必须走 check(true) 强制重检");
	assert.match(cliCardSrc, /<CodexAccountsSection[\s\S]*?onChanged=\{\(\) => \{[\s\S]*?void check\(true\);/, "CodexAccountsSection onChanged 必须走 check(true) 强制重检");
	assert.match(cliCardSrc, /data-testid=\{`\$\{kind\}-login`\}/, "必须保留 codex-login 按钮契约");

	const sectionHtml = renderToStaticMarkup(React.createElement(CodexAccountsSection, { context: "cli" }));
	assert.match(sectionHtml, /data-context="cli"/);
	assert.match(sectionHtml, /与 Codex 命令行 \/ OpenAI Codex 直连共用账号库/);
});
