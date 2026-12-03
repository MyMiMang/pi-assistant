/** 一条 WS 输入通道：滚轮 40ms 合并，普通操作优先；失效只丢弃，绝不重放。 */
export function createBrowserWheel(
	sendWheel: (deltaY: number) => Promise<void>,
	onError: (error: Error) => void,
	schedule = (fn: () => void) => setTimeout(fn, 40),
	cancel = (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
) {
	let delta = 0, enabled = false, ready = false, busy = false, epoch = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let normal: { action(): Promise<void>; resolve(): void; reject(error: Error): void } | null = null;
	const discardWheel = () => { delta = 0; if (timer !== undefined) cancel(timer); timer = undefined; };
	const clear = (error = new Error("网页状态已变化，未发出的操作已取消")) => {
		epoch++; discardWheel();
		const waiting = normal; normal = null; waiting?.reject(error);
	};
	const pump = () => {
		if (busy || !ready) return;
		const next = normal;
		if (!next && (!enabled || timer !== undefined || !delta)) return;
		normal = null;
		const amount = Math.max(-3000, Math.min(3000, delta));
		if (!next) delta = 0;
		busy = true;
		const version = epoch;
		void (async () => {
			try { await (next ? next.action() : sendWheel(amount)); next?.resolve(); }
			catch (cause) {
				const error = cause instanceof Error ? cause : new Error(String(cause));
				next?.reject(error);
				const current = version === epoch;
				clear(error);
				if (current) onError(error);
			} finally { busy = false; pump(); }
		})();
	};
	return {
		clear,
		discardWheel,
		setEnabled(value: boolean) { enabled = value; if (!value) discardWheel(); else pump(); },
		setReady(value: boolean) { ready = value; if (value) pump(); },
		wheel(value: number) {
			if (!enabled || !Number.isFinite(value) || !value) return;
			delta += value;
			if (timer === undefined) timer = schedule(() => { timer = undefined; pump(); });
		},
		run(action: () => Promise<void>) {
			discardWheel();
			if (normal) return Promise.reject(new Error("请等待当前操作结束"));
			return new Promise<void>((resolve, reject) => { normal = { action, resolve, reject }; pump(); });
		},
	};
}
