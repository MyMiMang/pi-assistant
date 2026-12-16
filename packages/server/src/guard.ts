/** 硬性保护的上下文：受保护的路径（数据目录、应用安装目录、LaunchAgent） */
import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import { credentialAccessDenied } from "@pi-assistant/ext-approval";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { GuardContext } from "@pi-assistant/shared";
import { BRAND } from "@pi-assistant/shared";
import { config } from "./config.ts";

/** 仅解析已有祖先，不读文件内容；拒绝断链，以及经目录链接越出工作区或指向凭据的路径。 */
export function browserPathsDenied(paths: string[], workspace: string, full: boolean): boolean {
	if (credentialAccessDenied({ paths })) return true;
	try {
		const root = full ? "" : realpathSync(workspace);
		for (const path of paths) {
			let parent = resolve(path);
			while (!lstatSync(parent, { throwIfNoEntry: false })) {
				if (parent === dirname(parent)) return true;
				parent = dirname(parent);
			}
			const dest = resolve(realpathSync(parent), relative(parent, resolve(path)));
			const rel = relative(root, dest);
			if (credentialAccessDenied({ paths: [dest] }) || (!full && (rel.startsWith("..") || isAbsolute(rel)))) return true;
		}
		return false;
	} catch { return true; }
}

/** 绝对路径 + ~/… + $HOME/… 三种写法 */
const withHome = (p: string) => {
	const h = homedir();
	return p.startsWith(`${h}/`) ? [p, `~${p.slice(h.length)}`, `$HOME${p.slice(h.length)}`] : [p];
};
const APP_ROOT = resolve(import.meta.dirname, "..", "..", "..");
export function guardContext(target: "host" | "sandbox"): GuardContext {
	if (target === "sandbox") return { target };
	return {
		target,
		allowedPaths: withHome(config.workspaceRoot),
		protectedPaths: [config.dataDir, APP_ROOT, join(homedir(), "Library", "LaunchAgents", `${BRAND.launchdLabel}.plist`), ...(process.env.PIA_APP_DIR ? [process.env.PIA_APP_DIR] : [])],
	};
}
