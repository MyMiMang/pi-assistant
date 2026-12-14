/**
 * 原生流式语音重采样与有界分片器：按全局采样位置流式插值重采样、按 200–400ms 攒片与按帧上限切分。
 */
import { TARGET_SAMPLE_RATE, concatFloat32, pcm16FromFloat32 } from "./audio.ts";
import { STREAM_MIN_CHUNK_MS } from "./stream-protocol.ts";

/**
 * 流式线性插值重采样：按**全局输出位置** `j * inputRate / targetRate` 计算，
 * 相邻两片的首尾输出**严格相接**（不制造 gap、不重复、不随片数漂移）。
 * 需要「下一片首样点」才能插值的输出样点会挂起到下一片；`flush` 用最后样点补齐尾部。
 */
export class StreamResampler {
	private readonly ratio: number;
	/** 下一片首样点在**全局**输入里的编号。 */
	private base = 0;
	/** 全局编号 `base - 1` 的样点（跨片插值用）。 */
	private lastInput: number | null = null;
	/** 下一个待输出样点的**全局**编号。 */
	private nextOut = 0;

	constructor(
		readonly inputRate: number,
		readonly targetRate = TARGET_SAMPLE_RATE,
	) {
		this.ratio = inputRate / targetRate;
	}

	push(chunk: Float32Array): Float32Array {
		const n = chunk.length;
		if (n === 0) return new Float32Array(0);
		const out: number[] = [];
		let j = this.nextOut;
		for (;;) {
			const pos = j * this.ratio;
			const i0 = Math.floor(pos);
			if (i0 + 1 > this.base + n - 1) break; // 需要超出本片的样点
			const at = (i: number) => (i >= this.base ? chunk[i - this.base] : (this.lastInput ?? chunk[0]));
			const t = pos - i0;
			out.push(at(i0) * (1 - t) + at(i0 + 1) * t);
			j++;
		}
		this.nextOut = j;
		this.lastInput = chunk[n - 1];
		this.base += n;
		return Float32Array.from(out);
	}

	/** 尾部：用最后样点补齐（保持最后值），与「整段一次重采样」的输出长度一致（`ceil(N/ratio)`）。 */
	flush(): Float32Array {
		if (this.lastInput === null) return new Float32Array(0);
		const out: number[] = [];
		while (this.nextOut * this.ratio < this.base) {
			out.push(this.lastInput);
			this.nextOut++;
		}
		return Float32Array.from(out);
	}

	reset(): void {
		this.base = 0;
		this.lastInput = null;
		this.nextOut = 0;
	}
}

/**
 * 把采集到的 16 kHz Float32 分片攒成 200–400 ms 的 PCM16 分片；**不丢样点**。
 * 缓冲只受录音上限（60 s）约束；`drain` 取走完整分片并保留余数，`flush` 取走全部余数（不丢尾）。
 */
export class StreamPacer {
	private buf: Float32Array[] = [];
	private samples = 0;

	get bufferedSamples(): number {
		return this.samples;
	}

	push(chunk: Float32Array): void {
		if (!chunk.length) return;
		this.buf.push(chunk);
		this.samples += chunk.length;
	}

	/** 取出所有长度 >= `minSamples` 的完整分片（每次恰好 `minSamples` 个样点），保留不足的余数。 */
	drain(minSamples: number): Int16Array[] {
		const take = Math.max(1, Math.floor(minSamples));
		const out: Int16Array[] = [];
		while (this.samples >= take) out.push(pcm16FromFloat32(this.take(take)));
		return out;
	}

	/** 停止：取走全部剩余（含不足一片的余数），**不丢尾**。 */
	flush(): Int16Array | null {
		if (this.samples === 0) return null;
		return pcm16FromFloat32(this.take(this.samples));
	}

	private take(n: number): Float32Array {
		const out = new Float32Array(n);
		let at = 0;
		while (at < n && this.buf.length) {
			const head = this.buf[0];
			const need = n - at;
			if (head.length <= need) {
				out.set(head, at);
				at += head.length;
				this.buf.shift();
			} else {
				out.set(head.subarray(0, need), at);
				this.buf[0] = head.slice(need);
				at += need;
			}
		}
		this.samples -= n;
		return out;
	}

	reset(): void {
		this.buf = [];
		this.samples = 0;
	}
}

/** 把一段 PCM16 按最大样点数切帧（服务端 `maxChunkBytes` 硬上限；不丢样点）。 */
export function splitInt16(pcm: Int16Array, maxSamples: number): Int16Array[] {
	const take = Math.max(1, Math.floor(maxSamples));
	if (pcm.length <= take) return [pcm];
	const out: Int16Array[] = [];
	for (let at = 0; at < pcm.length; at += take) out.push(pcm.slice(at, Math.min(at + take, pcm.length)));
	return out;
}

/** 工具：把若干 16 kHz Float32 分片按 200–400 ms 切成 PCM16（测试 / 假 provider 复用，不产生第二套音频引擎）。 */
export function pacify(chunks: Float32Array[], sampleRate = TARGET_SAMPLE_RATE, chunkMs = STREAM_MIN_CHUNK_MS): Int16Array[] {
	const merged = concatFloat32(chunks);
	const per = Math.max(1, Math.round((sampleRate * chunkMs) / 1000));
	const out: Int16Array[] = [];
	for (let at = 0; at < merged.length; at += per) out.push(pcm16FromFloat32(merged.subarray(at, Math.min(at + per, merged.length))));
	return out;
}
