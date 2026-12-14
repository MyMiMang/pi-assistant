import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AsrLeaseManager,
	MAX_PENDING_SEGMENTS,
	VoiceInputController,
	type VoiceCaptureHandle,
	type VoiceControllerDeps,
	type VoiceSegment,
} from "../../../apps/web/src/voice-input.ts";
import { RATE, speech, silence } from "./voice-samples.ts";

// ---------------------------------------------------------------- 控制器（增量）
function fakeStream() {
	const track = {
		stopped: false,
		stop() {
			this.stopped = true;
		},
	};
	return { stream: { getTracks: () => [track] } as unknown as MediaStream, track };
}

interface IncCalls {
	getUserMedia: number;
	transcribe: number;
	requestIds: string[];
	providerModels: { provider: string; model: string }[];
	concurrent: number;
	maxConcurrent: number;
	captureStop: number;
}

function incDeps(over: Partial<VoiceControllerDeps> & { sampleRate?: number; transcribeImpl?: (i: { requestId: string; signal: AbortSignal }) => Promise<{ text: string }> } = {}) {
	const { stream, track } = fakeStream();
	const calls: IncCalls = { getUserMedia: 0, transcribe: 0, requestIds: [], providerModels: [], concurrent: 0, maxConcurrent: 0, captureStop: 0 };
	let emit: ((c: Float32Array) => void) | null = null;
	const d: VoiceControllerDeps = {
		getUserMedia: async () => {
			calls.getUserMedia++;
			return stream;
		},
		startCapture: async (_s, onData): Promise<VoiceCaptureHandle> => {
			emit = onData;
			return { sampleRate: over.sampleRate ?? RATE, stop: () => { calls.captureStop++; } };
		},
		transcribe: async (i) => {
			calls.transcribe++;
			calls.requestIds.push(i.requestId);
			calls.providerModels.push({ provider: i.provider, model: i.model });
			calls.concurrent++;
			calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent);
			try {
				if (over.transcribeImpl) return await over.transcribeImpl(i);
				return { text: `段${calls.transcribe}` };
			} finally {
				calls.concurrent--;
			}
		},
		...over,
	};
	return { d, calls, track, feed: (c: Float32Array) => emit?.(c) };
}

const tick = (ms = 8) => new Promise((r) => setTimeout(r, ms));

test("增量控制器：有声+停顿 → 每段一次请求、段序正确、每段唯一 requestId", async () => {
	const { d, calls, feed } = incDeps();
	const segs: VoiceSegment[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s) });
	await c.start({ provider: "p", model: "m", anchor: 5, incremental: true, conversationId: "c1" });
	feed(speech(1000));
	feed(silence(800));
	await tick();
	feed(speech(1000));
	feed(silence(800));
	await tick();
	assert.equal(calls.transcribe, 2);
	assert.deepEqual(segs.map((s) => s.index), [0, 1]);
	assert.equal(new Set(calls.requestIds).size, 2, "每段 requestId 唯一");
	assert.equal(calls.maxConcurrent, 1, "同一时刻最多 1 个在途");
	await c.stop();
	assert.deepEqual(segs.map((s) => s.index), [0, 1]);
});

test("增量控制器：停止只等「在途 + 尾段」，不整段重传；尾段不丢", async () => {
	const { d, calls, feed } = incDeps();
	const segs: VoiceSegment[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1200)); // 没有停顿 → 只有尾段
	await c.stop();
	assert.equal(calls.transcribe, 1, "只转写尾段一次，不整段重传");
	assert.equal(segs.length, 1);
	assert.equal(c.getState(), "idle");
});

test("增量控制器：慢模型积压时不合新段（有界队列），不丢音频", async () => {
	let release: (() => void) | null = null;
	const first = new Promise<void>((r) => {
		release = r;
	});
	const { d, calls, feed } = incDeps({
		transcribeImpl: async ({ signal }) => {
			await first;
			if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
			return { text: "ok" };
		},
	});
	const progress: number[] = [];
	const c = new VoiceInputController(d, { onProgress: (p) => progress.push(p.pending) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800)); // 段 1 → 在途（被 first 挂住）
	await tick();
	feed(speech(1000));
	feed(silence(800)); // 段 2 → 等待队列
	await tick();
	feed(speech(1000));
	feed(silence(800)); // 积压 → 应合进段 2，不再新增
	await tick();
	assert.ok(c.progress().pending + c.progress().inflight <= MAX_PENDING_SEGMENTS, `队列应 <= ${MAX_PENDING_SEGMENTS}`);
	assert.equal(c.progress().backlog, true, "积压时应显式标记 backlog");
	release!();
	await tick(20);
	await c.stop();
	assert.equal(calls.maxConcurrent, 1);
	assert.ok(calls.transcribe >= 2);
});

test("增量控制器：取消丢弃未应用结果，不发新请求（草稿由调用方保留）", async () => {
	let release: (() => void) | null = null;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const { d, calls, feed } = incDeps({
		transcribeImpl: async () => {
			await gate;
			return { text: "不应出现" };
		},
	});
	const segs: VoiceSegment[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800)); // 段 1 在途
	await tick();
	const before = calls.transcribe;
	feed(speech(1000));
	feed(silence(800)); // 段 2 进等待
	c.cancel();
	release!();
	await tick(20);
	assert.equal(segs.length, 0, "取消后不应用任何结果");
	assert.equal(calls.transcribe, before, "取消后不再发新请求");
	assert.equal(c.getState(), "idle");
});

test("增量控制器：单段失败有界重试；最终失败保留可重试，且只重发失败段", async () => {
	let attempt = 0;
	const { d, calls, feed } = incDeps({
		maxSegmentRetries: 2,
		sleep: async () => {},
		transcribeImpl: async () => {
			attempt++;
			if (attempt <= 2) throw new Error("asr_upstream_error 服务返回 502");
			return { text: "第二次成功" };
		},
	});
	const segs: VoiceSegment[] = [];
	const errors: string[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s), onError: (e) => errors.push(e.code) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800));
	await tick(20);
	assert.equal(segs.length, 1, "重试后成功");
	assert.equal(calls.transcribe, 3, "首次 + 2 次重试");
	assert.equal(errors.length, 0);
	await c.stop(); // 清定时器 / 收尾

	// 一直失败：有界重试后进入失败列表，错误可见；retryFailed 只重发失败段
	let failAttempt = 0;
	const { d: d2, calls: calls2, feed: feed2 } = incDeps({
		maxSegmentRetries: 1,
		sleep: async () => {},
		transcribeImpl: async () => {
			failAttempt++;
			throw new Error("asr_upstream_error 服务返回 502");
		},
	});
	const segs2: VoiceSegment[] = [];
	const errors2: string[] = [];
	const c2 = new VoiceInputController(d2, { onSegment: (s) => segs2.push(s), onError: (e) => errors2.push(e.code) });
	await c2.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed2(speech(1000));
	feed2(silence(800));
	await tick(20);
	await c2.stop();
	assert.equal(segs2.length, 0);
	assert.deepEqual(errors2, ["asr_segment_failed"]);
	assert.equal(c2.progress().failed, 1);
	// 重试：仍然失败 → 仍在失败列表；请求次数增加但不无限
	const beforeRetry = calls2.transcribe;
	await c2.retryFailed();
	assert.ok(calls2.transcribe > beforeRetry);
	assert.equal(c2.progress().failed, 1);
});

test("增量控制器：批量模式（云端）仍是一次整段请求，不受分段影响", async () => {
	const { d, calls, feed } = incDeps();
	const results: string[] = [];
	const c = new VoiceInputController(d, { onResult: (r) => results.push(r.text) });
	await c.start({ provider: "p", model: "m", anchor: 0 }); // 不传 incremental
	feed(speech(1000));
	feed(silence(800));
	feed(speech(1000));
	await c.stop();
	assert.equal(calls.transcribe, 1, "云端保持整段一次请求");
	assert.equal(results.length, 1);
});

test("增量控制器：页面隐藏 → 停轨道 + 取消，不发送", async () => {
	const { d, calls, track, feed } = incDeps();
	const c = new VoiceInputController(d, {});
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000)); // 没停顿，尚未成段
	c.onHidden();
	await tick();
	assert.equal(calls.transcribe, 0);
	assert.equal(track.stopped, true);
	assert.equal(c.getState(), "idle");
});

test("控制器：打开采集期间被取消（隐藏 / 切会话 / 换来源）→ 不被复活成 recording，停掉刚拿到的采集", async () => {
	// 回归：startCapture 是 await 的，取消可能发生在它 in-flight 时；若之后不重新校验状态，
	// 会 set("recording") 复活一个已取消、轨道已停、定时器已清的会话。
	let releaseCapture: (() => void) | null = null;
	const gate = new Promise<void>((r) => {
		releaseCapture = r;
	});
	let captureStop = 0;
	const { stream, track } = fakeStream();
	const d: VoiceControllerDeps = {
		getUserMedia: async () => stream,
		startCapture: async (_s, _onData): Promise<VoiceCaptureHandle> => {
			await gate;
			return { sampleRate: RATE, stop: () => { captureStop++; } };
		},
		transcribe: async () => ({ text: "x" }),
	};
	const c = new VoiceInputController(d, {});
	const started = c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	await tick();
	assert.equal(c.getState(), "preparing", "应卡在打开采集阶段");
	c.cancel(); // 采集还没就绪时取消
	releaseCapture!();
	await started;
	await tick();
	assert.equal(c.getState(), "idle", "取消后不得被 startCapture 回调复活成 recording");
	assert.equal(track.stopped, true, "轨道应已停");
	assert.equal(captureStop, 1, "刚拿到的采集要被停掉");
});

test("批量（云端）控制器：整段转写中途取消 → 保持 idle、不误报 error", async () => {
	// 回归：cancel() 会 abort 并置空 this.abort；旧代码在 await 之后读 this.abort.signal 会抛 TypeError，
	// 被 catch 当成失败 → 取消后反而进入 error 并弹错误。
	const { d, feed } = incDeps({
		transcribeImpl: async ({ signal }) =>
			new Promise<{ text: string }>((_res, rej) => {
				const fail = () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
				if (signal.aborted) return fail();
				signal.addEventListener("abort", fail, { once: true });
			}),
	});
	const errors: string[] = [];
	const c = new VoiceInputController(d, { onError: (e) => errors.push(e.code) });
	await c.start({ provider: "p", model: "m", anchor: 0 });
	feed(speech(500));
	const stopping = c.stop();
	await tick();
	c.cancel();
	await stopping;
	await tick();
	assert.equal(c.getState(), "idle");
	assert.deepEqual(errors, [], "取消不该产生错误提示");
});

// ---------------------------------------------------------------- F1 保序：失败段之后的成功段不提前进草稿
test("增量控制器：前段失败时后段不提前进草稿；重试成功后按语音原序补上（F1）", async () => {
	let n = 0;
	const { d, calls, feed } = incDeps({
		maxSegmentRetries: 0,
		sleep: async () => {},
		transcribeImpl: async () => {
			n++;
			if (n === 1) throw new Error("asr_upstream_error 服务返回 502"); // 段 0 失败
			return { text: `文字${n}` }; // 段 1 成功（call2）、重试段 0 成功（call3）
		},
	});
	const segs: VoiceSegment[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800)); // 段 0 → 失败
	await tick(20);
	feed(speech(1000));
	feed(silence(800)); // 段 1 → 成功，但必须保序暂缓（不得变成「段1」先进草稿）
	await tick(20);
	assert.equal(segs.length, 0, "段 0 失败时，段 1 不得提前进草稿");
	assert.equal(c.progress().failed, 1);
	assert.equal(c.progress().held, 1, "段 1 应作为 held 等待按序补上");
	await c.stop(); // 用户停止：失败段与 held 保留
	assert.equal(segs.length, 0);
	assert.equal(c.progress().held, 1);
	await c.retryFailed(); // 重试段 0 → 成功后 段 0、段 1 按原序补上（不是「段1段0」）
	assert.deepEqual(segs.map((s) => s.index), [0, 1]);
	assert.deepEqual(segs.map((s) => s.text), ["文字3", "文字2"]);
	assert.equal(c.progress().held, 0);
	assert.equal(c.progress().failed, 0);
	assert.equal(calls.maxConcurrent, 1);
});

test("增量控制器：多个空洞按 index 升序重试，held 一次按序补齐（F1）", async () => {
	let n = 0;
	const fail = new Set([1, 3]); // call1=段0失败、call3=段2失败
	const { d, feed } = incDeps({
		maxSegmentRetries: 0,
		sleep: async () => {},
		transcribeImpl: async () => {
			n++;
			if (fail.has(n)) throw new Error("asr_upstream_error x");
			return { text: `t${n}` };
		},
	});
	const segs: VoiceSegment[] = [];
	const c = new VoiceInputController(d, { onSegment: (s) => segs.push(s) });
	await c.start({ provider: "p", model: "m", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800)); // 段 0 失败（call1）
	await tick(20);
	feed(speech(1000));
	feed(silence(800)); // 段 1 成功（call2）→ held
	await tick(20);
	feed(speech(1000));
	feed(silence(800)); // 段 2 失败（call3）
	await tick(20);
	assert.equal(segs.length, 0, "有空洞时后续段一律不进草稿");
	assert.equal(c.progress().failed, 2);
	assert.equal(c.progress().held, 1);
	await c.stop();
	await c.retryFailed(); // 重试 [0,2]：0 成功（call4）→ 补 0、1；2 成功（call5）
	assert.deepEqual(segs.map((s) => s.index), [0, 1, 2]);
	assert.deepEqual(segs.map((s) => s.text), ["t4", "t2", "t5"]);
	assert.equal(c.progress().failed, 0);
	assert.equal(c.progress().held, 0);
});

test("增量控制器：重试失败段仍用同一 provider / model（不另切云 / 模型）（F7）", async () => {
	let n = 0;
	const { d, calls, feed } = incDeps({
		maxSegmentRetries: 0,
		sleep: async () => {},
		transcribeImpl: async () => {
			n++;
			if (n === 1) throw new Error("asr_upstream_error x");
			return { text: "ok" };
		},
	});
	const c = new VoiceInputController(d, {});
	await c.start({ provider: "local-sensevoice", model: "sensevoice-small-int8", anchor: 0, incremental: true });
	feed(speech(1000));
	feed(silence(800));
	await tick(20);
	await c.stop();
	await c.retryFailed();
	assert.ok(calls.providerModels.length >= 2);
	for (const pm of calls.providerModels) {
		assert.deepEqual(pm, { provider: "local-sensevoice", model: "sensevoice-small-int8" }, "重试必须复用原来源，不切云 / 不换模型");
	}
});

// ---------------------------------------------------------------- F4 / F7 录音租约管理器
test("AsrLeaseManager：并发 begin 只保留最新租约，迟到 / 被覆盖的旧租约立即释放（F4）", async () => {
	const acquired: string[] = [];
	const released: string[] = [];
	let resolveFirst: ((id: string) => void) | null = null;
	const m = new AsrLeaseManager({
		acquire: (_p, _model) => {
			acquired.push(`${_p}/${_model}`);
			if (acquired.length === 1) return new Promise<string>((r) => { resolveFirst = r; });
			return Promise.resolve(`lease-${acquired.length}`);
		},
		release: (id) => { released.push(id); },
	});
	m.begin("local-sensevoice", "sensevoice-small-int8");
	m.begin("local-sensevoice", "sensevoice-small-int8"); // 第二次 begin：第一个 entry 作废
	resolveFirst!("lease-1"); // 第一个 acquire 迟到 resolve → 必须被回收，不能泄漏
	await tick();
	assert.deepEqual(released, ["lease-1"], "被覆盖 / 迟到的租约必须释放，否则服务端计数不归零");
	assert.equal(m.id, "lease-2");
	m.end();
	assert.deepEqual(released, ["lease-1", "lease-2"]);
	assert.equal(m.id, null);
});

test("AsrLeaseManager：end 后重试 begin 重新获取租约；end 后迟到的 acquire 也被回收（F7）", async () => {
	const released: string[] = [];
	let n = 0;
	const m = new AsrLeaseManager({ acquire: async () => `lease-${++n}`, release: (id) => { released.push(id); } });
	m.begin("p", "m");
	await tick();
	assert.equal(m.id, "lease-1");
	m.end(); // 停止 / 取消：释放租约
	await tick();
	assert.deepEqual(released, ["lease-1"]);
	// 停止后超过 idle TTL（默认 90s）再点重试：重新 begin 拿新租约，模型不会被 idle 卸载
	m.begin("p", "m");
	await tick();
	assert.equal(m.id, "lease-2", "重试应重新拿到租约");
	m.end();
	assert.deepEqual(released, ["lease-1", "lease-2"]);

	// acquire 还没 resolve 就 end → 迟到的 id 也要释放
	const released2: string[] = [];
	let resolveLate: ((id: string) => void) | null = null;
	const m2 = new AsrLeaseManager({ acquire: () => new Promise<string>((r) => { resolveLate = r; }), release: (id) => { released2.push(id); } });
	m2.begin("p", "m");
	m2.end();
	resolveLate!("lease-late");
	await tick();
	assert.deepEqual(released2, ["lease-late"]);
	assert.equal(m2.id, null);
});
