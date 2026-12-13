import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * 已打开的弹窗 / 全屏覆盖层栈（后打开的在上）：
 * 只让最上层响应 Esc 与焦点锁定，避免嵌套弹窗（如全屏设置里的确认框、账号管理弹窗）按 Esc 时把底层一并关掉。
 * 监听在 window 冒泡阶段；Help / HoverTip / Select 等气泡在 document 捕获阶段先拦截。
 */
const modalStack: symbol[] = [];

export function isModalTop(id: symbol): boolean {
	return modalStack.length > 0 && modalStack[modalStack.length - 1] === id;
}

export function hasOpenModalLayer(): boolean {
	return modalStack.length > 0;
}

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export function useModalLayer(open: boolean, onClose: () => void): symbol {
	const idRef = useRef<symbol | undefined>(undefined);
	if (!idRef.current) idRef.current = Symbol();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useIsomorphicLayoutEffect(() => {
		if (!open) return;
		const id = idRef.current!;
		modalStack.push(id);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && isModalTop(id)) {
				e.preventDefault();
				onCloseRef.current();
			}
		};
		addEventListener("keydown", onKey);
		return () => {
			removeEventListener("keydown", onKey);
			const i = modalStack.lastIndexOf(id);
			if (i >= 0) modalStack.splice(i, 1);
		};
	}, [open]);

	return idRef.current;
}
