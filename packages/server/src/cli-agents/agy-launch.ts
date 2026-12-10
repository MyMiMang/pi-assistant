/**
 * 启动 Antigravity CLI（`agy`）要的参数、环境和运行目录文件（纯函数，不读文件、不起进程）。方案：docs/design/cli-models.md §5b。
 *
 * agy 没有「按次指定 MCP / 系统提示」的命令行参数，只能靠**运行目录里的项目级文件**（不碰用户全局配置 `~/.gemini`）：
 *   <运行目录>/.agents/agents/pia.md               自定义代理：只剩我们的系统提示，自带工具全关
 *   <运行目录>/.agents/plugins/pia/plugin.json     插件清单
 *   <运行目录>/.agents/plugins/pia/mcp_config.json 工具桥的 MCP 配置（带令牌，0600）
 * 环境复用 managed-env：不带模型密钥，HOME 指向 Pi 私有目录；配置和会话在其下 .gemini/antigravity-cli。
 */
import { mkdirSync } from "node:fs";
import { posix } from "node:path";
import type { ClaudeEnvInput } from "./launch.ts";
import { activeAgyRtAccount, agyRtHomeDir } from "./agy-account-journal.ts";
import { agyAcpEnv } from "./agy-acp-profile.ts";
import { officialProfileDirs, officialProfileOf } from "./agy-official-store.ts";
import { managedCliEnv } from "./managed-env.ts";
import { buildNativeAcpEnv } from "./native-env.ts";
import { config } from "../config.ts";
import type { CallKeyFn } from "./tool-bridge.ts";

/** 自定义代理名（`--agent pia`）、插件名、MCP 服务名 */
export const AGY_AGENT = "pia";
/** agy 里模型看到的工具名是 `mcp_<插件名>_<服务名>_<工具名>`；MCP 请求里的 `params.name` 是原始名（实测） */
const AGY_TOOL_PREFIX = "mcp_pia_pia_";
/** 去掉前缀还原成 Pi 里的工具名；不是桥的工具（agy 残留的 list_resources 等）`mine` 为 false。 */
export const fromAgyToolName = (name: string): { name: string; mine: boolean } => (name.startsWith(AGY_TOOL_PREFIX) ? { name: name.slice(AGY_TOOL_PREFIX.length), mine: true } : { name, mine: false });

const PROXY_KEYS = new Set(["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]);

/**
 * 检测、登录和运行共享私有 HOME；启用 RT 账号时切到该账号独立目录且不链接宿主钥匙串。
 *
 * 官方档案走**唯一真源**：目录与环境都来自 `officialProfileDirs` / `agyAcpEnv`，
 * 与登录、`agy models` 探测、正式 ACP 聊天逐字节相同（绝不落到 `rt-homes/` 或默认受管 HOME）。
 */
export function buildAgyEnv(input: ClaudeEnvInput & { dataDir?: string; homeOverride?: string } = {}): NodeJS.ProcessEnv {
	input = { ...input, extra: Object.fromEntries(Object.entries(input.extra ?? {}).filter(([key]) => key !== "HOME" && !key.startsWith("XDG_") && key !== "TMPDIR" && key !== "AGY_CLI_DISABLE_AUTO_UPDATE")) };
	const dataDir = input.dataDir ?? config.dataDir;
	// 激活账号只属于本应用的数据目录：调用方传入别的 dataDir（隔离测试、临时目录）时，
	// 或者传进来的 baseEnv.HOME 已经是本渠道的隔离目录（说明已经在隔离环境里二次构建），
	// 都绝不能再让全局激活账号把 HOME 带偏。
	const baseHome = typeof input.baseEnv?.HOME === "string" ? input.baseEnv.HOME : "";
	const alreadyIsolated = baseHome.includes("/cli-agents/antigravity/") || baseHome.includes("/agy-acp/");
	const active = !alreadyIsolated && dataDir === config.dataDir ? activeAgyRtAccount() : null;
	const official = active ? officialProfileOf(dataDir, active.subject) : undefined;
	if (!input.homeOverride && official) {
		const profile = officialProfileDirs(dataDir, official.profileId);
		const egressEnv = Object.fromEntries(
			Object.entries(input.baseEnv ?? {}).filter(([key, value]) => PROXY_KEYS.has(key) && typeof value === "string"),
		) as Record<string, string>;
		const env = agyAcpEnv({ profile, baseEnv: process.env, egressEnv, platform: input.platform, command: input.command });
		if (input.extra) Object.assign(env, Object.fromEntries(Object.entries(input.extra).filter(([key]) => key !== "SSH_CONNECTION" && !PROXY_KEYS.has(key))));
		return env;
	}
	const rtHome = input.homeOverride ?? (active ? agyRtHomeDir(dataDir, active.subject) : null);
	if (!rtHome) return managedCliEnv(dataDir, "antigravity", input);
	try { mkdirSync(rtHome, { recursive: true, mode: 0o700 }); } catch {}
	const fixed: Record<string, string> = {
		AGY_CLI_DISABLE_AUTO_UPDATE: "true",
		// macOS 上 agy 1.5.x 在无钥匙串链接 + SSH 环境下直接读写 $HOME/.gemini/antigravity-cli/antigravity-oauth-token，不碰系统钥匙串
		...((input.platform ?? process.platform) === "darwin" ? { SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" } : {}),
	};
	const env = buildNativeAcpEnv({ ...input, dataDir, id: "antigravity", homeOverride: rtHome, realHome: null }, fixed);
	delete env.DBUS_SESSION_BUS_ADDRESS;
	return env;
}

/** `tools/call` 的配对键 = `progressToken` 末段的 `step_index`（格式 `<uuid>:<step_index>`，和 stdout 里 tool 步骤的 `step_index` 一致，实测） */
export const agyCallKey: CallKeyFn = (meta) => {
	const token = meta.progressToken;
	const tail = typeof token === "string" ? token.split(":").pop() : undefined;
	return tail && /^\d+$/.test(tail) ? tail : undefined;
};

export interface AgyArgsInput {
	/** agy 里的完整模型 id，如 `claude-sonnet-5-5-high`（思考强度是 id 的末段） */
	model: string;
	/** 续用的会话 id（`--conversation`） */
	conversationId?: string;
}

/**
 * 长驻进程的参数：`-p ""` 必须放在最后；之后每行 stdin 写一条用户消息、读 NDJSON。
 * 一条消息一轮，stdin 关闭后进程退出。
 */
export function buildAgyArgs(input: AgyArgsInput): string[] {
	const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--model", input.model, "--agent", AGY_AGENT];
	// headless 无法交互审批，会把未允许的 MCP 软拒绝并误称「用户拒绝」。只按次放行 Pi 桥，
	// 实际工具仍由 Pi 的 ext-approval / requests 按档位审批；不启用 CLI 自带工具、不改持久配置。
	args.push("--settings", JSON.stringify({ permissions: { allow: [`mcp(${AGY_AGENT}_${AGY_AGENT}/*)`] } }));
	if (input.conversationId) args.push("--conversation", input.conversationId);
	args.push("-p", "");
	return args;
}

/**
 * Pi 默认提示里两处会让 Antigravity 服务对整个请求返回 429 额度不足（2026-11-15 agy 1.5.4 逐句二分实测，删掉即正常）：
 * 开头「running inside pi, a coding agent harness」，和 `<docs>Pi documentation…</docs>` 段（其中介绍 codemode 的那句）。
 * 只在交给 agy 前去掉，Pi 本身不动；这段只讲 Pi 自己的文档，借脑子用不到。
 */
export const stripPiHarnessText = (prompt: string): string =>
	prompt.replace(/ running inside pi\b(?:, a coding agent harness)?/gi, "").replace(/\n*<docs>\s*Pi documentation[\s\S]*?<\/docs>\n*/g, "\n\n");

/** 代理文件 `pia.md`：整段系统提示在会话开始时定死（续用会话改了也不生效，所以系统提示变了要新开会话） */
export function agyAgentFile(systemPrompt: string | undefined): string {
	return [
		"---",
		`name: ${AGY_AGENT}`,
		"description: Pi Assistant 的纯大脑代理",
		"mainAgent: true",
		"excludeDefaultComponents: true",
		"tools: []",
		// 不写 `inheritMcp: false`：实测（agy 1.4.7）它连工作区插件里我们自己的工具桥 MCP 也一起挡掉，模型就看不到 Pi 的工具
		"---",
		stripPiHarnessText(systemPrompt?.trim() ?? "") || "你是一个有帮助的助理，只使用提供给你的工具。",
		"",
	].join("\n");
}

export const agyPluginJson = (): string => JSON.stringify({ name: AGY_AGENT, description: "Pi Assistant 的工具桥", version: "1" });

/** 工具桥的 MCP 配置：streamable HTTP + Bearer 令牌；`timeoutSeconds` 要写大（默认 180 秒会掐断审批中的工具），键名必须是这个（实测） */
export const agyMcpConfig = (url: string, token: string): string =>
	JSON.stringify({ mcpServers: { [AGY_AGENT]: { url, headers: { Authorization: `Bearer ${token}` }, timeoutSeconds: 3600 } } });

export interface AgyRunFile {
	/** 相对运行目录的路径（正斜杠） */
	path: string;
	content: string;
	/** 文件权限；含令牌 / 提示的都是 0600 */
	mode: number;
}

/** 一次运行要写进运行目录的全部文件 */
export function agyRunFiles(input: { systemPrompt: string | undefined; bridgeUrl: string; token: string }): AgyRunFile[] {
	return [
		{ path: `.agents/agents/${AGY_AGENT}.md`, content: agyAgentFile(input.systemPrompt), mode: 0o600 },
		{ path: `.agents/plugins/${AGY_AGENT}/plugin.json`, content: agyPluginJson(), mode: 0o600 },
		{ path: `.agents/plugins/${AGY_AGENT}/mcp_config.json`, content: agyMcpConfig(input.bridgeUrl, input.token), mode: 0o600 },
	];
}

/** 写文件前要先建的目录（相对运行目录） */
export const agyRunDirs = (files: readonly AgyRunFile[]): string[] => [...new Set(files.map((f) => posix.dirname(f.path)))];
