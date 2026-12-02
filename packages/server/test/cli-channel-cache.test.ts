import "./setup.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bus } from "../src/bus.ts";
import { createCliChannelService } from "../src/cli-channel-service.ts";
import type { PiModels } from "../src/pi-adapter/index.ts";

type Status = { installed: boolean; loggedIn: boolean; version?: string; statusPending?: boolean };
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void;
	const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
	return { promise, resolve, reject };
}
function fixture(t: TestContext, ttl?: number) {
	const state = {
		cmd: "fake-cli" as string | null, status: { installed: true, loggedIn: true, version: "1" } as Status,
		busy: undefined as Status | undefined, extra: "first", detects: 0, registers: 0, refreshes: 0, invalidations: 0, disposes: 0,
		detect: undefined as (() => Promise<Status>) | undefined, failRegister: false,
	};
	const removed: string[] = [];
	const models = { unregisterProvider: (id: string) => removed.push(id) } as unknown as PiModels;
	const svc = createCliChannelService({
		id: "cache-test", label: "假渠道", envName: "CACHE_TEST_COMMAND", managed: true, allowCommandOverride: () => false,
		find: () => state.cmd, notFound: "missing", requireLogin: true,
		detect: async () => { state.detects++; return state.detect ? state.detect() : { ...state.status }; },
		register: async () => { state.registers++; if (state.failRegister) throw new Error("synthetic register failure"); return { disposeAll() { state.disposes++; } }; },
		refresh: async () => { state.refreshes++; },
		invalidate: () => { state.invalidations++; },
		busyStatus: () => state.busy,
		extra: () => ({ operation: state.extra }),
		actions: { login: () => ({ started: true }) },
	}, [60_000], ttl);
	t.after(() => svc.dispose());
	return { state, svc, models, removed };
}

test("并发 20 个慢 check 共用同一 Promise、只探测和注册一次，命中返回最新 extra", async (t) => {
	const { state, svc, models } = fixture(t);
	const gate = deferred<Status>(); state.detect = () => gate.promise;
	const calls = Array.from({ length: 20 }, () => svc.check(models));
	assert.ok(calls.every((p) => p === calls[0]));
	assert.equal(state.detects, 1);
	gate.resolve(state.status);
	assert.ok((await Promise.all(calls)).every((s) => s.registered));
	assert.equal(state.registers, 1);
	state.extra = "new"; state.status.version = "2";
	const cached = await svc.check(models);
	assert.equal(cached.version, "1");
	assert.equal(cached.operation, "new");
	cached.version = "caller mutation";
	assert.equal((await svc.check(models)).version, "1");
	assert.equal(state.detects, 1);
});

test("模型目录交错请求按实例合并，不能串用另一目录的在途探针", async (t) => {
	const { state, svc, models } = fixture(t);
	const gate = deferred<Status>(); state.detect = () => gate.promise;
	const other = {} as PiModels;
	const a = svc.check(models), b = svc.check(other);
	assert.notEqual(a, b);
	assert.equal(svc.check(models), a);
	assert.equal(svc.check(other), b);
	assert.equal(state.detects, 2);
	gate.resolve({ installed: false, loggedIn: false });
	await Promise.all([a, b]);
});

test("默认 TTL 为 30 秒，缓存访问不续期；可设 TTL=0 逐次检测", async (t) => {
	let now = 100_000;
	t.mock.method(Date, "now", () => now);
	const { state, svc, models } = fixture(t);
	await svc.check(models);
	now += 29_999; await svc.check(models); assert.equal(state.detects, 1);
	now++; await svc.check(models); assert.equal(state.detects, 2);
	const zero = fixture(t, 0);
	await zero.svc.check(zero.models); await zero.svc.check(zero.models);
	assert.equal(zero.state.detects, 2);
});

test("busy 状态永不探测/刷新/缓存，也不注销原渠道；结束后取新结果", async (t) => {
	const { state, svc, models } = fixture(t);
	await svc.check(models);
	state.busy = { installed: true, loggedIn: false, statusPending: true };
	assert.equal((await svc.check(models)).statusPending, true);
	state.extra = "switching";
	assert.equal((await svc.check(models, true)).operation, "switching");
	assert.equal(state.detects, 1); assert.equal(state.invalidations, 0);
	assert.equal(state.disposes, 0);
	state.busy = undefined; state.status.version = "new-account";
	assert.equal((await svc.check(models)).version, "new-account");
	assert.equal(state.detects, 2);
});

test("未安装/未登录的 busy 快照不能污染随后普通检测", async (t) => {
	const { state, svc, models } = fixture(t);
	state.busy = { installed: false, loggedIn: false, statusPending: true };
	await svc.check(models);
	assert.equal(state.detects, 0); assert.equal(state.registers, 0);
	state.busy = undefined;
	assert.equal((await svc.check(models)).registered, true);
	assert.equal(state.detects, 1);
});

test("换命令路径或 models 实例均不命中旧缓存；移除命令立即注销", async (t) => {
	const { state, svc, models, removed } = fixture(t);
	await svc.check(models);
	state.cmd = "new-cli"; await svc.check(models);
	assert.equal(state.detects, 2);
	const other = { unregisterProvider() {} } as unknown as PiModels;
	assert.equal((await svc.check(other)).registered, true);
	assert.equal(state.detects, 3); assert.equal(state.registers, 2);
	await svc.check(models);
	assert.equal(state.registers, 3);
	state.cmd = null;
	const missing = await svc.check(models);
	assert.equal(missing.installed, false); assert.equal(missing.registered, false);
	assert.deepEqual(removed, ["cache-test"]);
});

test("recheck 失效、刷新已注册目录并广播；登出时注销；公开 invalidate 与操作也清缓存", async (t) => {
	const { state, svc, models, removed } = fixture(t);
	const events: string[] = [];
	const off = bus.on((e) => { if (e.type === "models.changed" && e.provider === svc.id) events.push(e.type); });
	t.after(off);
	await svc.check(models);
	state.status.version = "2";
	assert.equal((await svc.check(models, true)).version, "2");
	assert.equal(state.refreshes, 1); assert.equal(state.invalidations, 1); assert.equal(events.length, 2);
	await svc.check(models); assert.equal(state.detects, 2);
	svc.invalidate(); await svc.check(models);
	assert.equal(state.detects, 3);
	assert.deepEqual(await svc.actions!.login(), { started: true });
	await svc.check(models); assert.equal(state.detects, 4);
	state.status.loggedIn = false;
	assert.equal((await svc.check(models, true)).registered, false);
	assert.deepEqual(removed, [svc.id]); assert.equal(events.length, 3);
});

test("启动 ensure 的探测结果预热缓存，不重复调用检测", async (t) => {
	const { state, svc, models } = fixture(t);
	assert.equal(await svc.ensure(models), true);
	assert.equal((await svc.check(models)).registered, true);
	assert.equal(state.detects, 1);
});

test("注册失败后的缓存命中仍 ensure，不会把失败固定 30 秒", async (t) => {
	const { state, svc, models } = fixture(t);
	t.mock.method(console, "error", () => {});
	state.failRegister = true;
	assert.equal((await svc.check(models)).registered, false);
	state.failRegister = false;
	assert.equal((await svc.check(models)).registered, true);
	assert.equal(state.detects, 1); assert.equal(state.registers, 2);
});

test("强制 recheck 覆盖旧慢探针，旧结果不得复活已退出渠道或覆盖新缓存", async (t) => {
	const { state, svc, models } = fixture(t);
	const gate = deferred<Status>();
	state.detect = () => gate.promise;
	const old = svc.check(models);
	state.detect = undefined; state.status.loggedIn = false;
	const fresh = await svc.check(models, true);
	assert.equal(fresh.loggedIn, false);
	gate.resolve({ installed: true, loggedIn: true, version: "stale" });
	await old;
	assert.equal((await svc.check(models)).loggedIn, false);
	assert.equal(state.detects, 2); assert.equal(state.registers, 0);
});

test("检测异常不缓存 rejected Promise，下次可恢复；dispose 后旧探测不能注册", async (t) => {
	const { state, svc, models } = fixture(t);
	state.detect = async () => { throw new Error("synthetic detect failure"); };
	await assert.rejects(svc.check(models), /synthetic/);
	state.detect = undefined;
	assert.equal((await svc.check(models)).registered, true);
	const next = fixture(t), gate = deferred<Status>();
	next.state.detect = () => gate.promise;
	const pending = next.svc.check(next.models);
	next.svc.dispose(); gate.resolve(next.state.status);
	assert.equal((await pending).registered, false);
	assert.equal(next.state.registers, 0);
});
