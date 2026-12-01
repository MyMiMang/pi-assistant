/** 外部 IM 只接收慢速整理提示和最终失败，不镜像中间进度或成功卡。 */
export function compactionNotices(delayMs = 15_000) {
	const hints = new Map<string, ReturnType<typeof setTimeout> | null>();
	const terminal = new Set<string>();
	return (id: string, status: string, errorReason: unknown, send?: (text: string) => void) => {
		if (terminal.has(id)) return;
		if (status === "streaming") {
			if (!send || hints.has(id)) return;
			const timer = setTimeout(() => {
				hints.set(id, null);
				send("正在整理上下文，请稍候。");
			}, delayMs);
			timer.unref();
			hints.set(id, timer);
			return;
		}
		const timer = hints.get(id);
		if (timer) clearTimeout(timer);
		hints.delete(id);
		terminal.add(id);
		if (terminal.size > 5000) terminal.delete(terminal.values().next().value!);
		if (status === "error") send?.(`⚠️ 整理上下文失败：${String(errorReason || "整理未完成")}`);
	};
}
