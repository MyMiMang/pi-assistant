/**
 * 轻量主题读取与 DOM 应用：供入口 main.tsx 在未加载主应用 store 时直接应用皮肤与明暗，
 * 严禁引入 zustand、store、api 或业务组件，避免 /pet、/hostbar、/pair 拖入主应用包。
 */
import { contrastFgForColor } from "./themes/manifest";
import { getTheme } from "./themes/registry";

export type Theme = "light" | "dark" | "system";

/** 从 localStorage 读取已保存的外观偏好（须在 migrate 注册自定义皮肤后调用）。 */
export function readStoredAppearance(): { theme: Theme; skin: string; accent: string } {
	const hasStorage = typeof localStorage !== "undefined";
	const rawSkin = hasStorage ? localStorage.getItem("pia.skin") : null;
	const def = getTheme(rawSkin);
	const rawTheme = hasStorage ? localStorage.getItem("pia.theme") : null;
	const theme: Theme = rawTheme === "light" || rawTheme === "dark" || rawTheme === "system" ? rawTheme : (def.defaultMode ?? "system");
	const accent = (hasStorage ? localStorage.getItem("pia.accent") : null) ?? "";
	return { theme, skin: def.id, accent };
}

/** 应用主题到 <html>：data-skin（主题）、data-mode（明暗）、.dark（Tailwind dark: 变体）、自选强调色及其高对比前景色。 */
export function applyTheme(theme: Theme, accent: string, skin?: string) {
	const def = getTheme(skin);
	const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
	const el = document.documentElement;
	el.dataset.skin = def.id;
	el.dataset.mode = dark ? "dark" : "light";
	el.classList.toggle("dark", dark);
	if (accent) (el.dataset.userAccent = "", el.style.setProperty("--user-acc", accent), el.style.setProperty("--user-acc-fg", contrastFgForColor(accent)));
	else (delete el.dataset.userAccent, el.style.removeProperty("--user-acc"), el.style.removeProperty("--user-acc-fg"));
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", def.chrome[dark ? "dark" : "light"]);
}
