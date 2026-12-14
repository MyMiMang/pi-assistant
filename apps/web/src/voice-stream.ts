/**
 * 原生流式本地语音的**纯逻辑层**门面与会话控制器。
 *
 * 协议事件/句段模型与错误映射在 `voice/stream-protocol.ts`，流式重采样与分片在 `voice/stream-pacer.ts`；
 * 本文件保留全部既有对外导出签名，提供 `NativeVoiceController`。
 */
import {
	DEFAULT_MAX_DURATION_MS,
	LevelMeter,
	TARGET_SAMPLE_RATE,
	voiceErrorFrom,
	type VoiceCaptureHandle,
	type VoiceError,
	type VoiceProgress,
	type VoiceSegment,
	type VoiceStartOptions,
	type VoiceState,
} from "./voice-input.ts";
import { StreamPacer, StreamResampler, splitInt16 } from "./voice/stream-pacer.ts";
import {
	AsrStreamError,
	STREAM_BACKLOG_MS,
	STREAM_DEFAULT_MAX_CHUNK_BYTES,
	STREAM_DEFAULT_SESSION_MS,
	STREAM_MAX_CHUNK_MS,
	STREAM_MIN_CHUNK_MS,
	STREAM_OPEN_TIMEOUT_MS,
	VoiceStreamModel,
	streamFailureInfo,
	streamOpenError,
	type VoiceStreamOpen,
	type VoiceStreamTransport,
	type VoiceStreamUpdate,
} from "./voice/stream-protocol.ts";

export * from "./voice/stream-protocol.ts";
export * from "./voice/stream-pacer.ts";

// ------------------------------------------------------------------ 流会话控制器

export interface NativeVoiceDeps {
	getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
	/** 复用既有采集（16 kHz AudioWorklet / ScriptProcessor）；**不另建音频引擎**。 */
	startCapture: (stream: MediaStream, onData: (chunk: Float32Array) => void) => Promise<VoiceCaptureHandle>;
	openStream: VoiceStreamOpen;
	maxDurationMs?: number;
	createSessionId?: () => string;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
}

export interface NativeVoiceEvents {
	onState?: (s: VoiceState) => void;
	/** committed 增补（按语音原序）；UI 追加进草稿，**不自动发送**。 */
	onSegment?: (s: VoiceSegment) => void;
	/** 未确认尾部预览（就地状态行用；final 后为空）。 */
	onTentative?: (text: string) => void;
	onError?: (e: VoiceError) => void;
	onLevel?: (level: number) => void;
	onProgress?: (p: VoiceProgress) => void;
	onNoSpeech?: () => void;
}

const defaultSessionId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * 原生流式控制器。状态机与 `VoiceInputController` 一致：
 * `idle → preparing → recording → transcribing → finish/idle`（`error` 表示失败）。
 *
 * 生命周期：会话先就绪（短超时）再开采集；起步前后任何失败 / 取消 / 切来源 / 切会话 / 页面隐藏 / 卸载
 * 都释放轨道 + abort 会话（租约由 hook 统一释放）。停止只 flush 尾片并等 final，**不整段重识别**；失败保已确认文本。
 * 采集实际采样率非 16 k 时**真重采样**（`StreamResampler`），绝不把 48 k 当 16 k 发。
 */
export class NativeVoiceController {
	private state: VoiceState = "idle";
	private stream: MediaStream | null = null;
	private capture: VoiceCaptureHandle | null = null;
	private transport: VoiceStreamTransport | null = null;
	private pacer: StreamPacer | null = null;
	private resampler: StreamResampler | null = null;
	private model = new VoiceStreamModel();
	private meter = new LevelMeter();
	private opts: VoiceStartOptions | null = null;
	private timer: unknown;
	private gen = 0;
	private seq = 0;
	private captureRate = TARGET_SAMPLE_RATE;
	private sessionId = "";
	private maxChunkBytes = STREAM_DEFAULT_MAX_CHUNK_BYTES;
	private sessionMaxMs = STREAM_DEFAULT_SESSION_MS;
	private streamBusy = false;
	private streamWaiters: (() => void)[] = [];
	private gotSpeech = false;
	/** 采集回调可能在 `startCapture` 内同步触发：就绪前先缓冲，避免丢首批音频 / 用错采样率。 */
	private ready = false;
	private preReady: Float32Array[] = [];

	constructor(
		private deps: NativeVoiceDeps,
		private events: NativeVoiceEvents = {},
	) {}

	getState(): VoiceState {
		return this.state;
	}

	isActive(): boolean {
		return this.state === "preparing" || this.state === "recording";
	}

	/** 单帧最大样点数（受服务端 `maxChunkBytes` 与 400 ms 双约束）。 */
	private get maxFrameSamples(): number {
		const byBytes = Math.floor(this.maxChunkBytes / 2);
		return Math.max(1, Math.min(Math.round((TARGET_SAMPLE_RATE * STREAM_MAX_CHUNK_MS) / 1000), byBytes));
	}

	private get minFrameSamples(): number {
		return Math.max(1, Math.min(Math.round((TARGET_SAMPLE_RATE * STREAM_MIN_CHUNK_MS) / 1000), this.maxFrameSamples));
	}

	progress(): VoiceProgress {
		const min = this.minFrameSamples;
		const buffered = this.pacer?.bufferedSamples ?? 0;
		return {
			pending: Math.floor(buffered / min),
			inflight: this.streamBusy ? 1 : 0,
			failed: 0,
			backlog: buffered > Math.round((TARGET_SAMPLE_RATE * STREAM_BACKLOG_MS) / 1000),
			held: 0,
			stream: true,
		};
	}

	private set(s: VoiceState): void {
		this.state = s;
		this.events.onState?.(s);
	}

	private get clearTimer(): (t: unknown) => void {
		return this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
	}

	private get setTimer(): (fn: () => void, ms: number) => unknown {
		return this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	}

	async start(opts: VoiceStartOptions): Promise<void> {
		if (this.isActive() || this.state === "transcribing") return;
		this.resetRun();
		this.gen++;
		const gen = this.gen;
		this.opts = opts;
		this.sessionId = (this.deps.createSessionId ?? defaultSessionId)();
		this.set("preparing");

		let stream: MediaStream;
		try {
			stream = await this.deps.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
		} catch (e) {
			this.set("error");
			this.events.onError?.(voiceErrorFrom(e));
			return;
		}
		if (gen !== this.gen || this.state !== "preparing") {
			for (const t of stream.getTracks()) t.stop();
			return;
		}
		this.stream = stream;

		let transport: VoiceStreamTransport;
		try {
			transport = await this.openWithTimeout(gen);
		} catch (e) {
			this.releaseStream();
			if (gen !== this.gen) return;
			this.set("error");
			this.events.onError?.(streamOpenError(e));
			return;
		}
		if (gen !== this.gen || this.state !== "preparing") {
			transport.abort("cancelled");
			this.releaseStream();
			return;
		}
		this.transport = transport;
		this.maxChunkBytes = Math.max(1, transport.limits?.maxChunkBytes ?? STREAM_DEFAULT_MAX_CHUNK_BYTES);
		this.sessionMaxMs = Math.max(1, transport.limits?.maxSessionMs ?? STREAM_DEFAULT_SESSION_MS);

		this.pacer = new StreamPacer();
		this.ready = false;
		this.preReady = [];
		try {
			this.capture = await this.deps.startCapture(stream, (c) => this.onData(c));
		} catch (e) {
			this.abortTransport();
			this.releaseStream();
			if (gen !== this.gen) return;
			this.set("error");
			this.events.onError?.(voiceErrorFrom(e));
			return;
		}
		if (gen !== this.gen || this.state !== "preparing") {
			this.capture.stop();
			this.capture = null;
			this.abortTransport();
			this.releaseStream();
			return;
		}
		this.captureRate = this.capture.sampleRate;
		this.resampler = this.captureRate === TARGET_SAMPLE_RATE ? null : new StreamResampler(this.captureRate, TARGET_SAMPLE_RATE);
		this.ready = true;
		this.set("recording");
		this.timer = this.setTimer(() => void this.stop(), this.deps.maxDurationMs ?? Math.min(DEFAULT_MAX_DURATION_MS, this.sessionMaxMs));
		const pending = this.preReady;
		this.preReady = [];
		for (const c of pending) this.onData(c);
		void this.pumpStream();
	}

	private async openWithTimeout(gen: number): Promise<VoiceStreamTransport> {
		const opts = this.opts!;
		let timer: unknown;
		const timedOut = new Promise<never>((_, reject) => {
			timer = this.setTimer(() => reject(Object.assign(new Error("asr_stream_timeout"), { name: "TimeoutError" })), STREAM_OPEN_TIMEOUT_MS);
		});
		let aborted = false;
		const guarded = this.deps
			.openStream({
				provider: opts.provider,
				model: opts.model,
				language: opts.language,
				agentId: opts.agentId,
				conversationId: opts.conversationId,
				sampleRate: TARGET_SAMPLE_RATE,
				onUpdate: (u) => this.handleUpdate(u),
				onError: (e) => this.streamFail(e),
			})
			.then((t) => {
				if (aborted || gen !== this.gen) {
					t.abort("late");
					throw new AsrStreamError("asr_stream_aborted", 0, "已取消");
				}
				return t;
			});
		void guarded.catch(() => {
			/* 竞速失败 / 取消：不外抛未处理拒绝 */
		});
		let ok = false;
		try {
			const t = await Promise.race([guarded, timedOut]);
			ok = true;
			return t;
		} finally {
			this.clearTimer(timer);
			if (!ok) aborted = true;
		}
	}

	private onData(chunk: Float32Array): void {
		if (!chunk.length) return;
		if (!this.ready) {
			this.preReady.push(chunk);
			return;
		}
		const lvl = this.meter.push(chunk);
		if (lvl !== null) this.events.onLevel?.(lvl);
		const pcm = this.resampler ? this.resampler.push(chunk) : chunk;
		if (pcm.length) this.pacer?.push(pcm);
		void this.pumpStream();
	}

	/** 串行追加：最多一个 append 在途；慢后端只会让缓冲增长（有界于录音上限），不无限排队。 */
	private async pumpStream(): Promise<void> {
		if (this.streamBusy || !this.transport || !this.ready) return;
		const gen = this.gen;
		this.streamBusy = true;
		try {
			for (;;) {
				if (gen !== this.gen) break;
				const list = this.pacer?.drain(this.minFrameSamples) ?? [];
				if (!list.length) break;
				for (const pcm of list) {
					if (gen !== this.gen) break;
					for (const piece of splitInt16(pcm, this.maxFrameSamples)) {
						await this.transport.append(piece, this.seq++);
					}
					this.events.onProgress?.(this.progress());
				}
			}
		} catch (e) {
			this.streamFail(e);
		} finally {
			this.streamBusy = false;
			this.resolveStreamWaiters();
		}
	}

	private waitStreamIdle(): Promise<void> {
		if (!this.streamBusy) return Promise.resolve();
		return new Promise<void>((resolve) => this.streamWaiters.push(resolve));
	}

	private resolveStreamWaiters(): void {
		const waiters = this.streamWaiters;
		this.streamWaiters = [];
		for (const w of waiters) w();
	}

	private handleUpdate(u: VoiceStreamUpdate): void {
		if (this.state === "idle" || this.state === "finish") return;
		const res = this.model.apply(u);
		if (res.commits.length) {
			this.gotSpeech = true;
			for (const c of res.commits) {
				this.events.onSegment?.({
					text: c.text,
					index: c.index,
					requestId: `${this.sessionId}:${c.segmentId}`,
					anchor: this.opts?.anchor ?? 0,
					agentId: this.opts?.agentId,
					conversationId: this.opts?.conversationId,
				});
			}
		}
		this.events.onTentative?.(this.model.preview());
	}

	/** 停止并 flush：只发尾片 + `finish`，**不整段重识别**。 */
	async stop(): Promise<void> {
		if (this.state !== "recording" || !this.opts) return;
		const gen = this.gen;
		this.clearTimer(this.timer);
		this.capture?.stop();
		this.capture = null;
		this.ready = false;
		this.releaseStream();
		this.set("transcribing");
		try {
			await this.waitStreamIdle();
			if (gen !== this.gen) return;
			const resTail = this.resampler?.flush() ?? null;
			if (resTail && resTail.length) this.pacer?.push(resTail);
			const rest = this.pacer?.flush() ?? null;
			if (rest && rest.length && this.transport) {
				for (const piece of splitInt16(rest, this.maxFrameSamples)) {
					await this.transport.append(piece, this.seq++);
				}
			}
			if (gen !== this.gen) return;
			await this.transport?.finish();
			if (gen !== this.gen) return;
			if (!this.gotSpeech && this.model.preview() === "") this.events.onNoSpeech?.();
			this.opts = null;
			this.events.onTentative?.("");
			this.set("finish");
			this.set("idle");
		} catch (e) {
			if (gen !== this.gen) return;
			this.streamFail(e);
			return;
		} finally {
			this.transport = null;
			this.clearBuffers();
		}
	}

	/** 取消：断开会话、丢弃未应用结果，**不等待 finish**；已进草稿的 committed 文本保留。 */
	cancel(): void {
		if (this.state === "idle" || this.state === "finish") return;
		this.gen++;
		this.clearTimer(this.timer);
		this.capture?.stop();
		this.capture = null;
		this.releaseStream();
		this.abortTransport();
		this.opts = null;
		this.resolveStreamWaiters();
		this.clearBuffers();
		this.events.onTentative?.("");
		this.set("idle");
	}

	/** 页面隐藏 / 切后台 / 切会话：停轨道 + 取消（不发送）。 */
	onHidden(): void {
		if (this.isActive()) this.cancel();
	}

	/** 原生流式不保留失败音频（重放会重复计费）：重试 = 用户重新录一段，这里不做任何事。 */
	async retryFailed(): Promise<void> {
		return;
	}

	private streamFail(e: unknown): void {
		if (this.state === "idle" || this.state === "finish") return;
		const info = streamFailureInfo(e);
		this.abortTransport();
		this.releaseStream();
		this.capture = null;
		this.ready = false;
		this.opts = null;
		this.events.onTentative?.("");
		this.set("error");
		this.events.onError?.(info);
	}

	private abortTransport(): void {
		try {
			this.transport?.abort("cancelled");
		} catch {
			/* abort 不应抛；有也忽略 */
		}
		this.transport = null;
	}

	private clearBuffers(): void {
		this.pacer?.reset();
		this.pacer = null;
		this.resampler = null;
		this.preReady = [];
		this.ready = false;
		this.model.reset();
		this.meter.reset();
		this.seq = 0;
		this.gotSpeech = false;
		this.captureRate = TARGET_SAMPLE_RATE;
		this.maxChunkBytes = STREAM_DEFAULT_MAX_CHUNK_BYTES;
		this.sessionMaxMs = STREAM_DEFAULT_SESSION_MS;
		this.events.onProgress?.({ pending: 0, inflight: 0, failed: 0, backlog: false, held: 0, stream: true });
	}

	private resetRun(): void {
		this.streamWaiters = [];
		this.streamBusy = false;
		this.clearBuffers();
	}

	private releaseStream(): void {
		if (this.stream) for (const t of this.stream.getTracks()) t.stop();
		this.stream = null;
	}
}
