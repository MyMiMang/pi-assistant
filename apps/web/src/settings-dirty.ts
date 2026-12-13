/**
 * 设置页轻量脏态离开守卫（纯内存布尔注册，绝不将密钥、凭据或表单草稿写入 localStorage）。
 * 仅在设置页内切换标签、返回对话、按 Esc 关闭或搜索跳页时由 SettingsShell 咨询；
 * 绝不拦截紧急停止、权限撤销或切换目标电脑（pia-target-reset 自动清空守卫）。
 */
import { useEffect, useRef } from "react";

interface DirtyGuardEntry {
	label: string;
	isDirty: () => boolean;
}

const guards = new Map<string, DirtyGuardEntry>();

export function registerSettingsDirtyGuard(id: string, label: string, isDirty: () => boolean): () => void {
	guards.set(id, { label, isDirty });
	return () => {
		if (guards.get(id)?.isDirty === isDirty) guards.delete(id);
	};
}

export function getDirtySettingsGuard(): { id: string; label: string } | null {
	for (const [id, entry] of guards.entries()) {
		try {
			if (entry.isDirty()) return { id, label: entry.label };
		} catch {
			/* 容错：异常守卫不阻塞用户操作 */
		}
	}
	return null;
}

export function clearAllSettingsDirtyGuards(): void {
	guards.clear();
}

export function useSettingsDirtyGuard(id: string, label: string, dirty: boolean): void {
	const dirtyRef = useRef(dirty);
	dirtyRef.current = dirty;
	useEffect(() => {
		if (!dirty) return;
		return registerSettingsDirtyGuard(id, label, () => dirtyRef.current);
	}, [id, label, dirty]);
}

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", clearAllSettingsDirtyGuards);
}
