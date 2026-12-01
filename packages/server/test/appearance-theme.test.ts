/**
 * 外观主题回归：单默认纯白/纯黑双模式主题、旧内置主题迁移、首屏预置脚本与注册表一致。
 *
 * 纯 fixture：只读源码与静态文件 + 跑纯函数迁移逻辑，不起服务、不读真实 localStorage / 配置 / 凭据。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { migrateAppearance } from "../../../apps/web/src/appearance-migration.ts";
import { DEFAULT_THEME, getTheme, normalizeSkin, REMOVED_SKINS, THEMES } from "../../../apps/web/src/themes/registry.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const THEME_DIR = join(ROOT, "apps/web/src/themes");
const read = (p: string) => readFileSync(p, "utf8");

/** 内存版 localStorage 子集，给纯迁移函数用。 */
function fakeStorage(init: Record<string, string> = {}) {
	const map = new Map(Object.entries(init));
	return {
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
		dump: () => Object.fromEntries(map),
	};
}

test("默认主题精简为唯一「默认」（纯白浅色 / 纯黑深色），旧内置皮肤 CSS 已移除", () => {
	assert.equal(DEFAULT_THEME, "default");
	assert.equal(getTheme("default").defaultMode, undefined, "默认主题应为日夜双模式，不锁死默认明暗");
	assert.equal(THEMES.length, 1);
	assert.deepEqual(
		THEMES.map((t) => t.id),
		["default"],
	);
	assert.equal(existsSync(join(THEME_DIR, "default.css")), true, "default.css 应存在");
	for (const old of ["linear", "warm", "noir", "glass", "pixel"]) {
		assert.equal(existsSync(join(THEME_DIR, `${old}.css`)), false, `${old}.css 应已删除`);
		assert.equal(read(join(THEME_DIR, "index.css")).includes(`${old}.css`), false, `index.css 不应再 @import ${old}`);
		assert.equal(new RegExp(`data-skin=${old}\\b`).test(read(join(THEME_DIR, "app.css"))), false, `app.css 不应残留 ${old} 专属规则`);
	}
	assert.equal(read(join(THEME_DIR, "index.css")).includes("default.css"), true, "index.css 应 @import default.css");
});

test("注册表：已移除旧内置 id 与无效 id 统一落到 default", () => {
	assert.equal(getTheme("default").id, "default");
	assert.deepEqual(REMOVED_SKINS, {
		linear: "default",
		warm: "default",
		noir: "default",
		glass: "default",
		pixel: "default",
	});
	for (const old of ["linear", "warm", "noir", "glass", "pixel"]) {
		assert.equal(getTheme(old).id, "default", `${old} 应迁移到 default`);
		assert.equal(normalizeSkin(old), "default");
	}
	assert.equal(getTheme(null).id, "default");
	assert.equal(getTheme("").id, "default");
	assert.equal(getTheme("不存在").id, "default");
});

test("默认主题元数据与纯白/纯黑双色 token 完整", () => {
	const [def] = THEMES;
	assert.equal(def.name, "默认");
	assert.ok(def.tagline, "缺简介");
	assert.deepEqual(def.accent, { light: "#0a0a0a", dark: "#ffffff" });
	assert.deepEqual(def.chrome, { light: "#ffffff", dark: "#000000" });
	assert.ok(def.accents.length >= 6);

	const css = read(join(THEME_DIR, "default.css"));
	const block = (mode: string) => {
		const m = css.match(new RegExp(`\\[data-skin=default\\]\\[data-mode=${mode}\\]\\s*\\{([^}]*)\\}`));
		assert.ok(m, `default.css 缺 ${mode} 模式块`);
		return m![1];
	};
	const light = block("light");
	const dark = block("dark");
	for (const tok of ["--bg", "--side", "--panel", "--card", "--fg", "--mut", "--mut2", "--line", "--line-strong", "--hover", "--active", "--user-bg", "--user-fg", "--acc", "--acc-fg", "--acc-soft", "--ok", "--warn", "--danger"]) {
		assert.ok(light.includes(`${tok}:`), `浅色缺 ${tok}`);
		assert.ok(dark.includes(`${tok}:`), `深色缺 ${tok}`);
	}
	assert.match(light, /--bg:\s*#ffffff/i, "浅色应为纯白主画布");
	assert.match(dark, /--bg:\s*#000000/i, "深色应为纯黑主画布");
	assert.match(dark, /--acc:\s*#ffffff/i, "深色默认强调色应为纯白");
	assert.match(dark, /--acc-fg:\s*#000000/i, "深色强调色前景色应为纯黑");
});

test("外观值迁移：5 个旧内置皮肤 → default，自定义主题与空值不动，旧默认强调色被清掉", () => {
	for (const old of ["linear", "warm", "noir", "glass", "pixel"]) {
		const s = fakeStorage({ "pia.accent": "#6366f1", "pia.skin": old });
		assert.deepEqual(migrateAppearance(s), { accentRemoved: true, skinMigrated: "default" });
		assert.equal(s.getItem("pia.skin"), "default");
		assert.equal(s.getItem("pia.accent"), null);
	}

	const custom = fakeStorage({ "pia.skin": "custom-my-theme", "pia.accent": "#2563eb" });
	assert.deepEqual(migrateAppearance(custom), { accentRemoved: false, skinMigrated: null });
	assert.equal(custom.getItem("pia.skin"), "custom-my-theme", "用户自定义主题不应被迁移覆盖");
	assert.equal(custom.getItem("pia.accent"), "#2563eb");

	const empty = fakeStorage();
	assert.deepEqual(migrateAppearance(empty), { accentRemoved: false, skinMigrated: null });
	assert.deepEqual(empty.dump(), {});
});

test("首屏预置脚本 theme-boot.js 与注册表保持一致（防止两边漂移）", () => {
	const boot = read(join(ROOT, "apps/web/public/theme-boot.js"));
	const m = boot.match(/var DATA = (\{[\s\S]*?\});/);
	assert.ok(m, "theme-boot.js 里应有单行 DATA 常量");
	const data = JSON.parse(m![1]) as {
		default: string;
		legacy: Record<string, string>;
		themes: Record<string, { mode?: string; light: string; dark: string }>;
	};
	assert.equal(data.default, DEFAULT_THEME);
	assert.deepEqual(data.legacy, REMOVED_SKINS);
	assert.deepEqual(Object.keys(data.themes).sort(), THEMES.map((t) => t.id).sort());
	for (const t of THEMES) {
		const b = data.themes[t.id];
		assert.equal(b.light, t.chrome.light, `${t.id} 浅色地址栏`);
		assert.equal(b.dark, t.chrome.dark, `${t.id} 深色地址栏`);
		assert.equal(b.mode, t.defaultMode, `${t.id} 默认明暗`);
	}
});

test("首屏预置脚本真正跑起来的结果：默认纯白/纯黑跟随系统、旧值迁移、自定义皮肤保留", () => {
	const boot = read(join(ROOT, "apps/web/public/theme-boot.js"));
	const run = (store: Record<string, string>, prefersDark: boolean) => {
		const map = new Map(Object.entries(store));
		const dataset: Record<string, string> = {};
		const classes = new Set<string>();
		const meta = { content: "" };
		const window = {
			localStorage: { getItem: (k: string) => map.get(k) ?? null },
			matchMedia: () => ({ matches: prefersDark }),
		};
		const document = {
			documentElement: { dataset, classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } },
			querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? { setAttribute: (_n: string, v: string) => void (meta.content = v) } : null),
		};
		new Function("window", "document", boot)(window, document);
		return { skin: dataset.skin, mode: dataset.mode, dark: classes.has("dark"), chrome: meta.content };
	};

	assert.deepEqual(run({}, true), { skin: "default", mode: "dark", dark: true, chrome: "#000000" });
	assert.deepEqual(run({}, false), { skin: "default", mode: "light", dark: false, chrome: "#ffffff" });
	for (const old of ["linear", "warm", "noir", "glass", "pixel"]) {
		assert.deepEqual(run({ "pia.skin": old }, false), { skin: "default", mode: "light", dark: false, chrome: "#ffffff" });
		assert.deepEqual(run({ "pia.skin": old }, true), { skin: "default", mode: "dark", dark: true, chrome: "#000000" });
	}
	assert.deepEqual(run({ "pia.skin": "不存在" }, false), { skin: "default", mode: "light", dark: false, chrome: "#ffffff" });
	assert.deepEqual(run({ "pia.skin": "default", "pia.theme": "light" }, true), { skin: "default", mode: "light", dark: false, chrome: "#ffffff" });
	assert.deepEqual(run({ "pia.skin": "default", "pia.theme": "dark" }, false), { skin: "default", mode: "dark", dark: true, chrome: "#000000" });
	assert.deepEqual(run({ "pia.skin": "custom-abc", "pia.theme": "dark" }, false), { skin: "custom-abc", mode: "dark", dark: true, chrome: "" });
});

test("首屏不闪白：index.html 默认 theme-color 为纯黑 #000000、阻塞加载 theme-boot.js；SW 预缓存它", () => {
	const html = read(join(ROOT, "apps/web/index.html"));
	const def = getTheme(DEFAULT_THEME);
	assert.ok(html.includes(`<meta name="theme-color" content="${def.chrome.dark}" />`), "theme-color 默认应为纯黑 #000000");
	assert.ok(/<script src="\/theme-boot\.js"><\/script>/.test(html), "index.html 应在打包前同步加载 theme-boot.js");
	assert.ok(read(join(ROOT, "apps/web/public/sw.js")).includes('"/theme-boot.js"'), "SW 应预缓存 theme-boot.js");
});
