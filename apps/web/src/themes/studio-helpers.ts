/**
 * 主题工作台的纯配置与模板生成（调色分组、起始纯黑白模板、开发者规范与模板提示）。
 */
import type { ThemeManifestV1 } from "@pi-assistant/shared";
import type { ThemeSchemaInfo } from "../types.ts";
import { newThemeId } from "./custom-store.ts";

export interface ColorField {
	token: string;
	label: string;
	hint: string;
}

export interface ColorGroup {
	id: string;
	title: string;
	fields: ColorField[];
}

export const COLOR_GROUPS: ColorGroup[] = [
	{
		id: "canvas",
		title: "画布与侧栏",
		fields: [
			{ token: "--bg", label: "主画布背景", hint: "聊天与设置主区域底色" },
			{ token: "--side", label: "左侧栏背景", hint: "助理列表与设置左导航底色" },
			{ token: "--panel", label: "辅助面板背景", hint: "右侧面板与抽屉底色" },
		],
	},
	{
		id: "surface",
		title: "卡片与消息块",
		fields: [
			{ token: "--card", label: "卡片与输入框", hint: "卡片、弹窗和底部输入框底色" },
			{ token: "--user-bg", label: "我的气泡底色", hint: "你发出消息的气泡背景" },
			{ token: "--user-fg", label: "我的气泡文字", hint: "你发出消息的文字颜色" },
		],
	},
	{
		id: "text",
		title: "文字层级",
		fields: [
			{ token: "--fg", label: "主文字", hint: "正文与标题颜色" },
			{ token: "--mut", label: "次要说明", hint: "副标题与辅助说明" },
			{ token: "--mut2", label: "最弱提示", hint: "时间戳、占位符与标签" },
		],
	},
	{
		id: "border",
		title: "边框与交互态",
		fields: [
			{ token: "--line", label: "柔和细边", hint: "卡片与分割线" },
			{ token: "--line-strong", label: "强调边框", hint: "聚焦框与重要分隔" },
			{ token: "--hover", label: "悬停底色", hint: "鼠标滑过按钮与列表项" },
			{ token: "--active", label: "选中底色", hint: "当前选中导航与助理项" },
		],
	},
	{
		id: "accent",
		title: "强调与状态色",
		fields: [
			{ token: "--acc", label: "主强调色", hint: "主按钮、发送钮、开关与链接" },
			{ token: "--acc-fg", label: "强调色上文字", hint: "主按钮里的文字/图标颜色" },
			{ token: "--acc-soft", label: "强调柔底", hint: "选中标签与聚焦光环底色" },
			{ token: "--ok", label: "成功状态", hint: "完成图标与在线圆点" },
			{ token: "--warn", label: "提醒状态", hint: "待确认与温和提示" },
			{ token: "--danger", label: "危险状态", hint: "错误与删除警示" },
		],
	},
];

export const SIZE_FIELDS: { token: string; label: string; placeholder: string }[] = [
	{ token: "--r", label: "卡片圆角", placeholder: "12px" },
	{ token: "--r-sm", label: "小控件圆角", placeholder: "8px" },
	{ token: "--r-bubble", label: "气泡圆角", placeholder: "18px" },
	{ token: "--r-comp", label: "输入框圆角", placeholder: "18px" },
	{ token: "--r-btn", label: "按钮圆角", placeholder: "8px" },
];

export const FONT_FIELDS: { token: string; label: string; placeholder: string }[] = [
	{ token: "--font", label: "正文字体", placeholder: "system-ui, sans-serif" },
	{ token: "--display", label: "标题字体", placeholder: "Georgia, serif" },
	{ token: "--mono", label: "等宽代码字体", placeholder: "ui-monospace, Menlo, monospace" },
];

export const DEFAULT_LIGHT_TOKENS: Record<string, string> = {
	"--bg": "#ffffff",
	"--side": "#fafafa",
	"--panel": "#fafafa",
	"--card": "#ffffff",
	"--fg": "#0a0a0a",
	"--mut": "#525252",
	"--mut2": "#8a8a8a",
	"--line": "#ebebeb",
	"--line-strong": "#d4d4d4",
	"--hover": "#f4f4f5",
	"--active": "#ebebee",
	"--user-bg": "#f4f4f5",
	"--user-fg": "#0a0a0a",
	"--acc": "#0a0a0a",
	"--acc-fg": "#ffffff",
	"--acc-soft": "rgba(10, 10, 10, 0.06)",
	"--ok": "#16a34a",
	"--warn": "#d97706",
	"--danger": "#dc2626",
	"--z-light": "#ffffff",
	"--z-dark": "#0a0a0a",
};

export const DEFAULT_DARK_TOKENS: Record<string, string> = {
	"--bg": "#000000",
	"--side": "#0a0a0a",
	"--panel": "#0a0a0a",
	"--card": "#111111",
	"--fg": "#ffffff",
	"--mut": "#a3a3a3",
	"--mut2": "#737373",
	"--line": "#222222",
	"--line-strong": "#333333",
	"--hover": "#171717",
	"--active": "#202020",
	"--user-bg": "#171717",
	"--user-fg": "#ffffff",
	"--acc": "#ffffff",
	"--acc-fg": "#000000",
	"--acc-soft": "rgba(255, 255, 255, 0.10)",
	"--ok": "#4ade80",
	"--warn": "#fbbf24",
	"--danger": "#f87171",
	"--z-light": "#ffffff",
	"--z-dark": "#000000",
};

/** 生成一份基于纯白/纯黑默认主题的合法起始草稿。 */
export function createStarterManifest(name = "我的新主题", basedOn = "default"): ThemeManifestV1 {
	const now = new Date().toISOString();
	return {
		manifestVersion: 1,
		id: newThemeId(),
		name,
		basedOn,
		modes: {
			light: { ...DEFAULT_LIGHT_TOKENS },
			dark: { ...DEFAULT_DARK_TOKENS },
		},
		decor: { texture: "none", corner: "round", shadow: "soft", background: "flat" },
		createdAt: now,
		updatedAt: now,
	};
}

/** 本地兜底的主题规范（后端 /api/themes/schema 尚未就绪或离线时使用）。 */
export function fallbackThemeSchema(): ThemeSchemaInfo {
	const descriptions: Record<string, string> = {};
	for (const g of COLOR_GROUPS) for (const f of g.fields) descriptions[f.token] = `${f.label}：${f.hint}`;
	descriptions["--z-light"] = "Tailwind 灰阶浅端锚点（一般与浅色背景或深色前景一致）";
	descriptions["--z-dark"] = "Tailwind 灰阶深端锚点（一般与浅色前景或深色背景一致）";
	return {
		version: 1,
		requiredColors: Object.keys(DEFAULT_LIGHT_TOKENS).filter((k) => k !== "--danger"),
		optionalColors: ["--acc2", "--live", "--danger"],
		optionalSizes: SIZE_FIELDS.map((f) => f.token),
		optionalFonts: FONT_FIELDS.map((f) => f.token),
		decor: {
			texture: ["none", "dots", "grid"],
			corner: ["round", "step2", "step4"],
			shadow: ["soft", "elevated", "none"],
			background: ["flat", "glow"],
		},
		motion: {
			durationFast: "40ms–1200ms",
			duration: "40ms–1200ms",
			durationSlow: "40ms–1200ms",
			glow: ["none", "subtle", "normal", "strong"],
			style: ["smooth", "steps"],
			scale: "0.5–2",
		},
		starterTemplate: createStarterManifest("自定义主题模板"),
		tokenDescriptions: descriptions,
	};
}

/** 把 hex / rgb() 转成 <input type="color"> 接受的 6 位 hex（无法解析时用 fallback）。 */
export function toPickerHex(value: string | undefined, fallback = "#888888"): string {
	const v = (value ?? "").trim();
	if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
	const s3 = v.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
	if (s3) return `#${s3[1]}${s3[1]}${s3[2]}${s3[2]}${s3[3]}${s3[3]}`.toLowerCase();
	const rgb = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
	if (rgb) {
		const hex = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0");
		return `#${hex(rgb[1])}${hex(rgb[2])}${hex(rgb[3])}`;
	}
	return fallback;
}

/** 生成「可直接发给任意 AI / 助理」的主题规范与 JSON 起始模板。 */
export function buildThemeSpecPrompt(schema: ThemeSchemaInfo, current?: ThemeManifestV1 | null): string {
	const tpl = current ?? schema.starterTemplate;
	const lines = [
		"# Pi Assistant 主题开发规范（ThemeManifest v1）",
		"",
		"请按下面的 JSON 格式帮我生成一套包含浅色（light）和深色（dark）双模式的主题：",
		"- 仅使用白名单 CSS 变量（颜色支持 #hex / rgb() / rgba() / hsl() / transparent，不要用 url() / gradient / @import）。",
		"- 确保文字与背景对比度清晰（主文字 --fg、按钮文字 --acc-fg 绝不与底色混在一起）。",
		"- 可选 decor：texture(none|dots|grid)、corner(round|step2|step4)、shadow(soft|elevated|none)、background(flat|glow)。",
		"- 可选 motion：glow(none|subtle|normal|strong)、style(smooth|steps)、scale(0.5~2)。",
		"",
		"## 关键变量说明",
		...Object.entries(schema.tokenDescriptions).map(([k, v]) => `- \`${k}\`: ${v}`),
		"",
		"## 起始 JSON 模板（可直接修改后粘贴回「主题工作台 › 开发者 / JSON」或存为 .json 放到主题目录）",
		"```json",
		JSON.stringify(tpl, null, 2),
		"```",
	];
	return lines.join("\n");
}
