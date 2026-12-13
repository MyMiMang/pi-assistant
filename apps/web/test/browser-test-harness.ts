/**
 * 无头浏览器前端交互测试共用构建与容器夹具（供 claude-isolated-browser.test.ts 与 egress-pool.test.ts 复用）。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";

export const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SRC_DIR = join(WEB_DIR, "src");
export const ROOT_DIR = join(WEB_DIR, "..", "..");

export function findChromeExecutable(pwPath: string): string | null {
	for (const p of [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", pwPath]) {
		if (p && existsSync(p)) return p;
	}
	return null;
}

export async function buildFrontendTestBundle(entryCode: string, scanFiles: readonly string[]): Promise<{ jsCode: string; cssCode: string }> {
	const esbuild = await import("esbuild");
	const bundle = await esbuild.build({
		stdin: {
			contents: entryCode,
			resolveDir: SRC_DIR,
			loader: "tsx",
		},
		bundle: true,
		write: false,
		format: "esm",
		platform: "browser",
		jsx: "automatic",
		alias: { "@pi-assistant/shared": join(ROOT_DIR, "packages/shared/src/index.ts") },
		define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
	});
	const jsCode = bundle.outputFiles[0].text;
	const stylesRaw = readFileSync(join(SRC_DIR, "styles.css"), "utf8");
	const compiled = await compile(stylesRaw, { base: SRC_DIR, onDependency() {} });
	const classes = new Set<string>();
	for (const file of scanFiles) {
		const txt = readFileSync(join(SRC_DIR, file), "utf8");
		for (const m of txt.matchAll(/[a-zA-Z0-9_@:[\](),.!/-]+/g)) classes.add(m[0]);
	}
	const cssCode = compiled.build([...classes, "dark"]);
	return { jsCode, cssCode };
}
