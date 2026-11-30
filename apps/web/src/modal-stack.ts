import { useEffect, useRef } from "react";

/**
 * 已打开的弹窗 / 全屏覆盖层栈（后打开的在上）：
 * 只让最上层响应 Esc，避免嵌套弹窗（如全屏设置里的确认框、账号管理弹窗）按 Esc 时把底层一并关掉。
 * 监听在 window 冒泡阶段；Help / HoverTip / Select 等气泡在 document 捕获阶段先拦截。
 */
const modalStack: symbol[] = [];

export function useModalLayer(open: boolean, onClose: () => void) {
	const idRef = useRef<symbol | undefined>(undefined);
	if (!idRef.current) idRef.current = Symbol();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (!open) return;
		const id = idRef.current!;
		modalStack.push(id);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.defaultPrevented && modalStack[modalStack.length - 1] === id) {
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
}
