/**
 * 反重力 ACP 渠道装配（正式入口与隔离测试共用）。
 *
 * 复用通用 ACP 渠道（`pi-adapter/cli-models/acp.ts`）：会话映射、进程池、上下文增量交接都由它负责，
 * 这里只提供反重力这一家的启动配置，并把两样东西接到原入口：
 * - 账号档案：`accountScope()` 决定会话映射 / 进程池的隔离键，切换档案必须换进程；
 * - 启动票：`launchEnv()` 每次启动前取一次环境（代理门禁），抛错即拒绝启动，绝不回落到直连。
 *
 * 隔离测试用 `PIA_AGY_ACP_COMMAND` / `PIA_CODEX_SIM_COMMAND` 指向假命令。
 */
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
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
	freshInputMaxChars?: number;
	/** Pi 的 provider id（测试用独立 id，避免和现有 antigravity 渠道冲突） */
	id: string;
	label: string;
	/** 命令覆盖环境变量名（不含 PIA_ 前缀） */
	envName: string;
	/** 数据目录下的前缀：对照表 `<name>-sessions.json`、运行目录 `<name>-runs` */
	name: string;
	/** 子命令参数（真命令就是 `["acp"]`） */
	args: () => string[];
	/** 前置参数（来自渠道装配，如测试指定假命令的行为开关）；会被拼在子命令之前，不得重复包含子命令 */
	commandArgs?: () => string[];
	command: () => string | null;
	dataDir: string;
	bridgeBaseUrl: () => string;
	/** 账号档案；切号时它变，进程池与会话映射随之隔离 */
	accountScope: () => string | null;
	/** 每次启动前的环境（代理门禁在这里，抛错 = 拒绝启动） */
	launchEnv: (req: { key: string | undefined; scope: string | null; generation?: number }) => Promise<NodeJS.ProcessEnv | null>;
	/** 账号档案的单调世代：同一档案切走再切回也要变（识别 A→B→A）；不给 = 只比档案 */
	scopeGeneration?: () => number;
	/** 宿主基础环境（真实入口传入；候选用显式替换，不合并，避免未覆盖的凭据变量漏进子进程） */
	baseEnv?: () => NodeJS.ProcessEnv;
	/** 每轮结束即退役进程与桥凭据（同进程内旧请求没有轮次凭据的替代方案） */
	retirePerTurn?: boolean;
	requireMcpReadyBeforePrompt?: boolean;
	mcpReadyGraceMs?: number;
	mcpReadyRetries?: number;
	extraEnv?: () => Record<string, string>;
	/** 调用前闸门（按进程身份判定）；不给 = 只拦旧账号进程 */
	toolGate?: (call: { toolUseId: string; name: string; args: unknown }, ctx: { pid: number | undefined; scope: string | null; key: string }) => { content: Array<{ type: "text"; text: string }>; isError?: boolean } | null;
	processHooks?: AcpDeps["processHooks"];
	onContextWindowObserved?: AcpDeps["onContextWindowObserved"];
	models: CliModelSpec[];
	notFound: string;
	/** Pi 模型 id → 官方 ACP 认识的模型 id（家族 + 思考档位合并成变体 ID） */
	resolveModel?: (model: string, effort: string | undefined) => string;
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
export function agyAcpToolGate(o: Pick<AgyAcpCandidateOptions, "accountScope" | "scopeGeneration">) {
	return (call: { toolUseId: string; name: string; args: unknown }, ctx: { pid: number | undefined; scope: string | null; key: string; generation?: number }) => {
		const current = o.accountScope();
		// 档案相同还不够：A→B→A 回到同一档案时世代已变，旧 A 的进程不能被重新放行
		const sameGen = o.scopeGeneration ? ctx.generation === o.scopeGeneration() : true;
		if (ctx.scope === current && sameGen) return null;
		return { content: [{ type: "text" as const, text: "已取消（账号已切换）" }], isError: true };
	};
}

/** 启动票：每次启动独立算好隔离目录与完整环境，经返回值直接交给对应的 AcpProcess。 */
export type AgyLaunchKitOptions = Pick<AgyAcpCandidateOptions, "dataDir" | "accountScope" | "launchEnv" | "extraEnv" | "args" | "resolveModel">;

export function agyAcpLaunchKit(o: AgyLaunchKitOptions) {
	/**
	 * 一次启动 = 一次计算，没有全局表、没有 FIFO、没有「当前快照」：
	 * 账号档案只在这里读一次，隔离目录按它建好，环境按它算好，随 `baseEnv` 传给同一个 AcpProcess。
	 * 并发启动各算各的，完成顺序不影响结果；门禁抛错直接失败，不留任何可被别的启动取走的状态。
	 */
	const launchEnv = async (req: { key?: string; scope?: string | null; generation?: number }) => {
		// 启动上下文由通用层冻结后传入；没有就按当前读一次（独立调用场景）
		// 只认通用层冻结后传进来的档案；缺了就是调用方用错，绝不回读“当前账号”
		if (req.scope === undefined) throw new Error("反重力 ACP 启动缺少冻结的账号档案（launchEnv 必须由通用层传入 scope）");
		const scope = req.scope;
		const profile = profileFor(o.dataDir, scope);
		const gateEnv = (await o.launchEnv({ key: req.key ?? "", scope, generation: req.generation })) ?? null;
		// 门禁只允许给出代理变量，别的一概不采信
		const egressEnv = Object.fromEntries(
			PROXY_VARS.filter((k) => typeof gateEnv?.[k] === "string").map((k) => [k, gateEnv![k]!]),
		);
		const extra = o.extraEnv?.() ?? {};
		const blocked = Object.keys(extra).filter((k) => ISOLATION_VARS.has(k) || PROXY_VARS.includes(k));
		if (blocked.length) throw new Error(`测试注入不允许覆盖隔离或代理变量：${blocked.join(", ")}`);
		const env = { ...agyAcpEnv({ profile, baseEnv: undefined, egressEnv }), ...extra };
		const nodeDir = dirname(process.execPath);
		const parts = String(env.PATH ?? "").split(delimiter).filter((x) => x && x !== nodeDir);
		env.PATH = [nodeDir, ...parts].join(delimiter);
		return env;
	};

	const profile: AcpProfile = {
		label: "反重力 ACP",
		toolPrefix: "pia_",
		mode: "native",
		// 目录已在 launchEnv 里按本次冻结档案建好；这里不再读任何账号状态
		prepare: () => {},
		args: () => o.args(),
		// 环境由 launchEnv 一次性给出（envMode: replace，baseEnv 就是那份完整环境，不合并宿主变量）；
		// 这里只补命令要用的 PATH，纯函数、可重复调用
		env: ({ baseEnv }) => {
			const env = { ...(baseEnv ?? {}) };
			const nodeDir = dirname(process.execPath);
			const parts = String(env.PATH ?? "").split(delimiter).filter((x) => x && x !== nodeDir);
			env.PATH = [nodeDir, ...parts].join(delimiter);
			return env;
		},
		runFiles: () => [],
		...(o.resolveModel ? { resolveModel: o.resolveModel } : {}),
		mcpServers: (url, token) => [{ name: "pia", type: "http", url, headers: { Authorization: `Bearer ${token}` } }],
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
			allowOneShotWithoutContext: true,
			freshInputMaxChars: o.freshInputMaxChars,
			requireMcpReadyBeforePrompt: o.requireMcpReadyBeforePrompt,
			mcpReadyGraceMs: o.mcpReadyGraceMs,
			mcpReadyRetries: o.mcpReadyRetries,
			name: o.name,
			notFound: o.notFound,
			errorStyle: { label: "反重力 ACP", loginCommand: "agy acp --login", loginHint: "请到 设置 › 模型与渠道 › Antigravity 里点「登录」", notLoggedIn: /authentication required|not authenticated|please (sign|log) ?in/i, authFailed: /invalid_grant|unauthenticated|401\b/i },
			resumeFailed: /session not found|no such session|会话不存在/i,
		},
		{
			dataDir: o.dataDir,
			accountScope: o.accountScope,
			scopeGeneration: o.scopeGeneration,
			launchEnv: kit.launchEnv,
			envMode: "replace",
			baseEnv: o.baseEnv?.(),
			// 每轮独立桥：禁复用、一轮结束同步撤桥并退役、下一轮等旧 PID 退出（异常 / 取消同样退役）
			...(o.retirePerTurn ? { retirePerTurn: true } : {}),
			toolGate: o.toolGate ?? agyAcpToolGate(o),
			processHooks: o.processHooks,
			onContextWindowObserved: o.onContextWindowObserved,
			bridgeBaseUrl: o.bridgeBaseUrl,
			command: o.command,
			// 前置参数与子命令分开：acp.ts 最终拼 `[...commandArgs, ...profile.args]`，两边都别带 "acp" 重复
			commandArgs: () => o.commandArgs?.() ?? [],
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
