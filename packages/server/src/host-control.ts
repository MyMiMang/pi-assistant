/**
 * 操作这台电脑（host control）：让助理通过 Cua Driver（MIT）操作用户自己的电脑。
 *
 * 安全设计（DESIGN §14.6）：
 *  - 默认关闭；在 设置 › 操作这台电脑 里看完醒目提示、勾选允许的应用后才开启（只有本机能开启）。
 *  - Cua 以 `bounded` 权限模式运行，能力清单（capability manifest，v3）由我们按用户勾选生成：
 *    只允许列出的工具、只能碰清单里的应用（macOS 按 bundle_id，Windows/Linux 按可执行文件绝对路径），
 *    文件只能读写这个助理的工作区，整屏画面观察关闭（desktop.display: false）。清单之外 Cua 自己拒绝。
 *  - 我们这一层再逐个动作审批（可选“本任务内都允许”），一键暂停（电脑和手机都能点）会立即拒绝所有动作并
 *    让 Cua 撤销全部会话（`revoke --all`），恢复时重启 Cua。
 *  - 完全权限模式（可选）：用户在设置里看完强警告并手动输入确认语后，Cua 以 `unrestricted` 模式运行
 *    （`--permission-mode unrestricted --dangerously-bypass-approvals`），所有应用、不用清单；审批策略可选
 *    “只审批发送/付款/删除类动作”（默认）或“完全不审批”。一键暂停与操作记录在任何模式下都有效。
 *  - Cua 二进制按 third-party.json 固定版本下载到 数据目录/bin，校验固定的 SHA256。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CUA_DRIVER_ENV } from "@pi-assistant/ext-computer";
import { bus } from "./bus.ts";
import { config } from "./config.ts";
import { DaemonQueue, HostDaemonError, cachedPermissions, hostPermissionsCache, instancePermissions, unknownPermissions, verifyDriverVersion, waitForDaemon, type DaemonState } from "./host-control-daemon.ts";
export { HostDaemonError, daemonFailReason, retryableDaemonFailure, hostPermissionsCache, lastMacPermissionProbeAt, macPermissionState, type DaemonState, type DaemonFailReason, type MacPermissionState } from "./host-control-daemon.ts";
import { DAEMON_SUBCOMMAND, reapStaleDaemons } from "./host-control-reap.ts";
import { getSetting, setSetting } from "./db.ts";
import { cuaInstalled, cuaManifest, cuaPaths, driverEnv, ensureCua, queryDriver } from "./host-control-install.ts";
export { cuaAssetKey, cuaPaths, cuaInstalled, driverEnv, ensureCua } from "./host-control-install.ts";
import { nativeLaunchCommand, osAccountHome, type NativeLaunchCommand } from "./native-launch-env.ts";

const run = promisify(execFile);

export interface HostApp {
	/** 显示名 */
	name: string;
	/** macOS：bundle id（如 com.apple.TextEdit）；Windows / Linux：可执行文件绝对路径 */
	id: string;
}
export interface HostControlSettings {
	enabled: boolean;
	paused?: boolean;
	/** 哪些助理可以操作这台电脑 */
	agents: "all" | string[];
	apps: HostApp[];
	/** 允许读写这个助理的工作区（上传/下载、保存文件） */
	workspaceFiles: boolean;
	/** 每个助理的权限档位（没设置的用 defaultTier） */
	tiers: Record<string, HostTier>;
	defaultTier: HostTier;
	/** 设为“完全权限”时用户输入确认语的时间（按助理） */
	fullAck: Record<string, number>;
	/** 开启时用户确认过的清单哈希（开启 = 用户已审阅这份清单） */
	approvedHash?: string;
	enabledAt?: number;
}
/**
 * 权限档位（按助理设置）：
 *  - observe 只看：截图、读取窗口内容，不能输入（Cua unrestricted 守护进程 + 我们这层拦下所有输入工具）
 *  - bounded 限定（默认）：只能操作勾选的应用（Cua bounded 清单强制），每个动作都问
 *  - trusted 信任：所有应用；日常动作不问，发送 / 付款 / 删除 / 提交类动作仍要问
 *  - full 完全权限：应用层不弹审批（包括关机、强制退出、系统设置这类受保护操作）；需要输入确认语才能设置
 * 任何档位：一键暂停有效；操作全部记录。“完全权限”之外的档位：硬性保护清单命中的动作一律要明确批准。
 */
export type HostTier = "observe" | "bounded" | "trusted" | "full";
export const TIERS: HostTier[] = ["observe", "bounded", "trusted", "full"];
export const TIER_LABEL: Record<HostTier, string> = { observe: "只看", bounded: "限定", trusted: "信任", full: "完全权限" };
const DEFAULTS: HostControlSettings = { enabled: false, agents: "all", apps: [], workspaceFiles: true, tiers: {}, defaultTier: "bounded", fullAck: {} };
/** 把某个助理设为“完全权限”时必须一字不差输入的确认语 */
export const FULL_CONFIRM = "我了解风险，允许完全控制这台电脑";
export const tierOf = (agentId: string, s = hostSettings()): HostTier => s.tiers[agentId] ?? s.defaultTier;
/** 「限定」档还没选任何应用：这个助理暂时不能操作（不挂电脑工具、不为它起限定守护进程）。不要把它当「只看」——那会放大权限 */
export const boundedWithoutApps = (agentId: string, s = hostSettings()) => tierOf(agentId, s) === "bounded" && !s.apps.length;
/** 本机操作的审批策略（按助理） */
export const hostApprovals = (agentId: string): "observe" | "all" | "sensitive" | "none" => ({ observe: "observe", bounded: "all", trusted: "sensitive", full: "none" } as const)[tierOf(agentId)];
/** 档位用哪个 Cua 守护进程：bounded 用清单限定的那个，其余用 unrestricted 的那个（由我们这层把关） */
export const daemonKindOf = (tier: HostTier): DaemonKind => (tier === "bounded" ? "bounded" : "open");
export type DaemonKind = "bounded" | "open";

/** 服务端注入：工作区路径、所有助理 */
let env: { workspaceOf: (id: string) => string; agentIds: () => string[] } = { workspaceOf: (id) => id, agentIds: () => [] };
export const setHostEnv = (e: typeof env) => (env = e);
const allowedAgents = (s = hostSettings()) => (s.agents === "all" ? env.agentIds() : s.agents.filter((a) => env.agentIds().includes(a)));
/** 当前设置需要哪些守护进程 */
export const neededDaemons = (s = hostSettings()): DaemonKind[] => [...new Set(allowedAgents(s).filter((a) => !boundedWithoutApps(a, s)).map((a) => daemonKindOf(tierOf(a, s))))].sort();

/** 助理自己的电脑（Docker 桌面）的审批策略：默认 none（它自己的电脑，完全权限） */
export interface SandboxComputerSettings {
	approvals: "all" | "sensitive" | "none";
}
export const sandboxComputerSettings = (): SandboxComputerSettings => ({ approvals: "none", ...(getSetting("sandboxComputer", {}) as Partial<SandboxComputerSettings>) });
export const saveSandboxComputerSettings = (p: Partial<SandboxComputerSettings>) => {
	const next = { ...sandboxComputerSettings(), ...p };
	if (!["all", "sensitive", "none"].includes(next.approvals)) throw new Error("approvals 取值不对");
	setSetting("sandboxComputer", next);
	return next;
};
export const hostSettings = (): HostControlSettings => ({ ...DEFAULTS, ...(getSetting("hostControl", DEFAULTS) as Partial<HostControlSettings>) });

export const isMac = () => process.platform === "darwin";
export const appKey = () => (isMac() ? "bundle_id" : "executable");

/**
 * 允许的工具：输入、读取窗口内容、启动/结束允许的应用。不含整屏观察、剪贴板、录屏、浏览器附着（CDP 浏览器工具）、改配置、扩展安装等。
 * CDP 浏览器工具不放进 bounded：cua bounded 模式的网页导航必须在清单里列出确切的 origin，开放式网页任务做不了；
 * 要让助理用用户的 Chrome 做网页任务需要“信任”或以上档位（走 unrestricted 守护进程 + 我们这层审批，DESIGN §14.8）。
 */
export const ALLOWED_TOOLS = [
	"start_session", "end_session", "list_apps", "list_windows", "launch_app", "bring_to_front", "get_window_state", "get_accessibility_tree", "zoom",
	"click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "invoke_menu", "kill_app", "get_screen_size", "get_cursor_position",
];

const yq = (s: string) => JSON.stringify(s); // JSON 字符串也是合法的 YAML 标量

/** 生成 Cua 能力清单（YAML，v3）。workspaces：可读写的工作区目录 */
export function buildManifest(s: Pick<HostControlSettings, "apps" | "workspaceFiles">, workspaces: string[], platform = process.platform): string {
	const key = platform === "darwin" ? "bundle_id" : "executable";
	const lines = [
		"# Pi Assistant 生成的 Cua 能力清单（bounded 模式）。在 设置 › 操作这台电脑 里修改，不要手改。",
		"version: 3",
		"expires_after: 8h",
		"idle_timeout: 30m",
		"allow:",
		"  tools:",
		...ALLOWED_TOOLS.map((t) => `    - ${t}`),
		"resources:",
		"  apps:" + (s.apps.length ? "" : " []"),
		...s.apps.flatMap((a) => [`    - ${key}: ${yq(a.id)}`, "      launch: true", "      windows: all", "      terminate: driver_launched"]),
	];
	if (s.workspaceFiles && workspaces.length) {
		lines.push("  files:", "    read:", ...workspaces.flatMap((w) => [`      - dir: ${yq(w)}`, "        recursive: true"]), "    write:", ...workspaces.flatMap((w) => [`      - dir: ${yq(w)}`, "        recursive: true"]));
	}
	lines.push("  desktop:", "    display: false");
	return `${lines.join("\n")}\n`;
}
export const manifestHash = (yaml: string) => createHash("sha256").update(yaml).digest("hex").slice(0, 16);

// ---------------------------------------------------------------- 守护进程（bounded）
const hcDir = () => join(config.dataDir, "host-control");

/** 用户自己的家目录（列应用用）：取 OS 账户信息，不拿服务的合成 HOME 当用户目录。 */
const userHomeDir = () => osAccountHome() ?? process.env.HOME;

export const socketPath = (kind: DaemonKind = "bounded") =>
	process.platform === "win32" ? `\\\\.\\pipe\\pia-cua-${kind}-${createHash("sha1").update(config.dataDir).digest("hex").slice(0, 8)}` : join(hcDir(), `cua-${kind}.sock`);
const manifestPath = () => join(hcDir(), "manifest.yaml");

const daemons = new Map<DaemonKind, ChildProcess>();
let state: { state: DaemonState; detail: string } = { state: "off", detail: "未开启" };
let epoch = 0, approvals = new AbortController();
export const hostAuthEpoch = () => epoch;
export const hostApprovalSignal = () => approvals.signal;
function invalidateApprovals() {
	epoch++;
	const old = approvals;
	approvals = new AbortController();
	old.abort();
}
const instances = new Map<DaemonKind, number>();
const setState = (s: DaemonState, detail: string) => {
	state = { state: s, detail };
	bus.emit({ type: "host.changed", status: hostStatus() });
};

export function hostStatus() {
	const s = hostSettings();
	// macPermissions 是最近一次只读探测的结果（没有探测过就是 null），绝不在这里触发系统授权弹窗
	return { enabled: s.enabled, tiers: Object.fromEntries(allowedAgents(s).map((a) => [a, tierOf(a, s)])), paused: !!s.paused, daemon: state, platform: process.platform, installed: cuaInstalled(), version: cuaManifest().version, macPermissions: hostPermissionsCache() };
}
export const hostPaused = () => !!hostSettings().paused;
/** 已注册的 MCP 绑定具体端点。跨限定/开放切换必须重建连接，不能借用旧端点。 */
export function authorizedHostConnection(agentId: string, kind: DaemonKind) {
	const s = hostSettings();
	return !s.paused && hostAllowedFor(agentId) && allowedAgents(s).includes(agentId) && s.approvedHash === manifestHash(hostPlan(s)) &&
		daemonKindOf(tierOf(agentId, s)) === kind && state.state === "running" &&
		(dry() || instances.has(kind));
}
/** “正在操作你的电脑”：最近一次 host 动作还在进行，或结束不到 HOST_ACTIVE_MS。聊天顶部提示、托盘悬浮条共用这个判断 */
export const HOST_ACTIVE_MS = 8_000;
export function hostActive(last: { outcome: string; started_at: number; finished_at?: number | null } | null | undefined, now = Date.now()): boolean {
	if (!last) return false;
	if (last.outcome === "running") return now - last.started_at < 10 * 60_000; // 卡住的 running 记录不至于永远显示
	return now - (last.finished_at ?? last.started_at) < HOST_ACTIVE_MS;
}

/** 用户已开启并允许这个助理（不管档位能不能用） */
const hostAuthorized = (agentId: string, s: HostControlSettings) => s.enabled && !!s.approvedHash && (s.agents === "all" || s.agents.includes(agentId));
export function hostAllowedFor(agentId: string) {
	const s = hostSettings();
	return hostAuthorized(agentId, s) && !boundedWithoutApps(agentId, s);
}
/** 已允许，但「限定」档还没选应用：不挂电脑工具，改为告诉助理原因（不能让它以为没开、去绕路） */
export function hostNeedsApps(agentId: string) {
	const s = hostSettings();
	return hostAuthorized(agentId, s) && boundedWithoutApps(agentId, s);
}
/** 给助理的说明：为什么这次没有电脑工具、用户要做什么 */
export const HOST_NEEDS_APPS_PROMPT = "<host-computer>用户允许你操作这台电脑，但你的档位是「限定」，而用户还没选允许操作的应用，所以这次没有电脑操作工具。需要操作电脑时，直接告诉用户：到 设置 › 操作这台电脑 里选允许的应用，或者把你的档位调到「信任」以上。不要用命令、脚本或别的方式绕过去。</host-computer>";

/**
 * “完全权限”对用户主机的统一文件 / 命令访问：档位为 full、已开启并允许该助理、且未暂停。
 * 这是唯一的“full 主机文件/命令”开关，ext-sandbox / ext-approval / runtime 都调用它。
 * 每次调用求值（不缓存），所以降权 / 暂停对已存在的会话立即生效；docker 偏好不影响它——
 * full 时命令在用户主机执行，不挂载全盘进容器（见 DESIGN §23）。
 */
export function hostFileAccess(agentId: string): boolean {
	return hostAllowedFor(agentId) && !hostPaused() && tierOf(agentId) === "full";
}

/** bounded 守护进程用的清单（只包含“限定”档位助理的工作区） */
export function boundedManifest(s = hostSettings()) {
	const ids = allowedAgents(s).filter((a) => tierOf(a, s) === "bounded");
	return buildManifest(s, ids.map(env.workspaceOf));
}
/**
 * 把请求里的字段并进当前设置（纯函数，不保存）：改默认档位时把现有助理固定成旧默认档位。
 * “预览权限计划”与实际“保存”都用它，保证两边的计划 hash 一致。
 */
export function draftHostSettings(
	b: { agents?: "all" | string[]; apps?: HostApp[]; workspaceFiles?: boolean; tiers?: Record<string, HostTier>; defaultTier?: HostTier },
	cur = hostSettings(),
): HostControlSettings {
	const apps = (b.apps ?? cur.apps)
		.filter((a) => a && typeof a.id === "string" && a.id.trim())
		.map((a) => ({ name: String(a.name || a.id).slice(0, 60), id: a.id.trim().slice(0, 300) }));
	const tiers = { ...cur.tiers, ...(b.tiers ?? {}) };
	if (b.defaultTier && b.defaultTier !== cur.defaultTier) for (const id of env.agentIds()) tiers[id] ??= cur.defaultTier;
	return { ...cur, agents: b.agents ?? cur.agents, apps, workspaceFiles: b.workspaceFiles ?? cur.workspaceFiles, tiers, defaultTier: b.defaultTier ?? cur.defaultTier };
}
/** 给用户审阅的完整权限计划：各助理档位 + bounded 清单。开启 = 用户确认了这份计划（哈希） */
export function hostPlan(s = hostSettings()) {
	const ids = allowedAgents(s);
	const lines = ["# 各助理的权限档位（非“完全权限”档位：硬性保护清单里的动作都要你明确批准；“完全权限”档位应用层不再弹审批，包括受保护动作；任何档位：一键暂停有效、操作全部记录）", `# 新助理默认：${TIER_LABEL[s.defaultTier]}`];
	for (const id of ids) lines.push(`# - ${id}: ${boundedWithoutApps(id, s) ? "限定（还没选应用，暂时不能操作）" : TIER_LABEL[tierOf(id, s)]}`);
	if (!ids.length) lines.push("# （没有允许的助理）");
	if (ids.some((a) => tierOf(a, s) !== "bounded")) lines.push("# 只看 / 信任 / 完全权限 的助理连接 Cua unrestricted 守护进程（所有应用），由 Pi Assistant 这一层把关：只看拦下所有输入，信任问发送/付款/删除类动作，完全权限不再弹审批。");
	if (ids.some((a) => tierOf(a, s) === "bounded") && s.apps.length > 0) lines.push("", boundedManifest(s));
	return `${lines.join("\n")}\n`;
}
/**
 * 助理增删后：新助理继承默认档位（写成显式设置，之后改默认不影响它），删掉的助理清理设置；
 * 已开启时按新计划自动更新确认哈希并重启守护进程（用户已经确认过“新助理默认档位”）。
 */
export async function hostAgentsChanged() {
	const s = hostSettings();
	const ids = env.agentIds();
	const tiers: Record<string, HostTier> = {};
	for (const id of ids) tiers[id] = s.tiers[id] ?? s.defaultTier;
	const fullAck = Object.fromEntries(Object.entries(s.fullAck).filter(([id]) => ids.includes(id)));
	for (const id of ids) if (tiers[id] === "full" && !fullAck[id]) fullAck[id] = Date.now();
	saveHostSettings({ tiers, fullAck });
	if (!s.enabled) return;
	saveHostSettings({ approvedHash: manifestHash(hostPlan()) });
	await startDaemon().catch(() => {});
}

/** 兼容旧调用：返回审阅用的计划 */
export function currentManifest(workspaceOf: (agentId: string) => string, agentIds: string[]) {
	setHostEnv({ workspaceOf, agentIds: () => agentIds });
	return hostPlan();
}

export const serveArgs = (kind: DaemonKind) =>
	kind === "open"
		? [DAEMON_SUBCOMMAND, "--socket", socketPath("open"), "--permission-mode", "unrestricted", "--dangerously-bypass-approvals", "--no-permissions-gate"]
		: [DAEMON_SUBCOMMAND, "--socket", socketPath("bounded"), "--permission-mode", "bounded", "--capability-manifest", manifestPath(), "--approve-capability-manifest", "--no-permissions-gate"];

/** macOS 经 LaunchServices 启动。服务和手动授权复用相同的环境白名单。 */
function macEnvArgs(penv: NodeJS.ProcessEnv) {
	return [
		...(penv.HOME ? ["--env", "HOME=" + penv.HOME] : []),
		...Object.entries(CUA_DRIVER_ENV).flatMap(([key, value]) => ["--env", key + "=" + value]),
	];
}
export function macOpenDaemonArgs(appPath: string, penv: NodeJS.ProcessEnv, kind: DaemonKind): string[] {
	return ["-n", "-g", "-a", appPath, ...macEnvArgs(penv), "--args", ...serveArgs(kind)];
}
export function macGrantArgs(appPath: string, penv: NodeJS.ProcessEnv) {
	return ["-n", "-a", appPath, ...macEnvArgs(penv), "--args", "permissions", "grant"];
}

const kinds: DaemonKind[] = ["bounded", "open"];
const dry = () => process.env.PIA_HOST_CONTROL_DRY_RUN === "1";
async function controlBoth(action: "stop" | "revoke") {
	if (dry()) return;
	if (!cuaInstalled()) {
		if (action === "revoke" && instances.size) console.warn("[host-control] 驱动文件不可用，无法撤销会话");
		return;
	}
	const query = queryDriver(cuaPaths().exe);
	try { await verifyDriverVersion(query, cuaManifest().version, undefined, 650); }
	catch { console.warn("[host-control] 当前驱动版本无法核验，跳过", action); return; }
	await Promise.all(kinds.map(async (kind) => {
		try {
			await query([action, ...(action === "revoke" ? ["--all"] : []), "--socket", socketPath(kind)], action === "stop" ? 1000 : 1800);
		} catch (error) {
			if (action === "revoke") console.warn("[host-control] 撤销会话失败", kind, (error as NodeJS.ErrnoException).code);
		}
	}));
}

async function stopInstances() {
	instances.clear();
	const children = [...daemons.values()];
	daemons.clear(); // 旧代次的迟到 exit 不能把新服务打成 error
	await controlBoth("stop");
	for (const child of children) {
		try { if (child.exitCode === null && !child.signalCode) child.kill(); }
		catch (e) { console.warn("[host-control] 子进程停止失败：", (e as NodeJS.ErrnoException).code); }
	}
	return reapStaleDaemons(kinds.map(socketPath), undefined, 850);
}

async function spawnDaemon(kind: DaemonKind, exe: string, signal: AbortSignal) {
	// 不自行 unlink：0.76.3 在持端点锁后处理 stale socket，不抢占另一个实例。
	const deadline = Date.now() + 15_000, penv = driverEnv("启动守护进程");
	let child: ChildProcess | undefined;
	const failed = new AbortController();
	if (isMac()) {
		try {
			await run("open", macOpenDaemonArgs(cuaPaths().app!, penv, kind), { env: penv, timeout: Math.max(1, deadline - Date.now()), signal });
		} catch (error) {
			if (Date.now() >= deadline) throw new HostDaemonError("Cua Driver（" + kind + "）没有在 15 秒内就绪", "not_ready");
			throw error;
		}
	} else {
		child = spawn(exe, serveArgs(kind), { env: penv, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
		daemons.set(kind, child);
		let err = "";
		child.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
		const exit = (why: string) => {
			if (daemons.get(kind) !== child) return;
			daemons.delete(kind);
			instances.delete(kind);
			const reason = `Cua Driver（${kind}）退出了：${why}`;
			failed.abort(new Error(reason));
			if (state.state === "running") setState("error", reason);
		};
		child.once("error", (e) => exit(e.message));
		child.once("exit", (code) => exit(err.trim().split("\n").at(-1) || String(code)));
	}
	const active = AbortSignal.any([signal, failed.signal]);
	const pid = await waitForDaemon(queryDriver(exe), kind, socketPath(kind), active, deadline);
	active.throwIfAborted();
	if (child && pid !== child.pid) throw new Error("实际驱动实例与本次启动的进程不符");
	instances.set(kind, pid);
}

async function launch(plan: string, signal: AbortSignal) {
	const s = hostSettings();
	if (!s.enabled || s.approvedHash !== manifestHash(plan) || plan !== hostPlan(s))
		throw new HostDaemonError("权限设置已变化，需要在设置里重新确认后才能开启", "permissions_changed");
	if (dry()) return "运行中（演练模式，未启动 Cua）";
	// 下载可以继续写入自己的固定版本目录，但不得卡住暂停、退出，或在取消后启动。
	const exe = await Promise.race([
		ensureCua((m) => { if (!signal.aborted) setState("starting", m); }),
		new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
	]);
	signal.throwIfAborted();
	mkdirSync(hcDir(), { recursive: true });
	const needed = neededDaemons(s);
	if (needed.includes("bounded")) writeFileSync(manifestPath(), boundedManifest(s), { mode: 0o600 });
	else rmSync(manifestPath(), { force: true });
	try {
		for (const kind of needed) {
			signal.throwIfAborted();
			await spawnDaemon(kind, exe, signal);
		}
		if (needed.some((kind) => !instances.has(kind))) throw new Error("启动期间驱动已经退出");
	} catch (e) {
		if (!signal.aborted) await stopInstances();
		throw e;
	}
	return needed.length ? "运行中（" + needed.map((k) => k === "bounded" ? "限定" : "开放").join(" + ") + "）" : "没有允许的助理";
}
const lifecycle = new DaemonQueue({
	stop: stopInstances, revoke: () => controlBoth("revoke"), launch, state: setState, paused: hostPaused,
});

export async function startDaemon(plan = hostPlan()) {
	const s = hostSettings();
	if (!s.enabled || s.approvedHash !== manifestHash(plan) || plan !== hostPlan(s))
		throw new HostDaemonError("权限设置已变化，需要在设置里重新确认后才能开启", "permissions_changed");
	invalidateApprovals();
	return lifecycle.start(plan);
}
export function stopDaemon(quiet = false) {
	invalidateApprovals();
	return lifecycle.stop(quiet);
}
export async function setHostPaused(paused: boolean) {
	saveHostSettings({ paused }); // 先同步落库 + 拒绝在途审批，不能排在网络等待后面
	if (paused) return lifecycle.pause();
	if (hostSettings().enabled) return startDaemon().catch(() => {});
	return lifecycle.stop();
}

/** MCP 命令：按助理档位连到对应的守护进程 */
export function hostMcpCommand(agentId: string): NativeLaunchCommand {
	// `cua-driver mcp` 也是原生进程，而且它是经 Pi 的 StdioTransport 起的：那条路会把 process.env 合并回来，
	// 只传一份缺键的 env 删不掉 `CFFIXED_USER_HOME` / 合成 `TMPDIR`，因此由自有启动器在内存中删键后启动驱动。
	// argv 只含待删键名、账户路径及下列固定开关，不包含整份环境；扩展侧开关在这里一起声明以保持一致。
	return nativeLaunchCommand(
		{ command: cuaPaths().exe, args: ["mcp", "--socket", socketPath(daemonKindOf(tierOf(agentId)))] },
		// 仅代理进程用此开关：0.76.3 的 ensure_mcp_daemon 在端点消失时会自行
		// 拉起系统安装的 App。代理只准连接给定端点；serve 仍是原本签名的独立 App。
		{ syntheticRoots: [config.dataDir], extra: { ...CUA_DRIVER_ENV, CUA_DRIVER_EMBEDDED: "1" } },
	);
}

export function saveHostSettings(patch: Partial<HostControlSettings>) {
	const next = { ...hostSettings(), ...patch };
	setSetting("hostControl", next);
	lifecycle.invalidate();
	invalidateApprovals();
	return next;
}

// 只读取本代已验证的实例。无驱动 / 受限清单拒绝时返回未知，不碰默认 socket。
export function macPermissions(force = false) {
	return cachedPermissions(async () => {
		if (!isMac() || !cuaInstalled()) return null;
		const kind = instances.has("open") ? "open" : "bounded";
		const pid = instances.get(kind);
		if (!pid || state.state !== "running" || dry()) return unknownPermissions();
		return instancePermissions(queryDriver(cuaPaths().exe), kind, socketPath(kind), pid);
	}, force);
}
export async function macGrantPermissions() {
	if (!isMac() || dry()) return;
	await ensureCua();
	const penv = driverEnv();
	await run("open", macGrantArgs(cuaPaths().app!, penv), { env: penv, timeout: 5000 });
}

// ---------------------------------------------------------------- 可选应用列表（帮用户勾选）
export async function suggestApps(): Promise<HostApp[]> {
	const out: HostApp[] = [];
	try {
		if (isMac()) {
			for (const root of ["/Applications", "/System/Applications", join(userHomeDir() ?? "", "Applications")]) {
				if (!existsSync(root)) continue;
				for (const d of readdirSync(root).filter((x) => x.endsWith(".app")).slice(0, 300)) {
					const plist = join(root, d, "Contents", "Info.plist");
					const id = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", plist], { timeout: 2000 }).then((r) => String(r.stdout).trim(), () => "");
					if (id) out.push({ name: d.replace(/\.app$/, ""), id });
				}
			}
		} else if (process.platform === "win32") {
			const pf = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
			const known: [string, string][] = [
				["记事本", "C:\\Windows\\System32\\notepad.exe"], ["画图", "C:\\Windows\\System32\\mspaint.exe"], ["计算器", "C:\\Windows\\System32\\calc.exe"],
				...pf.flatMap((d): [string, string][] => [
					["微信", join(d, "Tencent", "WeChat", "WeChat.exe")], ["微信", join(d, "Tencent", "Weixin", "Weixin.exe")], ["企业微信", join(d, "WXWork", "WXWork.exe")],
					["钉钉", join(d, "DingDing", "DingtalkLauncher.exe")], ["飞书", join(d, "Feishu", "Feishu.exe")], ["WPS", join(d, "Kingsoft", "WPS Office", "ksolaunch.exe")],
					["Excel", join(d, "Microsoft Office", "root", "Office16", "EXCEL.EXE")], ["Word", join(d, "Microsoft Office", "root", "Office16", "WINWORD.EXE")],
				]),
			];
			for (const [name, id] of known) if (existsSync(id) && !out.some((x) => x.id === id)) out.push({ name, id });
		} else {
			for (const dir of ["/usr/share/applications", join(userHomeDir() ?? "", ".local/share/applications")]) {
				if (!existsSync(dir)) continue;
				for (const f of readdirSync(dir).filter((x) => x.endsWith(".desktop")).slice(0, 300)) {
					const t = readFileSync(join(dir, f), "utf8");
					if (/^NoDisplay=true/m.test(t)) continue;
					const name = /^Name\[zh_CN\]=(.+)$/m.exec(t)?.[1] ?? /^Name=(.+)$/m.exec(t)?.[1];
					const cmd = /^Exec=(\S+)/m.exec(t)?.[1];
					if (!name || !cmd) continue;
					const abs = cmd.startsWith("/") ? cmd : (process.env.PATH ?? "").split(":").map((p) => join(p, cmd)).find((p) => existsSync(p));
					if (abs && !out.some((x) => x.id === abs)) out.push({ name, id: abs });
				}
			}
		}
	} catch {}
	return out.sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

/** 审批卡片上的人话说明 */
export function describeHostAction(tool: string, input: Record<string, unknown>) {
	const s = hostSettings();
	const app = (() => {
		const v = String(input.bundle_id ?? input.name ?? input.launch_path ?? "");
		return s.apps.find((a) => a.id === v || a.name === v)?.name ?? v;
	})();
	const label: Record<string, string> = {
		browser_prepare: "连接你的浏览器（Chrome/Edge）", get_browser_state: "读取网页", browser_navigate: `打开网址 ${String(input.url ?? "").slice(0, 120)}`, browser_click: `点击网页元素 ${String(input.ref ?? "")}`,
		browser_type: `在网页里输入「${String(input.text ?? "").slice(0, 60)}」`, browser_pointer: `网页${String(input.action ?? "操作")}`, browser_download: "从网页下载文件到工作区", browser_set_input_files: "把工作区里的文件上传到网页", browser_dialog: `处理网页弹窗（${String(input.action ?? "")}）`, browser_select: `选择网页下拉框的选项 ${String(input.ref ?? "")}`,
		launch_app: `打开应用「${app}」`, kill_app: `关闭应用「${app}」`, click: "点击", double_click: "双击", right_click: "右键点击", type_text: `输入文字「${String(input.text ?? "").slice(0, 60)}」`,
		set_value: `填写「${String(input.value ?? "").slice(0, 60)}」`, press_key: `按键 ${String(input.key ?? "")}`, hotkey: `快捷键 ${JSON.stringify(input.keys ?? input.key ?? "")}`, scroll: "滚动", invoke_menu: `点菜单 ${JSON.stringify(input.path ?? input.menu ?? "")}`, bring_to_front: "切换到窗口",
	};
	return `在你的电脑上${label[tool] ?? `执行 ${tool}`}`;
}
