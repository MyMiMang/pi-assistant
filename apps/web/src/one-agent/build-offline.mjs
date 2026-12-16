/**
 * 下一代 Pi Assistant 独立离线单文件 HTML 构建脚本（零外链、零存储、兼容 file:// 与 origin: null sandboxed iframe）。
 * 主产物：artifacts/one-agent/Pi-下一代个人主脑交互原型.html（不触碰正式应用 apps/web/dist）。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../../..");
const OUT_DIR = join(ROOT, "artifacts/one-agent");
const OUT_FILE = join(OUT_DIR, "Pi-下一代个人主脑交互原型.html");
const COMPAT_FILE = join(OUT_DIR, "Pi-一个Agent-交互预览.html");

const CSS_FILES = [
	"styles-tokens.css",
	"styles-primitives.css",
	"styles-sidebar.css",
	"styles-chat.css",
	"styles-scene.css",
	"styles-about.css",
	"styles-settings.css",
];

const result = await build({
	entryPoints: [join(HERE, "main.tsx")],
	bundle: true,
	write: false,
	format: "iife",
	platform: "browser",
	target: ["safari15.4", "chrome105"],
	jsx: "automatic",
	minify: true,
	define: { "process.env.NODE_ENV": '"production"' },
});

const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const css = CSS_FILES.map((name) => readFileSync(join(HERE, name), "utf8")).join("\n\n");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Pi</title>
<style>
${css}
</style>
</head>
<body>
<div id="root"></div>
<script>
${js}
</script>
</body>
</html>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_FILE, html, "utf8");
writeFileSync(COMPAT_FILE, html, "utf8");
console.log(`已生成离线单文件：${OUT_FILE}（${(Buffer.byteLength(html) / 1024).toFixed(1)} KB）`);
