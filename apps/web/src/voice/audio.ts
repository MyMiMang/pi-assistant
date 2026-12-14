/**
 * 语音输入底层音频纯逻辑：能力探测、错误码映射、真实 PCM 音量计、重采样与 PCM16 WAV 封装。
 * 供 `voice-input.ts`（批量/停顿分段）与 `voice-stream.ts`（原生流式）共用。
 */

export type VoiceState = "idle" | "preparing" | "recording" | "transcribing" | "error" | "finish";

export interface VoiceError {
	/** 稳定错误码：mic_denied / no_mic / insecure_context / no_mediadevices / asr_not_configured / asr_timeout / network / unknown */
	code: string;
	message: string;
}

export const DEFAULT_MAX_DURATION_MS = 60_000;
export const TARGET_SAMPLE_RATE = 16_000;

// ------------------------------------------------------------------ 能力探测
export interface VoiceEnv {
	mediaDevices?: { getUserMedia?: unknown } | null;
	isSecureContext?: boolean;
}

/** 麦克风是否可用：非安全上下文（如局域网 http://192.168.x.x）时 `navigator.mediaDevices` 不存在。 */
export function voiceCapability(env: VoiceEnv): { available: boolean; reason?: "insecure_context" | "no_mediadevices" } {
	if (env.isSecureContext === false) return { available: false, reason: "insecure_context" };
	if (!env.mediaDevices || typeof env.mediaDevices.getUserMedia !== "function") return { available: false, reason: "no_mediadevices" };
	return { available: true };
}

export function voiceErrorFrom(err: unknown): VoiceError {
	const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
	const message = err instanceof Error ? err.message : String(err ?? "");
	if (name === "NotAllowedError" || name === "SecurityError") return { code: "mic_denied", message: "麦克风权限被拒绝，请在系统 / 浏览器设置里允许后重试" };
	if (name === "NotFoundError" || name === "OverconstrainedError") return { code: "no_mic", message: "没有找到可用的麦克风" };
	if (name === "NotReadableError") return { code: "mic_busy", message: "麦克风被其他程序占用" };
	if (name === "AbortError") return { code: "aborted", message: "已取消" };
	if (message.includes("asr_not_configured")) return { code: "asr_not_configured", message: "请先在设置里选择语音识别模型" };
	if (message.includes("asr_busy")) return { code: "asr_busy", message: "语音识别正忙，请稍后重试" };
	if (message.includes("asr_timeout")) return { code: "asr_timeout", message: "语音转写超时，请重试" };
	if (message.includes("asr_too_large")) return { code: "asr_too_large", message: "录音太长了，请短一点" };
	if (message.includes("asr_stream_timeout")) return { code: "asr_stream_timeout", message: "本地流式识别启动超时，请重试" };
	if (message.includes("asr_stream_unavailable")) return { code: "asr_stream_unavailable", message: "这个模型现在不能开始流式识别，请稍后重试或换一个语音模型" };
	if (name === "ApiError" || /网络|fetch|Failed to fetch|NetworkError/i.test(message)) return { code: "network", message: "网络异常，请重试" };
	return { code: "unknown", message: message || "语音输入失败，请重试" };
}

// ------------------------------------------------------------------ 音量（真实 PCM，不假循环波形）
export interface LevelSample {
	rms: number;
	peak: number;
}

/** 一段原始 PCM 的真实 RMS / 峰值（未做任何伪装）。 */
export function computeLevel(chunk: Float32Array): LevelSample {
	if (chunk.length === 0) return { rms: 0, peak: 0 };
	let sum = 0;
	let peak = 0;
	for (let i = 0; i < chunk.length; i++) {
		const s = chunk[i];
		sum += s * s;
		const a = Math.abs(s);
		if (a > peak) peak = a;
	}
	return { rms: Math.sqrt(sum / chunk.length), peak };
}

/** 低于这个 RMS 视为静音（近零）；与环境噪声一起决定分段。 */
export const VOICE_SILENCE_RMS = 0.012;

/** 把 RMS 归一化到 0..1（对数刻度，静音严格 0，不产生「假跳动」）。 */
export function normalizeLevel(rms: number, floor = VOICE_SILENCE_RMS): number {
	if (!(rms > floor)) return 0;
	const db = 20 * Math.log10(rms);
	const floorDb = 20 * Math.log10(floor);
	const span = -floorDb + 6; // 到约 +6 dB 满刻度
	return Math.max(0, Math.min(1, (db - floorDb) / span));
}

/**
 * 音量计：指数平滑（attack / release）+ 限频（默认 80ms 才回报一次）。
 * 只回传**真实采集**的音量；静音时平滑收敛到 0。
 */
export class LevelMeter {
	private level = 0;
	private last = Number.NEGATIVE_INFINITY;
	constructor(private opts: { minIntervalMs?: number; attack?: number; release?: number; now?: () => number } = {}) {}

	/** 喂入原始分片；未到回报间隔返回 null（UI 不更新），否则返回当前归一化音量。 */
	push(chunk: Float32Array, now = (this.opts.now ?? Date.now)()): number | null {
		const target = normalizeLevel(computeLevel(chunk).rms);
		const k = target > this.level ? (this.opts.attack ?? 0.55) : (this.opts.release ?? 0.2);
		this.level += (target - this.level) * k;
		if (target === 0 && this.level < 1e-3) this.level = 0; // 静音真的归零（不残留假跳动）
		if (now - this.last < (this.opts.minIntervalMs ?? 80)) return null;
		this.last = now;
		return this.level;
	}

	get(): number {
		return this.level;
	}

	reset(): void {
		this.level = 0;
		this.last = Number.NEGATIVE_INFINITY;
	}
}

// ------------------------------------------------------------------ 音频
/**
 * 线性插值重采样（真实计算，不假装 16000）。
 * `inputRate === targetRate` 时原样返回（不重复处理）。
 */
export function resampleTo16k(input: Float32Array, inputRate: number, targetRate = TARGET_SAMPLE_RATE): Float32Array {
	if (inputRate === targetRate || input.length === 0) return input;
	return resampleTo16kRange(input, inputRate, 0, input.length, targetRate);
}

/**
 * 把原始采样的一段 `[startIn, endIn)` 重采样到 16k。
 * **关键**：输出采样点按**全局**位置计算（`j * inputRate / targetRate`），所以相邻段的输出区间首尾相接，
 * 拼起来等于整段一次重采样——**不制造 gap、不重复、不随段数漂移**。
 */
export function resampleTo16kRange(input: Float32Array, inputRate: number, startIn: number, endIn: number, targetRate = TARGET_SAMPLE_RATE): Float32Array {
	const a = Math.max(0, Math.min(startIn, input.length));
	const b = Math.max(a, Math.min(endIn, input.length));
	if (a === b) return new Float32Array(0);
	if (inputRate === targetRate) return input.slice(a, b);
	const ratio = inputRate / targetRate;
	const outStart = Math.ceil(a / ratio);
	const outEnd = Math.ceil(b / ratio);
	const outLen = Math.max(0, outEnd - outStart);
	const out = new Float32Array(outLen);
	for (let k = 0; k < outLen; k++) {
		const pos = (outStart + k) * ratio;
		const i0 = Math.min(Math.max(0, Math.floor(pos)), input.length - 1);
		const i1 = Math.min(i0 + 1, input.length - 1);
		const t = Math.min(1, Math.max(0, pos - i0));
		out[k] = input[i0] * (1 - t) + input[i1] * t;
	}
	return out;
}

/** 把一段原始采样重采样成 16k PCM16（分段转写用；连续、不制造 gap）。 */
export function segmentToPcm16(input: Float32Array, inputRate: number, startIn: number, endIn: number, targetRate = TARGET_SAMPLE_RATE): Int16Array {
	return pcm16FromFloat32(resampleTo16kRange(input, inputRate, startIn, endIn, targetRate));
}

export function pcm16FromFloat32(f: Float32Array): Int16Array {
	const out = new Int16Array(f.length);
	for (let i = 0; i < f.length; i++) {
		const s = Math.max(-1, Math.min(1, f[i]));
		out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
	}
	return out;
}

const ascii = (dv: DataView, at: number, s: string) => {
	for (let i = 0; i < s.length; i++) dv.setUint8(at + i, s.charCodeAt(i));
};

/** 组 PCM16 单声道 WAV（44 字节标准头 + 数据）；采样率写**实际值**。 */
export function encodeWav16(pcm: Int16Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
	const dataBytes = pcm.length * 2;
	const buf = new ArrayBuffer(44 + dataBytes);
	const dv = new DataView(buf);
	ascii(dv, 0, "RIFF");
	dv.setUint32(4, 36 + dataBytes, true);
	ascii(dv, 8, "WAVE");
	ascii(dv, 12, "fmt ");
	dv.setUint32(16, 16, true);
	dv.setUint16(20, 1, true); // PCM
	dv.setUint16(22, 1, true); // mono
	dv.setUint32(24, sampleRate, true);
	dv.setUint32(28, sampleRate * 2, true); // byte rate
	dv.setUint16(32, 2, true); // block align
	dv.setUint16(34, 16, true); // bits
	ascii(dv, 36, "data");
	dv.setUint32(40, dataBytes, true);
	for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, pcm[i], true);
	return new Uint8Array(buf);
}

/** 把若干 Float32 分片拼成一段（去零长分片）。 */
export function concatFloat32(chunks: Float32Array[]): Float32Array {
	const len = chunks.reduce((n, c) => n + c.length, 0);
	const out = new Float32Array(len);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}
