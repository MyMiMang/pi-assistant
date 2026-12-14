export const RATE = 16_000;

/** 合成有声信号（正弦，幅度 0.3，远高于静音阈值）。 */
export function speech(ms: number, amp = 0.3, rate = RATE): Float32Array {
	const n = Math.round((rate * ms) / 1000);
	const a = new Float32Array(n);
	for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * 220 * i) / rate);
	return a;
}
/** 合成静音（近零，带极低噪声）。 */
export function silence(ms: number, rate = RATE): Float32Array {
	const n = Math.round((rate * ms) / 1000);
	const a = new Float32Array(n);
	for (let i = 0; i < n; i++) a[i] = (i % 7) * 1e-5; // ~1e-5，远低于阈值
	return a;
}
