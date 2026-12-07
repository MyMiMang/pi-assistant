import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_ISOLATED_PROFILE_DIR = "isolated-browser-profile";
export const DEFAULT_ACCEPT_LANGUAGES = "en-US,en";

export interface ProfilePrefsOptions {
	/** 是否写入语言偏好；省略时由 `language` 是否给出决定。 */
	syncLanguage?: boolean;
	/** 逗号分隔的 accept-language 列表，默认 `en-US,en`。 */
	language?: string;
}

const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/;

/** 计算要写入隔离 profile 的 accept-language；不需要同步时返回 undefined。 */
export function acceptLanguages(options: ProfilePrefsOptions = {}): string | undefined {
	const requested = options.language?.trim();
	const enabled = options.syncLanguage ?? Boolean(requested);
	if (!enabled) return undefined;
	if (!requested) return DEFAULT_ACCEPT_LANGUAGES;
	const tags = requested.split(",").map(tag => tag.trim());
	return tags.length > 0 && tags.every(tag => LANGUAGE_TAG.test(tag)) ? tags.join(",") : DEFAULT_ACCEPT_LANGUAGES;
}

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 各 CLI agent 的隔离浏览器 profile 目录：`<dataDir>/cli-agents/<agent>/<dir>`。 */
export function isolatedBrowserProfile(dataDir: string, agent: string, dir: string = DEFAULT_ISOLATED_PROFILE_DIR) {
	if (!SAFE_SEGMENT.test(agent) || !SAFE_SEGMENT.test(dir)) throw new Error("隔离 profile 目录名无效");
	return join(dataDir, "cli-agents", agent, dir);
}

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function privateDirectory(path: string) {
	await mkdir(path, { recursive: true, mode: 0o700 });
	if (!(await lstat(path)).isDirectory()) throw new Error("隔离目录无效");
	await chmod(path, 0o700);
}

async function updateJson(path: string, update: (doc: Record<string, unknown>) => void) {
	let doc = {};
	try {
		if (!(await lstat(path)).isFile()) throw new Error("隔离配置文件无效");
		doc = object(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	update(doc);
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(doc), { mode: 0o600, flag: "wx" });
		await rename(tmp, path);
	} finally { await rm(tmp, { force: true }); }
}

/** 把浏览器隐私与语言偏好写进隔离 profile，运行时再启动浏览器。 */
export async function syncProfilePrefs(dir: string, options: ProfilePrefsOptions = {}) {
	const languages = acceptLanguages(options);
	await privateDirectory(dir);
	await privateDirectory(join(dir, "Default"));
	await updateJson(join(dir, "Default", "Preferences"), doc => {
		doc.webrtc = { ...object(doc.webrtc), ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false };
		doc.net = { ...object(doc.net), network_prediction_options: 2 };
		doc.dns_prefetching = { ...object(doc.dns_prefetching), enabled: false };
		doc.dns_over_https = { ...object(doc.dns_over_https), mode: "off" };
		const profile = object(doc.profile);
		doc.profile = { ...profile, default_content_setting_values: { ...object(profile.default_content_setting_values), geolocation: 2 } };
		if (languages) doc.intl = { ...object(doc.intl), accept_languages: languages };
		else if (doc.intl) delete object(doc.intl).accept_languages;
	});
	await updateJson(join(dir, "Local State"), doc => {
		doc.dns_over_https = { ...object(doc.dns_over_https), mode: "off" };
		doc.async_dns = { ...object(doc.async_dns), enabled: false };
	});
}
