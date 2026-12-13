import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { isModalTop } from "./modal-stack";

/**
 * 弹窗焦点与遮罩防误关工具（配合 ui.tsx 的 Modal 与 modal-stack.ts）：
 * - 枚举容器内可见且可聚焦的控件（兼容真实浏览器与无布局测试环境）；
 * - 打开时安全移入焦点（优先 [autofocus]，其次首个可聚焦控件，再其次容器自身；不抢弹窗内已聚焦控件）；
 * - 仅栈顶弹窗拦截 Tab / Shift+Tab 循环聚焦，放行弹窗外 portal 气泡/下拉框（ModelPicker / Select / Help）；
 * - 关闭或卸载时安全还焦到原触发元素（若仍连通、可见，且焦点未被调用方显式移至弹窗外）；
 * - 遮罩点击要求 pointerdown 与 click 均发生在遮罩自身，避免内部拖选文本拖出边界误关。
 */
const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	'input:not([disabled]):not([type="hidden"])',
	"select:not([disabled])",
	"textarea:not([disabled])",
	"details > summary:first-of-type",
	'[tabindex]:not([tabindex="-1"])',
	'[contenteditable]:not([contenteditable="false"])',
].join(", ");

const PORTAL_OVERLAY_SELECTOR = '.pa-pop, .pa-help-pop, .pa-menu-in, [role="listbox"], [role="menu"]';

export function isElementVisible(el: HTMLElement): boolean {
	if (el.hidden || el.closest("[hidden], [inert]")) return false;
	const closedDetails = el.closest("details:not([open])");
	if (closedDetails && !closedDetails.querySelector("summary")?.contains(el)) return false;
	if (typeof getComputedStyle === "function") {
		const cs = getComputedStyle(el);
		if (cs.display === "none" || cs.visibility === "hidden") return false;
	}
	if (typeof el.getClientRects === "function" && typeof document !== "undefined" && document.body?.getClientRects?.().length) {
		return el.getClientRects().length > 0;
	}
	return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
		if ((el as HTMLButtonElement).disabled || el.tabIndex < 0) return false;
		return isElementVisible(el);
	});
}

export function isOutsidePortalOverlay(target: EventTarget | null, panel: HTMLElement): boolean {
	if (typeof Node === "undefined" || !(target instanceof Node) || panel.contains(target)) return false;
	const el = target instanceof Element ? target : target.parentElement;
	return !!el?.closest(PORTAL_OVERLAY_SELECTOR);
}

export function safeFocus(el: HTMLElement | null | undefined): void {
	if (!el || typeof el.focus !== "function") return;
	try {
		el.focus({ preventScroll: true });
	} catch {
		el.focus();
	}
}

export function focusInitialModalElement(panel: HTMLElement, opts?: { initialFocus?: "first" | "panel" }): void {
	const active = typeof document !== "undefined" ? document.activeElement : null;
	if (active && panel.contains(active) && active !== panel) return;
	if (opts?.initialFocus === "panel") return safeFocus(panel);
	const auto = Array.from(panel.querySelectorAll<HTMLElement>("[autofocus]")).find(
		(el) => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && isElementVisible(el),
	);
	if (auto) return safeFocus(auto);
	const focusables = getFocusableElements(panel);
	if (focusables.length > 0) return safeFocus(focusables[0]);
	safeFocus(panel);
}

export function trapModalTabKey(event: KeyboardEvent, panel: HTMLElement): boolean {
	if (event.key !== "Tab" || event.defaultPrevented) return false;
	const active = typeof document !== "undefined" ? document.activeElement : null;
	if (isOutsidePortalOverlay(event.target, panel) || isOutsidePortalOverlay(active, panel)) return false;
	const focusables = getFocusableElements(panel);
	event.preventDefault();
	if (focusables.length === 0) {
		safeFocus(panel);
		return true;
	}
	const first = focusables[0]!;
	const last = focusables[focusables.length - 1]!;
	const idx = active instanceof HTMLElement ? focusables.indexOf(active) : -1;
	if (idx === -1) safeFocus(event.shiftKey ? last : first);
	else if (event.shiftKey) safeFocus(idx === 0 ? last : focusables[idx - 1]);
	else safeFocus(idx === focusables.length - 1 ? first : focusables[idx + 1]);
	return true;
}

export function canRestoreModalFocus(target: HTMLElement | null, panel: HTMLElement | null): target is HTMLElement {
	if (!target || !target.isConnected || !isElementVisible(target)) return false;
	const active = typeof document !== "undefined" ? document.activeElement : null;
	if (active && active !== document.body && active !== document.documentElement && (!panel || !panel.contains(active))) {
		return false;
	}
	return true;
}

export function restoreModalFocus(target: HTMLElement | null, panel: HTMLElement | null): void {
	if (canRestoreModalFocus(target, panel)) safeFocus(target);
}

/** 弹窗打开时捕获触发焦点并接管初始聚焦、栈顶 Tab 锁及关闭还焦。 */
export function useModalFocus(
	open: boolean,
	layerId: symbol,
	panelRef: RefObject<HTMLDivElement | null>,
	opts?: { initialFocus?: "first" | "panel" },
): void {
	const initialFocus = opts?.initialFocus ?? "first";
	const prevFocusRef = useRef<HTMLElement | null>(null);
	const wasOpenRef = useRef(false);
	const capturedOpenRef = useRef(false);
	// 在 React commit（含子组件 autoFocus）前捕获外层触发焦点
	if (open && !wasOpenRef.current && !capturedOpenRef.current && typeof document !== "undefined") {
		const active = document.activeElement;
		prevFocusRef.current = active instanceof HTMLElement ? active : null;
		capturedOpenRef.current = true;
	}
	if (!open) capturedOpenRef.current = false;

	useEffect(() => {
		if (!open) {
			wasOpenRef.current = false;
			prevFocusRef.current = null;
			return;
		}
		wasOpenRef.current = true;
		const panel = panelRef.current;
		const restoreTo = prevFocusRef.current;
		if (panel && isModalTop(layerId)) focusInitialModalElement(panel, { initialFocus });
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Tab" && isModalTop(layerId) && panelRef.current) {
				trapModalTabKey(e, panelRef.current);
			}
		};
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("keydown", onKey);
			restoreModalFocus(restoreTo, panelRef.current);
		};
	}, [open, layerId, panelRef, initialFocus]);
}

/** 遮罩防拖拽误关：仅当 pointerdown 与 click 均落在遮罩自身上才触发 onClose。 */
export function useBackdropDismiss(onClose: () => void) {
	const pressedRef = useRef(false);
	return {
		onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
			pressedRef.current = e.target === e.currentTarget && (e.pointerType !== "mouse" || e.button === 0);
		},
		onPointerCancel: () => {
			pressedRef.current = false;
		},
		onClick: (e: ReactMouseEvent<HTMLElement>) => {
			const ok = pressedRef.current && e.target === e.currentTarget;
			pressedRef.current = false;
			if (ok) onClose();
		},
	};
}
