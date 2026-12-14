import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCodexImports, type ImportedCodexAccount } from "./import-parser.ts";

const active = new Map<string, string>();
export const codexAccountScope = (dataDir: string) => active.get(dataDir) ?? "default";
export const codexAccountHome = (dataDir: string, id: string) =>
	join(dataDir, "cli-agents", "codex", "accounts", createHash("sha256").update(id).digest("hex"));
export function activeCodexHome(dataDir: string) {
	const id = active.get(dataDir);
	return id ? codexAccountHome(dataDir, id) : join(dataDir, "cli-agents", "codex", "home");
}
export function setActiveCodexAccount(dataDir: string, id: string | null) {
	if (id) active.set(dataDir, id);
	else active.delete(dataDir);
}

function atomicWrite(path: string, value: string) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, value, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} finally { rmSync(temporary, { force: true }); }
}

// 区分本次 CLI 写入和首次登录目录里旧的残留文件；不把令牌内容当版本号。
export function codexAuthVersion(home: string) {
	if (!lstatSync(home).isDirectory()) throw new Error("Codex 登录目录无效");
	const file = lstatSync(join(home, "auth.json"), { bigint: true, throwIfNoEntry: false });
	if (file && !file.isFile()) throw new Error("Codex 登录文件无效");
	return file && `${file.ino}:${file.mtimeNs}:${file.ctimeNs}`;
}

export function readCodexAuth(home: string, previousVersion?: string) {
	try {
		const version = codexAuthVersion(home);
		if (!version || version === previousVersion) return;
		return parseCodexImports({ content: readFileSync(join(home, "auth.json"), "utf8") }, 0)[0]?.account;
	} catch { return undefined; }
}

export function ensureCodexFileStoreConfig(home: string) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	if (!lstatSync(home).isDirectory()) throw new Error("Codex 登录目录无效");
	const path = join(home, "config.toml");
	const configFile = lstatSync(path, { throwIfNoEntry: false });
	if (configFile && !configFile.isFile()) throw new Error("Codex 登录配置文件无效");
	const previous = configFile ? readFileSync(path, "utf8") : "";
	const lines = previous.split(/\r?\n/);
	const section = lines.findIndex(line => /^\s*\[/.test(line));
	const top = section === -1 ? lines : lines.slice(0, section);
	const rest = section === -1 ? [] : lines.slice(section);
	const config = ['cli_auth_credentials_store = "file"', ...top.filter(line => !/^\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')\s*=/.test(line)), ...rest].join("\n");
	if (config !== previous) atomicWrite(path, config);
}

export function writeCodexAuth(home: string, a: ImportedCodexAccount) {
	ensureCodexFileStoreConfig(home);
	atomicWrite(join(home, "auth.json"), JSON.stringify({
		auth_mode: "chatgpt", OPENAI_API_KEY: null,
		tokens: { id_token: a.idToken, access_token: a.accessToken, refresh_token: a.refreshToken, account_id: a.accountId },
		last_refresh: a.lastRefresh ?? new Date().toISOString(),
	}, null, 2));
}
