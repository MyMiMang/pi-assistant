/**
 * 语音停顿分段器（VAD + 最长窗口）：在原始采样坐标上切段，支持积压并段与硬上限兜底。
 */
import { VOICE_SILENCE_RMS } from "./audio.ts";

export interface SpeechSegmentRange {
	/** 原始采样里的起点（含） */
	startIn: number;
	/** 原始采样里的终点（不含） */
	endIn: number;
	hasSpeech: boolean;
}

export interface SegmenterOptions {
	/** 一帧长度（默认 20ms），用于 RMS 判定 */
	frameMs?: number;
	/** 连续静音多久算一段结束（默认 700ms） */
	silenceMs?: number;
	/** 单段最长（默认 12s），避免模型一次吃太长 */
	maxSegmentMs?: number;
	/** 硬上限（默认 55s）：积压「不合段」时也不允许超过它，保证单段始终 ≤ 服务端 60s 时长上限；切段不丢音频 */
	hardMaxSegmentMs?: number;
	/** 一段至少多久才单独成段（默认 300ms），更短的并进下一段 */
	minSegmentMs?: number;
	/** 静音阈值（默认 VOICE_SILENCE_RMS） */
	threshold?: number;
}

/**
 * 停顿分段器：只做**边界判断**（在原始采样坐标上），不做重采样。
 * 静音够久且段内有语音 → 合一段；段长到上限 → 强制合一段。
 * `setBackpressure(true)` 时**不合段**（把后续语音并进当前段），避免慢模型积压时丢音频；
 * 总时长由录音上限（60s）兜底，内存有界。
 */
export class SpeechSegmenter {
	private pos = 0;
	private segStart: number | null = null;
	private speechSeen = false;
	private silenceSamples = 0;
	private sumSq = 0;
	private frameCount = 0;
	private backpressure = false;

	constructor(
		private inputRate: number,
		private opts: SegmenterOptions = {},
	) {}

	setBackpressure(v: boolean): void {
		this.backpressure = v;
	}

	isBackpressured(): boolean {
		return this.backpressure;
	}

	private frameSize(): number {
		return Math.max(1, Math.round((this.inputRate * (this.opts.frameMs ?? 20)) / 1000));
	}
	private threshold(): number {
		return this.opts.threshold ?? VOICE_SILENCE_RMS;
	}
	private samplesOf(ms: number): number {
		return Math.round((this.inputRate * ms) / 1000);
	}

	/** 喂入原始分片；返回本批合上的段（可能为空）。 */
	push(chunk: Float32Array): SpeechSegmentRange[] {
		const out: SpeechSegmentRange[] = [];
		const fs = this.frameSize();
		for (let i = 0; i < chunk.length; i++) {
			const s = chunk[i];
			this.sumSq += s * s;
			this.frameCount++;
			this.pos++;
			if (this.frameCount >= fs) {
				this.frameEnd(Math.sqrt(this.sumSq / this.frameCount), out);
				this.sumSq = 0;
				this.frameCount = 0;
			}
		}
		return out;
	}

	private frameEnd(rms: number, out: SpeechSegmentRange[]): void {
		const fs = this.frameSize();
		const speaking = rms >= this.threshold();
		if (speaking) {
			if (this.segStart === null) this.segStart = this.pos - fs;
			this.speechSeen = true;
			this.silenceSamples = 0;
		} else if (this.segStart !== null) {
			this.silenceSamples += fs;
		}
		if (this.segStart === null) return;
		const length = this.pos - this.segStart;
		// 硬上限：**即使积压也必须切段**。否则积压期间当前段可一路长到录音 60s 上限，
		// 与 server `ASR_MAX_DURATION_MS`（60s，`> 60s` 才拒）擦边，一旦数据分片让 pos 略微越界，
		// 整段请求会被 400 拒绝、尾段丢字。切段只是把余下语音放进下一段，**不丢音频**。
		if (length >= this.samplesOf(this.opts.hardMaxSegmentMs ?? 55_000)) {
			if (this.speechSeen) out.push({ startIn: this.segStart, endIn: this.pos, hasSpeech: true });
			this.segStart = null;
			this.speechSeen = false;
			this.silenceSamples = 0;
			return;
		}
		// 积压：把语音并进当前段（不合段），不丢音频
		if (this.backpressure) return;
		if (this.speechSeen && this.silenceSamples >= this.samplesOf(this.opts.silenceMs ?? 700) && length >= this.samplesOf(this.opts.minSegmentMs ?? 300)) {
			const endIn = Math.min(this.pos, Math.max(this.segStart + this.samplesOf(this.opts.minSegmentMs ?? 300), this.pos - this.silenceSamples + this.samplesOf(120)));
			out.push({ startIn: this.segStart, endIn, hasSpeech: true });
			this.segStart = null;
			this.speechSeen = false;
			this.silenceSamples = 0;
			return;
		}
		if (length >= this.samplesOf(this.opts.maxSegmentMs ?? 12_000)) {
			if (this.speechSeen) out.push({ startIn: this.segStart, endIn: this.pos, hasSpeech: true });
			this.segStart = null;
			this.speechSeen = false;
			this.silenceSamples = 0;
		}
	}

	/**
	 * 停止时收尾：返回最后一段（含尾部静音）。
	 * 纯静音且过短 → null（没有内容可丢）；段内有语音 → 即使短也要转，**不丢尾部**。
	 */
	flush(): SpeechSegmentRange | null {
		if (this.segStart === null) return null;
		const length = this.pos - this.segStart;
		const hasSpeech = this.speechSeen;
		const range: SpeechSegmentRange = { startIn: this.segStart, endIn: this.pos, hasSpeech };
		this.segStart = null;
		this.speechSeen = false;
		this.silenceSamples = 0;
		if (!hasSpeech && length < this.samplesOf(this.opts.minSegmentMs ?? 300)) return null;
		return range;
	}
}
