import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { config } from "../src/config.ts";
import { EncryptedCredentialStore } from "../src/secrets.ts";
import { createAgyAccountVault } from "../src/cli-agents/agy-account-vault.ts";
import { activeAgyRtAccount, agyRtHomeDir } from "../src/cli-agents/agy-account-journal.ts";
import { agyTokenFilePath, readAgyTokenFile, writeAgyTokenFileAtomic, writeAgySeedTokenFile } from "../src/cli-agents/agy-oauth-identity.ts";
import { managedCliHome } from "../src/cli-agents/managed-env.ts";
import { createAgyQuotaService, parseAgyQuotaResponses } from "../src/cli-agents/agy-quota.ts";
import { mountAgyRtImport } from "../src/routes/agy-rt-import.ts";
import type { Env } from "../src/routes/common.ts";

test("版本后缀剥离与默认 User-Agent", async () => {
 for (const version of ["1.5.23-4790387785728000", undefined, "invalid"]) {
  const service=createAgyQuotaService({targets:async()=>({keys:["a"],activeKey:"a"}),token:async()=>"fake",userAgentVersion:()=>version,
   transport:async (url, init)=>{assert.equal(new Headers(init?.headers).get("User-Agent"), `antigravity/1.5.23 ${process.platform}/${process.arch}`); return fixtureTransport(url,init);}});
  assert.equal((await service.get()).quotas.a.status,"ok");
 }
});
test("Gemini 官方零值周期桶与 epoch 占位不丢失、不重复拆组", () => {
 const q=parseAgyQuotaResponses({loadCodeAssist:{},quotaSummary:{groups:[{displayName:"Gemini Models",buckets:[
  {bucketId:"gemini-5h",resetTime:"1970-01-01T00:00:00Z"},{bucketId:"gemini-weekly"}]}]},availableModels:{models:{
   "gemini-pro":{displayName:"Gemini Pro",quotaInfo:{remainingFraction:0.1}},
   "gemini-flash":{displayName:"Gemini Flash",quotaInfo:{remainingFraction:0.9}}
  }}});
 assert.deepEqual(q.groups.map(g=>g.id),["gemini"]);
 assert.equal(q.groups[0].models.length,2);
 assert.deepEqual(q.groups[0].buckets.map(b=>[b.remainingFraction,b.resetTime]),[[0,null],[0,null]]);
});

const loadCodeAssist = { cloudaicompanionProject: "fixture-project", currentTier: { name: "Antigravity" }, paidTier: { name: "Google AI Pro" } };
const quotaSummary = { groups: [{ displayName: "Claude and GPT models", buckets: [
	{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.43 },
	{ bucketId: "3p-5h", window: "5h", remainingFraction: 1.1 },
] }] };
const time = "2099-01-01T01:00:00Z";
const availableModels = { models: {
	"claude-sonnet": { displayName: "Claude Sonnet", quotaInfo: { resetTime: time } },
	"gemini-3-flash": { displayName: "Gemini Flash", quotaInfo: { remainingFraction: 0.82663125, resetTime: time } },
	"gemini-3.1-flash-lite": { displayName: "Gemini Flash Lite", quotaInfo: { remainingFraction: 0.9 } },
	tab_hidden: { quotaInfo: { remainingFraction: 0.01 } },
} };
const fixtureTransport: typeof fetch = async (url, init) => {
	assert.match(String(url), /^https:\/\/daily-cloudcode-pa\.googleapis\.com\/v1internal:/);
	assert.equal(init?.redirect, "error");
	if (String(url).endsWith("loadCodeAssist")) return Response.json(loadCodeAssist);
	assert.deepEqual(JSON.parse(String(init?.body)), { project: "fixture-project" });
	return Response.json(String(url).endsWith("retrieveUserQuotaSummary") ? quotaSummary : availableModels);
};

test("官方周期桶与模型合并，补重置时间，保留最紧额度，不包含内部补全", () => {
	const quota = parseAgyQuotaResponses({ loadCodeAssist, quotaSummary, availableModels });
	assert.equal(quota.tier, "Google AI Pro");
	const [third, gemini] = quota.groups;
	assert.deepEqual([third.id, gemini.id], ["claude-gpt", "gemini"]);
	assert.deepEqual(third.buckets.map(b => [b.label, b.remainingFraction]), [["5 小时额度", 1], ["周额度", 0.43]]);
	assert.deepEqual(third.models, ["Claude Sonnet"]);
	assert.equal(third.resetTime, new Date(time).toISOString());
	assert.equal(gemini.remainingFraction, 0.82663125);
	assert.equal(gemini.models.length, 2);
});

test("可见模型合并挡位，Gemini 仅按不同额度或重置时间拆分，禁用桶不报满额", () => {
	const models = Object.fromEntries(["Opus", "Sonnet"].flatMap(name => ["Low", "Medium", "High"].map(level => [`claude-${name}-${level}`, { displayName: `Claude ${name} 5.5 (${level})`, quotaInfo: { remainingFraction: 0.5 } }])));
	const parse = (pro: number, resetTime = time) => parseAgyQuotaResponses({ loadCodeAssist, quotaSummary: { groups: [...quotaSummary.groups, { displayName: "Disabled", buckets: [{ bucketId: "disabled", disabled: true, remainingFraction: 1 }] }] }, availableModels: { models: { ...availableModels.models,
		...models, "gpt-oss-120b": { displayName: "GPT-OSS 120B (Medium)", quotaInfo: { remainingFraction: 0.5 } },
		"gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: 0.01 } },
		"gemini-3.8-flash-tiered": { displayName: " ", quotaInfo: { remainingFraction: 0.02 } },
		"gemini-pro": { displayName: "Gemini Pro", quotaInfo: { remainingFraction: pro, resetTime } },
	} } }).groups;
	const merged = parse(0.82663125);
	assert.ok(["Claude Opus 5.5", "Claude Sonnet 5.5", "GPT-OSS 120B"].every(name => merged.find(g => g.id === "claude-gpt")!.models.includes(name)));
	assert.equal(merged.find(g => g.id === "disabled")!.remainingFraction, 0);
	assert.deepEqual(merged.filter(g => g.id.startsWith("gemini")).map(g => [g.id, g.remainingFraction, g.buckets]), [["gemini", 0.82663125, []]]);
	for (const split of [parse(0.6), parse(0.82663125, "2099-01-01T02:00:00Z")]) {
		assert.deepEqual(split.filter(g => g.id.startsWith("gemini")).map(g => [g.id, g.buckets]), [["gemini-pro", []], ["gemini-flash", []]]);
	}
});

test("官方桶三字段周期别名统一白名单，稳定排序，Gemini 官方分组保留 Pro/Flash", () => {
	const aliases = [["5h", "5_hour", "5-hour", "5 hours", "5hr", "5_hours"], ["weekly", "week", "7d", "7_day", "7 days"]];
	for (const field of ["window", "displayName", "bucketId"]) for (const [period, values] of aliases.entries()) for (const value of values) {
		const result = parseAgyQuotaResponses({ loadCodeAssist, availableModels: {}, quotaSummary: { groups: [{ displayName: "Gemini Pro", buckets: [
			{ bucketId: "fixture", [field]: value, remainingFraction: .4 },
		] }] } });
		assert.equal(result.groups[0].buckets[0].label, period === 0 ? "5 小时额度" : "周额度");
	}
	const groups = parseAgyQuotaResponses({ loadCodeAssist, availableModels: { models: {
		"gemini-pro": { displayName: "Gemini Pro", quotaInfo: { remainingFraction: .8 } },
		"gemini-flash": { displayName: "Gemini Flash", quotaInfo: { remainingFraction: .8 } },
	} }, quotaSummary: { groups: ["Gemini Pro", "Gemini Flash"].map(displayName => ({ displayName, buckets: [
		{ bucketId: "other-a", displayName: "private@example.com private-subject", remainingFraction: .1 },
		{ bucketId: "week-a", remainingFraction: .2 },
		{ bucketId: "5h-a", remainingFraction: .3 },
		{ bucketId: "week-b", remainingFraction: .4 },
		{ bucketId: "other-b", displayName: "token-free-text", remainingFraction: .5 },
	] })) } }).groups;
	assert.deepEqual(groups.map(g => g.id), ["gemini-pro", "gemini-flash"]);
	assert.deepEqual(groups.map(g => g.models), [["Gemini Pro"], ["Gemini Flash"]]);
	for (const group of groups) {
		assert.deepEqual(group.buckets.map(b => b.id), ["5h-a", "week-a", "week-b", "other-a", "other-b"]);
		assert.deepEqual(group.buckets.map(b => b.label), ["5 小时额度", "周额度", "周额度", "剩余额度", "剩余额度"]);
	}
	assert.doesNotMatch(JSON.stringify(groups), /private@|private-subject|token-free-text/);
});

test("HTTP 部分 404 仍返回额度；两路空或错误结构降级", async () => {
	for (const usable of [true, false]) {
		const svc = createAgyQuotaService({ targets: async () => ({ keys: ["a"], activeKey: "a" }), token: async () => "fake-only-access", transport: async (url, init) => {
			if (String(url).endsWith("retrieveUserQuotaSummary")) return new Response(null, { status: 404 });
			if (!usable) return Response.json({ models: { bad: { quotaInfo: { remainingFraction: "x" } } } });
			return fixtureTransport(url, init);
		} });
		const quota = (await svc.get()).quotas.a;
		assert.equal(quota.status, usable ? "ok" : "unavailable");
		if (!usable) assert.equal(quota.errorCode, "unsupported");
	}
});

test("取得 project 后两路并行：额度接口未完成时模型接口已经启动", async () => {
	let began!: () => void, release!: () => void;
	const started = new Promise<void>(resolve => { began = resolve; });
	const block = new Promise<void>(resolve => { release = resolve; });
	let summaryResolved = false, modelsStarted = false;
	const service = createAgyQuotaService({ targets: async () => ({ keys: ["a"], activeKey: "a" }), token: async () => "fake-only-access", transport: async (url, init) => {
		if (String(url).endsWith("retrieveUserQuotaSummary")) {
			began();
			await block;
			summaryResolved = true;
		}
		if (String(url).endsWith("fetchAvailableModels")) {
			assert.equal(summaryResolved, false);
			modelsStarted = true;
		}
		return fixtureTransport(url, init);
	} });
	const request = service.get();
	try {
		await started;
		assert.equal(summaryResolved, false);
		assert.equal(modelsStarted, true);
	} finally {
		release();
		await request;
	}
	assert.equal((await request).quotas.a.status, "ok");
});

test("五并发只走一轮三接口查询；缓存、刷新冷却与批量并发上限", async () => {
	let now = 1000, calls = 0, inFlight = 0, peak = 0;
	const service = createAgyQuotaService({ now: () => now, targets: async () => ({ keys: ["a", "b", "c"], activeKey: "a" }), token: async () => "fake-only-access", transport: async (url, init) => {
		calls++; peak = Math.max(peak, ++inFlight);
		try { await delay(5); return fixtureTransport(url, init); } finally { inFlight--; }
	} });
	const results = await Promise.all(Array.from({ length: 5 }, () => service.get()));
	assert.ok(results.every(r => r.quotas.a.status === "ok" && !r.quotas.b));
	assert.equal(calls, 3);
	now += 29_999;
	assert.equal((await service.refresh({})).quotas.a.cached, true);
	now += 90_000;
	assert.equal((await service.get()).quotas.a.cached, true);
	assert.equal(calls, 3);
	now++;
	assert.equal((await service.get()).quotas.a.cached, false);
	now += 30_000;
	assert.equal(Object.keys((await service.refresh({ all: true })).quotas).length, 3);
	assert.equal(calls, 15);
	assert.equal(peak, 4); // 两个账号，每个账号的额度与模型请求并行。
});

test("显式刷新等待读取，只有本地过期才绕过冷却发起真正刷新", async () => {
	for (const expired of [true, false]) {
		const calls: boolean[] = [];
		let began!: () => void, release!: () => void;
		const started = new Promise<void>(resolve => { began = resolve; });
		const block = new Promise<void>(resolve => { release = resolve; });
		const service = createAgyQuotaService({ targets: async () => ({ keys: ["a"], activeKey: "a" }), transport: fixtureTransport,
			token: async (_key, refresh) => { calls.push(refresh); if (!refresh) { began(); await block; } return expired && !refresh ? null : "fake-only-access"; },
		});
		const reading = service.get();
		await started;
		const refreshing = service.refresh({});
		const controller = new AbortController();
		const cancelled = service.refresh({}, controller.signal);
		controller.abort();
		await assert.rejects(cancelled);
		assert.deepEqual(calls, [false]);
		release();
		assert.equal((await reading).quotas.a.status, expired ? "expired" : "ok");
		const result = (await refreshing).quotas.a;
		assert.equal(result.status, "ok");
		assert.equal(result.cached, !expired);
		assert.deepEqual(calls, expired ? [false, true] : [false]);
	}
});

test("取消一个请求不会中止其他订阅；最后一个取消会传给上游", async () => {
	let started!: () => void;
	const ready = new Promise<void>(resolve => { started = resolve; });
	let cancelled = false;
	const service = createAgyQuotaService({ targets: async () => ({ keys: ["a"], activeKey: "a" }), token: async () => "fake-only-access", transport: async (url, init) => {
		started();
		try { await delay(20, undefined, { signal: init?.signal ?? undefined }); } catch (err) { cancelled = true; throw err; }
		return fixtureTransport(url, init);
	} });
	const a = new AbortController(), b = new AbortController();
	const x = service.get(a.signal), y = service.get(b.signal);
	await ready;
	a.abort(); await assert.rejects(x); assert.equal(cancelled, false);
	b.abort(); await assert.rejects(y); assert.equal(cancelled, true);
});

test("备用账号的显式刷新只写自己的目录；GET 不探测，移除后清缓存", async () => {
	const dir = join(config.dataDir, "quota-vault");
	const storage = new EncryptedCredentialStore();
	let probes = 0;
	const put = (home: string, subject: string) => writeAgyTokenFileAtomic(agyTokenFilePath(home), JSON.stringify({ token: { access_token: `fixture-${subject}`, refresh_token: `synthetic-rt-for-${subject}`, expiry: time } }));
	const vault = createAgyAccountVault({ storage: () => storage, dataDir: () => dir, command: () => null, onQuotaTargetChanged: key => service.invalidate(key),
		probeCli: async home => { assert.match(home, /\/staging\//); probes++; const rt = readAgyTokenFile(home)?.parsed.refreshToken; assert.ok(rt); put(home, rt.split("-").at(-1)!); },
		transport: async (_url, init) => { const subject = new Headers(init?.headers).get("authorization")?.split("-").at(-1); return Response.json({ sub: subject, email: `${subject}@fixture.test` }); },
	});
	const service = createAgyQuotaService({ targets: vault.quotaTargets, token: vault.quotaToken, transport: fixtureTransport });
	const signal = new AbortController().signal;
	for (const subject of ["a", "b"]) await vault.mutate("add", { refreshToken: `synthetic-rt-for-${subject}` }, signal);
	await vault.mutate("switch", { subject: "a" }, signal);
	const main = managedCliHome(dir, "antigravity"), a = agyRtHomeDir(dir, "a"), b = agyRtHomeDir(dir, "b");
	put(main, "default");
	writeAgySeedTokenFile(b, "synthetic-rt-for-b");
	const stable = [readAgyTokenFile(main)?.raw, readAgyTokenFile(a)?.raw, activeAgyRtAccount()];
	// 秒切路径的后台兜底校验是异步的，这里等它跑完再统计，避免把它的探测算进「显式刷新」。
	await new Promise(r => setTimeout(r, 120));
	const before = probes;
	assert.deepEqual(Object.keys((await service.get()).quotas), ["a"]);
	assert.equal(probes, before);
	const result = await service.refresh({ subject: "b" });
	assert.equal(result.quotas.b.status, "ok");
	assert.equal(result.activeKey, "a");
	assert.equal(probes, before + 1);
	assert.equal(readAgyTokenFile(b)?.parsed.accessToken, "fixture-b");
	assert.deepEqual([readAgyTokenFile(main)?.raw, readAgyTokenFile(a)?.raw, activeAgyRtAccount()], stable);
	await vault.mutate("switch", { subject: "b" }, signal);
	writeAgySeedTokenFile(b, "synthetic-rt-for-b");
	assert.equal((await service.get()).quotas.b.status, "expired");
	await vault.mutate("switch", { subject: "a" }, signal);
	await vault.mutate("switch", { subject: "b" }, signal);
	assert.equal((await service.get()).quotas.b.status, "ok");
	await vault.mutate("switch", { subject: "a" }, signal);
	await vault.mutate("remove", { subject: "b" }, signal);
	assert.equal((await service.get()).quotas.b, undefined);
	await vault.mutate("switch-google", {}, signal);
	writeAgySeedTokenFile(main, "synthetic-rt-for-default");
	assert.equal((await service.get()).quotas.__default__.status, "expired");
	assert.equal((await service.refresh({})).quotas.__default__.status, "ok");
	await vault.mutate("switch", { subject: "a" }, signal);
	await vault.mutate("switch-google", {}, signal);
	assert.equal((await service.get()).quotas.__default__.cached, false);
});

test("路由仅本机并校验来源；上游错误与响应严格脱敏", async t => {
	const warn = t.mock.method(console, "warn", () => {}), error = t.mock.method(console, "error", () => {});
	const origin = "http://localhost", path = "/api/agy-rt-import/quota";
	for (const [code, expected] of [[401,"auth_expired"], [403,"auth_expired"], [429,"rate_limited"], [0,"network"], [200,"unsupported"]] as const) {
		const secret = "fixture-secret-access";
		const service = createAgyQuotaService({ targets: async () => ({ keys: ["a"], activeKey: "a" }), token: async () => secret, transport: async () => {
			if (!code) throw new Error(`Bearer ${secret} refresh_token synthetic-rt-only`);
			if (code === 200) return Response.json({ groups: [{ displayName: secret, buckets: [{ bucketId: "fixture", remainingFraction: 0.1 }] }] });
			return new Response(`access_token ${secret} refresh_token synthetic-rt-only`, { status: code });
		} });
		const app = new Hono<Env>();
		app.use("*", (c, next) => { c.set("caller", { local: !c.req.header("x-remote"), deviceId: null, ip: "127.0.0.1" }); return next(); });
		mountAgyRtImport(app, undefined, undefined, service);
		const post = (originHeader: string, contentType: string) => app.request(origin + path + "/refresh", { method: "POST", headers: { origin: originHeader, "content-type": contentType }, body: JSON.stringify({ subject: "  a  " }) });
		assert.equal((await app.request(origin + path, { headers: { "x-remote": "yes" } })).status, 403);
		assert.equal((await post("http://wrong.test", "application/json")).status, 403);
		assert.equal((await post(origin, "text/plain")).status, 403);
		const response = await post(origin, "application/json");
		assert.equal(response.headers.get("cache-control"), "no-store");
		const body = await response.text();
		assert.doesNotMatch(body, /Bearer|access_token|refresh_token|fixture-secret-access|synthetic-rt-only/i);
		const quota = JSON.parse(body).quotas.a;
		assert.equal(quota.errorCode, expected);
		if (code === 401 || code === 403) assert.equal(quota.status, "expired");
	}
	assert.equal(warn.mock.callCount() + error.mock.callCount(), 0);
});
