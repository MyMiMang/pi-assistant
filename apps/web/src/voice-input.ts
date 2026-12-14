/**
 * 语音输入（输入栏语音→文字草稿）的**纯逻辑**门面与控制器。
 *
 * 底层音频/音量/重采样在 `voice/audio.ts`，停顿分段在 `voice/segmenter.ts`，
 * 草稿合并与租约在 `voice/draft.ts`；本文件保留全部既有对外导出签名，提供 `VoiceInputController`。
 */
import {
	DEFAULT_MAX_DURATION_MS,
	LevelMeter,
	TARGET_SAMPLE_RATE,
	concatFloat32,
	encodeWav16,
	pcm16FromFloat32,
	resampleTo16k,
	segmentToPcm16,
	voiceErrorFrom,
	type VoiceError,
	type VoiceState,
} from "./voice/audio.ts";
import { SpeechSegmenter, type SpeechSegmentRange } from "./voice/segmenter.ts";

export * from "./voice/audio.ts";
export * from "./voice/segmenter.ts";
export * from "./voice/draft.ts";

// ------------------------------------------------------------------ 控制器
export interface VoiceStartOptions {
	provider: string;
	model: string;
	language?: string;
	agentId?: string;
	conversationId?: string;
	/** 开始录制时的光标锚点。 */
	anchor: number;
	/**
	 * 分段增量（本地 ASR 用；云端保持整段一次请求，避免每个分段都算一次最小计费）。
	 * 缺省 false = 旧的整段批量行为。
	 */
	incremental?: boolean;
}

export interface VoiceResult {
	text: string;
	requestId: string;
	anchor: number;
	agentId?: string;
	conversationId?: string;
}

/** 一段已确认的增量转写结果（按 index 有序）。 */
export interface VoiceSegment {
	text: string;
	index: number;
	requestId: string;
	anchor: number;
	agentId?: string;
	conversationId?: string;
}

export interface VoiceProgress {
	/** 等待转写的段数 */
	pending: number;
	/** 正在转写的段（0 / 1） */
	inflight: number;
	/** 已失败的段数 */
	failed: number;
	/** 是否因为转写跟不上而合段（继续录音、不丢音频） */
	backlog: boolean;
	/** 前面有失败段时，已成功但因**保序**暂缓显示、等重试成功后按原序补上的段数 */
	held: number;
	/** 是否原生流式会话（`NativeVoiceController`）；缺省 false = 整段批量 / 分段增量。 */
	stream?: boolean;
}

export interface VoiceCaptureHandle {
	/** 实际采样率（来自 AudioContext.sampleRate）；非 16000 会真重采样。 */
	sampleRate: number;
	stop: () => void;
}

export interface VoiceControllerDeps {
	getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
	/** 开始采集 PCM；回调收到 Float32 分片（原始采样率）。 */
	startCapture: (stream: MediaStream, onData: (chunk: Float32Array) => void) => Promise<VoiceCaptureHandle>;
	transcribe: (input: { audio: Uint8Array; requestId: string; provider: string; model: string; language?: string; signal: AbortSignal }) => Promise<{ text: string }>;
	maxDurationMs?: number;
	createRequestId?: () => string;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
	/** 重试等待（默认 setTimeout）；测试可注入。 */
	sleep?: (ms: number) => Promise<void>;
	/** 每段最多重试次数（默认 3）。 */
	maxSegmentRetries?: number;
}

export interface VoiceEvents {
	onState?: (s: VoiceState) => void;
	/** 整段批量结果（非增量模式）。 */
	onResult?: (r: VoiceResult) => void;
	/** 增量模式下每段确认后回调（按 index 有序）。 */
	onSegment?: (s: VoiceSegment) => void;
	onError?: (e: VoiceError) => void;
	/** 转写请求已发出（用于测试「取消 0 次 / 停止 1 次」）。 */
	onRequest?: (requestId: string) => void;
	/** 真实音量（0..1，已平滑限频）。 */
	onLevel?: (level: number) => void;
	/** 分段进度（等待 / 在途 / 失败 / 是否积压）。 */
	onProgress?: (p: VoiceProgress) => void;
	/** 增量模式下一句话都没识别到（不是错误，UI 给一句提示）。 */
	onNoSpeech?: () => void;
}

/** 有界的等待队列上限：到上限就合段（不合新段），避免慢模型无限积压。 */
export const MAX_PENDING_SEGMENTS = 2;
/** 段重试退避（毫秒）；只在「本段」上有界重试，绝不整段重传。 */
export const SEGMENT_RETRY_DELAYS = [400, 1200, 2400];
/** 会被重试的错误码（本地模型冷启动 / 忙 / 网络抖动；配置类错误不重试）。 */
const RETRYABLE_CODES = new Set(["asr_busy", "asr_timeout", "asr_upstream_error", "network", "unknown", "asr_not_configured"]);
/** 太短的分段不单独发请求（<80ms 的 16k PCM 基本是静音残留）。 */
const MIN_SEGMENT_PCM_SAMPLES = Math.round((TARGET_SAMPLE_RATE * 80) / 1000);

interface SegmentTask {
	index: number;
	requestId: string;
	pcm: Int16Array;
}

/**
 * 录音 → 转写控制器。状态机：idle → preparing → recording → transcribing → finish/error。
 * 取消 / 切对话 / 页面隐藏：停轨道 + abort，**不发转写请求 / 丢弃未应用结果**。
 *
 * 增量模式（`incremental:true`，本地 ASR）：边说边分段转写，最多 1 个在途、等待队列有界；
 * 停止时 flush 尾段并只等「在途 + 尾段」，**不整段重传**。
 */
export class VoiceInputController {
	private state: VoiceState = "idle";
	private stream: MediaStream | null = null;
	private capture: VoiceCaptureHandle | null = null;
	private chunks: Float32Array[] = [];
	private opts: VoiceStartOptions | null = null;
	private timer: unknown;
	private abort: AbortController | null = null;

	// 增量状态
	private sampleRate: number | null = null;
	private segmenter: SpeechSegmenter | null = null;
	private meter = new LevelMeter();
	private raw: Float32Array[] = [];
	private rawCache: Float32Array | null = null;
	private pendingSeg: Float32Array[] = [];
	private waiting: SegmentTask[] = [];
	private inflight: SegmentTask | null = null;
	private failedTasks: SegmentTask[] = [];
	private segIndex = 0;
	/** 下一个应进入草稿的段 index（按语音原序发射）。 */
	private nextEmitIndex = 0;
	/** 已成功但因前面有失败段而暂缓发射的段（index → 结果）。 */
	private held = new Map<number, VoiceSegment>();
	private runAbort: AbortController | null = null;
	private gen = 0;
	private drainWaiters: (() => void)[] = [];

	constructor(
		private deps: VoiceControllerDeps,
		private events: VoiceEvents = {},
	) {}

	getState(): VoiceState {
		return this.state;
	}

	private set(s: VoiceState) {
		this.state = s;
		this.events.onState?.(s);
	}

	/** 是否正在录音 / 准备中（UI 据此显示停止 / 取消）。 */
	isActive(): boolean {
		return this.state === "preparing" || this.state === "recording";
	}

	/** 增量进度（供 UI 显示「还有几段」）。 */
	progress(): VoiceProgress {
		return {
			pending: this.waiting.length,
			inflight: this.inflight ? 1 : 0,
			failed: this.failedTasks.length,
			backlog: this.segmenter?.isBackpressured() ?? false,
			held: this.held.size,
		};
	}

	async start(opts: VoiceStartOptions): Promise<void> {
		if (this.isActive() || this.state === "transcribing") return;
		this.resetRun();
		this.gen++;
		this.opts = opts;
		this.chunks = [];
		this.set("preparing");
		let stream: MediaStream;
		try {
			stream = await this.deps.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
		} catch (e) {
			this.set("error");
			this.events.onError?.(voiceErrorFrom(e));
			return;
		}
		if (this.state !== "preparing") {
			for (const t of stream.getTracks()) t.stop();
			return;
		}
		this.stream = stream;
		try {
			this.capture = await this.deps.startCapture(stream, (c) => this.onData(c));
		} catch (e) {
			this.releaseStream();
			this.set("error");
			this.events.onError?.(voiceErrorFrom(e));
			return;
		}
		if (this.state !== "preparing") {
			this.capture.stop();
			this.capture = null;
			this.releaseStream();
			return;
		}
		this.sampleRate = this.capture.sampleRate;
		if (this.opts.incremental) {
			this.segmenter = new SpeechSegmenter(this.sampleRate);
			const buffered = this.pendingSeg;
			this.pendingSeg = [];
			for (const c of buffered) this.feedSegmenter(c);
		}
		this.set("recording");
		const max = this.deps.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
		const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.timer = setTimer(() => void this.stop(), max);
	}

	private onData(chunk: Float32Array): void {
		if (!chunk.length) return;
		if (!this.opts?.incremental) this.chunks.push(chunk);
		const lvl = this.meter.push(chunk);
		if (lvl !== null) this.events.onLevel?.(lvl);
		if (!this.opts?.incremental) return;
		if (!this.segmenter) {
			this.pendingSeg.push(chunk);
			return;
		}
		this.feedSegmenter(chunk);
	}

	private feedSegmenter(chunk: Float32Array): void {
		this.raw.push(chunk);
		this.rawCache = null;
		for (const range of this.segmenter!.push(chunk)) this.enqueueRange(range);
	}

	private rawBuffer(): Float32Array {
		if (!this.rawCache) this.rawCache = concatFloat32(this.raw);
		return this.rawCache;
	}

	private enqueueRange(range: SpeechSegmentRange): void {
		if (!this.sampleRate) return;
		const pcm = segmentToPcm16(this.rawBuffer(), this.sampleRate, range.startIn, range.endIn);
		if (pcm.length < MIN_SEGMENT_PCM_SAMPLES) return;
		this.waiting.push({ index: this.segIndex++, requestId: this.newRequestId(), pcm });
		this.syncBackpressure();
		void this.pump();
	}

	private syncBackpressure(): void {
		const backlog = this.waiting.length + (this.inflight ? 1 : 0);
		this.segmenter?.setBackpressure(backlog >= MAX_PENDING_SEGMENTS);
		this.events.onProgress?.(this.progress());
	}

	private newRequestId(): string {
		return (this.deps.createRequestId ?? (() => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`))();
	}

	private get sleep(): (ms: number) => Promise<void> {
		return this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	}

	/**
	 * 按 index 保序发射：只有「下一个应发的段」才立刻进草稿；若前面有失败段，
	 * 后续成功段先放进 held，等失败段重试成功后**按语音原序**一次补上（不乱序、不丢文本）。
	 */
	private emitOrdered(seg: VoiceSegment): void {
		if (seg.index !== this.nextEmitIndex) {
			this.held.set(seg.index, seg);
			return;
		}
		this.events.onSegment?.(seg);
		this.nextEmitIndex = seg.index + 1;
		for (let next = this.held.get(this.nextEmitIndex); next; next = this.held.get(this.nextEmitIndex)) {
			this.held.delete(this.nextEmitIndex);
			this.events.onSegment?.(next);
			this.nextEmitIndex++;
		}
	}

	/** 单并发地转写等待队列；每段唯一 requestId，重试只针对本段。 */
	private async pump(): Promise<void> {
		if (this.inflight || this.waiting.length === 0 || !this.opts) return;
		const gen = this.gen;
		const task = this.waiting.shift()!;
		const opts = this.opts;
		this.inflight = task;
		this.syncBackpressure();
		const audio = encodeWav16(task.pcm, TARGET_SAMPLE_RATE);
		const maxRetries = this.deps.maxSegmentRetries ?? SEGMENT_RETRY_DELAYS.length;
		this.events.onRequest?.(task.requestId);
		let attempt = 0;
		for (;;) {
			this.runAbort = new AbortController();
			try {
				const out = await this.deps.transcribe({ audio, requestId: task.requestId, provider: opts.provider, model: opts.model, language: opts.language, signal: this.runAbort.signal });
				if (gen !== this.gen) return;
				this.inflight = null;
				this.runAbort = null;
				this.emitOrdered({ text: out.text, index: task.index, requestId: task.requestId, anchor: opts.anchor, agentId: opts.agentId, conversationId: opts.conversationId });
				break;
			} catch (e) {
				if (gen !== this.gen || this.runAbort?.signal.aborted) {
					this.inflight = null;
					this.runAbort = null;
					return;
				}
				const err = voiceErrorFrom(e);
				this.runAbort = null;
				if (attempt < maxRetries && RETRYABLE_CODES.has(err.code)) {
					await this.sleep(SEGMENT_RETRY_DELAYS[Math.min(attempt, SEGMENT_RETRY_DELAYS.length - 1)]);
					if (gen !== this.gen) {
						this.inflight = null;
						return;
					}
					attempt++;
					continue;
				}
				this.inflight = null;
				this.failedTasks.push(task);
				const heldNote = this.held.size ? `，后面 ${this.held.size} 段已识别、重试后按顺序补上` : "，已保留可重试";
				this.events.onError?.({ code: "asr_segment_failed", message: `有一段没转写成功（${err.message}）${heldNote}` });
				break;
			}
		}
		this.syncBackpressure();
		if (!this.inflight && this.waiting.length === 0) this.resolveDrain();
		void this.pump();
	}

	/** 停止并转写（用户点停止 / 到达最长时长）。 */
	async stop(): Promise<void> {
		if (this.state !== "recording" || !this.opts) return;
		const gen = this.gen;
		const clearTimer = this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
		clearTimer(this.timer);
		const opts = this.opts;
		this.capture?.stop();
		this.capture = null;
		this.releaseStream();

		if (opts.incremental) {
			const tail = this.segmenter?.flush() ?? null;
			if (tail) this.enqueueRange(tail);
			this.set("transcribing");
			await this.drain(gen);
			if (gen !== this.gen) return;
			if (this.segIndex === 0 && this.failedTasks.length === 0) this.events.onNoSpeech?.();
			this.set("finish");
			this.set("idle");
			this.clearBuffers(true);
			return;
		}

		const sampleRate = this.sampleRate ?? TARGET_SAMPLE_RATE;
		const chunks = this.chunks;
		this.chunks = [];
		this.set("transcribing");
		const pcm = pcm16FromFloat32(resampleTo16k(concatFloat32(chunks), sampleRate));
		const audio = encodeWav16(pcm, TARGET_SAMPLE_RATE);
		const requestId = this.newRequestId();
		const abort = new AbortController();
		this.abort = abort;
		this.events.onRequest?.(requestId);
		try {
			const out = await this.deps.transcribe({ audio, requestId, provider: opts.provider, model: opts.model, language: opts.language, signal: abort.signal });
			if (abort.signal.aborted) return;
			this.opts = null;
			this.set("finish");
			this.events.onResult?.({ text: out.text, requestId, anchor: opts.anchor, agentId: opts.agentId, conversationId: opts.conversationId });
			this.set("idle");
		} catch (e) {
			if (abort.signal.aborted) return;
			this.opts = null;
			this.set("error");
			this.events.onError?.(voiceErrorFrom(e));
		} finally {
			if (this.abort === abort) this.abort = null;
		}
	}

	/** 等「在途 + 等待队列」清空（增量停止用）。 */
	private drain(gen: number): Promise<void> {
		if (gen !== this.gen) return Promise.resolve();
		if (!this.inflight && this.waiting.length === 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.drainWaiters.push(resolve);
		});
	}

	private resolveDrain(): void {
		const waiters = this.drainWaiters;
		this.drainWaiters = [];
		for (const w of waiters) w();
	}

	/** 有界重试：只重发**失败的那几段**（已完成的绝不重传，避免重复计费）。 */
	async retryFailed(): Promise<void> {
		if (!this.failedTasks.length) return;
		const retry = [...this.failedTasks].sort((a, b) => a.index - b.index);
		this.waiting.unshift(...retry);
		this.failedTasks = [];
		this.set("transcribing");
		this.syncBackpressure();
		void this.pump();
		await this.drain(this.gen);
		if (this.state === "transcribing") {
			this.set("finish");
			this.set("idle");
		}
		this.clearBuffers(true);
	}

	/** 取消：丢弃录音与未应用结果，**不发起 / 不等待转写请求**；草稿与引用不动。 */
	cancel(): void {
		if (this.state === "idle" || this.state === "finish") return;
		this.gen++;
		const clearTimer = this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
		clearTimer(this.timer);
		this.capture?.stop();
		this.capture = null;
		this.releaseStream();
		this.abort?.abort();
		this.abort = null;
		this.runAbort?.abort();
		this.runAbort = null;
		this.opts = null;
		this.resetRun();
		this.resolveDrain();
		this.set("idle");
	}

	/** 页面隐藏 / 切后台 / 切对话：停轨道 + 取消（不发送）。 */
	onHidden(): void {
		if (this.isActive()) this.cancel();
	}

	private resetRun(): void {
		this.clearBuffers(false);
	}

	/** 清空本次录音的缓冲；`keepFailed` 时保留失败段（供「重试本段」）。 */
	private clearBuffers(keepFailed: boolean): void {
		this.chunks = [];
		this.sampleRate = null;
		this.segmenter = null;
		this.raw = [];
		this.rawCache = null;
		this.pendingSeg = [];
		this.waiting = [];
		this.inflight = null;
		if (!keepFailed) {
			this.failedTasks = [];
			this.held.clear();
			this.nextEmitIndex = 0;
		}
		this.segIndex = 0;
		this.meter.reset();
		this.events.onProgress?.({ pending: 0, inflight: 0, failed: this.failedTasks.length, backlog: false, held: this.held.size });
	}

	private releaseStream(): void {
		if (this.stream) for (const t of this.stream.getTracks()) t.stop();
		this.stream = null;
	}
}
