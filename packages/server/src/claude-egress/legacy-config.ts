/** 旧 Claude 单一代理配置的底层读写（只碰 settings，不依赖代理池，避免循环导入）。 */
import { getSetting, setSetting, db } from "../db.ts";
import type { EncryptedCredentialStore } from "../secrets.ts";
import type { ProxySettings } from "../egress/proxy-config.ts";

export interface ClaudeLegacyConfig {
	enabled: boolean;
	protocol: ProxySettings["protocol"];
	host: string;
	port: number;
	username?: string;
	password?: string;
	forceIpv4: boolean;
	lockExitIp: boolean;
	lockedIp: string | null;
	lockedCountry: string | null;
	lockedRegion: string | null;
	lockedTimezone: string | null;
	blockUnsupportedRegion: boolean;
	syncTimezoneLang: boolean;
	maxConcurrency: number | null;
}

const configKey = "claudeEgressConfigV1";
// 存储键名（不是密钥本身）：settings 表里加密凭据的槽位名。
const sealedSlot = "claudeEgressSecretV1";

let store: EncryptedCredentialStore | undefined;
let memoryPassword: string | undefined;
export function setEgressCredentialStore(next: EncryptedCredentialStore | undefined) { store = next; }
export function getEgressCredentialStore() { return store; }

const empty: ClaudeLegacyConfig = {
	enabled: false, protocol: "socks5", host: "", port: 0, forceIpv4: true, lockExitIp: false, lockedIp: null,
	lockedCountry: null, lockedRegion: null, lockedTimezone: null, blockUnsupportedRegion: true, syncTimezoneLang: false, maxConcurrency: null, password: undefined,
};

/** 读旧配置；完全没有配置时返回 undefined（迁移据此判断“老用户没配过”）。 */
export function getClaudeLegacyConfig(): ClaudeLegacyConfig | undefined {
	const stored = getSetting<Partial<ClaudeLegacyConfig> | null>(configKey, null);
	const sealed = getSetting<string | null>(sealedSlot, null);
	if (!stored && !sealed && memoryPassword === undefined) return undefined;
	if (sealed && !store) throw new Error("无法读取 Claude 代理凭据");
	const password = sealed && store ? store.openPrivateJson<{ password: string }>(sealed).password : memoryPassword;
	return { ...empty, ...stored, password };
}

export function saveClaudeLegacyMirror(config: ClaudeLegacyConfig | undefined) {
	const { password, ...rest } = config ?? empty;
	const sealed = password && store ? store.sealPrivateJson({ password }) : null;
	db.exec("BEGIN");
	try {
		setSetting(configKey, rest);
		setSetting(sealedSlot, sealed);
		db.exec("COMMIT");
	} catch (error) { db.exec("ROLLBACK"); throw error; }
	memoryPassword = sealed ? undefined : password;
}
