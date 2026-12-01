/**
 * 主题注册表。每个主题 = 一份 CSS（themes/<id>.css，用 [data-skin=<id>] 限定，定义设计 token 与组件微调）+ 这里的一条元数据。
 * 新增主题：放一个 CSS 文件、在 themes/index.css 里 @import、在 THEMES 里加一条即可，组件代码不用改。
 * 设计 token（CSS 变量）约定见 docs/DESIGN.md §5.18：--bg --side --panel --card --fg --mut --mut2 --line --line-strong --hover
 * --active --user-bg --user-fg --acc --acc-fg --acc-soft --ok --warn --shadow --comp-shadow --btn-shadow --font --display --mono
 * --r --r-sm --r-bubble --r-tail --r-comp --r-btn --r-chip --r-send --r-av --r-logo，以及 Tailwind 灰阶锚点 --z-light / --z-dark。
 */
export type Mode = "light" | "dark";
export interface ThemePreview {
	bg: string;
	side: string;
	card: string;
	fg: string;
	mut: string;
	line: string;
	acc: string;
	user: string;
}
export interface ThemeDef {
	id: string;
	name: string;
	tagline: string;
	/** 默认强调色（浅色/深色），也是“主题默认”选项 */
	accent: Record<Mode, string>;
	/** 设置页可选强调色 */
	accents: string[];
	/** 浏览器地址栏颜色 */
	chrome: Record<Mode, string>;
	/** 没有用户选择时的默认明暗（例：暗夜默认深色） */
	defaultMode?: Mode;
}

export const THEMES: ThemeDef[] = [
	{
		id: "default",
		name: "默认",
		tagline: "纯白浅色与纯黑深色，克制留白、清晰易读",
		accent: { light: "#0a0a0a", dark: "#ffffff" },
		accents: ["#0a0a0a", "#ffffff", "#2563eb", "#16a34a", "#d97706", "#dc2626"],
		chrome: { light: "#ffffff", dark: "#000000" },
	},
];
/** 默认主题：纯白浅色与纯黑深色。首次安装 / 清空存储 / 无效 id 都落到它。 */
export const DEFAULT_THEME = "default";

/**
 * 已移除的内置主题 id → 迁移目标。只用于解析**注册表里没有**的旧 id，
 * 所以用户自己通过 registerTheme() 注册成同名 id 的主题不会被误并。
 */
export const REMOVED_SKINS: Record<string, string> = {
	linear: "default",
	warm: "default",
	noir: "default",
	glass: "default",
	pixel: "default",
};

const registry = new Map(THEMES.map((t) => [t.id, t]));
/** 预留：运行时注册额外主题（例如从已保存的 DIY manifest 注册）。不写入 THEMES（THEMES 始终是内置列表）。 */
export function registerTheme(def: ThemeDef) {
	registry.set(def.id, def);
}
/** 移除运行时注册的主题（仅用于取消未保存的临时预览；内置主题不会被移除）。 */
export function unregisterTheme(id: string) {
	if (THEMES.some((t) => t.id === id)) return;
	registry.delete(id);
}
export function getTheme(id: string | null | undefined): ThemeDef {
	const key = id ?? "";
	const direct = registry.get(key);
	if (direct) return direct;
	const migrated = REMOVED_SKINS[key];
	return (migrated && registry.get(migrated)) || registry.get(DEFAULT_THEME)!;
}

/** 把任意历史 / 非法 skin 值解析成当前有效的主题 id（例如已移除的 `linear` → `warm`）。 */
export function normalizeSkin(id: string | null | undefined): string {
	return getTheme(id).id;
}
