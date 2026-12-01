/**
 * 主题引擎：把一份已校验的 ThemeManifestV1 变成可用的 CSS 规则与 ThemeDef。
 *
 * 设计取舍（v1 冻结）：manifest 必须提供完整必需颜色 token（fail-closed），可选 token / 装饰由这里补
 * 内置中性默认。**不做 token 继承**（`basedOn` 仅作来源标注），避免「内置主题 token 在 CSS 里、引擎读不到」
 * 造成静默缺变量白屏。装饰只走 enum → 内置纯 CSS（渐变），不引入 url() / SVG / 远程资源。
 */
import { DEFAULT_THEME_MOTION, KNOWN_TOKEN_SET, MOTION_EASE_CSS, MOTION_GLOW_VALUE, OPTIONAL_COLOR_TOKENS, OPTIONAL_FONT_TOKENS, OPTIONAL_SIZE_TOKENS, REQUIRED_COLOR_TOKENS, validateThemeManifest, type ThemeDecor, type ThemeManifestV1, type ThemeMotion } from "@pi-assistant/shared";
import type { Mode, ThemeDef } from "./registry.ts";

export type ThemeValidationCompat = ReturnType<typeof validateThemeManifest>;

const SAFE_COLOR_RE = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgba?|hsla?)\([0-9.,%\s/+-]+\)|transparent)$/i;

/** 计算某个 hex 强调色上最清晰的前景色（黑或白），避免纯白/纯黑强调色出现白底白字或黑底黑字。 */
export function contrastFgForColor(color: string): string {
	const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (!m) return "#ffffff";
	const hex = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
	const r = parseInt(hex.slice(0, 2), 16) / 255;
	const g = parseInt(hex.slice(2, 4), 16) / 255;
	const b = parseInt(hex.slice(4, 6), 16) / 255;
	const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	return lum > 0.45 ? "#000000" : "#ffffff";
}

/**
 * 兼容校验 ThemeManifestV1：在当前 shared 尚未合入 `--danger` 可选色前也能安全接受合法 `--danger` 颜色值，
 * 合入后自动直走 shared 的 `validateThemeManifest`。
 */
export function validateThemeManifestCompat(input: unknown): ThemeValidationCompat {
	if (KNOWN_TOKEN_SET.has("--danger") || !input || typeof input !== "object") return validateThemeManifest(input);
	const obj = input as Record<string, unknown>;
	const modes = obj.modes as Record<string, Record<string, unknown>> | undefined;
	if (!modes || typeof modes !== "object") return validateThemeManifest(input);
	const saved: Partial<Record<Mode, string>> = {};
	const extraErrors: { path: string; code: "value"; message: string }[] = [];
	const strippedModes: Record<string, unknown> = { ...modes };
	for (const mode of ["light", "dark"] as const) {
		const m = modes[mode];
		if (m && typeof m === "object" && "--danger" in m) {
			const val = m["--danger"];
			if (typeof val !== "string" || !SAFE_COLOR_RE.test(val.trim())) {
				extraErrors.push({ path: `modes.${mode}.--danger`, code: "value", message: "危险色必须是合法颜色（hex / rgb / rgba / hsl）" });
			} else {
				saved[mode] = val.trim();
			}
			const { "--danger": _drop, ...rest } = m;
			strippedModes[mode] = rest;
		}
	}
	const res = validateThemeManifest({ ...obj, modes: strippedModes });
	if (!res.ok) return { ok: false, errors: [...res.errors, ...extraErrors], warnings: res.warnings };
	if (extraErrors.length) return { ok: false, errors: extraErrors, warnings: res.warnings };
	const merged: ThemeManifestV1 = {
		...res.manifest,
		modes: {
			light: saved.light ? { ...res.manifest.modes.light, "--danger": saved.light } : res.manifest.modes.light,
			dark: saved.dark ? { ...res.manifest.modes.dark, "--danger": saved.dark } : res.manifest.modes.dark,
		},
	};
	return { ok: true, manifest: merged, warnings: res.warnings };
}

/** 自定义主题在 DOM / 注册表里的 skin id 前缀（与 manifest.id 一一对应，避免撞内置 id）。 */
export const CUSTOM_SKIN_PREFIX = "custom-";
export function customSkinId(manifestId: string): string {
	return `${CUSTOM_SKIN_PREFIX}${manifestId}`;
}
export function manifestIdFromSkin(skin: string): string | null {
	return skin.startsWith(CUSTOM_SKIN_PREFIX) ? skin.slice(CUSTOM_SKIN_PREFIX.length) : null;
}

const DEFAULT_SIZE: Record<string, string> = {
	"--r": "16px",
	"--r-sm": "11px",
	"--r-bubble": "16px",
	"--r-tail": "5px",
	"--r-comp": "20px",
	"--r-btn": "11px",
	"--r-chip": "11px",
	"--r-logo": "9px",
	"--r-av": "12px",
};
const DEFAULT_FONT: Record<string, string> = {
	"--font": '-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans GB","Noto Sans CJK SC","Microsoft YaHei",sans-serif',
	"--display": '"SF Pro Display",-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif',
	"--mono": '"SF Mono","JetBrains Mono",ui-monospace,Menlo,monospace',
};
const SHADOW: Record<Mode, Record<string, string>> = {
	light: {
		soft: "0 1px 2px rgba(0,0,0,.05),0 10px 30px rgba(20,20,40,.06)",
		elevated: "0 20px 50px rgba(20,20,60,.12)",
		none: "none",
	},
	dark: {
		soft: "0 1px 0 rgba(255,255,255,.04) inset,0 12px 32px rgba(0,0,0,.5)",
		elevated: "0 0 0 1px rgba(255,255,255,.08),0 20px 60px rgba(0,0,0,.7)",
		none: "none",
	},
};

/**
 * 动效 token：把 manifest.motion（可选）编译成公共控件已有的 `--pa-dur-*` / `--pa-ease-*`，
 * 加上七档滑块等组件消费的 `--mo-scale` / `--mo-glow` / `--mo-style`。
 * 全部缺省 → 内置默认（与 base.css 的 `html{}` 一致），老 v1 主题不破。
 */
export function motionTokens(manifest: ThemeManifestV1): Record<string, string> {
	const m: ThemeMotion = manifest.motion ?? {};
	const ease = (v: string | undefined, fallback: string): string => {
		if (!v) return fallback;
		return (MOTION_EASE_CSS as Record<string, string>)[v] ?? v; // 枚举名 → 内置 bezier；受限 bezier 原样
	};
	return {
		"--pa-dur-fast": m.durationFast ?? DEFAULT_THEME_MOTION.durationFast,
		"--pa-dur": m.duration ?? DEFAULT_THEME_MOTION.duration,
		"--pa-dur-slow": m.durationSlow ?? DEFAULT_THEME_MOTION.durationSlow,
		"--pa-ease-out": ease(m.easeOut, DEFAULT_THEME_MOTION.easeOut),
		"--pa-ease-expand": ease(m.easeExpand, DEFAULT_THEME_MOTION.easeExpand),
		"--pa-ease-spring": ease(m.easeSpring, DEFAULT_THEME_MOTION.easeSpring),
		"--mo-scale": String(m.scale ?? DEFAULT_THEME_MOTION.scale),
		// 与七档滑块设计稿同名的缓动别名（= 通用缓出）；组件也可直接用 --pa-ease-out。
		"--mo-ease": ease(m.easeOut, DEFAULT_THEME_MOTION.easeOut),
		"--mo-glow": MOTION_GLOW_VALUE[m.glow ?? DEFAULT_THEME_MOTION.glow],
		"--mo-style": m.style ?? DEFAULT_THEME_MOTION.style,
	};
}

/** 合并可选 token 默认值，产出一份「每个必需 / 可选 token 都有值」的完整 token 表。 */
export function completeTokens(manifest: ThemeManifestV1, mode: Mode): Record<string, string> {
	const src = manifest.modes[mode] ?? {};
	const out: Record<string, string> = {};
	for (const t of REQUIRED_COLOR_TOKENS) if (src[t]) out[t] = src[t];
	for (const t of OPTIONAL_SIZE_TOKENS) out[t] = src[t] ?? DEFAULT_SIZE[t];
	for (const t of OPTIONAL_FONT_TOKENS) out[t] = src[t] ?? DEFAULT_FONT[t];
	out["--acc2"] = src["--acc2"] ?? src["--acc"] ?? "#8b7bff";
	out["--live"] = src["--live"] ?? src["--ok"] ?? "#4fe3c1";
	out["--danger"] = src["--danger"] ?? (mode === "dark" ? "#f87171" : "#dc2626");
	out["--label-ls"] = ".16em";
	out["--side-w"] = "256px";
	out["--pane-w"] = "312px";
	const decor: ThemeDecor = manifest.decor ?? {};
	const shadow = SHADOW[mode][decor.shadow ?? "soft"] ?? SHADOW[mode].soft;
	out["--shadow"] = shadow;
	out["--comp-shadow"] = shadow === "none" ? "none" : mode === "dark" ? "0 20px 60px rgba(0,0,0,.55)" : "0 16px 44px rgba(20,20,60,.10)";
	out["--btn-shadow"] = `0 6px 18px color-mix(in srgb, ${out["--acc"]} 35%, transparent)`;
	out["--glow"] = `color-mix(in srgb, ${out["--acc"]} 45%, transparent)`;
	out["--desk"] = decor.background === "glow" ? `radial-gradient(circle at 30% 20%, color-mix(in srgb, ${out["--acc"]} 32%, ${out["--bg"]}), ${out["--bg"]} 72%)` : out["--bg"];
	return out;
}

/** 装饰纹理：纯 CSS 渐变（无 url / SVG / 远程资源），只作用于 app 背景层。 */
function textureLayer(decor: ThemeDecor | undefined): string {
	if (decor?.texture === "dots") return "radial-gradient(currentColor 1px, transparent 1.4px)";
	if (decor?.texture === "grid") return "linear-gradient(currentColor 1px, transparent 1px),linear-gradient(90deg,currentColor 1px,transparent 1px)";
	return "";
}

function clipPathFor(corner: DecorCorner): string {
	// 8bit 阶梯边角（step2 = 4px 台阶，step4 = 8px 台阶），只用在装饰元素上，避免裁掉文字。
	if (corner === "step2") return "polygon(4px 0,calc(100% - 4px) 0,100% 4px,100% calc(100% - 4px),calc(100% - 4px) 100%,4px 100%,0 calc(100% - 4px),0 4px)";
	if (corner === "step4") return "polygon(8px 0,calc(100% - 8px) 0,100% 8px,100% calc(100% - 8px),calc(100% - 8px) 100%,8px 100%,0 calc(100% - 8px),0 8px)";
	return "";
}
type DecorCorner = NonNullable<ThemeDecor["corner"]>;

function decls(tokens: Record<string, string>): string {
	return Object.entries(tokens)
		.map(([k, v]) => `${k}:${v}`)
		.join(";");
}

/**
 * 生成自定义主题的 CSS 规则。skin id 用 `custom-<manifest.id>`；调用方负责注入到 `<style>`。
 * 只产出 `[data-skin="…"]` 作用域的变量与少量装饰规则，不写全局 / body 规则。
 */
export function manifestToCss(manifest: ThemeManifestV1): string {
	const skin = customSkinId(manifest.id);
	const sel = `[data-skin="${skin}"]`;
	const decor = manifest.decor;
	const base = decls({ ...completeTokens(manifest, "light"), ...motionTokens(manifest) });
	const light = decls(completeTokens(manifest, "light"));
	const dark = decls(completeTokens(manifest, "dark"));
	const rules: string[] = [`${sel}{${base}}`, `${sel}[data-mode="light"]{${light}}`, `${sel}[data-mode="dark"]{${dark}}`];
	// reduced-motion 安全网：主题自己的动效 token 不能绕开系统的减弱动效（同特异性下后写覆盖）。
	// 组件侧仍应自查 matchMedia，这里只是兜底：把时长置零、倍率置 0，去掉位移 / 循环。
	rules.push(`@media (prefers-reduced-motion: reduce){${sel}{--pa-dur-fast:0s;--pa-dur:0s;--pa-dur-slow:0s;--mo-scale:0}}`);
	const tex = textureLayer(decor);
	if (tex) {
		const size = decor?.texture === "dots" ? "12px 12px" : "16px 16px";
		rules.push(`${sel} .pa-app{background-image:${tex};background-size:${size};background-color:var(--bg)}`);
	}
	const clip = decor?.corner ? clipPathFor(decor.corner) : "";
	if (clip) rules.push(`${sel} .pa-send,${sel} .pa-badge,${sel} .pa-av,${sel} .pa-logo{clip-path:${clip}}`);
	return rules.join("\n");
}

/** 从 manifest 派生注册表元数据（供 getTheme / ThemePreview / applyTheme 使用）。 */
export function themeDefFromManifest(manifest: ThemeManifestV1): ThemeDef {
	const l = manifest.modes.light;
	const d = manifest.modes.dark;
	const accents = Array.from(new Set([l["--acc"], d["--acc"], l["--acc2"], d["--acc2"], l["--ok"], d["--ok"]].filter((x): x is string => !!x && /^#[0-9a-f]{6}$/i.test(x))));
	const tagline = manifest.author ? `由 ${manifest.author} 创作` : manifest.basedOn ? `基于 ${manifest.basedOn}` : "自定义主题";
	return {
		id: customSkinId(manifest.id),
		name: manifest.name,
		tagline,
		accent: { light: l["--acc"] ?? "#6a57ff", dark: d["--acc"] ?? "#8b7bff" },
		accents,
		chrome: { light: l["--bg"] ?? "#f4f4f6", dark: d["--bg"] ?? "#09090b" },
	};
}

/**
 * 「内置主题另存为 DIY 主题」：读取内置主题在两个模式下的真实 CSS 变量（getComputedStyle），
 * 转成一份合法 manifest。内置的渐变类 token（如 glass / warm 的 `--user-bg`）不在 v1 白名单内，
 * 这里退化成 `--acc`（保证校验通过、视觉接近），读到的值若整体校验不过就返回 null（不硬塞坏数据）。
 */
export function builtinManifestFromComputed(builtinId: string, name: string): ThemeManifestV1 | null {
	if (typeof document === "undefined") return null;
	const el = document.documentElement;
	const prevSkin = el.dataset.skin;
	const prevMode = el.dataset.mode;
	const readMode = (mode: Mode): Record<string, string> => {
		el.dataset.skin = builtinId;
		el.dataset.mode = mode;
		const cs = getComputedStyle(el);
		const out: Record<string, string> = {};
		for (const t of [...REQUIRED_COLOR_TOKENS, ...OPTIONAL_COLOR_TOKENS, ...OPTIONAL_SIZE_TOKENS, ...OPTIONAL_FONT_TOKENS]) {
			const v = cs.getPropertyValue(t).trim();
			if (v) out[t] = v;
		}
		return out;
	};
	try {
		const light = readMode("light");
		const dark = readMode("dark");
		// 渐变（不在白名单）→ 用强调色兜底，避免整体校验失败
		for (const mode of [light, dark]) if (/gradient\(/i.test(mode["--user-bg"] ?? "")) mode["--user-bg"] = mode["--acc"];
		const now = new Date().toISOString();
		const c = globalThis.crypto as Crypto | undefined;
		const id = c?.randomUUID ? c.randomUUID() : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
		const candidate = { manifestVersion: 1, id, name, basedOn: builtinId, modes: { light, dark }, createdAt: now, updatedAt: now };
		const r = validateThemeManifestCompat(candidate);
		return r.ok ? r.manifest : null;
	} finally {
		if (prevSkin) el.dataset.skin = prevSkin;
		if (prevMode) el.dataset.mode = prevMode;
	}
}
