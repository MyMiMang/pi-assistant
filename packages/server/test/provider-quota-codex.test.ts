import test from "node:test";
import assert from "node:assert/strict";
import { CodexHub } from "../src/cli-agents/codex-hub.ts";
import { createCodexQuotaService, parseCodexRateLimits, type CodexQuotaHub } from "../src/provider-quota/codex.ts";

const full = { rateLimits: { planType: "plus", primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 80, windowDurationMins: 10080 } } };
function fixture(running = false) {
	let clock = 1_000;
	let reads = 0;
	let stops = 0;
	let installed = true;
	let loggedIn = true;
	let fn: ((method: string, params: unknown) => void) | undefined;
	let read: () => Promise<unknown> = async () => full;
	const hub: CodexQuotaHub = {
		running,
		readRateLimits: () => { reads++; return read(); },
		onGlobalNotification: (listener) => { fn = listener; return () => { fn = undefined; }; },
		stopIfIdle: () => { stops++; },
	};
	const service = createCodexQuotaService({ installed: () => installed, hub: () => loggedIn ? hub : undefined, probe: async () => ({ loggedIn, hub: loggedIn ? hub : undefined }) }, { now: () => clock });
	return { service, get reads() { return reads; }, get stops() { return stops; }, advance: (ms: number) => { clock += ms; }, read: (value: () => Promise<unknown>) => { read = value; }, installed: (v: boolean) => { installed = v; }, login: (v: boolean) => { loggedIn = v; }, notify: (value: unknown) => fn?.("account/rateLimits/updated", value) };
}

test("解析窗口、秒级重置时间、套餐与普通额度关闭提示", () => {
	const r = parseCodexRateLimits({ rateLimits: { ...full.rateLimits, ordinaryUsageAllowed: false } }, undefined, 123);
	assert.equal(r.status, "ok");
	assert.equal(r.tier, "plus");
	assert.equal(r.fetchedAt, 123);
	assert.equal(r.windows[0].label, "5 小时额度");
	assert.equal(r.windows[1].label, "周额度");
	assert.equal(r.windows[0].remainingFraction, 0.75);
	assert.equal(r.windows[0].resetTime, new Date(1_800_000_000_000).toISOString());
	assert.equal(r.windows[0].disabled, true);
	assert.match(r.message!, /不允许使用普通额度/);
});

test("真实协议顶层 ordinaryUsageAllowed=false 禁用普通额度", () => {
	const snapshot = parseCodexRateLimits({ ...full, ordinaryUsageAllowed: false }, undefined, 123);
	assert.equal(snapshot.status, "ok");
	assert.ok(snapshot.windows.every(window => window.disabled === true));
	assert.match(snapshot.message!, /普通额度/);
});

test("按 normalModelSlug 优先、limitId 次之匹配，否则兜底通用额度", () => {
	const raw = { ...full, rateLimitsByLimitId: {
		model: { primary: { usedPercent: 90 } },
		special: { normalModelSlug: "model", primary: { usedPercent: 20 } },
		other: { limitId: "alias", primary: { usedPercent: 30 } },
	} };
	assert.equal(parseCodexRateLimits(raw, "model", 1).windows[0].remainingFraction, 0.8);
	assert.equal(parseCodexRateLimits(raw, "alias", 1).windows[0].remainingFraction, 0.7);
	assert.equal(parseCodexRateLimits(raw, "missing", 1).windows[0].remainingFraction, 0.75);
});

test("非法数值、边界钳制与空结果不虚构额度，不泄露任意字段", () => {
	for (const [value, expected] of [[-5, 1], [101, 0], [NaN, null], [Infinity, null], ["5", null]] as const) {
		const r = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: value, resetsAt: 1e100 } } }, undefined, 1);
		assert.equal(r.windows[0].remainingFraction, expected);
		assert.equal(r.windows[0].resetTime, undefined);
	}
	assert.equal(parseCodexRateLimits(null, undefined, 1).status, "empty");
	assert.doesNotMatch(JSON.stringify(parseCodexRateLimits({ rateLimits: { planType: "secret@example.com", token: "secret", message: "secret" } }, undefined, 1)), /secret/);
});

test("TTL、强制刷新冷却与请求单飞；查询临时启动后空闲停止", async () => {
	const f = fixture();
	let release!: (value: unknown) => void;
	f.read(() => new Promise(resolve => { release = resolve; }));
	const a = f.service.get();
	const b = f.service.get({ refresh: true });
	assert.equal(f.reads, 1);
	release(full);
	await Promise.all([a, b]);
	assert.equal(f.stops, 1);
	assert.equal((await f.service.get({ refresh: true })).cached, true);
	assert.equal(f.reads, 1);
	f.read(async () => full);
	f.advance(30_000);
	await f.service.get();
	assert.equal(f.reads, 1);
	await f.service.get({ refresh: true });
	assert.equal(f.reads, 2);
	f.advance(120_000);
	await f.service.get();
	assert.equal(f.reads, 3);
	f.service.dispose();
});

test("稀疏通知合并窗口字段及独立模型额度，退订后不再更新", async () => {
	const f = fixture(true);
	await f.service.get();
	f.notify({ rateLimits: { primary: { usedPercent: 50 } }, rateLimitsByLimitId: { special: { normalModelSlug: "model", primary: { usedPercent: 10 } } } });
	let r = await f.service.get();
	assert.equal(r.windows[0].remainingFraction, 0.5);
	assert.equal(r.windows[0].label, "5 小时额度");
	assert.equal(r.windows.length, 2);
	assert.equal(r.tier, "plus");
	f.notify({ rateLimitsByLimitId: { special: { secondary: { usedPercent: 60 } } } });
	r = await f.service.get({ modelId: "model" });
	assert.equal(r.windows.length, 2);
	assert.equal(r.windows[0].remainingFraction, 0.9);
	f.notify({ rateLimits: { limitId: "special", primary: { usedPercent: 40 } } });
	assert.equal((await f.service.get({ modelId: "model" })).windows[0].remainingFraction, 0.6);
	assert.equal(f.stops, 0);
	f.service.dispose();
	f.notify({ rateLimits: { primary: { usedPercent: 100 } } });
	assert.equal((await f.service.get()).windows[0].remainingFraction, 0.6);
});

test("失败保留旧缓存、冷却、防原始异常泄露，临时进程仍收尾", async () => {
	const f = fixture();
	await f.service.get();
	f.advance(120_000);
	f.read(async () => { throw new Error("token=secret user@example.com"); });
	const r = await f.service.get();
	assert.equal(r.status, "error");
	assert.equal(r.stale, true);
	assert.equal(r.windows.length, 2);
	assert.doesNotMatch(JSON.stringify(r), /secret|example/);
	assert.equal(f.stops, 2);
	await f.service.get({ refresh: true });
	assert.equal(f.reads, 2);
});

test("未安装、未登录返回中文状态且不读取额度", async () => {
	const f = fixture();
	f.installed(false);
	assert.equal((await f.service.get()).status, "unavailable");
	f.installed(true); f.login(false);
	const r = await f.service.get();
	assert.equal(r.status, "expired");
	assert.match(r.message!, /登录/);
	assert.equal(f.reads, 0);
});

test("探针临时启动的 hub 在查询后回收；登录失效不透出原始错误", async () => {
	let stopped = 0;
	const hub: CodexQuotaHub = { running: true, readRateLimits: async () => full, onGlobalNotification: () => () => {}, stopIfIdle: () => { stopped++; } };
	const service = createCodexQuotaService({ installed: () => true, hub: () => undefined, probe: async () => ({ loggedIn: true, hub }) });
	assert.equal((await service.get()).status, "ok");
	assert.equal(stopped, 1);
	service.dispose();
	const f = fixture(); f.read(async () => { throw new Error("401 Unauthorized Bearer private-secret user@example.com"); });
	const result = await f.service.get();
	assert.equal(result.status, "expired"); assert.doesNotMatch(JSON.stringify(result), /private-secret|Bearer|example\.com/);
	f.service.dispose();
});

test("Hub 额度请求使用只读参数及指定超时，不启动真实进程", async () => {
	const hub = new CodexHub({ cwd: () => "unused", command: () => null });
	const calls: unknown[][] = [];
	hub.request = async <T>(...args: unknown[]): Promise<T> => { calls.push(args); return full as T; };
	await hub.readRateLimits(1234);
	assert.deepEqual(calls, [["account/rateLimits/read", { excludeResetCreditDetails: true }, 1234]]);
	const unsubscribe = hub.onGlobalNotification(() => {});
	unsubscribe(); unsubscribe(); hub.dispose();
});

test("account switch clears quota and ignores late results from the previous account", async () => {
	let revision = 0;
	let completeOld!: (value: unknown) => void;
	const observed: number[] = [];
	const makeHub = (readRateLimits: CodexQuotaHub["readRateLimits"]): CodexQuotaHub => ({
		running: true, readRateLimits, onGlobalNotification: () => () => {}, stopIfIdle() {},
	});
	const hubs = [makeHub(() => new Promise(resolve => { completeOld = resolve; })),
		makeHub(async () => ({ rateLimits: { primary: { usedPercent: 60 } } }))];
	const service = createCodexQuotaService({
		installed: () => true, revision: () => revision, hub: () => hubs[revision], probe: async () => ({ loggedIn: false }),
		quotaObserver: () => { const account = revision; return () => { observed.push(account); }; },
	});
	const old = service.get();
	revision++;
	assert.equal((await service.get()).windows[0].remainingFraction, 0.4);
	completeOld(full);
	assert.equal((await old).status, "empty");
	assert.equal((await service.get()).windows[0].remainingFraction, 0.4);
	assert.deepEqual(observed, [1]);
	service.dispose();
});
