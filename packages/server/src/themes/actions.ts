import { validateThemeManifest } from "@pi-assistant/shared";
import { bus } from "../bus.ts";
import { BUILTIN_THEME_IDS, isThemeId, themeError, ThemeStoreError, type ThemeStore } from "./store.ts";

export function previewTheme(input: { manifest?: unknown; clear?: boolean; source?: unknown; agentId?: unknown }, agentId?: string) {
 if (input.source !== undefined && typeof input.source !== "string") themeError("source 必须是文字", "source");
 if (input.agentId !== undefined && typeof input.agentId !== "string") themeError("agentId 必须是文字", "agentId");
 const origin = { source: agentId ? "agent" : input.source as string | undefined ?? "user", agentId: agentId ?? input.agentId as string | undefined };
 if (input.clear === true) { bus.emit({ type: "themes.preview", clear: true, ...origin }); return { ok: true }; }
 const result = validateThemeManifest(input.manifest);
 if (!result.ok) throw new ThemeStoreError(result.errors);
 bus.emit({ type: "themes.preview", manifest: result.manifest, ...origin });
 return result;
}
export function applyTheme(input: { skin?: unknown; mode?: unknown; accent?: unknown }, store: ThemeStore) {
 if (typeof input.skin !== "string") themeError("skin 必须是合法主题 id", "skin");
 const id = input.skin.startsWith("custom-") ? input.skin.slice(7) : input.skin;
 if (!isThemeId(id)) themeError("skin 必须是合法主题 id", "skin");
 if (!BUILTIN_THEME_IDS.has(input.skin) && !store.get(id)) themeError("主题不存在", "skin");
 if (input.mode !== undefined && !["light", "dark", "system"].includes(String(input.mode))) themeError("明暗模式非法", "mode");
 if (input.accent !== undefined && (typeof input.accent !== "string" || !/^#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/i.test(input.accent))) themeError("强调色必须是十六进制颜色", "accent");
 bus.emit({ type: "themes.apply", skin: input.skin, ...(input.mode !== undefined ? { mode: input.mode } : {}), ...(input.accent !== undefined ? { accent: input.accent } : {}) });
 return { ok: true };
}
