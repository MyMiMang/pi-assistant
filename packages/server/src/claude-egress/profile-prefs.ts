import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const isolatedProfile = (dataDir: string) => join(dataDir, "cli-agents", "claude-code", "isolated-browser-profile");

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function privateDirectory(path: string) {
	await mkdir(path, { recursive: true, mode: 0o700 });
	if (!(await lstat(path)).isDirectory()) throw new Error("Claude 隔离目录无效");
	await chmod(path, 0o700);
}

async function updateJson(path: string, update: (doc: Record<string, unknown>) => void) {
	let doc = {};
	try {
		if (!(await lstat(path)).isFile()) throw new Error("Claude 隔离配置文件无效");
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

export async function syncProfilePrefs(dir: string, syncLanguage: boolean) {
	await privateDirectory(dir);
	await privateDirectory(join(dir, "Default"));
	await updateJson(join(dir, "Default", "Preferences"), doc => {
		doc.webrtc = { ...object(doc.webrtc), ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false };
		doc.net = { ...object(doc.net), network_prediction_options: 2 };
		doc.dns_prefetching = { ...object(doc.dns_prefetching), enabled: false };
		doc.dns_over_https = { ...object(doc.dns_over_https), mode: "off" };
		const profile = object(doc.profile);
		doc.profile = { ...profile, default_content_setting_values: { ...object(profile.default_content_setting_values), geolocation: 2 } };
		if (syncLanguage) doc.intl = { ...object(doc.intl), accept_languages: "en-US,en" };
		else if (doc.intl) delete object(doc.intl).accept_languages;
	});
	await updateJson(join(dir, "Local State"), doc => {
		doc.dns_over_https = { ...object(doc.dns_over_https), mode: "off" };
		doc.async_dns = { ...object(doc.async_dns), enabled: false };
	});
}
