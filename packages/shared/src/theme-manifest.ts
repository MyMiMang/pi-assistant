/** 前后端共享的安全主题白名单；整份 fail-closed，对比度只警告。
 * 禁止自由 CSS/JS/url；图片仅存稳定附件 id，不存路径或 base64。
 * 不是 Pi SDK TUI theme；设计见 docs/design/appearance-themes.md。
 */

export const THEME_MANIFEST_VERSION = 1 as const;

/** 可直接编辑的黑白起点；不是内置皮肤，不参与继承。 */
export const THEME_STARTER_TEMPLATE: ThemeManifestV1 = {
 manifestVersion: 1, id: "starter-template", name: "黑白起点", basedOn: "default",
 modes: {
  light: { "--bg": "#ffffff", "--side": "#ffffff", "--panel": "#ffffff", "--card": "#ffffff", "--fg": "#000000", "--mut": "#000000", "--mut2": "#000000", "--line": "#000000", "--line-strong": "#000000", "--hover": "#ffffff", "--active": "#ffffff", "--user-bg": "#000000", "--user-fg": "#ffffff", "--acc": "#000000", "--acc-fg": "#ffffff", "--acc-soft": "#ffffff", "--ok": "#000000", "--warn": "#000000", "--danger": "#000000", "--z-light": "#ffffff", "--z-dark": "#000000" },
  dark: { "--bg": "#000000", "--side": "#000000", "--panel": "#000000", "--card": "#000000", "--fg": "#ffffff", "--mut": "#ffffff", "--mut2": "#ffffff", "--line": "#ffffff", "--line-strong": "#ffffff", "--hover": "#000000", "--active": "#000000", "--user-bg": "#ffffff", "--user-fg": "#000000", "--acc": "#ffffff", "--acc-fg": "#000000", "--acc-soft": "#000000", "--ok": "#ffffff", "--warn": "#ffffff", "--danger": "#ffffff", "--z-light": "#ffffff", "--z-dark": "#000000" },
 },
 decor: { texture: "none", corner: "round", shadow: "none", background: "flat" },
 createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};

export function describeThemeSchema() {
 return {
  version: THEME_MANIFEST_VERSION, requiredColors: REQUIRED_COLOR_TOKENS, optionalColors: OPTIONAL_COLOR_TOKENS,
  optionalSizes: OPTIONAL_SIZE_TOKENS, optionalFonts: OPTIONAL_FONT_TOKENS,
  decor: { texture: DECOR_TEXTURES, corner: DECOR_CORNERS, shadow: DECOR_SHADOWS, background: DECOR_BACKGROUNDS },
  motion: { durationMinMs: MOTION_DURATION_MIN_MS, durationMaxMs: MOTION_DURATION_MAX_MS, ease: MOTION_EASE_NAMES, scaleMin: MOTION_SCALE_MIN, scaleMax: MOTION_SCALE_MAX, glow: MOTION_GLOW_LEVELS, style: MOTION_STYLES, defaults: DEFAULT_THEME_MOTION },
  starterTemplate: structuredClone(THEME_STARTER_TEMPLATE),
  tokenDescriptions: {
   "--bg": "页面背景", "--side": "侧栏背景", "--panel": "面板背景", "--card": "卡片背景", "--fg": "正文颜色", "--mut": "次要文字", "--mut2": "弱化文字", "--line": "边框", "--line-strong": "强调边框", "--hover": "悬停背景", "--active": "选中背景", "--user-bg": "用户消息背景", "--user-fg": "用户消息文字", "--acc": "强调色", "--acc-fg": "强调色上的文字", "--acc-soft": "柔和强调背景", "--ok": "成功", "--warn": "警告", "--danger": "危险操作与错误", "--z-light": "明亮混色端点", "--z-dark": "深色混色端点", "--acc2": "辅助强调色", "--live": "实时状态",
   "--r": "通用圆角", "--r-sm": "小圆角", "--r-bubble": "消息圆角", "--r-tail": "消息尾部圆角", "--r-comp": "输入区圆角", "--r-btn": "按钮圆角", "--r-chip": "标签圆角", "--r-logo": "标志圆角", "--r-av": "头像圆角", "--font": "正文字体", "--display": "标题字体", "--mono": "等宽字体",
   colors: "只接受十六进制、rgb/rgba/hsl/hsla 或 transparent；禁止任意 CSS、JS、url()", sizes: "0..64px 或 0..4rem/em", fonts: "仅字体名列表，不接受函数或网址", motion: "时长 40..1200ms；缓动枚举或受限 cubic-bezier（x 为 0..1，y 为 -0.5..1.5）；倍率 0.5..2",
  },
 };
}

/** 必需的颜色 token（缺一个就 fail-closed；保证换主题后界面不会出现未定义变量导致白屏 / 透明）。 */
export const REQUIRED_COLOR_TOKENS = [
 "--bg", "--side", "--panel", "--card", "--fg", "--mut", "--mut2", "--line", "--line-strong", "--hover", "--active",
 "--user-bg", "--user-fg", "--acc", "--acc-fg", "--acc-soft", "--ok", "--warn", "--z-light", "--z-dark",
] as const;

/** 可选颜色 token（缺省由引擎补内置中性值）。 */
export const OPTIONAL_COLOR_TOKENS = ["--acc2", "--live", "--danger"] as const;

/** 可选尺寸 token（px / rem，限范围）。 */
export const OPTIONAL_SIZE_TOKENS = ["--r", "--r-sm", "--r-bubble", "--r-tail", "--r-comp", "--r-btn", "--r-chip", "--r-logo", "--r-av"] as const;

/** 可选字体 token（字体名列表，严格字符集，不接受 url / 函数）。 */
export const OPTIONAL_FONT_TOKENS = ["--font", "--display", "--mono"] as const;

export const REQUIRED_COLOR_TOKEN_SET = new Set<string>(REQUIRED_COLOR_TOKENS);
export const KNOWN_TOKEN_SET = new Set<string>([...REQUIRED_COLOR_TOKENS, ...OPTIONAL_COLOR_TOKENS, ...OPTIONAL_SIZE_TOKENS, ...OPTIONAL_FONT_TOKENS]);

/** 装饰：全部 enum → 内置 CSS，不接受自由字符串。 */
export const DECOR_TEXTURES = ["none", "dots", "grid"] as const;
export const DECOR_CORNERS = ["round", "step2", "step4"] as const;
export const DECOR_SHADOWS = ["soft", "elevated", "none"] as const;
export const DECOR_BACKGROUNDS = ["flat", "glow"] as const;
export type DecorTexture = (typeof DECOR_TEXTURES)[number];
export type DecorCorner = (typeof DECOR_CORNERS)[number];
export type DecorShadow = (typeof DECOR_SHADOWS)[number];
export type DecorBackground = (typeof DECOR_BACKGROUNDS)[number];

/** 有界动效 token；light/dark 共用，旧主题缺省由引擎补默认。 */

/** 允许的时长范围（毫秒）。太短看不见、太长拖慢交互。 */
export const MOTION_DURATION_MIN_MS = 40;
export const MOTION_DURATION_MAX_MS = 1200;
/** 时长倍率范围（`--mo-scale`）。 */
export const MOTION_SCALE_MIN = 0.5;
export const MOTION_SCALE_MAX = 2;

/** 缓动枚举名 → 内置 CSS timing-function（不引入外部资源）。 */
export const MOTION_EASE_NAMES = ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "standard", "emphasized", "spring-soft"] as const;
export type MotionEaseName = (typeof MOTION_EASE_NAMES)[number];

/** 光晕强度枚举 → `--mo-glow` 数字。 */
export const MOTION_GLOW_LEVELS = ["none", "subtle", "normal", "strong"] as const;
export type MotionGlow = (typeof MOTION_GLOW_LEVELS)[number];

/** 过渡风格：smooth 连续缓动 / steps 离散成步（像素风用）。 */
export const MOTION_STYLES = ["smooth", "steps"] as const;
export type MotionStyle = (typeof MOTION_STYLES)[number];

/** 缓动枚举名 → CSS 值（引擎映射；cubic-bezier 只作内置常量，不接受任意字符串）。 */
export const MOTION_EASE_CSS: Record<MotionEaseName, string> = {
 linear: "linear", ease: "ease", "ease-in": "ease-in", "ease-out": "ease-out", "ease-in-out": "ease-in-out",
 standard: "cubic-bezier(.2,.8,.2,1)", emphasized: "cubic-bezier(.22,1,.36,1)", "spring-soft": "cubic-bezier(.2,.9,.3,1.35)",
};

/** 光晕枚举 → `--mo-glow` 数字。 */
export const MOTION_GLOW_VALUE: Record<MotionGlow, string> = { none: "0", subtle: ".5", normal: "1", strong: "1.6" };

/** 主题动效段（顶层，模式无关）。全部可选；缺省由引擎补内置默认。 */
export interface ThemeMotion {
 durationFast?: string; duration?: string; durationSlow?: string;
 easeOut?: string; easeExpand?: string; easeSpring?: string;
 scale?: number; glow?: MotionGlow; style?: MotionStyle;
}

/** 引擎 / 文档使用的内置默认动效（与 `base.css` 的 `html{}` 默认值一致）。 */
export const DEFAULT_THEME_MOTION: Required<ThemeMotion> = {
 durationFast: ".12s", duration: ".18s", durationSlow: ".26s",
 easeOut: "cubic-bezier(.2,.8,.2,1)", easeExpand: "cubic-bezier(.22,1,.36,1)", easeSpring: "cubic-bezier(.2,.9,.3,1.35)",
 scale: 1, glow: "normal", style: "smooth",
};

/** 图片素材用途：reference 只作参考（默认导出不含）；background / decor 是用户显式选定的主题素材。 */
export const THEME_IMAGE_USAGES = ["reference", "background", "decor"] as const;
export type ThemeImageUsage = (typeof THEME_IMAGE_USAGES)[number];

export const MANIFEST_LIMITS = {
 nameMax: 24, authorMax: 32, altMax: 80, imagesMax: 6,
 imageBytesMax: 8 * 1024 * 1024, imagePixelsMax: 4096 * 4096, idMax: 64, basedOnMax: 64,
} as const;

export interface ThemeImageRef {
 /** 稳定附件 id；usage 缺省 reference，不导出参考图。 */
 attachmentId: string; usage?: ThemeImageUsage; mime: string;
 width?: number; height?: number; bytes?: number; sha256?: string; alt?: string;
}

export interface ThemeDecor {
 texture?: DecorTexture; corner?: DecorCorner; shadow?: DecorShadow; background?: DecorBackground;
}

export type ThemeTokenMap = Record<string, string>;

export interface ThemeManifestV1 {
 manifestVersion: 1; id: string; name: string; author?: string;
 /** basedOn 仅作来源标注，不继承 token；id 不直接作为路径。 */
 basedOn?: string;
 modes: { light: ThemeTokenMap; dark: ThemeTokenMap };
 decor?: ThemeDecor; motion?: ThemeMotion; images?: ThemeImageRef[];
 createdAt: string; updatedAt: string;
}

export interface ThemeError {
	/** 出错字段路径，例如 `modes.light.--bg`。 */
	path: string;
	code: "required" | "type" | "value" | "unknown_token" | "too_long" | "too_many" | "format" | "unsupported";
	message: string;
	expected?: string;
	actual?: string;
}

export type ThemeManifestValidation =
	| { ok: true; manifest: ThemeManifestV1; warnings: string[] }
	| { ok: false; errors: ThemeError[]; warnings: string[] };

// 值校验（严格、fail-closed）

const FORBIDDEN_IN_VALUE = /[\\;{}<>@\n\r]|url\s*\(|\/\*/i;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_HSL = /^(?:rgba?|hsla?)\(\s*[0-9.]+%?(?:\s*[,/]\s*[0-9.]+%?){2,3}\s*\)$/i;
const LENGTH = /^([0-9]+(?:\.[0-9]+)?)(px|rem|em)$/;
const FONT_LIST = /^[A-Za-z0-9\u4e00-\u9fff\s,'"-]+$/;
const DURATION = /^([0-9]*\.?[0-9]+)(ms|s)$/i;
const CUBIC_BEZIER = /^cubic-bezier\(\s*(-?[0-9]*\.?[0-9]+)\s*,\s*(-?[0-9]*\.?[0-9]+)\s*,\s*(-?[0-9]*\.?[0-9]+)\s*,\s*(-?[0-9]*\.?[0-9]+)\s*\)$/i;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const MIME_IMAGE = /^image\/[a-z0-9.+-]+$/i;

function isColor(v: string): boolean {
	if (v === "transparent") return true;
	return HEX.test(v) || RGB_HSL.test(v);
}

function isLength(v: string): boolean {
	const m = LENGTH.exec(v);
	if (!m) return false;
	const n = Number(m[1]);
	const unit = m[2];
	if (unit === "px") return n >= 0 && n <= 64;
	return n >= 0 && n <= 4; // rem / em
}

function isFontList(v: string): boolean {
	return v.length > 0 && v.length <= 200 && FONT_LIST.test(v) && !FORBIDDEN_IN_VALUE.test(v);
}

function err(path: string, code: ThemeError["code"], message: string, expected?: string, actual?: string): ThemeError {
	return { path, code, message, expected, actual };
}

/** 时长串 → 毫秒；非法返回 null。 */
function durationMs(v: string): number | null {
	const m = DURATION.exec(v);
	if (!m) return null;
	const n = Number(m[1]);
	if (!Number.isFinite(n)) return null;
	return m[2].toLowerCase() === "s" ? n * 1000 : n;
}

/** 缓动：枚举名或受限 cubic-bezier()（x∈[0,1]，y∈[-0.5,1.5]）。 */
function isMotionEase(v: string): boolean {
	if ((MOTION_EASE_NAMES as readonly string[]).includes(v)) return true;
	const m = CUBIC_BEZIER.exec(v);
	if (!m) return false;
	const nums = [m[1], m[2], m[3], m[4]].map(Number);
	if (nums.some((n) => !Number.isFinite(n))) return false;
	const [x1, y1, x2, y2] = nums;
	return x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1 && y1 >= -0.5 && y1 <= 1.5 && y2 >= -0.5 && y2 <= 1.5;
}

/** 校验 `motion` 段：未知字段 fail-closed；坏值整份拒绝。 */
function validateMotion(motion: unknown, errors: ThemeError[]): ThemeMotion | undefined {
	if (motion == null) return undefined;
	if (typeof motion !== "object" || Array.isArray(motion)) {
		errors.push(err("motion", "type", "必须是对象", "object", Array.isArray(motion) ? "array" : typeof motion));
		return undefined;
	}
	const m = motion as Record<string, unknown>;
	const known = new Set(["durationFast", "duration", "durationSlow", "easeOut", "easeExpand", "easeSpring", "scale", "glow", "style"]);
	for (const k of Object.keys(m)) {
		if (!known.has(k)) errors.push(err(`motion.${k}`, "unknown_token", "不在动效白名单内，已拒绝", [...known].join(" / "), k));
	}
	const out: ThemeMotion = {};
	for (const key of ["durationFast", "duration", "durationSlow"] as const) {
		const v = m[key];
		if (v == null) continue;
		if (typeof v !== "string" || FORBIDDEN_IN_VALUE.test(v)) {
			errors.push(err(`motion.${key}`, "value", "时长值非法", "如 .12s / 180ms", typeof v === "string" ? v.slice(0, 40) : typeof v));
			continue;
		}
		const ms = durationMs(v.trim());
		if (ms == null || ms < MOTION_DURATION_MIN_MS || ms > MOTION_DURATION_MAX_MS) {
			errors.push(err(`motion.${key}`, "value", "时长超范围", `${MOTION_DURATION_MIN_MS}..${MOTION_DURATION_MAX_MS}ms`, v));
			continue;
		}
		out[key] = v.trim();
	}
	for (const key of ["easeOut", "easeExpand", "easeSpring"] as const) {
		const v = m[key];
		if (v == null) continue;
		if (typeof v !== "string" || FORBIDDEN_IN_VALUE.test(v) || !isMotionEase(v.trim())) {
			errors.push(err(`motion.${key}`, "value", "缓动值非法（只允许枚举名或受限 cubic-bezier()）", MOTION_EASE_NAMES.join(" / ") + " / cubic-bezier(x1,y1,x2,y2)", typeof v === "string" ? v.slice(0, 60) : typeof v));
			continue;
		}
		out[key] = v.trim();
	}
	if (m.scale != null) {
		const v = m.scale;
		if (typeof v !== "number" || !Number.isFinite(v) || v < MOTION_SCALE_MIN || v > MOTION_SCALE_MAX) {
			errors.push(err("motion.scale", "value", "倍率超范围", `${MOTION_SCALE_MIN}..${MOTION_SCALE_MAX}`, String(v)));
		} else out.scale = v;
	}
	if (m.glow != null) {
		if (typeof m.glow !== "string" || !(MOTION_GLOW_LEVELS as readonly string[]).includes(m.glow)) {
			errors.push(err("motion.glow", "value", "光晕枚举非法", MOTION_GLOW_LEVELS.join(" / "), String(m.glow)));
		} else out.glow = m.glow as MotionGlow;
	}
	if (m.style != null) {
		if (typeof m.style !== "string" || !(MOTION_STYLES as readonly string[]).includes(m.style)) {
			errors.push(err("motion.style", "value", "过渡风格枚举非法", MOTION_STYLES.join(" / "), String(m.style)));
		} else out.style = m.style as MotionStyle;
	}
	return Object.keys(out).length ? out : undefined;
}

function validateTokenMap(map: unknown, path: string, errors: ThemeError[], warnings: string[]) {
	if (map == null || typeof map !== "object" || Array.isArray(map)) {
		errors.push(err(path, "type", "必须是一个对象", "object", Array.isArray(map) ? "array" : typeof map));
		return {} as ThemeTokenMap;
	}
	const out: ThemeTokenMap = {};
	for (const [k, raw] of Object.entries(map as Record<string, unknown>)) {
		const key = k.trim();
		const tokenPath = `${path}.${key}`;
		if (!key.startsWith("--")) {
			errors.push(err(tokenPath, "format", "token 必须以 -- 开头", "--xxx", key));
			continue;
		}
		if (!KNOWN_TOKEN_SET.has(key)) {
			errors.push(err(tokenPath, "unknown_token", "不在白名单内，已拒绝（不注入未知变量）", REQUIRED_COLOR_TOKENS.join(" / ") + " / 可选 token", key));
			continue;
		}
		if (typeof raw !== "string") {
			errors.push(err(tokenPath, "type", "token 值必须是字符串", "string", typeof raw));
			continue;
		}
		const v = raw.trim();
		if (v.length === 0 || v.length > 200) {
			errors.push(err(tokenPath, "value", "token 值长度非法", "1..200 字符", String(v.length)));
			continue;
		}
		if (FORBIDDEN_IN_VALUE.test(v)) {
			errors.push(err(tokenPath, "value", "值里含被禁止的字符 / 函数（url、@、;、{}、<>、\\ 等）", "安全的颜色 / 尺寸 / 字体值", v.slice(0, 40)));
			continue;
		}
		if (REQUIRED_COLOR_TOKEN_SET.has(key) || (OPTIONAL_COLOR_TOKENS as readonly string[]).includes(key)) {
			if (!isColor(v)) {
				errors.push(err(tokenPath, "value", "不是允许的颜色写法", "#rgb/#rrggbb(/#aa) 或 rgb()/rgba()/hsl()/hsla()/transparent", v));
				continue;
			}
		} else if ((OPTIONAL_SIZE_TOKENS as readonly string[]).includes(key)) {
			if (!isLength(v)) {
				errors.push(err(tokenPath, "value", "不是允许的尺寸", "0..64px 或 0..4rem/em", v));
				continue;
			}
		} else if ((OPTIONAL_FONT_TOKENS as readonly string[]).includes(key)) {
			if (!isFontList(v)) {
				errors.push(err(tokenPath, "value", "字体值非法（只允许字体名列表）", "字体名 / 逗号分隔的字体族", v));
				continue;
			}
		}
		out[key] = v;
	}
	return out;
}

function validateDecor(decor: unknown, errors: ThemeError[]): ThemeDecor | undefined {
	if (decor == null) return undefined;
	if (typeof decor !== "object" || Array.isArray(decor)) {
		errors.push(err("decor", "type", "必须是对象", "object", Array.isArray(decor) ? "array" : typeof decor));
		return undefined;
	}
	const d = decor as Record<string, unknown>;
	for (const key of Object.keys(d)) if (!["texture", "corner", "shadow", "background"].includes(key)) errors.push(err(`decor.${key}`, "unknown_token", "未知装饰字段"));
	const out: ThemeDecor = {};
	const check = <T extends string>(key: keyof ThemeDecor, allowed: readonly T[]) => {
		const v = d[key];
		if (v == null) return;
		if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
			errors.push(err(`decor.${key}`, "value", "不是允许的枚举值", allowed.join(" / "), String(v)));
			return;
		}
		(out as Record<string, string>)[key] = v;
	};
	check("texture", DECOR_TEXTURES);
	check("corner", DECOR_CORNERS);
	check("shadow", DECOR_SHADOWS);
	check("background", DECOR_BACKGROUNDS);
	return Object.keys(out).length ? out : undefined;
}

function validateImages(images: unknown, errors: ThemeError[]): ThemeImageRef[] | undefined {
	if (images == null) return undefined;
	if (!Array.isArray(images)) {
		errors.push(err("images", "type", "必须是数组", "array", typeof images));
		return undefined;
	}
	if (images.length > MANIFEST_LIMITS.imagesMax) {
		errors.push(err("images", "too_many", "参考 / 素材图数量超限", `≤ ${MANIFEST_LIMITS.imagesMax}`, String(images.length)));
		return undefined;
	}
	const out: ThemeImageRef[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < images.length; i++) {
		const raw = images[i] as Record<string, unknown> | null;
		const p = `images[${i}]`;
		if (raw == null || typeof raw !== "object") {
			errors.push(err(p, "type", "必须是对象", "object", typeof raw));
			continue;
		}
		const attachmentId = typeof raw.attachmentId === "string" ? raw.attachmentId.trim() : "";
		if (!attachmentId || attachmentId.length > 128 || !SAFE_ID.test(attachmentId)) {
			errors.push(err(`${p}.attachmentId`, "value", "附件 id 非法（只允许稳定 id，不允许路径）", "稳定附件 id", attachmentId.slice(0, 40)));
			continue;
		}
		if (seen.has(attachmentId)) {
			errors.push(err(`${p}.attachmentId`, "value", "重复的附件引用", "每个附件只出现一次", attachmentId));
			continue;
		}
		const mime = typeof raw.mime === "string" ? raw.mime.trim() : "";
		if (!MIME_IMAGE.test(mime)) {
			errors.push(err(`${p}.mime`, "value", "必须是图片 MIME", "image/png 等", mime));
			continue;
		}
		const usage = raw.usage == null ? "reference" : raw.usage;
		if (typeof usage !== "string" || !(THEME_IMAGE_USAGES as readonly string[]).includes(usage)) {
			errors.push(err(`${p}.usage`, "value", "用途非法", THEME_IMAGE_USAGES.join(" / "), String(usage)));
			continue;
		}
		const ref: ThemeImageRef = { attachmentId, mime, usage: usage as ThemeImageUsage };
		for (const numKey of ["width", "height", "bytes"] as const) {
			const v = raw[numKey];
			if (v == null) continue;
			if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MANIFEST_LIMITS.imagePixelsMax * 8) {
				errors.push(err(`${p}.${numKey}`, "value", "数值非法", "非负有限数", String(v)));
				continue;
			}
			ref[numKey] = Math.round(v);
		}
		if (ref.width && ref.height && ref.width * ref.height > MANIFEST_LIMITS.imagePixelsMax) {
			errors.push(err(p, "value", "像素总量超限", `≤ ${MANIFEST_LIMITS.imagePixelsMax} 像素`, `${ref.width}x${ref.height}`));
			continue;
		}
		if (ref.bytes != null && ref.bytes > MANIFEST_LIMITS.imageBytesMax) {
			errors.push(err(`${p}.bytes`, "value", "图片字节数超限", `≤ ${MANIFEST_LIMITS.imageBytesMax}`, String(ref.bytes)));
			continue;
		}
		if (raw.sha256 != null) {
			if (typeof raw.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(raw.sha256)) {
				errors.push(err(`${p}.sha256`, "value", "sha256 非法", "64 位十六进制", String(raw.sha256).slice(0, 20)));
				continue;
			}
			ref.sha256 = raw.sha256.toLowerCase();
		}
		if (raw.alt != null) {
			if (typeof raw.alt !== "string" || raw.alt.length > MANIFEST_LIMITS.altMax) {
				errors.push(err(`${p}.alt`, "value", "alt 文本非法 / 过长", `≤ ${MANIFEST_LIMITS.altMax} 字符`, typeof raw.alt === "string" ? String(raw.alt.length) : typeof raw.alt));
				continue;
			}
			ref.alt = raw.alt.trim();
		}
		seen.add(attachmentId);
		out.push(ref);
	}
	return out.length ? out : undefined;
}

// 主校验入口

/** 解析并校验一份 manifest（未知输入）。fail-closed：任一错误即返回 ok:false，不产出部分结果。 */
export function validateThemeManifest(input: unknown): ThemeManifestValidation {
	const errors: ThemeError[] = [];
	const warnings: string[] = [];
	if (input == null || typeof input !== "object" || Array.isArray(input)) {
		return { ok: false, errors: [err("", "type", "manifest 必须是对象", "object", Array.isArray(input) ? "array" : typeof input)], warnings };
	}
	const raw = input as Record<string, unknown>;
	for (const key of Object.keys(raw)) if (!["manifestVersion", "id", "name", "author", "basedOn", "modes", "decor", "motion", "images", "createdAt", "updatedAt"].includes(key)) errors.push(err(key, "unknown_token", "未知主题字段，不接受任意 CSS 或脚本"));

	if (raw.manifestVersion !== THEME_MANIFEST_VERSION) {
		errors.push(err("manifestVersion", "unsupported", "manifest 版本不支持", String(THEME_MANIFEST_VERSION), String(raw.manifestVersion)));
	}
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!id || id.length > MANIFEST_LIMITS.idMax || !SAFE_ID.test(id)) {
		errors.push(err("id", "value", "id 非法（只允许字母数字-_，且不能是路径）", "uuid 或安全 id", id.slice(0, 40)));
	}
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name) errors.push(err("name", "required", "主题名必填", "1..24 字符", ""));
	else if (name.length > MANIFEST_LIMITS.nameMax) errors.push(err("name", "too_long", "主题名过长", `≤ ${MANIFEST_LIMITS.nameMax} 字符`, String(name.length)));
	if (name && /[\n\r<>]/.test(name)) errors.push(err("name", "value", "主题名含非法字符", "普通文本", name.slice(0, 20)));

	let author: string | undefined;
	if (raw.author != null) {
		if (typeof raw.author !== "string" || raw.author.length > MANIFEST_LIMITS.authorMax) {
			errors.push(err("author", "too_long", "作者名非法 / 过长", `≤ ${MANIFEST_LIMITS.authorMax} 字符`, typeof raw.author === "string" ? String(raw.author.length) : typeof raw.author));
		} else author = raw.author.trim();
	}
	let basedOn: string | undefined;
	if (raw.basedOn != null) {
		if (typeof raw.basedOn !== "string" || !raw.basedOn.trim() || raw.basedOn.length > MANIFEST_LIMITS.basedOnMax || !SAFE_ID.test(raw.basedOn.trim())) {
			errors.push(err("basedOn", "value", "basedOn 非法", "内置主题 id", String(raw.basedOn).slice(0, 40)));
		} else basedOn = raw.basedOn.trim();
	}

	const modesRaw = raw.modes as Record<string, unknown> | undefined;
	let light: ThemeTokenMap = {};
	let dark: ThemeTokenMap = {};
	if (modesRaw == null || typeof modesRaw !== "object" || Array.isArray(modesRaw)) {
		errors.push(err("modes", "required", "必须提供 light / dark 两套 token", "{light, dark}", String(modesRaw)));
	} else {
		light = validateTokenMap(modesRaw.light, "modes.light", errors, warnings);
		dark = validateTokenMap(modesRaw.dark, "modes.dark", errors, warnings);
		for (const mode of ["light", "dark"] as const) {
			for (const t of REQUIRED_COLOR_TOKENS) {
				const map = mode === "light" ? light : dark;
				if (!(t in map)) errors.push(err(`modes.${mode}.${t}`, "required", `必需颜色 token 缺失`, t, "undefined"));
			}
		}
	}

	const decor = validateDecor(raw.decor, errors);
	const motion = validateMotion(raw.motion, errors);
	const images = validateImages(raw.images, errors);

	const now = new Date().toISOString();
	const createdAt = typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : now;
	const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;

	if (errors.length) return { ok: false, errors, warnings };

	const manifest: ThemeManifestV1 = {
		manifestVersion: THEME_MANIFEST_VERSION,
		id,
		name,
		modes: { light, dark },
		createdAt,
		updatedAt,
	};
	if (author) manifest.author = author;
	if (basedOn) manifest.basedOn = basedOn;
	if (decor) manifest.decor = decor;
	if (motion) manifest.motion = motion;
	if (images) manifest.images = images;

	warnings.push(...manifestContrastWarnings(manifest));
	return { ok: true, manifest, warnings };
}

// 对比度 warning（提示但不禁止）

function parseHex(c: string): [number, number, number] | null {
	const h = c.trim();
	if (!HEX.test(h)) return null;
	let s = h.slice(1);
	if (s.length === 3 || s.length === 4) s = s.split("").map((x) => x + x).join("");
	const r = parseInt(s.slice(0, 2), 16);
	const g = parseInt(s.slice(2, 4), 16);
	const b = parseInt(s.slice(4, 6), 16);
	return [r, g, b];
}
function relLum([r, g, b]: [number, number, number]): number {
	const f = (v: number) => {
		const x = v / 255;
		return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
/** 对比度（1..21）；任一不是纯 hex 时返回 null（不误报）。 */
export function contrastRatio(a: string, b: string): number | null {
	const ca = parseHex(a);
	const cb = parseHex(b);
	if (!ca || !cb) return null;
	const [l1, l2] = [relLum(ca), relLum(cb)].sort((x, y) => y - x);
	return (l1 + 0.05) / (l2 + 0.05);
}

/** 正文 / 次要文字与底色的对比度低于阈值时给 warning（保留创作自由，不禁止）。 */
export function manifestContrastWarnings(manifest: ThemeManifestV1, minRatio = 3): string[] {
	const out: string[] = [];
	for (const mode of ["light", "dark"] as const) {
		const t = manifest.modes[mode] ?? {};
		const bg = t["--bg"];
		const pairs: [string, string, string][] = [
			["--fg", t["--fg"], "正文"],
			["--mut", t["--mut"], "次要文字"],
			["--mut2", t["--mut2"], "弱化文字"],
		];
		for (const [tok, val, label] of pairs) {
			if (!bg || !val) continue;
			const ratio = contrastRatio(bg, val);
			if (ratio != null && ratio < minRatio) out.push(`${mode} 模式的 ${label}（${tok}）与背景（--bg）对比度偏低（${ratio.toFixed(2)}:1），可能不易读`);
		}
	}
	return out;
}

// 图片素材：导出过滤

/** 参考图（usage 缺省 / reference）不参与导出；只有用户显式选为 background / decor 的才算主题素材。 */
export function isThemeAsset(ref: ThemeImageRef): boolean {
	return ref.usage === "background" || ref.usage === "decor";
}

/** 导出用：剥掉「仅作参考」的图片，只保留用户显式选定的主题素材（默认不含任何图片）。 */
export function stripReferenceImages(manifest: ThemeManifestV1): ThemeManifestV1 {
	if (!manifest.images?.length) return manifest;
	const images = manifest.images.filter(isThemeAsset);
	const next: ThemeManifestV1 = { ...manifest };
	if (images.length) next.images = images;
	else delete next.images;
	return next;
}

/** 草稿 DTO：图片只带引用；不支持视觉需明确返回，不得转用其他服务。 */

export interface ThemeDraftRequest {
 turnId: string; prompt: string;
 /** 本轮显式参考图与上一版合法草稿。 */
 images?: ThemeImageRef[]; previousManifest?: ThemeManifestV1; agentId?: string;
 /** 仅本轮选定模型；缺省按助理模型；无效/缺凭据明确报错，不 fallback 或改全局。 */
 model?: ThemeModelRef;
}

/** 实际模型：provider + canonical id 唯一定位；名称仅展示。 */
export interface ThemeModelRef {
 provider: string; id: string; providerName?: string; name?: string;
}

export type ThemeDraftResult =
	| {
			ok: true;
			turnId: string;
			/** 这一轮**实际使用**的模型（服务端解析结果，供前端核对 label 与真实 payload 一致）。 */
			model: ThemeModelRef;
			/** AI 产出的合法 manifest（已通过 validateThemeManifest）。 */
			manifest: ThemeManifestV1;
			/** 解释性文字（对话里给用户看）。 */
			text: string;
			warnings: string[];
	  }
	| {
			ok: false;
			turnId: string;
			/** 结构化错误（manifest 校验失败 / 模型不支持视觉 / 其它）。 */
			errors: ThemeError[];
			/** 解析到的目标模型（失败时若已解析则带上，供 UI 显示真实来源；没解析到则为空）。 */
			model?: ThemeModelRef;
			/** 当前 agent 模型不支持视觉时为 true（UI 提示换模型或仅文字）。 */
			visionUnsupported?: boolean;
			text?: string;
			warnings: string[];
	  };
