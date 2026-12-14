import { useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";

const THRESHOLD = 10;
const EDGE = 32;

/** Gestures only; SidebarPersonalFolders owns validation, persistence and errors. */
export function useAgentFolderDrag(enabled: boolean, onMove: (id: string, folderId: string) => void) {
	const zone = useRef<HTMLDivElement>(null);
	const cancel = useRef<(() => void) | null>(null);
	const suppressClick = useRef(false);
	const suppressTimer = useRef<number | null>(null);
	const [dragging, setDragging] = useState<{ name: string; x: number; y: number } | null>(null);
	const clearSuppressClick = () => {
		suppressClick.current = false;
		if (suppressTimer.current !== null) {
			window.clearTimeout(suppressTimer.current);
			suppressTimer.current = null;
		}
	};
	useEffect(() => {
		if (!enabled) cancel.current?.();
		return () => {
			cancel.current?.();
			clearSuppressClick();
		};
	}, [enabled]);

	const start = (e: ReactPointerEvent<HTMLButtonElement>, id: string, name: string, handle = false) => {
		if (cancel.current) cancel.current();
		clearSuppressClick();
		if (!enabled || !e.isPrimary || e.button !== 0 || (!handle && e.pointerType !== "mouse")) return;
		// Keep the composer (or existing keyboard target) focused throughout the gesture.
		e.preventDefault();
		const source = e.currentTarget, pointer = e.pointerId, isMouse = e.pointerType === "mouse", x0 = e.clientX, y0 = e.clientY;
		const scroller = zone.current?.closest(".pa-agents");
		let active = false, ended = false, frame = 0, x = x0, y = y0, target: HTMLElement | null = null;
		const listeners = new AbortController();
		const options = { capture: true, signal: listeners.signal };
		const hit = () => {
			const candidate = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-folder-drop]");
			const next = candidate && zone.current?.contains(candidate) ? candidate : null;
			if (target === next) return;
			target?.removeAttribute("data-drop-active");
			target = next;
			target?.setAttribute("data-drop-active", "");
		};
		const autoScroll = () => {
			if (scroller) {
				const r = scroller.getBoundingClientRect();
				if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
					const delta = y < r.top + EDGE ? y - r.top - EDGE : y > r.bottom - EDGE ? y - r.bottom + EDGE : 0;
					if (delta) { scroller.scrollTop += delta / 4; hit(); }
				}
			}
			frame = requestAnimationFrame(autoScroll);
		};
		let abortRef: (() => void) | null = null;
		const finish = (drop = false) => {
			if (ended) return;
			ended = true;
			const folderId = target?.dataset.folderDrop;
			const wasActive = active;
			try {
				if (!isMouse) {
					try {
						if (source.hasPointerCapture?.(pointer)) source.releasePointerCapture(pointer);
					} catch { /* WKWebView / 已失活指针忽略 */ }
				}
			} finally {
				listeners.abort();
				if (cancel.current === abortRef) cancel.current = null;
				cancelAnimationFrame(frame);
				target?.removeAttribute("data-drop-active");
				target = null;
				setDragging(null);
				if (wasActive) {
					if (suppressTimer.current !== null) window.clearTimeout(suppressTimer.current);
					suppressTimer.current = window.setTimeout(() => {
						suppressClick.current = false;
						suppressTimer.current = null;
					}, 0);
				}
			}
			if (wasActive && drop && folderId !== undefined) onMove(id, folderId);
		};
		abortRef = () => finish(false);
		cancel.current = abortRef;
		window.addEventListener("pointermove", (ev) => {
			if (ev.pointerId !== pointer) return;
			if (ev.pointerType === "mouse" && (ev.buttons & 1) === 0) {
				finish(false);
				return;
			}
			x = ev.clientX; y = ev.clientY;
			if (!active) {
				if (Math.hypot(x - x0, y - y0) < THRESHOLD) return;
				if (!source.isConnected) return finish(false);
				active = suppressClick.current = true;
				if (!isMouse) {
					try {
						if (source.isConnected) source.setPointerCapture(pointer);
					} catch { /* WKWebView / 已失活指针由 window 监听兜底 */ }
				}
				frame = requestAnimationFrame(autoScroll);
			}
			hit();
			setDragging({ name, x, y });
		}, options);
		window.addEventListener("pointerup", (ev) => {
			if (ev.pointerId !== pointer) return;
			if (active) { x = ev.clientX; y = ev.clientY; hit(); }
			finish(true);
		}, options);
		const abortPointer = (ev: PointerEvent) => { if (ev.pointerId === pointer) finish(false); };
		window.addEventListener("pointercancel", abortPointer, options);
		window.addEventListener("lostpointercapture", abortPointer, options);
		window.addEventListener("mouseup", (ev) => { if (isMouse && ev.button === 0) finish(false); }, options);
		window.addEventListener("contextmenu", () => finish(false), options);
		window.addEventListener("blur", () => finish(false), options);
		document.addEventListener("visibilitychange", () => { if (document.hidden) finish(false); }, options);
		window.addEventListener("keydown", (ev) => {
			if (ev.key === "Escape") {
				if (active) { ev.preventDefault(); ev.stopPropagation(); }
				finish(false);
			}
		}, options);
	};

	const guardClick = (e: MouseEvent<HTMLDivElement>) => {
		if (!suppressClick.current || !e.detail) return;
		clearSuppressClick();
		e.preventDefault();
		e.stopPropagation();
	};
	return { zone, dragging, start, guardClick, resetClick: clearSuppressClick };
}
