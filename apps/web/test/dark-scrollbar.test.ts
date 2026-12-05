/**
 * 深色模式 color-scheme 与 .scrollbar-thin 静态 / 编译产物 / 真实浏览器回归测试。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compile } from "@tailwindcss/node";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(WEB_DIR, "src");

function readWeb(rel: string): string {
	return readFileSync(join(WEB_DIR, rel), "utf8");
}

function assertCompiledCss(css: string, label: string) {
	const lightIdx = css.search(/:root\{[^}]*color-scheme:\s*light/);
	const darkIdx = css.search(/:root\.dark,\s*\.dark\{[^}]*color-scheme:\s*dark/);
	assert.ok(lightIdx >= 0, `${label}：缺少 :root { color-scheme: light }`);
	assert.ok(darkIdx > lightIdx, `${label}：:root.dark, .dark { color-scheme: dark } 必须位于 :root 之后`);

	const supportsIdx = css.search(/@supports\s+not\s*\(scrollbar-color:\s*auto\)\s*\{\s*\.scrollbar-thin\{\s*scrollbar-width:\s*auto/);
	assert.ok(supportsIdx > darkIdx, `${label}：缺少 @supports not (scrollbar-color: auto) 的 scrollbar-width: auto 兜底`);

	const thinSection = css.slice(darkIdx, supportsIdx);
	assert.match(
		thinSection,
		/\.scrollbar-thin\{[\s\S]*--pa-sb-track:\s*transparent;\s*scrollbar-width:\s*thin;\s*scrollbar-color:\s*var\(--pa-sb-thumb\)\s+var\(--pa-sb-track\)/,
		`${label}：.scrollbar-thin 缺少透明轨道与 scrollbar-color 定义`,
	);

	const fallbackTail = css.slice(supportsIdx);
	assert.match(fallbackTail, /\.scrollbar-thin::-webkit-scrollbar\{width:\s*8px;\s*height:\s*8px/, `${label}：兜底缺少 ::-webkit-scrollbar 尺寸`);
	assert.match(fallbackTail, /\.scrollbar-thin::-webkit-scrollbar-track[^{]*\{background:\s*var\(--pa-sb-track\)/, `${label}：兜底缺少透明轨道`);
	assert.match(fallbackTail, /\.scrollbar-thin::-webkit-scrollbar-thumb\{[^}]*background-color:\s*var\(--pa-sb-thumb\)/, `${label}：兜底缺少主题色滑块`);

	const trailingThin = fallbackTail.match(/\}\.scrollbar-thin\{\s*scrollbar-width:\s*thin\s*\}/);
	assert.equal(trailingThin, null, `${label}：@supports 兜底之后不应再出现覆盖用的 .scrollbar-thin { scrollbar-width: thin }`);
	assert.doesNotMatch(css, /transition[^;}]*scrollbar-color|animation[^;}]*scrollbar-color/, `${label}：不得对 scrollbar-color 做过渡或动画`);
}

test("index.html 与 styles.css 源码：声明 light dark、正确排列 :root.dark 且升级 .scrollbar-thin", () => {
	const html = readWeb("index.html");
	assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/);
	assert.match(html, /<meta\s+name="theme-color"\s+content="#000000"\s*\/?>/);

	const styles = readWeb("src/styles.css");
	const lightPos = styles.indexOf(":root { color-scheme: light; }");
	const darkPos = styles.indexOf(":root.dark, .dark { color-scheme: dark; }");
	assert.ok(lightPos >= 0, "styles.css 缺少 :root { color-scheme: light; }");
	assert.ok(darkPos > lightPos, "styles.css 中 :root.dark, .dark 必须在 :root 之后");
	assert.match(styles, /\.scrollbar-thin\s*\{[\s\S]*--pa-sb-track:\s*transparent;[\s\S]*scrollbar-width:\s*thin;[\s\S]*scrollbar-color:\s*var\(--pa-sb-thumb\)\s+var\(--pa-sb-track\);/);
	assert.match(styles, /@supports\s+not\s*\(scrollbar-color:\s*auto\)\s*\{[\s\S]*\.scrollbar-thin\s*\{\s*scrollbar-width:\s*auto;\s*\}/);
	assert.match(styles, /@media\s*\(min-width:\s*640px\)\s*\{[\s\S]*\.pa-sm-scrollbar-thin\s*\{/);
});

test("Tailwind 编译与 dist 产物：color-scheme 顺序、.scrollbar-thin 兜底与移动端 [scrollbar-width:none] 均生效", async () => {
	const compiled = await compile(readWeb("src/styles.css"), { base: SRC_DIR, onDependency() {} });
	const rawCss = compiled.build(["dark", "scrollbar-thin", "[scrollbar-width:none]", "overflow-y-auto", "overflow-x-auto"]);
	const compact = rawCss.replace(/\s+/g, " ").replace(/\s*([{}:;,])\s*/g, "$1");
	assertCompiledCss(compact, "Tailwind compile");

	const assetsDir = join(WEB_DIR, "dist/assets");
	if (existsSync(assetsDir)) {
		const cssFiles = readdirSync(assetsDir).filter((f) => f.endsWith(".css"));
		assert.ok(cssFiles.length > 0, "dist/assets 下应存在已构建的 CSS");
		for (const file of cssFiles) assertCompiledCss(readFileSync(join(assetsDir, file), "utf8"), `dist/assets/${file}`);
	}
});

test("Sidebar 与 SettingsShell：侧边栏与设置页两侧滚动容器配置正确且不破坏移动端横滑隐藏", () => {
	const sidebar = readWeb("src/components/Sidebar.tsx");
	assert.match(sidebar, /className="pa-agents scrollbar-thin[^"]*overflow-y-auto"/);

	const shell = readWeb("src/components/SettingsShell.tsx");
	const navTag = shell.match(/<nav[\s\S]*?data-testid="settings-nav"[\s\S]*?>/)?.[0] ?? "";
	assert.ok(navTag, "SettingsShell 应包含 settings-nav");
	const navCls = navTag.match(/className="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];
	assert.ok(navCls.includes("pa-sm-scrollbar-thin"), "桌面端 settings-nav 应启用 pa-sm-scrollbar-thin");
	assert.ok(navCls.includes("[scrollbar-width:none]"), "移动端 settings-nav 应保留 [scrollbar-width:none]");
	assert.ok(!navCls.includes("scrollbar-thin"), "settings-nav 不得直接使用会覆盖移动端 [scrollbar-width:none] 的 scrollbar-thin");
	assert.match(shell, /data-testid="settings-content"[\s\S]*?className="pa-settings-main scrollbar-thin[^"]*overflow-y-auto/);
});

function findBrowser(pwPath: string): string | null {
	for (const p of [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", pwPath]) {
		if (p && existsSync(p)) return p;
	}
	return null;
}

test("真实浏览器计算样式：深色模式 colorScheme=dark、浅色=light、.scrollbar-thin 透明轨道及响应式设置导航", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findBrowser(chromium.executablePath());
	if (!executablePath) {
		t.skip("未检测到本地 Chrome 可执行文件");
		return;
	}
	const compiled = await compile(readWeb("src/styles.css"), { base: SRC_DIR, onDependency() {} });
	const css = compiled.build(["dark", "scrollbar-thin", "[scrollbar-width:none]", "overflow-y-auto", "overflow-x-auto"]);
	const browser = await chromium.launch({ executablePath, headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		await page.setContent(`<!doctype html><html class="dark" data-skin="default" data-mode="dark"><head><meta name="color-scheme" content="light dark" /><style>${css}</style></head><body><aside class="pa-sidebar" style="height:240px;width:240px;display:flex;flex-direction:column"><nav class="pa-agents scrollbar-thin overflow-y-auto" style="flex:1;min-height:0">${"<div style='height:48px'>row</div>".repeat(12)}</nav></aside><nav data-testid="settings-nav" class="pa-sm-scrollbar-thin overflow-x-auto [scrollbar-width:none]" style="width:240px;height:120px;overflow-y:auto"></nav></body></html>`);
		const dark = await page.evaluate(() => {
			const html = getComputedStyle(document.documentElement);
			const nav = getComputedStyle(document.querySelector("nav.pa-agents")!);
			const settingsNav = getComputedStyle(document.querySelector('[data-testid="settings-nav"]')!);
			return {
				colorScheme: html.colorScheme,
				navWidth: nav.scrollbarWidth,
				navColor: nav.scrollbarColor,
				desktopSettingsNavWidth: settingsNav.scrollbarWidth,
			};
		});
		assert.equal(dark.colorScheme, "dark");
		assert.equal(dark.navWidth, "thin");
		assert.ok(dark.navColor.endsWith("rgba(0, 0, 0, 0)") || dark.navColor.endsWith("transparent"), `透明轨道实际值：${dark.navColor}`);
		assert.equal(dark.desktopSettingsNavWidth, "thin");

		await page.setViewportSize({ width: 390, height: 844 });
		const mobileNavWidth = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="settings-nav"]')!).scrollbarWidth);
		assert.equal(mobileNavWidth, "none", "390px 移动端横滑应保持 scrollbar-width: none");

		await page.evaluate(() => {
			document.documentElement.classList.remove("dark");
			document.documentElement.dataset.mode = "light";
		});
		const lightScheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
		assert.equal(lightScheme, "light");
	} finally {
		await browser.close();
	}
});
