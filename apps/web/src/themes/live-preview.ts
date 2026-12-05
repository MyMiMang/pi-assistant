/**
 * 全局自定义主题库状态 + 非破坏性实时预览控制（供 WebSocket、ThemePreviewBanner、AppearanceTab 与 ThemeStudio 共用）。
 *
 * 预览只改运行时 DOM 与临时 `<style id="pa-theme-preview">`，绝不写 localStorage；
 * 连续推送多版预览时保留最初进入预览前的快照，点击「取消恢复」可无损还原。
 */
import { getTargetEpoch } from "../api";
import type { ThemeManifestV1 } from "@pi-assistant/shared";
import { create } from "zustand";
import { loadCustomThemes, pushThemePreviewToServer, saveThemeToServer, syncThemesFromServer, unregisterPreviewTheme } from "./custom-store.ts";
import { customSkinId, manifestToCss, themeDefFromManifest, validateThemeManifestCompat } from "./manifest.ts";
import type { AppearanceSnapshot } from "./preview.ts";
import { getTheme, registerTheme } from "./registry.ts";

export const LIVE_PREVIEW_STYLE_ID = "pa-theme-preview";

export interface LivePreviewState {
	manifest: ThemeManifestV1;
	source: string;
	snapshot: AppearanceSnapshot;
}

interface ThemeLibraryStore {
	themes: ThemeManifestV1[];
	themesDir: string;
	preview: LivePreviewState | null;
	refresh: () => Promise<ThemeManifestV1[]>;
	setLocalThemes: (list: ThemeManifestV1[]) => void;
	setPreview: (p: LivePreviewState | null) => void;
}

export const useThemeLibrary = create<ThemeLibraryStore>((set, get) => ({
	themes: loadCustomThemes(),
	themesDir: "",
	preview: null,
	async refresh() {
		const epoch = getTargetEpoch();
		const r = await syncThemesFromServer();
		if (epoch !== getTargetEpoch()) return [];
		set({ themes: r.themes, ...(r.themesDir ? { themesDir: r.themesDir } : {}) });
		if (!get().preview && bridge) {
			try {
				const savedSkin = typeof localStorage !== "undefined" ? localStorage.getItem("pia.skin") : null;
				if (savedSkin && getTheme(savedSkin).id === savedSkin) {
					const snap = bridge.getSnapshot();
					if (snap.skin !== savedSkin) bridge.applyTransient({ ...snap, skin: savedSkin });
				}
			} catch {
				/* 忽略受限环境下的 localStorage 访问异常 */
			}
		}
		return r.themes;
	},
	setLocalThemes(list) {
		set({ themes: list });
	},
	setPreview(preview) {
		set({ preview });
	},
}));

export function setLivePreviewCss(css: string | null) {
	if (typeof document === "undefined") return;
	let el = document.getElementById(LIVE_PREVIEW_STYLE_ID) as HTMLStyleElement | null;
	if (css == null) {
		el?.remove();
		return;
	}
	if (!el) {
		el = document.createElement("style");
		el.id = LIVE_PREVIEW_STYLE_ID;
		document.head.appendChild(el);
	}
	el.textContent = css;
}

export interface AppearanceBridge {
	getSnapshot: () => AppearanceSnapshot;
	applyTransient: (snap: AppearanceSnapshot) => void;
	applyPersistent: (patch: { theme?: "light" | "dark" | "system"; skin?: string; accent?: string }) => void;
}

let bridge: AppearanceBridge | null = null;
export function bindAppearanceBridge(b: AppearanceBridge) {
	bridge = b;
}

/** 触发全局非破坏性实时预览（来自助理推送或主题工作台）。 */
export function startGlobalThemePreview(input: unknown, source = "预览", opts?: { syncServer?: boolean }): boolean {
	const r = validateThemeManifestCompat(input);
	if (!r.ok || !bridge) return false;
	const cur = useThemeLibrary.getState().preview;
	const snapshot = cur?.snapshot ?? bridge.getSnapshot();
	const currentThemeMode = bridge.getSnapshot().theme;
	registerTheme(themeDefFromManifest(r.manifest));
	setLivePreviewCss(manifestToCss(r.manifest));
	bridge.applyTransient({ theme: currentThemeMode, skin: customSkinId(r.manifest.id), accent: "" });
	useThemeLibrary.getState().setPreview({ manifest: r.manifest, source, snapshot });
	if (opts?.syncServer) void pushThemePreviewToServer(r.manifest);
	return true;
}

/** 预览条里临时切浅色 / 深色（不写 localStorage，不破坏原始 snapshot）。 */
export function toggleGlobalPreviewMode() {
	const cur = useThemeLibrary.getState().preview;
	if (!cur || !bridge) return;
	const now = bridge.getSnapshot();
	const isDark = now.theme === "dark" || (now.theme === "system" && typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches);
	bridge.applyTransient({ theme: isDark ? "light" : "dark", skin: customSkinId(cur.manifest.id), accent: "" });
}

/** 取消全局预览并还原进入预览前的主题。 */
export function clearGlobalThemePreview(restore = true, opts?: { syncServer?: boolean }) {
	const cur = useThemeLibrary.getState().preview;
	setLivePreviewCss(null);
	useThemeLibrary.getState().setPreview(null);
	if (!cur || !bridge) return;
	unregisterPreviewTheme(customSkinId(cur.manifest.id));
	if (restore) bridge.applyTransient(cur.snapshot);
	if (opts?.syncServer) void pushThemePreviewToServer(null);
}

/** 从浮动预览条一键保存并应用当前正在预览的主题。 */
export async function commitGlobalThemePreview(): Promise<{ ok: true; manifest: ThemeManifestV1 } | { ok: false; error: string }> {
	const cur = useThemeLibrary.getState().preview;
	if (!cur || !bridge) return { ok: false, error: "当前没有正在预览的主题" };
	const existing = useThemeLibrary.getState().themes.some((t) => t.id === cur.manifest.id);
	const saved = await saveThemeToServer(cur.manifest, existing);
	if (!saved.ok) return { ok: false, error: saved.errors.map((e) => e.message).join("；") };
	setLivePreviewCss(null);
	useThemeLibrary.getState().setPreview(null);
	useThemeLibrary.getState().setLocalThemes(loadCustomThemes());
	bridge.applyPersistent({ skin: customSkinId(saved.manifest.id), accent: "" });
	void pushThemePreviewToServer(null);
	void useThemeLibrary.getState().refresh();
	return { ok: true, manifest: saved.manifest };
}

/** 处理服务端推送的 themes.changed / themes.preview / themes.apply 事件。 */
export function handleThemeEvent(e: { type: string; manifest?: unknown; clear?: boolean; source?: string; skin?: string; mode?: "light" | "dark" | "system"; theme?: "light" | "dark" | "system"; accent?: string }) {
	if (e.type === "themes.changed") {
		void useThemeLibrary.getState().refresh();
		return;
	}
	if (e.type === "themes.preview") {
		if (e.clear || !e.manifest) clearGlobalThemePreview(true);
		else startGlobalThemePreview(e.manifest, e.source ?? "agent");
		return;
	}
	if (e.type === "themes.apply" && bridge) {
		clearGlobalThemePreview(false);
		const nextMode = e.mode ?? e.theme;
		bridge.applyPersistent({
			...(e.skin ? { skin: e.skin } : {}),
			...(nextMode ? { theme: nextMode } : {}),
			...(e.accent !== undefined ? { accent: e.accent } : {}),
		});
	}
}
