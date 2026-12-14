/** Pi 模型目录、登录、凭据和分类器；由 index.ts 转发稳定接口。 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { channelCapabilities } from "./channel-capabilities.ts";
import type { ClassifierAnswer, ClassifierContext, CredentialStore } from "@earendil-works/pi-ai";
// 官方公开子路径：原生 System One 传输实现（与内建 typesafe / openrouter classifier 同一实现）。
import { classify as systemOneClassify } from "@earendil-works/pi-ai/api/typesafe-system-one";
// 其它公开 classifier 协议实现（本地 llama-server / Cloudflare Workers AI）；自定义服务可显式声明用哪个。
import { classify as cloudflareSystemOneClassify } from "@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one";
import { classify as llamaCppClassify } from "@earendil-works/pi-ai/api/llama-cpp-classify";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { codexModelMeta } from "./cli-models/codex-catalog.ts";
import { BRAND, isExtendedThinkingLevel, thinkingLevelsUnion, toPiThinkingLevel } from "@pi-assistant/shared";
// classifier（System One / Jev）的官方类型：server 只经这里使用 Pi，业务侧按官方结构传参
// ClassifierQuestion / ClassifierResult 直接复用 Pi 的定义，不再自造一套。
export type { ClassifierAnswer, ClassifierContext, ClassifierQuestion, ClassifierResult, CredentialStore } from "@earendil-works/pi-ai";

/**
 * 可由自定义服务声明的 classifier 协议（pi-ai 的公开 ClassifierApi）。
 * 只登记**公开子路径导出**的实现；不在这里的协议一律拒绝，不猜、不硬编码其它内部实现。
 */
// biome-ignore lint/suspicious/noExplicitAny: 各协议的 ClassifierFunction 泛型参数不同，这里只按协议名做查表
const CLASSIFIER_PROTOCOLS: Record<string, any> = {
	"typesafe-system-one": systemOneClassify,
	"cloudflare-workers-ai-system-one": cloudflareSystemOneClassify,
	"llama-cpp-classify": llamaCppClassify,
};
/** 协议 id 列表（给界面/接口展示，顺序即注册顺序）。 */
export const classifierProtocols = (): string[] => Object.keys(CLASSIFIER_PROTOCOLS);
export const isClassifierProtocol = (v: unknown): v is string => typeof v === "string" && Object.prototype.hasOwnProperty.call(CLASSIFIER_PROTOCOLS, v);

/** Pi 元数据里某个模型支持的思考档位（唯一能力来源：模型目录、界面下拉、clamp 都用这一份）。 */
const supportedThinkingLevels = (m: Model<Api>): string[] => channelCapabilities(m).rawEffort ? getSupportedThinkingLevels(m).filter((level) => typeof m.thinkingLevelMap?.[level] === "string") : getSupportedThinkingLevels(m);

/** 一个自定义服务声明的 classifier：协议 + 对端模型 id（只含公开元数据，不含 baseUrl / 凭据）。 */
export interface ClassifierDeclaration {
	protocol: string;
	modelId: string;
	name?: string;
	contextWindow?: number;
}

/** 注册 classifier 时一并带上的 chat 模型（来自持久化元数据，避免扩展层遮蔽 models.json 的更新）。 */
export interface ClassifierChatModel {
	id: string;
	name?: string;
	api: string;
	baseUrl?: string;
	input?: string[];
	cost?: unknown;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: unknown;
}

// ---------------------------------------------------------------- 模型与凭据

export interface ProviderInfo {
	id: string;
	name: string;
	apiKey?: { name: string };
	oauth?: { name: string; isSubscription: boolean; loginLabel?: string };
	modelCount: number;
	configured: boolean;
	source?: string;
}

export interface ModelInfo {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	/** 这个模型支持的思考强度（Pi 的模型元数据；不支持推理时只有 "off"） */
	thinking: string[];
	/** Pi 的思考档位映射；自定义服务补全能力时参考（界面只用 thinking） */
	thinkingLevelMap?: Record<string, string | null>;
	/** Pi 的协议类型；自定义服务补全能力时优先同协议 */
	api?: string;
	input: string[];
	contextWindow?: number;
	maxTokens?: number;
}

/** classifier 模型的安全元数据（不含 baseUrl / headers / 凭据）。 */
export interface ClassifierModelInfo {
	provider: string;
	id: string;
	name: string;
	api: string;
	input: string[];
	contextWindow: number;
	/** 该 provider 是否已配置认证（只看状态，不暴露凭据内容） */
	configured: boolean;
}

/** 分类请求的受限参数：不允许调用方注入 apiKey / headers / fetch，鉴权一律交给 Pi 的 request-time 解析。 */
export interface ClassifierCallOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	temperature?: number;
}

/** 中性分类结果：只含答案与用量，绝不带 headers / 凭据；errorMessage 已脱敏。 */
export interface ClassifierOutcome {
	provider: string;
	model: string;
	api: string;
	answers: Record<string, ClassifierAnswer>;
	/** 服务只报 token 数时给出；cost 缺失表示价格未知（不是 0，也不代表免费） */
	usage?: { input: number; output: number; totalTokens: number; cost?: number };
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	timestamp: number;
}

/**
 * 错误信息脱敏：provider 报错常把响应体原样带出（可能含请求头 / key）。
 * 这里统一抹掉 Bearer 凭据、key/token/secret 字段和超长疑似密钥串，再对外返回。
 */
function redactSecrets(text: string): string {
	return text
		.replace(/(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [已隐藏]")
		.replace(/(api[_-]?key|access[_-]?token|authorization|secret|token)["']?\s*[:=]\s*["']?[^\s"',;}]+/gi, "$1=[已隐藏]")
		.replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[已隐藏]");
}

/** 只提取服务的可读错误字段；在落库/展示前脱敏，不把响应头或整份对象当错误显示。 */
export function modelErrorMessage(error: unknown, fallback = "模型请求失败，服务未提供具体原因"): string {
	const collect = (value: unknown, depth = 0): string[] => {
		if (depth > 3 || value == null) return [];
		if (typeof value === "string") return value.trim() ? [value.trim()] : [];
		if (typeof value !== "object" || Array.isArray(value)) return [];
		const e = value as { message?: unknown; errorMessage?: unknown; error?: unknown; code?: unknown; type?: unknown };
		return [e.code, e.type, e.message, e.errorMessage, e.error].flatMap((field) => collect(field, depth + 1));
	};
	const text = [...new Set(collect(error))].join(" · ");
	return redactSecrets(text || fallback).slice(0, 4000);
}

export type LoginPrompt =
	| { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
	| { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] };
export type LoginEvent =
	| { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
	| { type: "progress"; message: string };
export interface LoginInteraction {
	signal?: AbortSignal;
	prompt(p: LoginPrompt): Promise<string>;
	notify(e: LoginEvent): void;
}

export class PiModels {
	private constructor(readonly runtime: ModelRuntime) {}

	static async create(opts: { credentials: CredentialStore; modelsPath: string | null; allowNetwork?: boolean }) {
		const runtime = await ModelRuntime.create({
			credentials: opts.credentials,
			modelsPath: opts.modelsPath,
			allowModelNetwork: opts.allowNetwork ?? false,
			refreshOnCreate: opts.allowNetwork ?? false,
		});
		return new PiModels(runtime);
	}

	/** 完全由 Pi 的 provider 目录驱动：Pi 新增 provider 后这里自动出现。 */
	listProviders(): ProviderInfo[] {
		return this.runtime.getProviders().map((p) => {
			const status = this.runtime.getProviderAuthStatus(p.id) as { configured: boolean; source?: string };
			return {
				id: p.id,
				name: p.name,
				apiKey: p.auth.apiKey ? { name: p.auth.apiKey.name } : undefined,
				oauth: p.auth.oauth
					? { name: p.auth.oauth.name, isSubscription: !!p.auth.oauth.isSubscription, loginLabel: p.auth.oauth.loginLabel }
					: undefined,
				modelCount: this.runtime.getModels(p.id).length,
				configured: !!status?.configured,
				source: status?.source,
			};
		});
	}

	listModels(providerId?: string): ModelInfo[] {
		return this.runtime.getModels(providerId).map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.name,
			reasoning: !!m.reasoning,
			thinking: this.levelsFor(m),
			thinkingLevelMap: (m as { thinkingLevelMap?: Record<string, string | null> }).thinkingLevelMap,
			api: (m as { api?: string }).api,
			input: [...(m.input ?? [])],
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		}));
	}

	/** classifier（System One / Jev）模型目录：只列 classifier 类型，只含安全元数据。 */
	listClassifierModels(providerId?: string): ClassifierModelInfo[] {
		return this.runtime.getModelsOfType("classifier", providerId).map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.name,
			api: m.api,
			input: [...(m.input ?? [])],
			contextWindow: m.contextWindow,
			configured: this.runtime.hasConfiguredAuth(m.provider),
		}));
	}

	/**
	 * 受限分类请求：只按 provider/model 找 classifier 模型，鉴权由 Pi 的 request-time 解析完成
	 * （按 model.provider 绑定 baseURL/headers/key，不会串到别的 provider）。
	 * 返回中性结果：不返回 headers / key，错误信息已脱敏；SDK 契约上不抛异常。
	 */
	async classify(providerId: string, modelId: string, context: ClassifierContext, opts?: ClassifierCallOptions): Promise<ClassifierOutcome> {
		const model = this.runtime.getModelOfType("classifier", providerId, modelId);
		if (!model) return { provider: providerId, model: modelId, api: "", answers: {}, stopReason: "error", errorMessage: `找不到分类模型 ${providerId}/${modelId}`, timestamp: Date.now() };
		const res = await this.runtime.classify(model, context, opts ? { signal: opts.signal, timeoutMs: opts.timeoutMs, temperature: opts.temperature } : undefined);
		const out: ClassifierOutcome = { provider: res.provider, model: res.model, api: res.api, answers: res.answers, stopReason: res.stopReason, timestamp: res.timestamp };
		if (res.usage) {
			// 缺 cost 时保持 undefined（价格未知），绝不回落到 0 —— 否则会把「未知」当「免费」记账。
			const cost = res.usage.cost?.total;
			out.usage = { input: res.usage.input, output: res.usage.output, totalTokens: res.usage.totalTokens, ...(typeof cost === "number" && Number.isFinite(cost) ? { cost } : {}) };
		}
		if (res.errorMessage) out.errorMessage = redactSecrets(res.errorMessage);
		return out;
	}

	/** 把想要的思考强度收敛到模型支持的档位（Pi 的 clampThinkingLevel） */
	clampThinking(providerId: string, modelId: string, level: string): string {
		const m = this.runtime.getModel(providerId, modelId);
		if (!m) return "off";
		if (this.levelsFor(m).includes(level)) return level;
		return clampThinkingLevel(m, toPiThinkingLevel(level));
	}

	private levelsFor(m: Model<Api>): string[] {
		const standard = supportedThinkingLevels(m);
		const meta = m.provider === "codex" && codexModelMeta(this, m.id);
		return meta ? thinkingLevelsUnion([standard, meta.efforts.filter(isExtendedThinkingLevel)]) : standard;
	}

	/** 某个模型支持的思考档位（与模型目录同一份 Pi 元数据；模型不存在返回 []）。 */
	supportedThinking(providerId: string, modelId: string): string[] {
		const m = this.runtime.getModel(providerId, modelId);
		return m ? this.levelsFor(m) : [];
	}

	getModel(providerId: string, modelId: string) {
		return this.runtime.getModel(providerId, modelId);
	}

	login(providerId: string, type: "api_key" | "oauth", interaction: LoginInteraction) {
		return this.runtime.login(providerId, type, interaction, { agentName: BRAND.name });
	}

	logout(providerId: string) {
		return this.runtime.logout(providerId);
	}

	/** 重新读取 Pi 的 models.json（自定义服务变更后调用），不访问网络。 */
	async reloadConfig() {
		await this.runtime.refresh({ allowNetwork: false });
	}

	async refresh() {
		try {
			await this.runtime.refresh();
		} catch {
			/* 离线时忽略 */
		}
	}

	/** 发一条极短的请求验证凭据与模型可用。带一个最小的工具定义：真实对话都带工具，中转站的限流/冷却/不支持工具常常只对带工具的请求生效，不带工具会误报「连接正常」。 */
	async test(providerId: string, modelId: string): Promise<{ ok: boolean; message: string }> {
		const model = this.runtime.getModel(providerId, modelId);
		if (!model) return { ok: false, message: "找不到该模型" };
		try {
			const res = await this.runtime.completeSimple(
				model,
				{ messages: [{ role: "user", content: "Reply with: OK", timestamp: Date.now() }], tools: [{ name: "ping", description: "Connectivity check. Do not call.", parameters: { type: "object", properties: {} } }] } as never,
				{ maxTokens: 16 },
			);
			if (res.stopReason === "error" || res.stopReason === "aborted") return { ok: false, message: res.errorMessage ?? "请求失败" };
			const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
			return { ok: true, message: text || "连接成功" };
		} catch (e) {
			return { ok: false, message: e instanceof Error ? e.message : String(e) };
		}
	}

	/**
	 * 单次补全（不走 Agent 会话）：给本机 OpenAI 兼容网关等内部用途。
	 * 入参/出参是与 Pi 无关的中性结构，Pi 的消息格式只在这里出现。
	 */
	async complete(providerId: string, modelId: string, req: ChatRequest): Promise<ChatResult> {
		const model = this.runtime.getModel(providerId, modelId);
		if (!model) return { text: "", toolCalls: [], stopReason: "error", error: `找不到模型 ${providerId}/${modelId}`, usage: { input: 0, output: 0 } };
		const ts = Date.now();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const messages = req.messages.map((m) => {
			if (m.role === "user") return { role: "user", content: m.images?.length ? [{ type: "text", text: m.text }, ...m.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))] : m.text, timestamp: ts };
			if (m.role === "assistant")
				return {
					role: "assistant",
					content: [...(m.thinking ?? []), ...(m.text ? [{ type: "text", text: m.text }] : []), ...(m.toolCalls ?? []).map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments }))],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zero,
					stopReason: m.toolCalls?.length ? "toolUse" : "stop",
					timestamp: ts,
				};
			return { role: "toolResult", toolCallId: m.toolCallId, toolName: m.name, content: [{ type: "text", text: m.text }], isError: !!m.isError, timestamp: ts };
		});
		const levels = supportedThinkingLevels(model);
		// 能关就不传（Pi 里不传 = off）；关不掉就用最低档
		const reasoning = req.reasoning === "lowest" && levels.length && !levels.includes("off") ? levels[0] : undefined;
		// 思考模型关不掉时思考也算在输出里：给调用方要的上限再留出思考的余量，免得正文被截断（OutputTooLong）
		const headroom = model.reasoning && req.reasoning && req.maxTokens ? 8192 : 0;
		const maxTokens = Math.min((req.maxTokens ?? 4096) + headroom, (model as { maxTokens?: number }).maxTokens ?? 32_000);
		try {
			const res = await this.runtime.completeSimple(
				model,
				{ systemPrompt: req.systemPrompt, messages, tools: req.tools?.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } })) } as never,
				{ maxTokens, temperature: req.temperature, signal: req.signal, ...(reasoning ? { reasoning: reasoning as Exclude<ModelThinkingLevel, "off"> } : {}) },
			);
			const thinking = res.content.filter((c) => c.type === "thinking");
			const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			const toolCalls = res.content.filter((c) => c.type === "toolCall").map((c) => ({ id: (c as { id: string }).id, name: (c as { name: string }).name, arguments: (c as { arguments: Record<string, unknown> }).arguments ?? {} }));
			const stop = res.stopReason === "toolUse" ? "toolUse" : res.stopReason === "length" ? "length" : res.stopReason === "error" || res.stopReason === "aborted" ? "error" : "stop";
			return { text, toolCalls, ...(thinking.length ? { thinking } : {}), stopReason: stop, error: stop === "error" ? (res.errorMessage ?? "请求失败") : undefined, usage: { input: res.usage?.input ?? 0, output: res.usage?.output ?? 0 } };
		} catch (e) {
			return { text: "", toolCalls: [], stopReason: "error", error: e instanceof Error ? e.message : String(e), usage: { input: 0, output: 0 } };
		}
	}

	/** 注册一个本地 provider（mock 模型用）。 */
	registerProvider(id: string, config: unknown) {
		this.runtime.registerProvider(id, config as never);
	}

	/**
	 * 给自定义 provider 注册一个或多个 classifier（协议 + 模型 id，最小公开入口）。
	 *
	 * SDK 真实限制（已用 fixture 验证）：models.json 只能定义 chat 模型，写 `type: "classifier"` 也会被当成 chat，
	 * 所以自定义 provider 的 classifier 只能经扩展 `registerProvider` 注册。这里：
	 *  - 把该 provider 现有 **chat** 模型原样带上（`getModelsOfType("chat")`，不会把上次注册的 classifier 再当 chat 混进来）；
	 *  - 按声明追加 classifier（协议来自公开白名单，模型 id 由调用方给）；
	 *  - 鉴权复用该 provider 已保存的凭据（Pi request-time 按 model.provider 解析），本方法不读 key、不传 key、不换 baseURL。
	 */
	registerClassifiers(providerId: string, classifiers: ClassifierDeclaration[], opts?: { baseUrl?: string; chatModels?: ClassifierChatModel[] }) {
		if (!classifiers.length) return;
		// chat 模型优先用调用方给的持久化元数据（扩展 provider 的 models 会整体替换 models.json 的模型列表，
		// 靠 runtime 读会拿到上一次注册时的旧列表，导致编辑后的模型/长度丢失）。
		const source: ClassifierChatModel[] = opts?.chatModels ?? [...(this.runtime.getModelsOfType("chat", providerId) as readonly ClassifierChatModel[])];
		const baseUrl = opts?.baseUrl ?? source[0]?.baseUrl;
		if (!baseUrl) throw new Error(`provider ${providerId} 没有 baseUrl，无法注册 classifier`);
		const models: unknown[] = source.map((m) => ({
			type: "chat" as const,
			id: m.id,
			name: m.name ?? m.id,
			api: m.api,
			baseUrl: m.baseUrl ?? baseUrl,
			input: [...(m.input ?? ["text"])],
			cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: !!m.reasoning,
			contextWindow: m.contextWindow ?? 128_000,
			maxTokens: m.maxTokens ?? 16_384,
			...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
		}));
		const apis: Record<string, unknown> = {};
		for (const c of classifiers) {
			const fn = CLASSIFIER_PROTOCOLS[c.protocol];
			if (!fn) throw new Error(`不支持的 classifier 协议：${c.protocol}`);
			apis[c.protocol] = { classify: fn };
			models.push({
				type: "classifier",
				id: c.modelId,
				name: c.name ?? c.modelId,
				api: c.protocol,
				baseUrl,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: c.contextWindow ?? 8192,
			});
		}
		this.runtime.registerProvider(providerId, {
			name: this.runtime.getProvider(providerId)?.name ?? providerId,
			baseUrl,
			classifiers: apis,
			models,
		} as never);
	}

	/** 兼容旧调用：等价于声明一个 `typesafe-system-one` classifier。 */
	registerSystemOneClassifier(providerId: string, modelId: string, opts?: { name?: string; baseUrl?: string; contextWindow?: number }) {
		this.registerClassifiers(providerId, [{ protocol: "typesafe-system-one", modelId, name: opts?.name, contextWindow: opts?.contextWindow }], { baseUrl: opts?.baseUrl });
	}

	/** 摘掉扩展注册的 provider 层，让 models.json（及 Pi 内置目录）重新生效。 */
	unregisterProvider(providerId: string) {
		this.runtime.unregisterProvider(providerId);
	}
	setRuntimeApiKey(id: string, key: string) {
		return this.runtime.setRuntimeApiKey(id, key);
	}
	/** 清掉进程内注入的运行时 key（本地 sidecar 停止 / 换 token 时用；不碰持久凭据）。 */
	removeRuntimeApiKey(id: string) {
		return this.runtime.removeRuntimeApiKey(id);
	}
}

export type ChatMessage =
	| { role: "user"; text: string; images?: { data: string; mimeType: string }[] }
	/** thinking：同一模型上一轮返回的思考块（原样回传；DeepSeek 等思考模式的多轮工具调用要求带回） */
	| { role: "assistant"; text: string; toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[]; thinking?: unknown[] }
	| { role: "tool"; toolCallId: string; name: string; text: string; isError?: boolean };
export interface ChatRequest {
	systemPrompt?: string;
	messages: ChatMessage[];
	tools?: { name: string; description?: string; parameters?: Record<string, unknown> }[];
	maxTokens?: number;
	temperature?: number;
	signal?: AbortSignal;
	/** "lowest"：用模型支持的最低思考档位（能关就关），给记忆这类内部调用省 token、避免思考吃掉输出上限 */
	reasoning?: "lowest";
}
export interface ChatResult {
	text: string;
	toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[];
	/** 模型返回的思考块（不透明，原样存着下一轮回传） */
	thinking?: unknown[];
	stopReason: "stop" | "length" | "toolUse" | "error";
	error?: string;
	usage: { input: number; output: number };
}
