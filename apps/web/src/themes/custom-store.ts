/**
 * 自定义主题库存（服务端主题库同步 + localStorage 只读/离线兜底）+ 运行时样式注入。
 *
 * - 启动时通过 `syncThemesFromServer()` 拉取 `GET /api/themes`，若本地 localStorage 有老主题且服务端未包含，
 *   自动幂等调用 `POST /api/themes/migrate` 迁移，不丢用户旧主题；离线或服务端未就绪时优雅降级到 localStorage。
 * - 同步 API（loadCustomThemes / saveCustomTheme / installCustomThemes 等）保留供首屏 migrate.ts 同步注入与单测复用。
 * - 内置主题只读：`isBuiltinSkin` 保护，另存走新 id，绝不覆盖 / 删除内置。
 */
import { stripReferenceImages, type ThemeManifestV1 } from "@pi-assistant/shared";
import { ApiError, api, getActivePeerId, getTargetEpoch } from "../api.ts";
import type { ServerThemesResponse, ThemeSchemaInfo } from "../types.ts";
import { customSkinId, manifestIdFromSkin, manifestToCss, themeDefFromManifest, validateThemeManifestCompat } from "./manifest.ts";
import { registerTheme, REMOVED_SKINS, THEMES, unregisterTheme } from "./registry.ts";
import { fallbackThemeSchema } from "./studio-helpers.ts";

export const CUSTOM_THEMES_KEY = "pia.customThemes";
export const CUSTOM_STYLE_ID = "pa-custom-themes";

export interface StorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

function safeStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const peer = getActivePeerId();
		if (!peer) return localStorage;
		const prefix = `peer:${peer}:`;
		return { getItem: key => localStorage.getItem(prefix + key), setItem: (key, value) => localStorage.setItem(prefix + key, value), removeItem: key => localStorage.removeItem(prefix + key) };
	} catch {
		return null;
	}
}

/** 生成稳定 id（仅作 key，绝不作路径）。 */
export function newThemeId(): string {
	const c = globalThis.crypto as Crypto | undefined;
	if (c?.randomUUID) return c.randomUUID();
	return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** 读入并逐条校验（坏数据丢弃）。 */
export function loadCustomThemes(storage: StorageLike | null = safeStorage()): ThemeManifestV1[] {
	if (!storage) return [];
	const raw = storage.getItem(CUSTOM_THEMES_KEY);
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return filterValidThemes(parsed);
}

function filterValidThemes(items: unknown[]): ThemeManifestV1[] {
	const out: ThemeManifestV1[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const r = validateThemeManifestCompat(item);
		if (r.ok && !seen.has(r.manifest.id)) {
			seen.add(r.manifest.id);
			out.push(r.manifest);
		}
	}
	return out;
}

function writeAll(list: ThemeManifestV1[], storage: StorageLike | null = safeStorage()) {
	if (!storage) return;
	try {
		storage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(list));
	} catch {
		/* 存储配额受限时忽略，内存注册与服务端保存不受影响 */
	}
}

/** 内置主题（含历史已移除内置 id）保护：不能覆盖 / 删除，与服务端 BUILTIN_THEME_IDS 一致。 */
export function isBuiltinSkin(skin: string): boolean {
	return THEMES.some((t) => t.id === skin) || Object.hasOwn(REMOVED_SKINS, skin);
}

export type SaveResult = { ok: true; manifest: ThemeManifestV1 } | { ok: false; errors: { path: string; message: string }[] };

/** 本地新增或更新一个自定义主题（同步，离线兜底与单测用）。 */
export function saveCustomTheme(input: unknown, storage: StorageLike | null = safeStorage()): SaveResult {
	const r = validateThemeManifestCompat(input);
	if (!r.ok) return { ok: false, errors: r.errors.map((e) => ({ path: e.path, message: e.message })) };
	const manifest = r.manifest;
	if (isBuiltinSkin(manifest.id)) return { ok: false, errors: [{ path: "id", message: "不能覆盖内置主题，请用「另存为新主题」" }] };
	const list = loadCustomThemes(storage);
	const idx = list.findIndex((m) => m.id === manifest.id);
	const now = new Date().toISOString();
	if (idx >= 0) {
		const next: ThemeManifestV1 = { ...manifest, createdAt: list[idx].createdAt, updatedAt: now };
		list[idx] = next;
		writeAll(list, storage);
		return { ok: true, manifest: next };
	}
	const next: ThemeManifestV1 = { ...manifest, createdAt: manifest.createdAt || now, updatedAt: now };
	list.push(next);
	writeAll(list, storage);
	return { ok: true, manifest: next };
}

/** 删除一个本地自定义主题（内置不可删）。 */
export function deleteCustomTheme(id: string, storage: StorageLike | null = safeStorage()): boolean {
	if (isBuiltinSkin(id)) return false;
	const list = loadCustomThemes(storage);
	const next = list.filter((m) => m.id !== id);
	if (next.length === list.length) return false;
	writeAll(next, storage);
	return true;
}

/** 导出：默认剥掉「仅作参考」的图片。 */
export function exportCustomTheme(manifest: ThemeManifestV1, opts: { includeAssets?: boolean } = {}): string {
	const out = opts.includeAssets ? manifest : stripReferenceImages(manifest);
	return JSON.stringify(out, null, 2);
}

export type ImportResult = { ok: true; manifest: ThemeManifestV1; renamed: boolean } | { ok: false; errors: { path: string; message: string }[] };

/** 导入 JSON：校验后落库（冲突分配新 id）。 */
export function importCustomTheme(json: string, storage: StorageLike | null = safeStorage()): ImportResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch (e) {
		return { ok: false, errors: [{ path: "", message: `不是合法 JSON：${(e as Error).message}` }] };
	}
	const r = validateThemeManifestCompat(parsed);
	if (!r.ok) return { ok: false, errors: r.errors.map((e) => ({ path: e.path, message: e.message })) };
	let manifest = r.manifest;
	const exists = loadCustomThemes(storage).some((m) => m.id === manifest.id) || isBuiltinSkin(manifest.id);
	let renamed = false;
	if (exists) {
		manifest = { ...manifest, id: newThemeId() };
		renamed = true;
	}
	const saved = saveCustomTheme(manifest, storage);
	return saved.ok ? { ok: true, manifest: saved.manifest, renamed } : { ok: false, errors: saved.errors };
}

const registeredCustomIds = new Set<string>();

/** 把一份权威自定义主题清单注册进注册表并注入 CSS（自动注销已移除项）。 */
export function installCustomThemeList(list: ThemeManifestV1[], storage: StorageLike | null = safeStorage()): ThemeManifestV1[] {
	const nextIds = new Set(list.map((m) => m.id));
	for (const oldId of registeredCustomIds) {
		if (!nextIds.has(oldId)) {
			unregisterTheme(customSkinId(oldId));
			registeredCustomIds.delete(oldId);
		}
	}
	for (const m of list) {
		registerTheme(themeDefFromManifest(m));
		registeredCustomIds.add(m.id);
	}
	applyCustomStyles(list);
	writeAll(list, storage);
	return list;
}

/** 把已保存的本地自定义主题注册进注册表并注入 CSS（幂等，首屏同步调用）。 */
export function installCustomThemes(storage: StorageLike | null = safeStorage()): ThemeManifestV1[] {
	const list = loadCustomThemes(storage);
	for (const m of list) {
		registerTheme(themeDefFromManifest(m));
		registeredCustomIds.add(m.id);
	}
	applyCustomStyles(list);
	return list;
}

export function refreshCustomStyles(storage: StorageLike | null = safeStorage()) {
	applyCustomStyles(loadCustomThemes(storage));
}

export function unregisterPreviewTheme(skin: string, storage: StorageLike | null = safeStorage()): void {
	const id = manifestIdFromSkin(skin);
	if (id && (registeredCustomIds.has(id) || loadCustomThemes(storage).some((m) => m.id === id))) return;
	unregisterTheme(skin);
}

function applyCustomStyles(list: ThemeManifestV1[]) {
	if (typeof document === "undefined") return;
	let el = document.getElementById(CUSTOM_STYLE_ID) as HTMLStyleElement | null;
	if (!el) {
		el = document.createElement("style");
		el.id = CUSTOM_STYLE_ID;
		document.head.appendChild(el);
	}
	el.textContent = list.map(manifestToCss).join("\n");
}

export function removeCustomThemeEverywhere(id: string, storage: StorageLike | null = safeStorage()): boolean {
	if (!deleteCustomTheme(id, storage)) return false;
	registeredCustomIds.delete(id);
	unregisterTheme(customSkinId(id));
	refreshCustomStyles(storage);
	return true;
}

const isMissingEndpoint = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405);

let migratedOnce = false;

/**
 * 与服务端主题库同步（GET /api/themes）：
 * - 若本地 localStorage 存在服务端尚没有的老自定义主题，自动幂等迁移一次（POST /api/themes/migrate）。
 * - 服务端尚未提供该接口或离线时优雅降级为本地库存，不阻塞启动。
 */
export async function syncThemesFromServer(): Promise<{ themes: ThemeManifestV1[]; themesDir: string; synced: boolean }> {
	const epoch = getTargetEpoch();
	const local = loadCustomThemes();
	try {
		const res = await api<ServerThemesResponse>("/api/themes");
		let list = filterValidThemes(Array.isArray(res?.themes) ? res.themes : []);
		const themesDir = typeof res?.themesDir === "string" ? res.themesDir : "";
		if (!getActivePeerId() && !migratedOnce && local.length) {
			migratedOnce = true;
			const remoteIds = new Set(list.map((m) => m.id));
			const missing = local.filter((m) => !remoteIds.has(m.id));
			if (missing.length) {
				try {
					const mig = await api<{ themes?: ThemeManifestV1[] }>("/api/themes/migrate", { method: "POST", json: { themes: missing } });
					if (Array.isArray(mig?.themes)) list = filterValidThemes(mig.themes);
					else {
						const refreshed = await api<ServerThemesResponse>("/api/themes").catch(() => null);
						if (refreshed && Array.isArray(refreshed.themes)) list = filterValidThemes(refreshed.themes);
					}
				} catch {
					/* 迁移接口未就绪时保留合并结果 */
					list = [...list, ...missing];
				}
			}
		}
		if (epoch !== getTargetEpoch()) throw new DOMException("目标已切换", "AbortError");
		installCustomThemeList(list);
		return { themes: list, themesDir, synced: true };
	} catch (e) {
		if (epoch !== getTargetEpoch()) throw e;
		installCustomThemes();
		return { themes: local, themesDir: "", synced: false };
	}
}

/** 保存自定义主题到服务端（新增 POST /api/themes，更新 PUT /api/themes/:id），接口未就绪时降级本地。 */
export async function saveThemeToServer(input: unknown, isUpdate = false): Promise<SaveResult> {
	const r = validateThemeManifestCompat(input);
	if (!r.ok) return { ok: false, errors: r.errors.map((e) => ({ path: e.path, message: e.message })) };
	if (isBuiltinSkin(r.manifest.id)) return { ok: false, errors: [{ path: "id", message: "不能覆盖内置主题，请用「另存为新主题」" }] };
	try {
		const path = isUpdate ? `/api/themes/${encodeURIComponent(r.manifest.id)}` : "/api/themes";
		const res = await api<{ manifest?: ThemeManifestV1; theme?: ThemeManifestV1 } | ThemeManifestV1>(path, {
			method: isUpdate ? "PUT" : "POST",
			json: { manifest: r.manifest },
		});
		const returned = (res as { manifest?: ThemeManifestV1; theme?: ThemeManifestV1 })?.manifest ?? (res as { theme?: ThemeManifestV1 })?.theme ?? res;
		const parsed = validateThemeManifestCompat(returned);
		const saved = parsed.ok ? parsed.manifest : r.manifest;
		saveCustomTheme(saved);
		installCustomThemes();
		return { ok: true, manifest: saved };
	} catch (e) {
		// PUT 目标在服务端尚不存在（例如仅在本地缓存的旧主题）时优先改走 POST 创建
		if (isUpdate && e instanceof ApiError && e.status === 404) return saveThemeToServer(r.manifest, false);
		if (!isMissingEndpoint(e)) {
			return { ok: false, errors: [{ path: "", message: e instanceof Error ? e.message : String(e) }] };
		}
		const local = saveCustomTheme(r.manifest);
		if (local.ok) installCustomThemes();
		return local;
	}
}

/** 从服务端删除自定义主题（DELETE /api/themes/:id），接口未就绪时降级本地。 */
export async function deleteThemeFromServer(id: string): Promise<boolean> {
	if (isBuiltinSkin(id)) return false;
	try {
		await api(`/api/themes/${encodeURIComponent(id)}`, { method: "DELETE" });
	} catch (e) {
		if (!isMissingEndpoint(e)) throw e;
	}
	removeCustomThemeEverywhere(id);
	return true;
}

/** 向服务端推送/清除实时预览（POST /api/themes/preview），静默容错。 */
export async function pushThemePreviewToServer(manifest: ThemeManifestV1 | null): Promise<void> {
	try {
		await api("/api/themes/preview", {
			method: "POST",
			json: manifest ? { manifest } : { clear: true },
		});
	} catch {
		/* 预览推送仅作多端/服务同步，失败不影响本地预览 */
	}
}

/** 读取主题规范（GET /api/themes/schema），离线/未就绪时用本地标准兜底。 */
export async function fetchThemeSchema(): Promise<ThemeSchemaInfo> {
	try {
		const res = await api<ThemeSchemaInfo>("/api/themes/schema");
		if (res && Array.isArray(res.requiredColors)) return res;
	} catch {
		/* 回退本地规范 */
	}
	return fallbackThemeSchema();
}
