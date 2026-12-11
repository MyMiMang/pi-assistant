/**
 * 官方账号档案的**非敏感元数据存取**（只做文件读写，不探测、不起进程）。
 *
 * 单独一层的原因：账号作用域（`accountScope`）需要判断「当前激活的是不是官方档案」，
 * 而探测逻辑依赖 ACP 适配器。把存取拆开，避免 journal 为了读一个 JSON 把整套 ACP 拖进来（也避免循环依赖）。
 *
 * 硬约束：这里只存 id / 标签 / 状态 / 时间等非敏感字段，绝不出现任何令牌、邮箱以外的身份信息。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { prepareAgyAcpProfile, type AgyAcpProfile } from "./agy-acp-profile.ts";

export interface AgyOfficialProfile {
	profileId: string;
	label: string;
	state: "ready" | "invalid";
	createdAt: number;
	lastUsedAt: number;
	/** 官方 CLI 自己报出的邮箱（没有就省略），绝不由令牌推导。 */
	email?: string;
}

interface ProfileFile {
	version: 1;
	profiles: AgyOfficialProfile[];
}

const FILE = "official-profiles.json";

export function createProfileId(): string {
	return `p_${randomBytes(9).toString("hex")}`;
}

export function defaultProfileLabel(createdAt: number, ordinal: number): string {
	const d = new Date(createdAt);
	return `账号 ${ordinal} · ${d.getMonth() + 1}月${d.getDate()}日`;
}

function filePath(dataDir: string): string {
	return join(dataDir, "cli-agents", "antigravity", FILE);
}

/** 官方档案与聊天候选共用的隔离目录（同一份计算，避免两套路径漂移）。 */
export function officialProfileDirs(dataDir: string, profileId: string): AgyAcpProfile {
	return prepareAgyAcpProfile(dataDir, profileId);
}

export function listOfficialProfiles(dataDir: string): AgyOfficialProfile[] {
	try {
		const raw = JSON.parse(readFileSync(filePath(dataDir), "utf8")) as ProfileFile;
		if (raw?.version !== 1 || !Array.isArray(raw.profiles)) return [];
		return raw.profiles.filter(p => typeof p?.profileId === "string" && p.profileId.length > 0);
	} catch {
		return [];
	}
}

/** 某个 subject 是否就是一份官方档案；是则返回档案记录（用于判定“官方账号”与统一目录）。 */
export function officialProfileOf(dataDir: string, subject: string | null | undefined): AgyOfficialProfile | undefined {
	if (!subject) return undefined;
	return listOfficialProfiles(dataDir).find(p => p.profileId === subject);
}

function writeAll(dataDir: string, profiles: AgyOfficialProfile[]): void {
	const dir = join(dataDir, "cli-agents", "antigravity");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const target = filePath(dataDir);
	const tmp = `${target}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify({ version: 1, profiles } satisfies ProfileFile), { mode: 0o600 });
	renameSync(tmp, target);
	try {
		chmodSync(target, 0o600);
	} catch {
		/* 文件系统不支持时忽略 */
	}
}

export function saveOfficialProfile(dataDir: string, profile: AgyOfficialProfile): void {
	writeAll(dataDir, [...listOfficialProfiles(dataDir).filter(p => p.profileId !== profile.profileId), profile]);
}

export function removeOfficialProfile(dataDir: string, profileId: string): void {
	writeAll(dataDir, listOfficialProfiles(dataDir).filter(p => p.profileId !== profileId));
}

export function nextProfileLabel(dataDir: string, now: number): string {
	return defaultProfileLabel(now, listOfficialProfiles(dataDir).length + 1);
}

export function validOfficialProfileLabel(label: unknown): label is string {
	return typeof label === "string" && label.trim().length > 0 && label.trim().length <= 64 && !/[\x00-\x1f\x7f]/.test(label);
}

export function renameOfficialProfile(dataDir: string, profileId: string, label: string): AgyOfficialProfile | undefined {
	if (!validOfficialProfileLabel(label)) throw new TypeError("invalid_input");
	const profiles = listOfficialProfiles(dataDir);
	const index = profiles.findIndex(p => p.profileId === profileId);
	if (index < 0) return undefined;
	const next = { ...profiles[index], label: label.trim() };
	profiles[index] = next;
	writeAll(dataDir, profiles);
	return next;
}
