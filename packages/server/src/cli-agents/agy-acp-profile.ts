/**
 * 反重力 ACP 的账号隔离：不透明档案 ID → 私有 HOME / 工作目录 / 运行目录 + 白名单环境。
 *
 * 官方 `agy acp` 负责授权与会话；Pi 只按账号档案 ID 给一套**互不可见**的目录，不读、不写、不迁移 OAuth 凭证，
 * 也不调用官方内部额度接口。隔离手段全部是进程级 / 文件系统级：
 * - 目录在 `<dataDir>/agy-acp/<sha256(档案 ID) 前 16 位>/` 下，逐级 0700，拒绝符号链接（避免被指到别处）。
 * - 不建 `Library/Keychains`：macOS 上通用 ACP 的 `linkMacKeychains` 默认会把隔离 HOME 的钥匙串链到**真实用户钥匙串**，
 *   反重力不能沿用这个默认。这里既不自建、也拒绝已存在的（多半就是那种链接）。
 * - 环境变量走白名单：只给运行必需项 + 代理门禁明确给出的代理变量；宿主里的凭证类变量一律不传。
 *
 * 边界：目录与环境只能说明「Pi 没把外部凭证递过去」，**不能证明**官方进程自己不会去访问系统凭证库；
 * 那需要系统调用级实测（见交付说明的实测流程），本模块不做这个承诺。
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname, delimiter, sep } from "node:path";

export class AgyIsolationError extends Error {}

export interface AgyAcpProfile {
	/** 不透明档案 ID：由账号档案 ID 单向哈希得到，不含邮箱 / 主题等身份信息 */
	profileId: string;
	/** `<dataDir>/agy-acp/<profileId>`，账号之间的隔离根 */
	root: string;
	home: string;
	workDir: string;
	runsRoot: string;
	tmpDir: string;
}

/** 账号档案 ID → 不透明档案 ID（稳定、不可逆、不同账号必不同）。 */
export function agyProfileId(accountProfileId: string): string {
	const id = accountProfileId.trim();
	if (!id) throw new AgyIsolationError("账号档案 ID 为空，不能启动反重力 ACP");
	if (id.length > 512) throw new AgyIsolationError("账号档案 ID 过长，不能启动反重力 ACP");
	return createHash("sha256").update(`agy-acp:${id}`).digest("hex").slice(0, 16);
}

const real = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		throw new AgyIsolationError(`隔离目录不可建立：${p} 不存在或不可解析`);
	}
};

/** 逐级确认：目录是真实目录（不是符号链接），且解析后仍在账号隔离根内。 */
function assertPrivateDir(base: string, dir: string, label: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AgyIsolationError(`隔离目录不可建立：${label} 必须是私有目录（当前是符号链接或非目录）`);
	// 预建目录也要收紧到 0700：别的进程留下的宽权限不能带进隔离环境
	if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
	const root = real(base);
	if (!real(dir).startsWith(`${root}${sep}`)) throw new AgyIsolationError(`隔离目录不可建立：${label} 解析后跑到账号目录之外`);
}

/**
 * 建立（或复用）某个账号档案的隔离目录；任何一步不成立都抛错——宁可拦截，也不退回到共享 HOME。
 */
export function prepareAgyAcpProfile(dataDir: string, accountProfileId: string): AgyAcpProfile {
	if (!dataDir) throw new AgyIsolationError("数据目录未配置，不能建立反重力隔离环境");
	const profileId = agyProfileId(accountProfileId);
	const base = join(dataDir, "agy-acp");
	assertPrivateDir(dataDir, base, "反重力 ACP 账号根");
	const root = join(base, profileId);
	assertPrivateDir(base, root, "账号隔离根");
	const profile: AgyAcpProfile = { profileId, root, home: join(root, "home"), workDir: join(root, "work"), runsRoot: join(root, "runs"), tmpDir: join(root, "tmp") };
	for (const [label, dir] of [["HOME", profile.home], ["工作目录", profile.workDir], ["运行目录", profile.runsRoot], ["临时目录", profile.tmpDir]] as const) assertPrivateDir(root, dir, label);
	const keychains = join(profile.home, "Library", "Keychains");
	// 用 lstat：即使是悬空链接也算存在，不能因为目标不可解析就放行
	try {
		lstatSync(keychains);
		throw new AgyIsolationError("隔离 HOME 里已有 Keychains（可能是指向真实用户钥匙串的链接），拒绝启动以免共用系统凭证");
	} catch (error) {
		if (error instanceof AgyIsolationError) throw error;
	}
	return profile;
}

/** 白名单：运行必需项，其余一概不继承。代理变量只从代理门禁给出的一份里取。 */
const KEEP = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMP", "TEMP", "SSL_CERT_FILE", "SSL_CERT_DIR", "SystemRoot", "ComSpec", "PATHEXT"];
const PROXY_VARS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
/** 明确不继承的凭证类变量（只用来说明与断言；实现上靠白名单，不靠逐条删除）。 */
export const AGY_CREDENTIAL_ENV = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_ACCESS_TOKEN", "GOOGLE_API_KEY", "GEMINI_API_KEY", "GEMINI_CLI_HOME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTIGRAVITY_TOKEN", "PI_AGY_RT_TOKEN"];

export interface AgyEnvInput {
	profile: AgyAcpProfile;
	/** 宿主环境（只读，用于挑白名单项） */
	baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	/** 代理门禁给出的环境（启用专属代理时包含指向本地桥的代理变量）；未启用代理时不给 */
	egressEnv?: Record<string, string>;
	/** 平台（默认当前）；测试可注入以验证 macOS 专属环境 */
	platform?: NodeJS.Platform;
	/** 命令绝对路径：同目录会补进 PATH（`#!/usr/bin/env node` 的脚本要在同目录找到 node） */
	command?: string;
}

/**
 * 子进程环境：私有 HOME / XDG / TMPDIR + 白名单 + 代理门禁的代理变量。
 * 返回的是**完整**环境（不从 process.env 合并），调用方不要再叠加宿主环境。
 */
export function agyAcpEnv(input: AgyEnvInput): Record<string, string> {
	const base = input.baseEnv ?? process.env;
	const env: Record<string, string> = {};
	for (const key of KEEP) {
		const value = base[key];
		if (typeof value === "string" && value) env[key] = value;
	}
	for (const key of PROXY_VARS) {
		const value = input.egressEnv?.[key];
		if (typeof value === "string" && value) env[key] = value;
	}
	env.HOME = input.profile.home;
	env.XDG_CONFIG_HOME = join(input.profile.home, ".config");
	env.XDG_DATA_HOME = join(input.profile.home, ".local", "share");
	env.XDG_CACHE_HOME = join(input.profile.home, ".cache");
	env.XDG_STATE_HOME = join(input.profile.home, ".local", "state");
	env.TMPDIR = input.profile.tmpDir;
	env.PIA_AGY_PROFILE_ID = input.profile.profileId;
	// 禁自更新：隔离 HOME 下升级会动官方自己的二进制；升级应走 Pi 的安装入口。
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	// 私有 HOME 缺少凭据时让 Git 直接报错，不在无人值守的终端等待输入。
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	// macOS：agy 1.5.x 在无钥匙串链接 + SSH 环境下直接读写 $HOME/.gemini/…/antigravity-oauth-token，不碰系统钥匙串（与 agy-launch 的既有实证一致）。
	if ((input.platform ?? process.platform) === "darwin") env.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
	// 明确不继承会话总线（Linux 桌面会话才需要它，隔离环境里接了会串到宿主服务）
	delete env.DBUS_SESSION_BUS_ADDRESS;
	if (input.command) {
		const dir = dirname(input.command);
		const parts = String(env.PATH ?? "").split(delimiter).filter((p) => p && p !== dir);
		env.PATH = [dir, ...parts].join(delimiter);
	}
	return env;
}

/** 隔离强度说明：给界面 / 日志 / 交付用的固定口径，避免把「环境变量隔离」说成「系统级隔离」。 */
export const AGY_ENV_ISOLATION = {
	level: "process-env" as const,
	note: "只隔离子进程的目录与环境变量；无法证明官方二进制不会访问系统凭证库或绕过代理直连，需系统调用级实测",
};
