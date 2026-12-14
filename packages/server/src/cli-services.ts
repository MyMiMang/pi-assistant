import { officialProfileOf } from "./cli-agents/agy-official-store.ts";
import { codexVault } from "./codex-accounts/vault.ts";
import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";
/**
 * 所有「本机命令行模型渠道」的服务实例（claude / codex / antigravity；再加一家就在这里加一份适配）。
 * 启动（models.ts）、关闭（main.ts）、接口（routes/models.ts）都遍历 `cliServices`，不各写一份。
 */
import { NATIVE_ACP_AGENTS } from "@pi-assistant/shared";
import { nativeService } from "./native-cli-service.ts";
import { managedCliEnv } from "./cli-agents/managed-env.ts";
import { prepareAntigravityEgress, onEgressInvalidated } from "./egress/runtime.ts";
import { agyOfficialLogin, managedActions } from "./cli-agents/managed-actions.ts";
import { nativeInstaller, managedArgs } from "./cli-agents/managed-install.ts";
export { nativeInstaller } from "./cli-agents/managed-install.ts";
import { createCliChannelService, type CliChannelService } from "./cli-channel-service.ts";
import { createAgyAcpService, launchEnvFromFile, scopeFromFile } from "./cli-agents/agy-acp-candidate.ts";
import { detectAgy, detectClaude, detectCodex, detectOpencode, listAgyModels, listOpencodeModels } from "./cli-agents/detect.ts";
import type { AgyFamily } from "./cli-agents/agy-models.ts";
import { agyAccountGate } from "./cli-agents/agy-account-gate.ts";
import { accountScope, activeAgyRtAccount } from "./cli-agents/agy-account-journal.ts";
import { classifyAgyFailure, failureCode } from "./cli-agents/agy-acp-errors.ts";
import { clearAgyAcpSupportCache, agySupportsAcpAsync, disposeAntigravityProcesses, registerAntigravityModels, registerAntigravityProvider } from "./pi-adapter/cli-models/antigravity.ts";
import { registerClaudeCodeModels, registerClaudeCodeProvider } from "./pi-adapter/cli-models/claude-code.ts";
import { registerCodexModels, registerCodexProvider } from "./pi-adapter/cli-models/codex.ts";
import { registerOpencodeModels, registerOpencodeProvider } from "./pi-adapter/cli-models/opencode.ts";
import { cliLimitOverrides, observeCliModelLimit } from "./cli-model-limits.ts";
import { claudeCustomModels } from "./claude-custom-models.ts";
import { config } from "./config.ts";
import type { PiModels } from "./pi-adapter/index.ts";

const observeWindow = (models: PiModels, provider: string) => (id: string, contextWindow: number) =>
	observeCliModelLimit(models, provider, id, { contextWindow });

const refreshManaged = async (service: CliChannelService) => {
 const { models } = await import("./models.ts");
 await service.check(models, true);
};
const claudeManaged = managedActions("claude-code", "CLAUDE_COMMAND", () => claudeCode.command(), () => refreshManaged(claudeCode));
const claudeCode = createCliChannelService({
 ...claudeManaged,
	id: "claude-code",
	label: "Claude Code",
	envName: "CLAUDE_COMMAND",
	managed: true,
	allowCommandOverride: () => process.env.NODE_ENV !== "production" && (config.mock || process.env.NODE_ENV === "test" || process.env.PIA_DEV === "1"),
	find: () => nativeInstaller.installed("claude-code")?.command ?? null,
	notFound: "还没在 Pi 里安装 Claude Code：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。",
	detect: (command) => detectClaude({ command, commandArgs: managedArgs("claude-code", "CLAUDE_COMMAND"), baseEnv: managedCliEnv(config.dataDir, "claude-code") }),
	register: (models, command) => registerClaudeCodeProvider(models, {
		dataDir: config.dataDir, bridgeBaseUrl: () => `http://127.0.0.1:${config.port}`,
		command, commandArgs: () => managedArgs("claude-code", "CLAUDE_COMMAND"), customModels: claudeCustomModels,
		contextOverride: id => cliLimitOverrides(models, "claude-code")[id],
		onContextWindowObserved: (id, limits) => observeCliModelLimit(models, "claude-code", id, limits),
	}),
	refresh: async (models, channel) => void (await registerClaudeCodeModels(models, channel)),
	requireLogin: false,
});

let quotaHub: Awaited<ReturnType<typeof registerCodexProvider>>["hub"] | undefined;
const codexManaged = managedActions("codex", "CODEX_COMMAND", () => codex.command(), () => refreshManaged(codex));
const codex = createCliChannelService({
 ...codexManaged,
	id: "codex",
	label: "Codex",
	envName: "CODEX_COMMAND",
	managed: true,
	allowCommandOverride: () => process.env.NODE_ENV !== "production" && (config.mock || process.env.NODE_ENV === "test" || process.env.PIA_DEV === "1"),
	find: () => nativeInstaller.installed("codex")?.command ?? null,
	notFound: "还没在 Pi 里安装 Codex：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。",
	detect: (command) => detectCodex({ command, commandArgs: managedArgs("codex", "CODEX_COMMAND"), baseEnv: managedCliEnv(config.dataDir, "codex") }),
	register: async (models, command) => {
		const channel = await registerCodexProvider(models, {
			dataDir: config.dataDir, command, commandArgs: () => managedArgs("codex", "CODEX_COMMAND"),
			contextOverride: id => cliLimitOverrides(models, "codex")[id],
			onContextWindowObserved: observeWindow(models, "codex"),
		});
		quotaHub = channel.hub;
		return channel;
	},
	refresh: async (models, channel) => void (await registerCodexModels(models, channel, true)),
	requireLogin: true, // 先要能问到模型列表才有模型可选
});

let codexQuotaRevision = 0;
export const stopCodexAccountHub = async () => { codexQuotaRevision++; quotaHub?.stop(); codex.invalidate(); };
export async function readCodexAccountCliStatus() {
	const command = codex.command();
	return detectCodex({ command: command ?? undefined, commandArgs: managedArgs("codex", "CODEX_COMMAND"), baseEnv: managedCliEnv(config.dataDir, "codex") });
}
export const refreshCodexAccountStatus = () => { void refreshManaged(codex).catch(() => {}); };

/** 额度只在请求时探测；不导入 models 单例、不提前启动渠道。 */
export const codexQuotaRuntime = {
	installed: () => !!codex.command(),
	revision: () => codexQuotaRevision,
	quotaObserver() {
		const vault = codexVault;
		const id = vault?.snapshot().activeId ?? null;
		return (snapshot: ProviderQuotaSnapshot) => vault?.observeQuota(id, snapshot);
	},
	hub: () => codex.registered() ? quotaHub : undefined,
	async probe() {
		const command = codex.command();
		if (!command) return { loggedIn: false };
		const status = await detectCodex({ command, commandArgs: managedArgs("codex", "CODEX_COMMAND"), baseEnv: managedCliEnv(config.dataDir, "codex") });
		if (!status.loggedIn) return { loggedIn: false };
		const { models } = await import("./models.ts");
		await codex.ensure(models);
		return { loggedIn: true, hub: codex.registered() ? quotaHub : undefined };
	},
};

/** 要用的 agy 命令（注册 / 刷新时问 `agy models`） */
const agyCommand = (command: () => string | null): string => {
	const cmd = command();
	if (!cmd) throw new Error("还没在 Pi 里安装 Antigravity：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。");
	return cmd;
};

const agyManaged = managedActions("antigravity", "AGY_COMMAND", () => antigravity.command(), () => refreshManaged(antigravity));
async function probeManagedAgy<T>(probe: () => Promise<T>): Promise<T> {
	if (!accountScope()) throw new Error("Antigravity 当前账号尚未核对");
	const release = agyAccountGate.start();
	if (!release) throw new Error("Antigravity 账号正在切换或尚未核对");
	try { return await probe(); } finally { release(); }
}
const agyOptions = () => ({ dataDir: config.dataDir, commandArgs: managedArgs("antigravity", "AGY_COMMAND") });
/**
 * 一次检测 / 切号里拿到的 `agy models` 结果：15s 内同一个账号作用域复用，切号或失效（invalidate）立即清空，
 * 绝不跨账号串用。这样一次 `antigravity.check(models, true)` 最多只跑 1 次 `agy models`。
 */
let agyFamilyCache: { scope: string; families: AgyFamily[]; at: number } | undefined;
const AGY_FAMILIES_TTL_MS = 15_000;
const rememberAgyFamilies = (families: AgyFamily[]) => {
	if (!families.length) return;
	agyFamilyCache = { scope: accountScope() ?? "", families, at: Date.now() };
};
const cachedAgyFamilies = (): AgyFamily[] | undefined => {
	const scope = accountScope() ?? "";
	if (!agyFamilyCache || agyFamilyCache.scope !== scope) return undefined;
	return Date.now() - agyFamilyCache.at <= AGY_FAMILIES_TTL_MS ? agyFamilyCache.families : undefined;
};
const agyFamilies = async (command: () => string | null): Promise<AgyFamily[]> => cachedAgyFamilies()
	?? probeManagedAgy(async () => listAgyModels(agyCommand(command), { ...agyOptions(), baseEnv: await agyEnv() }));
/** 反重力受管出网（检测 / 列模型）也要走专属代理；未启用时完全直通。 */
const agyEnv = async () => {
	const prepared = await prepareAntigravityEgress({ purpose: "identity", subject: activeAgyRtAccount()?.subject });
	try { return prepared.enabled ? { ...prepared.env } : undefined; } finally { prepared.release(); }
};
let lastAgyLogin: { revision: number; loggedIn: boolean } | undefined;
/** 最近一次反重力注册失败的原因（非敏感）：状态接口据此提示，前端据此区分“需升级 CLI”。 */
let antigravityFailure: { code: string; message: string } | null = null;

const antigravity = createCliChannelService({
 ...agyManaged,
	id: "antigravity",
	label: "Antigravity",
	envName: "AGY_COMMAND",
	managed: true,
	allowCommandOverride: () => process.env.NODE_ENV !== "production" && (config.mock || process.env.NODE_ENV === "test" || process.env.PIA_DEV === "1"),
	find: () => nativeInstaller.installed("antigravity")?.command ?? null,
	notFound: "还没在 Pi 里安装 Antigravity：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。",
	busyStatus: (command) => {
		// 官方档案登录进行中：与 vault 共用同一份忙态，只读，不触发探测。
		if (agyOfficialLogin.peek?.()?.operation === "login") {
			const installedVersion = nativeInstaller.installed("antigravity")?.version;
			return { installed: !!command(), loggedIn: false, statusPending: true, operation: "login" as const,
				...(installedVersion ? { version: installedVersion } : {}), ...(lastAgyLogin?.loggedIn ? { previousLoggedIn: true } : {}) };
		}
		const revision = agyManaged.busyRevision();
		if (revision === undefined) return undefined;
		return { installed: !!command(), loggedIn: false, statusPending: true,
			previousLoggedIn: lastAgyLogin && lastAgyLogin.revision === revision - 1 ? lastAgyLogin.loggedIn : undefined };
	},
	extra: () => ({ ...agyManaged.extra(), ...(antigravityFailure ? { reason: antigravityFailure.code, reasonMessage: antigravityFailure.message } : {}) }),
	detect: (command) => probeManagedAgy(async () => {
		const active = activeAgyRtAccount();
		if (command && active && !officialProfileOf(config.dataDir, active.subject)) {
			antigravityFailure = null;
			return { installed: true, loggedIn: false, error: "旧版登录已停用，请到 设置 › 模型与渠道 › Antigravity 里点「登录」完成官方 Google 授权" };
		}
		// 官方 CLI 缺 ACP 能力：明确标记为需升级，绝不回落旧 CLI 通道。
		if (command && !(await agySupportsAcpAsync(command))) {
			antigravityFailure = { code: "acp_required", message: "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。" };
			return { installed: true, loggedIn: false, error: antigravityFailure.message };
		}
		if (antigravityFailure?.code === "acp_required") antigravityFailure = null;
		const revision = agyAccountGate.readRevision();
		const status = await detectAgy({ command, ...agyOptions(), baseEnv: await agyEnv(), onAgyModels: rememberAgyFamilies });
		if (revision !== null) lastAgyLogin = !status.error || (status.installed && /authentication required|not (?:logged|signed) in|login required/i.test(status.error))
			? { revision, loggedIn: status.loggedIn } : undefined;
		return status;
	}),
	register: async (models, command) => {
		try {
			const channel = await registerAntigravityProvider(models, {
		dataDir: config.dataDir,
		bridgeBaseUrl: () => `http://127.0.0.1:${config.port}`,
		command,
		commandArgs: () => agyOptions().commandArgs,
		families: await agyFamilies(command),
		onContextWindowObserved: observeWindow(models, "antigravity"),
		// 正式接入：官方 `agy acp`，账号档案 + 单调世代 + 启动票（固定代理门禁）都由这里提供。
		acp: {
			accountScope: () => accountScope() ?? null,
			scopeGeneration: () => agyAccountGate.readRevision() ?? 0,
			/** 固定代理启用时必须拿到隔离出口环境，否则拒绝启动（不回落直连）。 */
			launchEnv: async (req) => {
				// 用宿主冻结的启动上下文里的账号（req.scope），不再异步回读可变的「当前账号」
				const prepared = await prepareAntigravityEgress({ purpose: "cli", subject: req.scope ?? null });
				if (!prepared.enabled) return null;
				try {
					if (!prepared.env) throw new Error("固定代理已启用，但无法保证反重力的隔离出口，已拒绝启动。");
					return { ...prepared.env };
				} finally { prepared.release(); }
			},
			},
			});
			antigravityFailure = null;
			return channel;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const kind = classifyAgyFailure(message);
			antigravityFailure = {
				code: kind === "unsupported" ? "acp_required" : failureCode(kind),
				message: kind === "unsupported"
					? "官方 agy 不支持 ACP：请升级官方 CLI（1.5.3 及以上）后再使用反重力渠道。"
					: kind === "proxy" ? "固定代理已启用，但无法保证反重力的隔离出口，已拒绝启动。"
					: kind === "network" ? "连接官方 agy 失败（网络或代理不可用）。"
					: "反重力渠道启动失败。",
			};
			throw err;
		}
	},
	refresh: async (models, channel) => void (await registerAntigravityModels(models, channel, await agyFamilies(() => antigravity.command()))),
	/** 切号 / 登出时探测结果可能已过期，先清掉按账号缓存的 families。 */
	invalidate: () => { agyFamilyCache = undefined; clearAgyAcpSupportCache(); antigravityFailure = null; },
	requireLogin: true, // `agy models` 成功才有模型可选
});
// 改代理 / 删节点 / 切账号绑定后立刻停掉旧的长驻 agy 进程，避免继续走旧出口。
onEgressInvalidated(disposeAntigravityProcesses);

/** 切号同步校验已经拿到 families：就地刷新注册与状态缓存，不再跑 `agy models`。 */
const applyAgyModels = async (families: AgyFamily[]) => {
	rememberAgyFamilies(families);
	const { models } = await import("./models.ts");
	await antigravity.applyVerified(models, { installed: true, loggedIn: true });
};
/** 后台单飞刷新（秒切 / 切回 Google 账号）：不阻塞 HTTP 响应，同一时间只跑一次。 */
const refreshAgyInBackground = () => {
	void import("./models.ts").then(({ models }) => antigravity.refreshInBackground(models)).catch(() => {});
};

/** 要用的 opencode 命令（注册 / 刷新时问 `opencode models --verbose`） */
const opencodeCommand = (command: () => string | null): string => {
	const cmd = command();
	if (!cmd) throw new Error("还没在 Pi 里安装 OpenCode：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。");
	return cmd;
};

const opencodeManaged = managedActions("opencode", "OPENCODE_COMMAND", () => opencode.command(), () => refreshManaged(opencode));
const opencode = createCliChannelService({
 ...opencodeManaged,
	id: "opencode-cli",
	label: "OpenCode",
	envName: "OPENCODE_COMMAND",
	managed: true,
	allowCommandOverride: () => process.env.NODE_ENV !== "production" && (config.mock || process.env.NODE_ENV === "test" || process.env.PIA_DEV === "1"),
	find: () => nativeInstaller.installed("opencode")?.command ?? null,
	notFound: "还没在 Pi 里安装 OpenCode：到 设置 › 模型与渠道 里点「安装」，装好后点「登录」。",
	detect: (command) => detectOpencode({ command, commandArgs: managedArgs("opencode", "OPENCODE_COMMAND"), dataDir: config.dataDir }),
	register: async (models, command) => registerOpencodeProvider(models, {
		dataDir: config.dataDir, commandArgs: () => managedArgs("opencode", "OPENCODE_COMMAND"),
		bridgeBaseUrl: () => `http://127.0.0.1:${config.port}`, command,
		models: await listOpencodeModels(opencodeCommand(command), { commandArgs: managedArgs("opencode", "OPENCODE_COMMAND"), dataDir: config.dataDir }),
		contextOverrides: () => cliLimitOverrides(models, "opencode-cli"),
		onContextWindowObserved: observeWindow(models, "opencode-cli"),
	}),
	refresh: async (models, channel) => void (await registerOpencodeModels(models, channel, await listOpencodeModels(opencodeCommand(opencode.command), { commandArgs: managedArgs("opencode", "OPENCODE_COMMAND"), dataDir: config.dataDir }))),
	requireLogin: false, // 自带免费模型，没登录也能用；有没有模型可选看 `opencode models` 能不能列出来
});


nativeInstaller.cleanupOnStartup();
nativeInstaller.registerDownloads();

export const antigravityRtRuntime = () => ({
	command: () => antigravity.command(),
	commandArgs: () => managedArgs("antigravity", "AGY_COMMAND"),
	refresh: () => refreshManaged(antigravity),
	/** 切号同步校验已拿到 families：就地更新模型列表与状态缓存，不再跑 `agy models`。 */
	applyModels: (families: AgyFamily[]) => applyAgyModels(families),
	/** 秒切 / 切回 Google 账号：后台单飞刷新，绝不阻塞 HTTP 响应。 */
	refreshInBackground: () => refreshAgyInBackground(),
});

/**
 * 隔离测试注入：反重力 ACP 候选 + 模拟 Codex 对话渠道。
 * 只有显式给了假命令环境变量才注册，默认（生产）列表不变。
 */
const candidateServices: CliChannelService[] = (() => {
	const list: CliChannelService[] = [];
	const agyCommand = process.env.PIA_AGY_ACP_COMMAND?.trim();
	if (agyCommand) {
		list.push(createAgyAcpService({
			id: "agy-acp",
			label: "反重力 ACP（候选·测试）",
			envName: "PIA_AGY_ACP_COMMAND",
			name: "agy-acp",
			args: () => (process.env.PIA_AGY_ACP_ARGS?.trim() ? process.env.PIA_AGY_ACP_ARGS.trim().split(/\s+/) : ["acp"]),
			command: () => agyCommand,
			dataDir: config.dataDir,
			bridgeBaseUrl: () => `http://127.0.0.1:${config.port}`,
			accountScope: scopeFromFile(process.env.PIA_AGY_ACP_SCOPE_FILE),
			launchEnv: launchEnvFromFile(process.env.PIA_AGY_ACP_ENV_FILE),
			extraEnv: () => ({ AGY_FAKE_LOG_DIR: process.env.AGY_FAKE_LOG_DIR ?? "" }),
			models: [{ id: "agy-acp-sim", name: "反重力 ACP 模拟", reasoning: false, image: true, contextWindow: 200_000, maxTokens: 8_000 }],
			notFound: "没有找到反重力 ACP 命令（测试注入）",
		}));
	}
	const codexCommand = process.env.PIA_CODEX_SIM_COMMAND?.trim();
	if (codexCommand) {
		list.push(createAgyAcpService({
			id: "codex-sim",
			label: "模拟 Codex（测试）",
			envName: "PIA_CODEX_SIM_COMMAND",
			name: "codex-sim",
			args: () => (process.env.PIA_CODEX_SIM_ARGS?.trim() ? process.env.PIA_CODEX_SIM_ARGS.trim().split(/\s+/) : ["acp"]),
			command: () => codexCommand,
			dataDir: config.dataDir,
			bridgeBaseUrl: () => `http://127.0.0.1:${config.port}`,
			accountScope: () => "codex-sim",
			launchEnv: async () => null,
			extraEnv: () => ({ AGY_FAKE_LOG_DIR: process.env.AGY_FAKE_LOG_DIR ?? "" }),
			models: [{ id: "codex-sim", name: "模拟 Codex", reasoning: false, image: false, contextWindow: 200_000, maxTokens: 8_000 }],
			notFound: "没有找到模拟 Codex 命令（测试注入）",
		}));
	}
	return list;
})();

export const cliServices: CliChannelService[] = [claudeCode, codex, antigravity, opencode, ...NATIVE_ACP_AGENTS.map(a => nativeService(a.id)), ...candidateServices];

/** 启动时在后台并行注册各家渠道（各自问模型列表 / 起进程 / 联网，可能要几十秒，不能挡住服务开始监听）；单家失败只记日志。返回的 Promise 在全部完成（含失败）后落定。 */
export const startCliChannels = (models: PiModels): Promise<void> => Promise.all(cliServices.map((svc) => svc.ensure(models).catch((e) => console.error(`[models] 注册 ${svc.id} 渠道失败`, e)))).then(() => undefined);

/** 本机渠道的唯一识别入口，包含配置表生成的原生 ACP。 */
export const cliServiceFor = (provider: string | null | undefined) => cliServices.find(s => s.id === provider);

export function cliModelError(provider: string | null | undefined): string | null {
	const svc = cliServiceFor(provider);
	if (!svc) return null;
	const reason = (svc.error() || (svc.registering() ? "模型列表仍在加载，请稍后再试" : "所选模型尚未注册或已不在模型列表中")).replace(/\s+/g, " ").slice(0, 300);
	return `${svc.label} 暂时没连上（${reason}），这一轮没有改用其他模型。稍后再发一次，或到 设置 › 模型与渠道 里点「重新检测」。`;
}

/** 只为缺失的本机渠道模型触发注册；等待上限与启动等待共用。 */
export async function resolveCliModel(models: PiModels, pick: { provider: string; id: string }, timeoutMs = 60_000): Promise<void> {
	const svc = cliServiceFor(pick.provider);
	if (!svc || models.getModel(pick.provider, pick.id)) return;
	const p = svc.registering() ?? svc.ensure(models);
	await waitRegistration(p, timeoutMs);
	if (!models.getModel(pick.provider, pick.id)) throw new Error(cliModelError(pick.provider)!);
}

async function waitRegistration(p: Promise<boolean>, timeoutMs: number) {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([p.catch(() => {}), new Promise<void>(r => { timer = setTimeout(r, timeoutMs); timer.unref(); })]);
	} finally { clearTimeout(timer); }
}

/** 某家本机渠道正在后台注册时，等它注册完（最多 `timeoutMs`）；不是本机渠道或没在注册就立刻返回。只等这一家。 */
export async function cliProviderReady(providerId: string | null | undefined, timeoutMs = 60_000): Promise<void> {
	const p = cliServices.find((s) => s.id === providerId)?.registering();
	if (!p) return;
	await waitRegistration(p, timeoutMs);
}
