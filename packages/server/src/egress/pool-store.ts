/**
 * 统一固定代理池：节点、加密密码、渠道绑定，全部落在 settings。
 *
 * 节点本身不含密码（egressProxyPoolV1），密码按节点 id 加密保存到 egressProxySecretsV1；
 * 渠道绑定在 egressBindingsV1，Claude 与反重力各自独立，反重力还能按账号单独绑定。
 * 首次读取时把旧的 Claude 单一代理配置无感迁进来，老用户不丢登录与锁定设置。
 */
import { db, getSetting, setSetting, uid } from "../db.ts";
import type { EncryptedCredentialStore } from "../secrets.ts";
import { getClaudeLegacyConfig, saveClaudeLegacyMirror } from "../claude-egress/legacy-config.ts";
import { isIP } from "node:net";
import { parseProxyInput, validateProxy, validHost, type ProxySettings } from "./proxy-config.ts";

export type EgressChannel = "claude" | "antigravity";

export interface ProxyNode extends ProxySettings {
	id: string;
	name: string;
	lockedIp: string | null;
	lockedCountry: string | null;
	lockedRegion: string | null;
	lockedTimezone: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface EgressBinding {
	enabled: boolean;
	proxyId: string | null;
	lockExitIp: boolean;
	blockUnsupportedRegion: boolean;
	syncTimezoneLang: boolean;
	maxConcurrency: 1 | 2 | 3 | 4 | null;
}

export interface AntigravityBinding extends EgressBinding {
	/** subject -> proxyId；缺省表示跟随反重力默认代理。 */
	accountProxyIds: Record<string, string | null>;
}

export interface EgressBindings {
	claude: EgressBinding;
	antigravity: AntigravityBinding;
}

export interface UsedBy { channel: EgressChannel; scope: "default" | "account"; subject?: string; enabled: boolean }
export type PublicProxyNode = Omit<ProxyNode, "password" | "username"> & { username?: string; hasPassword: boolean; usedBy: UsedBy[] };

const poolKey = "egressProxyPoolV1";
const secretsKey = "egressProxySecretsV1";
const bindingsKey = "egressBindingsV1";
export const MIGRATED_PROXY_ID = "px_claude_migrated";

const claudeDefaults: EgressBinding = { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: true, syncTimezoneLang: false, maxConcurrency: null };
const antigravityDefaults: AntigravityBinding = { ...claudeDefaults, accountProxyIds: {} };

export class PoolError extends Error {
	status: 400 | 404 | 409;
	constructor(message: string, status: 400 | 404 | 409) { super(message); this.status = status; }
}

let store: EncryptedCredentialStore | undefined;
let memorySecrets: Record<string, string> = {};
/** 由 models.ts 在初始化凭据库后注入；没有加密库时密码只存在进程内存里。 */
export function setPoolCredentialStore(next: EncryptedCredentialStore | undefined) { store = next; }

function readSecrets(): Record<string, string> {
	const sealed = getSetting<string | null>(secretsKey, null);
	if (!sealed) return store ? {} : memorySecrets;
	if (!store) throw new Error("无法读取代理池凭据");
	const opened = store.openPrivateJson<Record<string, string>>(sealed);
	return opened && typeof opened === "object" ? opened : {};
}

function writeSecrets(secrets: Record<string, string>) {
	if (!store) { memorySecrets = { ...secrets }; setSetting(secretsKey, null); return; }
	setSetting(secretsKey, Object.keys(secrets).length ? store.sealPrivateJson(secrets) : null);
}

function nodesWithPassword(): ProxyNode[] {
	const nodes = getSetting<ProxyNode[]>(poolKey, []);
	const secrets = readSecrets();
	return nodes.map(node => ({ ...node, ...(secrets[node.id] ? { password: secrets[node.id] } : {}) }));
}

function writeNodes(nodes: ProxyNode[]) {
	const secrets: Record<string, string> = {};
	for (const node of nodes) if (node.password) secrets[node.id] = node.password;
	db.exec("BEGIN");
	try {
		setSetting(poolKey, nodes.map(({ password: _password, ...rest }) => rest));
		writeSecrets(secrets);
		db.exec("COMMIT");
	} catch (error) { db.exec("ROLLBACK"); throw error; }
}

const bindings = (): EgressBindings => {
	const raw = getSetting<Partial<EgressBindings>>(bindingsKey, {});
	return {
		claude: { ...claudeDefaults, ...raw.claude },
		antigravity: { ...antigravityDefaults, ...raw.antigravity, accountProxyIds: { ...raw.antigravity?.accountProxyIds } },
	};
};

export function readBindings(): EgressBindings {
	migrateLegacyClaude();
	return bindings();
}

export function saveBindings(next: EgressBindings) {
	setSetting(bindingsKey, next);
}

/** 旧 Claude 单一代理配置 → 池中一个节点 + claude 绑定；只做一次。 */
export function migrateLegacyClaude() {
	if (getSetting<ProxyNode[] | null>(poolKey, null)) return false;
	const legacy = getClaudeLegacyConfig();
	if (!legacy?.host || !legacy.port) return false;
	const node: ProxyNode = {
		id: MIGRATED_PROXY_ID, name: "Claude 原有固定代理", protocol: legacy.protocol, host: legacy.host, port: legacy.port,
		...(legacy.username ? { username: legacy.username } : {}), ...(legacy.password ? { password: legacy.password } : {}),
		forceIpv4: legacy.forceIpv4, lockedIp: legacy.lockedIp, lockedCountry: legacy.lockedCountry, lockedRegion: legacy.lockedRegion,
		lockedTimezone: legacy.lockedTimezone, createdAt: Date.now(), updatedAt: Date.now(),
	};
	const current = bindings();
	writeNodes([node]);
	saveBindings({ ...current, claude: { enabled: legacy.enabled, proxyId: node.id, lockExitIp: legacy.lockExitIp,
		blockUnsupportedRegion: legacy.blockUnsupportedRegion, syncTimezoneLang: legacy.syncTimezoneLang, maxConcurrency: legacy.maxConcurrency as EgressBinding["maxConcurrency"] } });
	return true;
}

export function listProxies(): ProxyNode[] {
	migrateLegacyClaude();
	return nodesWithPassword();
}

export function findProxy(id: string | null | undefined): ProxyNode | undefined {
	return id ? listProxies().find(node => node.id === id) : undefined;
}

function usedBy(id: string, all: EgressBindings): UsedBy[] {
	const used: UsedBy[] = [];
	if (all.claude.proxyId === id) used.push({ channel: "claude", scope: "default", enabled: all.claude.enabled });
	const agy = all.antigravity;
	if (agy.proxyId === id) used.push({ channel: "antigravity", scope: "default", enabled: agy.enabled });
	for (const [subject, proxyId] of Object.entries(agy.accountProxyIds)) if (proxyId === id) used.push({ channel: "antigravity", scope: "account", subject, enabled: agy.enabled });
	return used;
}

export function publicProxy(node: ProxyNode, all = readBindings()): PublicProxyNode {
	const { password, ...rest } = node;
	return { ...rest, hasPassword: !!password, usedBy: usedBy(node.id, all) };
}

export function publicProxies() {
	const all = readBindings();
	return listProxies().map(node => publicProxy(node, all));
}

export interface ProxyInput {
	name?: unknown; rawProxy?: unknown; protocol?: unknown; host?: unknown; port?: unknown;
	username?: unknown; password?: unknown; forceIpv4?: unknown; clearPassword?: unknown;
}

const name = (raw: unknown, fallback: string) => {
	if (raw === undefined) return fallback;
	if (typeof raw !== "string") throw new PoolError("代理名称无效", 400);
	const value = raw.trim().slice(0, 60);
	return value || fallback;
};

/** 新增或更新节点；host/port/protocol 变了且没显式给锁，清掉过期锁定信息。 */
export function upsertProxy(input: ProxyInput, id?: string): ProxyNode {
	const existing = id ? findProxy(id) : undefined;
	// 迁移/兼容层按固定 ID 首次创建；其余按 ID 更新时不存在才报 404。
	if (id && !existing && id !== MIGRATED_PROXY_ID) throw new PoolError("代理不存在", 404);
	let base: ProxyNode = existing ?? {
		id: id ?? uid("px"), name: "固定代理", protocol: "socks5", host: "", port: 0, forceIpv4: true,
		lockedIp: null, lockedCountry: null, lockedRegion: null, lockedTimezone: null, createdAt: Date.now(), updatedAt: Date.now(),
	};
	if (input.rawProxy !== undefined) {
		if (typeof input.rawProxy !== "string" || !input.rawProxy.trim()) throw new PoolError("请填写代理地址", 400);
		let parsed: ReturnType<typeof parseProxyInput>;
		try { parsed = parseProxyInput(input.rawProxy.trim()); }
		catch (error) { throw new PoolError(error instanceof Error ? error.message : "代理地址无效", 400); }
		base = { ...base, ...parsed, ...(parsed.password ? { password: parsed.password } : {}) };
	}
	for (const key of ["protocol", "host", "port", "username", "password"] as const) {
		if (input[key] === undefined) continue;
		base = { ...base, [key]: input[key] };
	}
	if (input.forceIpv4 !== undefined) {
		if (typeof input.forceIpv4 !== "boolean") throw new PoolError("IPv4 选项无效", 400);
		base.forceIpv4 = input.forceIpv4;
	}
	if (input.clearPassword === true) base = { ...base, password: undefined };
	if (!base.host) throw new PoolError("请填写代理主机", 400);
	try { validateProxy({ ...base, host: validHost(base.host) ? base.host : "", port: Number(base.port) }); }
	catch (error) { throw new PoolError(error instanceof Error ? error.message : "代理地址无效", 400); }
	if (typeof base.port !== "number") throw new PoolError("代理端口无效", 400);
	base.name = name(input.name, base.name);
	const moved = existing && (existing.host !== base.host || existing.port !== base.port || existing.protocol !== base.protocol);
	if (moved) base = { ...base, lockedIp: null, lockedCountry: null, lockedRegion: null, lockedTimezone: null };
	base.updatedAt = Date.now();
	const nodes = listProxies().filter(node => node.id !== base.id);
	writeNodes([...nodes, base]);
	return base;
}

export function deleteProxy(id: string) {
	const all = readBindings();
	const used = usedBy(id, all).filter(entry => entry.enabled);
	if (used.length) {
		const where = used.map(entry => entry.scope === "account" ? `反重力账号 ${entry.subject}` : entry.channel === "claude" ? "Claude 渠道" : "反重力渠道").join("、");
		throw new PoolError(`代理正被使用（${where}），请先切换到其他代理或关闭专属代理后再删除`, 409);
	}
	const nodes = listProxies();
	if (!nodes.some(node => node.id === id)) throw new PoolError("代理不存在", 404);
	writeNodes(nodes.filter(node => node.id !== id));
	const cleaned: EgressBindings = {
		claude: { ...all.claude, proxyId: all.claude.proxyId === id ? null : all.claude.proxyId },
		antigravity: { ...all.antigravity, proxyId: all.antigravity.proxyId === id ? null : all.antigravity.proxyId,
			accountProxyIds: Object.fromEntries(Object.entries(all.antigravity.accountProxyIds).filter(([, value]) => value !== id)) },
	};
	saveBindings(cleaned);
}

export function lockProxy(id: string, lock: { ip?: unknown; country?: unknown; region?: unknown; timezone?: unknown }) {
	const node = findProxy(id);
	if (!node) throw new PoolError("代理不存在", 404);
	const text = (raw: unknown, limit: number) => {
		if (raw === null || raw === undefined || raw === "") return null;
		if (typeof raw !== "string" || raw.length > limit || /[\x00-\x1f\x7f]/.test(raw)) throw new PoolError("锁定信息无效", 400);
		return raw;
	};
	const ip = lock.ip === null ? null : lock.ip === undefined ? node.lockedIp : String(lock.ip).trim();
	if (ip !== null && (!ip || !isIP(ip))) throw new PoolError("锁定 IP 无效", 400);
	// 解除锁定且没显式给地区时，地区信息一起清空，避免留下与出口不符的旧值。
	const unlocked = ip === null && lock.country === undefined && lock.region === undefined && lock.timezone === undefined;
	const updated: ProxyNode = { ...node, lockedIp: ip,
		lockedCountry: unlocked ? null : text(lock.country, 120) ?? (lock.country === null ? null : node.lockedCountry),
		lockedRegion: unlocked ? null : text(lock.region, 120) ?? (lock.region === null ? null : node.lockedRegion),
		lockedTimezone: unlocked ? null : text(lock.timezone, 120) ?? (lock.timezone === null ? null : node.lockedTimezone), updatedAt: Date.now() };
	writeNodes(listProxies().filter(node => node.id !== id).concat(updated));
	return updated;
}

/** 把渠道当前使用的代理写回旧 Claude 配置镜像，保证平滑降级与老测试可见。 */
export function syncClaudeLegacyMirror() {
	const all = readBindings();
	const node = findProxy(all.claude.proxyId);
	saveClaudeLegacyMirror(node ? {
		enabled: all.claude.enabled, protocol: node.protocol, host: node.host, port: node.port, username: node.username, password: node.password,
		forceIpv4: node.forceIpv4, lockExitIp: all.claude.lockExitIp, lockedIp: node.lockedIp, lockedCountry: node.lockedCountry,
		lockedRegion: node.lockedRegion, lockedTimezone: node.lockedTimezone, blockUnsupportedRegion: all.claude.blockUnsupportedRegion,
		syncTimezoneLang: all.claude.syncTimezoneLang, maxConcurrency: all.claude.maxConcurrency,
	} : undefined);
}

/** Claude 绑定 → 现有 Claude 出网配置形状。 */
export function claudeProxyConfig() {
	migrateLegacyClaude();
	const all = bindings();
	const node = findProxy(all.claude.proxyId);
	const binding = all.claude;
	// 绑定启用但节点缺失时保留 enabled，交给 guard/熔断拦截，绝不静默回落本机网络。
	if (!node) return { enabled: binding.enabled, proxyId: all.claude.proxyId, protocol: "socks5" as const, host: "", port: 0, forceIpv4: true, lockExitIp: binding.lockExitIp,
		lockedIp: null, lockedCountry: null, lockedRegion: null, lockedTimezone: null, blockUnsupportedRegion: binding.blockUnsupportedRegion,
		syncTimezoneLang: binding.syncTimezoneLang, maxConcurrency: binding.maxConcurrency, password: undefined as string | undefined };
	return { enabled: binding.enabled, proxyId: node.id, protocol: node.protocol, host: node.host, port: node.port, ...(node.username ? { username: node.username } : {}),
		password: node.password, forceIpv4: node.forceIpv4, lockExitIp: binding.lockExitIp, lockedIp: node.lockedIp, lockedCountry: node.lockedCountry,
		lockedRegion: node.lockedRegion, lockedTimezone: node.lockedTimezone, blockUnsupportedRegion: binding.blockUnsupportedRegion,
		syncTimezoneLang: binding.syncTimezoneLang, maxConcurrency: binding.maxConcurrency };
}

/** 把一份 Claude 出网配置写回池（路由与旧接口都走这里）。 */
export function applyClaudeConfig(config: { enabled: boolean; protocol: ProxySettings["protocol"]; host: string; port: number; username?: string; password?: string;
	forceIpv4: boolean; lockExitIp: boolean; lockedIp: string | null; lockedCountry: string | null; lockedRegion: string | null;
	lockedTimezone: string | null; blockUnsupportedRegion: boolean; syncTimezoneLang: boolean; maxConcurrency: number | null }) {
	migrateLegacyClaude();
	const all = bindings();
	const bindingId = all.claude.proxyId;
	const nodeId = bindingId && findProxy(bindingId) ? bindingId : config.host && config.port ? MIGRATED_PROXY_ID : null;
	if (nodeId) upsertProxy({ name: nodeId === MIGRATED_PROXY_ID ? "Claude 原有固定代理" : undefined, protocol: config.protocol, host: config.host,
		port: config.port, username: config.username, password: config.password, forceIpv4: config.forceIpv4,
		// 旧接口传 clearPassword 时镜像里没有密码：同步清掉池节点密码，避免界面已清空但仍可用旧密码。
		...(config.password === undefined ? { clearPassword: true } : {}) }, nodeId);
	const node = findProxy(nodeId);
	if (nodeId && node && (node.lockedIp !== config.lockedIp || node.lockedCountry !== config.lockedCountry || node.lockedRegion !== config.lockedRegion || node.lockedTimezone !== config.lockedTimezone)) {
		const nodes = listProxies().map(item => item.id === nodeId ? { ...item, lockedIp: config.lockedIp, lockedCountry: config.lockedCountry,
			lockedRegion: config.lockedRegion, lockedTimezone: config.lockedTimezone } : item);
		writeNodes(nodes);
	}
	saveBindings({ ...all, claude: { enabled: config.enabled, proxyId: nodeId, lockExitIp: config.lockExitIp,
		blockUnsupportedRegion: config.blockUnsupportedRegion, syncTimezoneLang: config.syncTimezoneLang,
		maxConcurrency: (config.maxConcurrency === null ? null : Math.min(4, Math.max(1, Math.trunc(config.maxConcurrency)))) as EgressBinding["maxConcurrency"] } });
	syncClaudeLegacyMirror();
}

export function bindingFor(channel: EgressChannel) { return readBindings()[channel]; }

export function setBinding<K extends EgressChannel>(channel: K, patch: Partial<EgressBindings[K]>): EgressBindings[K] {
	const all = readBindings();
	const next = { ...all[channel], ...patch } as EgressBindings[K];
	saveBindings({ ...all, [channel]: next } as EgressBindings);
	return next;
}

/** 删除账号时清掉它的专属代理绑定，避免留下悬空 proxyId。 */
export function unbindAccountProxy(subject: string) {
	const { antigravity } = readBindings();
	if (!(subject in antigravity.accountProxyIds)) return;
	const accountProxyIds = { ...antigravity.accountProxyIds };
	delete accountProxyIds[subject];
	setBinding("antigravity", { ...antigravity, accountProxyIds });
}

export function bindAccountProxy(subject: string, proxyId: string | null) {
	return setBinding("antigravity", { accountProxyIds: { ...readBindings().antigravity.accountProxyIds, [subject]: proxyId } });
}

export function isProxyActive(id: string, channel: EgressChannel, subject?: string) {
	const all = readBindings();
	if (!all[channel].enabled) return false;
	if (channel === "claude") return all.claude.proxyId === id;
	const agy = all.antigravity;
	const resolved = (subject && agy.accountProxyIds[subject]) || agy.proxyId;
	return resolved === id;
}
