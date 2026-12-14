/**
 * pi-adapter —— 本项目中唯一直接 import Pi 运行时代码的模块。
 *
 * 规则：server 其余代码只能通过这里导出的函数/类型使用 Pi。
 * Pi 升级出现 API 变化时，只需要改这个目录（以及 packages/ext-* 里的扩展，它们只依赖 Pi 的 ExtensionAPI 类型）。
 */
export { trimOversizedSessionFile } from "./session-trim.ts";
import { installCodexFailover } from "./codex-failover.ts";
import { installStreamLimitLearning } from "./stream-limit-learning.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	createLocalBashOperations,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	defineTool,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type AgentSessionEvent,
	type BashOperations,
	type ExtensionAPI,
	type ExtensionFactory,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import compat from "./compat.json" with { type: "json" };
import { refreshResumedTools } from "./session-tools.ts";
import { guardTools } from "./tool-guard.ts";
import { releaseNativeSessionContext } from "./cli-models/session-context.ts";

import { cancelContextRecovery, cliOwnsContext, contextOwnershipExtension, hasActiveContextRun, runWithContextRecovery, syncContextOwnership } from "./context-ownership.ts";
import { pendingCompaction, cancelCompaction } from "./compaction-fallback.ts";
import { attachContextSendBudget } from "./context-send-budget.ts";
export { subscribeContextSession as subscribeSession, contextUsage, sessionStats } from "./context-ownership.ts";
export type { AgentEvent, NativeToolEvent } from "./session-events.ts";
export { recallQueuedSteer } from "./queue-recall.ts";
export { activateNewExtensionTools, loadedResources } from "./session-tools.ts";
import { toPiThinkingLevel } from "@pi-assistant/shared";
import { setCodexEffort } from "./send-intent.ts";
import type { PiModels } from "./models-registry.ts";
import { INTERJECTION_PREFIX } from "./run-result.ts";

export { defineTool, Type };
export type { AgentSession, AgentSessionEvent, BashOperations, ExtensionAPI, ExtensionFactory, ToolDefinition };
export * from "./models-registry.ts";
export * from "./session-fork.ts";
/** Pi 内置的“本机 bash”执行后端（给 ext-sandbox 在 Docker 偏好下切回主机时注入；扩展不直接依赖 Pi 运行时代码） */
export function localBashOperations(): BashOperations {
	return createLocalBashOperations();
}


export function piVersion(): string {
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		return JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8")).version as string;
	} catch {
		return "unknown";
	}
}

/** 版本兼容检查：返回已安装 Pi 版本与经过测试的版本范围（主版本号一致即认为兼容）。 */
let compatCache: { version: string; testedWith: string; compatible: boolean; message: string } | undefined;
export function checkPiCompat(): { version: string; testedWith: string; compatible: boolean; message: string } {
	if (compatCache) return { ...compatCache };
	const version = piVersion();
	const testedWith = compat.testedWith;
	const major = (v: string) => v.split(".")[0];
	const compatible = major(version) === major(testedWith);
	return { ...(compatCache = {
		version,
		testedWith,
		compatible,
		message: compatible
			? `Pi ${version}（测试基线 ${testedWith}）`
			: `Pi ${version} 与测试基线 ${testedWith} 主版本不同，可能存在不兼容，请运行兼容性测试`,
	}) };
}

// ---------------------------------------------------------------- 会话

export interface CreateSessionOptions {
	models: PiModels;
	cwd: string;
	agentDir: string;
	sessionDir: string;
	/** 已存在的会话文件：恢复；否则 continueRecent=true 时续上最近的会话，否则新建。 */
	sessionFile?: string;
	/** 新建会话时的父会话文件（Pi 会话头 parentSession）：从消息另开分支且分支点在首条消息之前时用。 */
	parentSession?: string;
	continueRecent?: boolean;
	model: { provider: string; id: string };
	thinking?: string; // 已按模型收敛
	/** 仅交互会话显式开启 idle；底层默认不保留空闲保活。 */
	cacheWarming?: "off" | "streaming" | "idle";
	systemPromptAppend: string[];
	extensions: { name: string; factory: ExtensionFactory }[];
	waitingForUser?: () => boolean;
	modelSelectionSignal?: () => AbortSignal;
	codexSandbox?: () => 'read-only' | 'workspace-write' | 'danger-full-access';
	skillPaths?: string[];
	/**
	 * 技能选集：只保留返回 true 的技能（在路径白名单之后再次过滤）。
	 * 由调用方给出「该助理启用了哪些技能」；不传则保持旧的「路径内全部加载」行为（低层测试 / 诊断用）。
	 * 生产路径（runtime 的助理 / 后台任务 / 子代理）都会显式传入，默认不启用任何技能。
	 */
	skillFilter?: (skill: { name: string; filePath: string }) => boolean;
	/** 我们自己配置的 MCP 服务器（不读 mcp.json） */
	mcpServers?: { name: string; config: Record<string, unknown> }[];
	mcpLogPath?: string;
	/** MCP 服务需要 OAuth 登录时：打开授权页 */
	onMcpAuthUrl?: (url: string) => void;
	/** 已安装的 Pi 扩展包目录（按 Pi 的包发现规则加载其中的扩展/技能） */
	packagePaths?: string[];
	/**
	 * 工具允许清单（不含 `+`/`-` 前缀；传了就只启用匹配的工具）。
	 * 受限专用会话（如主题设计）用它把会话收敛到**唯一**业务工具，不继承 bash / 主机 / 桌面 / 邮箱等全工具集。
	 * 不传 = 现有默认（内建 read/write/edit/bash + grep/find/ls 与扩展工具）。
	 */
	tools?: string[];
	/** 在 `tools` 之后再禁用的工具名 / 通配（Pi 的 excludeTools 语义）。 */
	excludeTools?: string[];
	/** 直接注册的自定义工具（Pi 的 customTools）。 */
	customTools?: ToolDefinition[];
	/**
	 * 不加载 Pi 自带的 MCP / codemode / tool-search 扩展（受限专用会话用）。
	 * 这些扩展会连接 MCP 服务器、并把别的工具经 codemode 间接暴露出去；主题设计不需要。
	 */
	minimalExtensions?: boolean;
	/** 用内存会话（不落盘、不碰任何用户会话文件）。受限专用会话用，避免污染助理对话历史。 */
	inMemorySession?: boolean;
}

/** 服务端拒绝 max_tokens / 上下文后学到的上限：由 models.ts 接到自定义服务存储（只对自定义服务生效） */
let limitsLearner: ((provider: string, model: string, l: { contextWindow?: number; maxTokens?: number }) => Promise<boolean>) | null = null;
export function setLimitsLearner(fn: typeof limitsLearner) {
	limitsLearner = fn;
}

/**
 * 输出上限太大被拒（很多中转会对超过真实上限的 max_tokens 直接报 400）：
 * 从报错学到上限 → 改掉会话里的模型对象并写回存储 → 让 Pi 的自动重试再发一次。
 * 上下文超长且报错给了真实长度：只记下来（Pi 自己会整理上下文后重试）。
 */
export function installLimitLearning(session: AgentSession) {
	installStreamLimitLearning(session, () => limitsLearner);
}

export async function createPiSession(o: CreateSessionOptions): Promise<AgentSession> {
	const model = o.models.getModel(o.model.provider, o.model.id);
	if (!model) throw new Error(`模型不存在：${o.model.provider}/${o.model.id}`);
	// 隔离：只加载我们自己的扩展（内联 factory）和我们自己目录里的技能，
	// 绝不读取用户自己装的 Pi（~/.pi/agent、~/.agents/skills、项目 .pi/.agents 等）
	const allowedSkillRoots = [...(o.skillPaths ?? []), ...(o.packagePaths ?? []), o.agentDir].map((p) => resolve(p));
	const inside = (p: string) => allowedSkillRoots.some((r) => {
		const rel = relative(r, resolve(p));
		return !rel.startsWith("..") && !isAbsolute(rel);
	});
	const skillFilter = o.skillFilter;
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: !cliOwnsContext(model) }, retry: { enabled: true, maxRetries: 5 }, cacheWarming: o.cacheWarming ?? "streaming" });
	const resourceLoader = new DefaultResourceLoader({
		cwd: o.cwd,
		agentDir: o.agentDir,
		noExtensions: true,
		skillsOverride: (base) => ({
			skills: base.skills.filter((s) => {
				const filePath = (s as { filePath: string }).filePath;
				if (!inside(filePath)) return false;
				return skillFilter ? skillFilter({ name: s.name, filePath }) : true;
			}),
			diagnostics: base.diagnostics,
		}),
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		noSkills: !o.skillPaths?.length && !o.packagePaths?.length,
		additionalSkillPaths: o.skillPaths,
		additionalExtensionPaths: o.packagePaths,
		appendSystemPrompt: [o.systemPromptAppend.join("\n\n")],
		extensionFactories: [
			...(o.minimalExtensions
				? []
				: [
						{
							name: "pi-mcp",
							factory: createMcpExtension({
								startupWaitMs: 8000,
								loadConfig: () => ({ servers: (o.mcpServers ?? []).map((s) => ({ name: s.name, config: s.config as never, source: "pi-assistant", scope: "global" as const })), errors: [], autoEnableCodemode: true }),
								updateConfig: () => {},
								logPath: o.mcpLogPath,
								openUrl: o.onMcpAuthUrl,
							}),
						},
						{ name: "pi-codemode", factory: createCodemodeExtension({ models: false }) },
						{ name: "pi-tool-search", factory: createToolSearchExtension() },
					]),
			...o.extensions,
			{ name: "pia-context-ownership", factory: contextOwnershipExtension(settingsManager) },
		].map((e) => ({ name: e.name, factory: guardTools(e.factory, o) })),
	});
	await resourceLoader.reload();
	const sessionManager = o.inMemorySession
		? SessionManager.inMemory(o.cwd)
		: o.sessionFile
			? SessionManager.open(o.sessionFile, o.sessionDir, o.cwd)
			: o.continueRecent
				? SessionManager.continueRecent(o.cwd, o.sessionDir)
				: SessionManager.create(o.cwd, o.sessionDir, o.parentSession ? { parentSession: o.parentSession } : undefined);
	const { session } = await createAgentSession({
		cwd: o.cwd,
		agentDir: o.agentDir,
		modelRuntime: o.models.runtime,
		model,
		thinkingLevel: toPiThinkingLevel(o.thinking ?? "off"),
		resourceLoader,
		sessionManager,
		settingsManager,
		tools: o.tools ?? ["+grep", "+find", "+ls"],
		...(o.excludeTools?.length ? { excludeTools: o.excludeTools } : {}),
		...(o.customTools?.length ? { customTools: o.customTools } : {}),
	});
	setCodexEffort(session, o.models, o.thinking);
	installLimitLearning(session); installCodexFailover(session); attachContextSendBudget(session, o.modelSelectionSignal, o.codexSandbox); // session_start 连接 MCP
	await session.bindExtensions({ onError: (e) => console.warn("[ext]", (e as { error?: unknown }).error ?? e) });
	if (o.sessionFile) refreshResumedTools(session, o.tools);
	return session;
}

export function sessionFileOf(session: AgentSession): string | undefined {
	return session.sessionManager.getSessionFile();
}

export { INTERJECTION_PREFIX, isAbortedMessage, lastAssistantError } from "./run-result.ts";

// ---------------------------------------------------------------- 归一化的会话操作与事件（server 只使用这些）

/** 插话前缀：让模型知道这是它工作途中用户新发来的消息 */
/**
 * 发送用户输入。会话空闲：开始新一轮。
 * 会话正在运行：用 Pi 的 steer 插话——在当前这批工具调用结束、下一次请求模型之前送达，
 * 模型能马上读到（而不是等整轮做完才看到，followUp 的旧行为）。
 */
export function promptSession(session: AgentSession, text: string, images?: { type: "image"; data: string; mimeType: string }[], leading?: string, once = false): Promise<void> {
	const compacting = !hasActiveContextRun(session) && pendingCompaction(session);
	if (compacting) return compacting.then(() => promptSession(session, text, images, leading, once));
	const img = images?.length ? { images } : {};
	// leading 放在最前面（如 Pi 原生 `/skill:name`），保证 Pi 的 skill 命令展开能命中；插话前缀随后
	const cmd = leading ? `${leading} ` : "";
	if (isSessionBusy(session)) {
		const steered = `${cmd}${INTERJECTION_PREFIX}\n${text}`;
		// Pi 1.10 的 prompt 在异步预检后才判断是否排队；忙时直接用公开 steer，避免跨过工具边界误开新轮。
		return session.steer(steered, images).then(() => {});
	}
	return runWithContextRecovery(session, () => session.prompt(`${cmd}${text}`, img), { text: `${cmd}${text}`, images }, once);
}
/** 停止时清掉还没送达的插话 / 排队消息，免得停下后又被它们重新启动 */
export function clearQueued(s: AgentSession) {
	try {
		(s as unknown as { clearQueue?: () => unknown }).clearQueue?.();
	} catch {
		/* 旧版 SDK 没有 */
	}
}
export const isSessionBusy = (s: AgentSession) => s.isStreaming || s.isCompacting || !!pendingCompaction(s) || hasActiveContextRun(s);
/** 手动“整理上下文”：让 Pi 把较早的对话压缩成摘要（Pi 原生 compaction）。 */
export { compactSession } from "./compaction-fallback.ts";

/** 本次要用的技能（canonical id + 库存里解析出的名字 / SKILL.md 路径）。服务端已按分配表校验。 */
export interface SkillInvocationInput {
	id: string;
	name: string;
	filePath: string;
}

/**
 * 本次选中的技能 → Pi **原生** `/skill:name` 命令，交给 Pi 自己读 SKILL.md 并拼进本轮输入。
 *
 * - 只接受这个会话**已加载**的技能（= 已分配给该助理且通过 `skillFilter`）；找不到就抛错（fail closed）。
 * - 不读技能正文、不自拼技能块、不写 system prompt，也不接受客户端路径 / 正文。
 * - 第一版一次只支持一个：Pi 原生只展开开头一个 `/skill:` 命令，多个会被当成上一条的参数。
 */
export function skillCommand(session: AgentSession, skills: SkillInvocationInput[]): string | undefined {
	if (!skills.length) return undefined;
	if (skills.length > 1) throw new Error("一次只能选一个技能");
	const want = skills[0];
	const loaded = session.resourceLoader.getSkills().skills as unknown as { name: string; filePath: string }[];
	const s = loaded.find((x) => x.filePath === want.filePath) ?? loaded.find((x) => x.name === want.name);
	if (!s) throw new Error(`技能未加载：${want.name}`);
	return `/skill:${s.name}`;
}
export const abortSession = (s: AgentSession) => (cancelContextRecovery(s), cancelCompaction(s), clearQueued(s), s.abort());
/** 结束会话：先发 session_shutdown（让 MCP 等扩展关闭子进程/连接），再释放 */
export async function disposeSession(s: AgentSession) {
	cancelContextRecovery(s); cancelCompaction(s);
	try {
		const runner = s.extensionRunner;
		if (runner?.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
	} catch {
		/* 关闭时的扩展错误不影响释放 */
	}
	try { s.dispose(); } finally { releaseNativeSessionContext(s.sessionId); }
}
/** 往上下文注入一条不显示给用户的信息（例如后台任务结果），在下一轮对话时生效。 */
/** 发一条模型可见、聊天里不显示的消息并立刻开始一轮（忙时排在当前轮之后） */
export async function triggerHidden(session: AgentSession, customType: string, text: string) {
	const compacting = !hasActiveContextRun(session) && pendingCompaction(session);
	if (compacting) { await compacting; return triggerHidden(session, customType, text); }
	if (!session.isStreaming && hasActiveContextRun(session)) {
		session.agent.followUp({ role: "custom", customType, content: text, display: false, timestamp: Date.now() });
		return;
	}
	return runWithContextRecovery(session, () => session.sendCustomMessage({ customType, content: text, display: false }, { triggerTurn: true, deliverAs: session.isStreaming ? "followUp" : undefined }), { text, customType });
}

export function injectContext(session: AgentSession, customType: string, text: string) {
	return session.sendCustomMessage({ customType, content: text, display: false }, { deliverAs: "nextTurn" });
}

/** 在已有会话上切换模型 / 思考强度（不重建会话，历史保留）。返回是否有变化 */
export async function applyModelSettings(session: AgentSession, models: PiModels, model: { provider: string; id: string }, thinking: string): Promise<boolean> {
	let changed = false;
	const cur = session.model;
	const m = models.getModel(model.provider, model.id);
	if (!m) throw new Error(`模型不存在：${model.provider}/${model.id}`);
	if (cur?.provider !== m.provider || cur.id !== m.id || cur.api !== m.api || cur.baseUrl !== m.baseUrl || cur.input.includes("image") !== m.input.includes("image")) {
		await session.setModel(m);
		changed = true;
	}
	syncContextOwnership(session);
	const level = models.clampThinking(model.provider, model.id, thinking);
	setCodexEffort(session, models, level);
	const piLevel = toPiThinkingLevel(level);
	if (session.thinkingLevel !== piLevel) {
		session.setThinkingLevel(piLevel);
		changed = true;
	}
	return changed;
}

// 请求级 Fast（OpenAI service_tier）：纯函数 + 公开 hook 组合，见 fast-mode.ts
export { attachFastMode, classifyObservedTier, fastCapability, FAST_APIS, FAST_SERVICE_TIER, FAST_UNSUPPORTED_REASON, fastMetaOf, observedFastTier, planFastRequest, reportedFastTier } from "./fast-mode.ts";
export type { FastCapability, FastCapabilityInfo, FastPlan, FastRequestStatus, FastSnapshot, FastTracker } from "./fast-mode.ts";
