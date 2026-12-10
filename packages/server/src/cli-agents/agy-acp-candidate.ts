/**
 * 反重力 ACP 候选渠道（隔离测试专用注入点，不接默认生产入口）。
 *
 * 复用通用 ACP 渠道（`pi-adapter/cli-models/acp.ts`）：会话映射、进程池、上下文增量交接都由它负责，
 * 这里只提供反重力这一家的启动配置，并把两样东西接到原入口：
 * - 账号档案：`accountScope()` 决定会话映射 / 进程池的隔离键，切换档案必须换进程；
 * - 启动票：`launchEnv()` 每次启动前取一次环境（代理门禁），抛错即拒绝启动，绝不回落到直连。
 *
 * 测试里用 `PIA_AGY_ACP_COMMAND` / `PIA_CODEX_SIM_COMMAND` 指向假命令；生产迁移前不允许覆盖。
 */
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AcpDeps } from "../pi-adapter/cli-models/acp.ts";
import { createAcpChannel } from "../pi-adapter/cli-models/acp.ts";
import type { AcpProfile } from "./acp-process.ts";
import { agyAcpEnv, prepareAgyAcpProfile } from "./agy-acp-profile.ts";
import { registerCliProvider, type CliModelSpec } from "../pi-adapter/cli-models/provider.ts";
import { createCliChannelService } from "../cli-channel-service.ts";
import type { PiModels } from "../pi-adapter/index.ts";

/** 这些变量决定官方进程的隔离边界，测试注入一律不许覆盖 */
const ISOLATION_VARS = new Set([
	"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
	"TMPDIR", "TMP", "TEMP",
]);

const PROXY_VARS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

export interface AgyAcpCandidateOptions {
	/** Pi 的 provider id（测试用独立 id，避免和现有 antigravity 渠道冲突） */
	id: string;
	label: string;
	/** 命令覆盖环境变量名（不含 PIA_ 前缀） */
	envName: string;
	/** 数据目录下的前缀：对照表 `<name>-sessions.json`、运行目录 `<name>-runs` */
	name: string;
	/** 假命令的标识参数（真命令这里是 `["acp"]`） */
	args: () => string[];
	command: () => string | null;
	dataDir: string;
	bridgeBaseUrl: () => string;
	/** 账号档案；切号时它变，进程池与会话映射随之隔离 */
	accountScope: () => string | null;
	/** 每次启动前的环境（代理门禁在这里，抛错 = 拒绝启动） */
	launchEnv: (req: { key: string | undefined; scope: string | null }) => Promise<NodeJS.ProcessEnv | null>;
	extraEnv?: () => Record<string, string>;
	/** 调用前闸门（按进程身份判定）；不给 = 只拦旧账号进程 */
	toolGate?: (call: { toolUseId: string; name: string; args: unknown }, ctx: { pid: number | undefined; scope: string | null; key: string }) => { content: Array<{ type: "text"; text: string }>; isError?: boolean } | null;
	processHooks?: AcpDeps["processHooks"];
	models: CliModelSpec[];
	notFound: string;
}

export interface AgyAcpCandidate {
	id: string;
	channel: ReturnType<typeof createAcpChannel>;
	/** 停掉常驻进程（切号 / 关闭时由宿主调用） */
	disposeAll(): void;
}

/** 每个账号档案一份隔离目录（HOME / 工作区 / 运行目录 / 临时目录），切号即换目录。 */
export function profileFor(dataDir: string, scope: string | null) {
	return prepareAgyAcpProfile(dataDir, scope ?? "default");
}

/** 默认闸门：只按「本进程启动时冻结的档案」判定，切号后旧进程的调用一律拦下。 */
export function agyAcpToolGate(o: Pick<AgyAcpCandidateOptions, "accountScope">) {
	return (call: { toolUseId: string; name: string; args: unknown }, ctx: { pid: number | undefined; scope: string | null; key: string }) => {
		const current = o.accountScope();
		if (ctx.scope === current) return null;
		return { content: [{ type: "text" as const, text: "已取消（账号已切换）" }], isError: true };
	};
}

/** 启动票：账号档案在启动前冻结一次，`prepare`/`env` 只能消费这份快照。 */
export type AgyLaunchKitOptions = Pick<AgyAcpCandidateOptions, "dataDir" | "accountScope" | "launchEnv" | "extraEnv" | "args">;

export function agyAcpLaunchKit(o: AgyLaunchKitOptions) {
	// 启动快照队列：`launchEnv` 里冻结一次账号档案，`prepare`/`env` 只能消费这份快照，
	// 绝不在启动过程中重新读 `accountScope()`（否则等门禁期间切号会拿到新账号的 HOME）。
	const snapshots: Array<{ scope: string | null; profile: ReturnType<typeof prepareAgyAcpProfile> }> = [];
	let active: { scope: string | null; profile: ReturnType<typeof prepareAgyAcpProfile> } | undefined;
	const takeSnapshot = (): { scope: string | null; profile: ReturnType<typeof prepareAgyAcpProfile> } => {
		const s = active ?? snapshots.shift();
		if (!s) throw new Error("缺少启动快照：拒绝在未冻结账号档案的情况下启动");
		active = s;
		return s;
	};

	const profile: AcpProfile = {
		label: "反重力 ACP",
		toolPrefix: "pia_",
		mode: "native",
		prepare: () => void takeSnapshot().profile,
		args: () => o.args(),
		// 环境按启动时冻结的档案生成：只保留白名单 + 代理门禁给的代理变量，凭证类一律不继承
		env: ({ baseEnv }) => {
			const p = takeSnapshot().profile;
			active = undefined; // 一次启动只用一次快照
			const egressEnv = Object.fromEntries(PROXY_VARS.filter((k) => typeof baseEnv?.[k] === "string").map((k) => [k, baseEnv![k]!]));
			const extra = o.extraEnv?.() ?? {};
			const bad = Object.keys(extra).filter((k) => ISOLATION_VARS.has(k));
			if (bad.length) throw new Error(`测试注入不允许覆盖隔离变量：${bad.join(", ")}`);
			const env = { ...agyAcpEnv({ profile: p, baseEnv, egressEnv }), ...extra };
			// 命令本身要用到运行时的 PATH（官方安装目录 / 测试用假命令都靠它找到 node）
			const nodeDir = dirname(process.execPath);
			const parts = String(env.PATH ?? "").split(":").filter((x) => x && x !== nodeDir);
			env.PATH = [nodeDir, ...parts].join(":");
			return env;
		},
		runFiles: () => [],
		mcpServers: (url, token) => [{ name: "pia", type: "http", url, headers: { Authorization: `Bearer ${token}` } }],
	};

	const launchEnv = async (req: { key?: string }) => {
			
				// 启动前冻结账号档案：之后无论怎么切号，这次启动都只用这份快照
				const scope = o.accountScope();
				snapshots.push({ scope, profile: profileFor(o.dataDir, scope) });
				try {
					return await o.launchEnv({ key: req.key ?? "", scope });
				} catch (e) {
					snapshots.pop();
					throw e;
				}
		
	};
	return { profile, launchEnv };
}

/** 建渠道本体：一个 ACP 长驻进程 + 会话映射，按账号档案隔离。 */
export function createAgyAcpCandidate(o: AgyAcpCandidateOptions): AgyAcpCandidate {
	const kit = agyAcpLaunchKit(o);
	const profile = kit.profile;
	const channel = createAcpChannel(
		{
			profile,
			mode: "native",
			name: o.name,
			notFound: o.notFound,
			errorStyle: { label: "反重力 ACP", loginCommand: "agy acp --login", notLoggedIn: /authentication required|not authenticated|please (sign|log) ?in/i },
			resumeFailed: /session not found|no such session|会话不存在/i,
		},
		{
			dataDir: o.dataDir,
			accountScope: o.accountScope,
			launchEnv: kit.launchEnv,
			toolGate: o.toolGate ?? agyAcpToolGate(o),
			processHooks: o.processHooks,
			bridgeBaseUrl: o.bridgeBaseUrl,
			command: o.command,
			commandArgs: () => o.args(),
			extraEnv: o.extraEnv,
		},
	);
	return { id: o.id, channel, disposeAll: () => channel.disposeAll() };
}

/** 注册成 Pi 模型渠道（复用现有模型选择入口，不改 UI）。 */
export async function registerAgyAcpCandidate(models: PiModels, o: AgyAcpCandidateOptions, candidate = createAgyAcpCandidate(o)) {
	await registerCliProvider(models, {
		id: o.id,
		name: o.label,
		api: o.id,
		baseUrl: "agy-acp://local",
		streamSimple: candidate.channel.streamSimple as never,
		models: o.models,
	});
	return candidate;
}

/** 渠道服务（启动注册 / 检测 / 退出清理），与现有命令行渠道同一套流程。 */
export function createAgyAcpService(o: AgyAcpCandidateOptions) {
	let candidate: AgyAcpCandidate | undefined;
	return createCliChannelService({
		id: o.id,
		label: o.label,
		envName: o.envName,
		managed: true,
		allowCommandOverride: () => true,
		find: o.command,
		notFound: o.notFound,
		requireLogin: false,
		detect: async (command) => ({ installed: !!command, loggedIn: !!command }),
		register: async (models) => {
			candidate?.disposeAll();
			candidate = await registerAgyAcpCandidate(models, o);
			return candidate;
		},
	});
}

/** 测试用：从文件读当前账号档案（宿主真实实现是 RT 账号 subject）。 */
export function scopeFromFile(path: string | undefined): () => string | null {
	if (!path) return () => null;
	return () => {
		try {
			const v = readFileSync(path, "utf8").trim();
			return v || null;
		} catch {
			return null;
		}
	};
}

/** 测试用：从文件读本次启动环境（模拟门禁结论），文件不存在 = 不带额外环境。 */
export function launchEnvFromFile(path: string | undefined): AgyAcpCandidateOptions["launchEnv"] {
	if (!path) return async () => null;
	return async () => {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, string> | { reject?: string };
			if (parsed && typeof parsed === "object" && "reject" in parsed && parsed.reject) throw new Error(String(parsed.reject));
			return parsed as NodeJS.ProcessEnv;
		} catch (e) {
			if (e instanceof SyntaxError) return null;
			throw e;
		}
	};
}
