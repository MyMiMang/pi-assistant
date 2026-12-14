import { useCallback, useEffect, useRef } from "react";

/**
 * 拖动边缘调整栏宽。side="right" 表示手柄在元素右边（左栏），side="left" 在元素左边（右栏）。
 * 双击恢复默认宽度；拖到比最小宽度再小 60px 时收起。
 */
export function Resizer({ side, value, onChange, onReset, onCollapse, label }: { side: "left" | "right"; value: number; onChange: (v: number) => void; onReset: () => void; onCollapse?: () => void; label: string }) {
	const start = useRef<{ x: number; w: number; pointerId: number; target: HTMLElement | null } | null>(null);
	const active = useRef(false);
	const cleanupWin = useRef<(() => void) | null>(null);

	const stop = useCallback(() => {
		const cur = start.current;
		start.current = null;
		cleanupWin.current?.();
		cleanupWin.current = null;
		if (cur?.target) {
			try {
				if (cur.target.hasPointerCapture?.(cur.pointerId)) cur.target.releasePointerCapture(cur.pointerId);
			} catch { /* WKWebView / 已失活指针忽略 */ }
		}
		if (active.current) {
			active.current = false;
			document.body.classList.remove("pa-resizing");
		}
	}, []);

	useEffect(() => () => stop(), [stop]);

	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			title={`${label}（拖动；双击恢复默认）`}
			tabIndex={0}
			className={`pa-resizer ${side}`}
			onDoubleClick={onReset}
			onKeyDown={(e) => {
				const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
				if (d) onChange(value + (side === "right" ? d : -d));
			}}
			onPointerDown={(e) => {
				if (e.pointerType === "mouse" && e.button !== 0) return;
				stop();
				e.preventDefault();
				const target = e.currentTarget as HTMLElement;
				const pointerId = e.pointerId;
				const isMouse = e.pointerType === "mouse";
				try {
					target.setPointerCapture?.(pointerId);
				} catch { /* WKWebView / 指针异常由 window 监听兜底 */ }
				start.current = { x: e.clientX, w: value, pointerId, target };
				active.current = true;
				document.body.classList.add("pa-resizing");
				const ctrl = new AbortController();
				const sig = { signal: ctrl.signal };
				const onEnd = (ev: PointerEvent) => { if (ev.pointerId === pointerId) stop(); };
				const onMove = (ev: PointerEvent) => { if (ev.pointerId === pointerId && ev.pointerType === "mouse" && (ev.buttons & 1) === 0) stop(); };
				const onMouseUp = (ev: MouseEvent) => { if (isMouse && ev.button === 0) stop(); };
				const onVis = () => { if (document.hidden) stop(); };
				window.addEventListener("pointermove", onMove, sig);
				window.addEventListener("pointerup", onEnd, sig);
				window.addEventListener("pointercancel", onEnd, sig);
				window.addEventListener("mouseup", onMouseUp, sig);
				window.addEventListener("blur", stop, sig);
				document.addEventListener("visibilitychange", onVis, sig);
				cleanupWin.current = () => ctrl.abort();
			}}
			onPointerMove={(e) => {
				if (!start.current || e.pointerId !== start.current.pointerId) return;
				if (e.pointerType === "mouse" && (e.buttons & 1) === 0) {
					stop();
					return;
				}
				const dx = e.clientX - start.current.x;
				const w = start.current.w + (side === "right" ? dx : -dx);
				onChange(w);
				if (onCollapse && w < 140) {
					stop();
					onCollapse();
				}
			}}
			onPointerUp={(e) => {
				if (!start.current || e.pointerId === start.current.pointerId) stop();
			}}
			onPointerCancel={stop}
			onLostPointerCapture={stop}
		/>
	);
}
