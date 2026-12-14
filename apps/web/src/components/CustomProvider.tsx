/**
 * 自定义渠道共用工具：预设模板、模型列表拉取、原子批量更新 PATCH /api/models/custom/:id/models、
 * 上下文/输出 token 格式化与 LimitField 控件、删除影响提示。
 */
import { PI_THINKING_LEVEL_ORDER } from "@pi-assistant/shared";
import { useEffect, useState } from "react";
import { ApiError, api } from "../api";
import { useImeEnter } from "../composer";
import { THINKING_LABEL } from "../thinking-slider";
import type { CustomModel, CustomModelPatchItem, CustomModelsPatchRequest, CustomProviderMeta, CustomProviderPreset, ProviderReferences, RelayCapabilityScope } from "../types";
import { cx } from "./ui";

export const API_SHORT: Record<string, string> = {
	auto: "智能自动识别",
	"openai-completions": "OpenAI 兼容",
	"openai-responses": "OpenAI Responses",
	"anthropic-messages": "Anthropic",
	"google-generative-ai": "Gemini",
};

export const RELAY_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;

export const DEFAULT_LEVEL_VALUES: Record<string, string | null> = {
	off: null,
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

/** 常用服务商快捷模板（后端 /api/models/custom/presets 未就绪或离线时的静态兜底）。 */
export const FALLBACK_PRESETS: CustomProviderPreset[] = [
	{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", description: "高性价比对话与推理" },
	{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", description: "聚合全球主流模型" },
	{ id: "siliconflow", name: "硅基流动", api: "openai-completions", baseUrl: "https://api.siliconflow.cn/v1", description: "国内高速开源模型" },
	{ id: "zhipu", name: "智谱 GLM", api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4", description: "GLM 系列旗舰模型" },
	{ id: "kimi", name: "Kimi", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1", description: "月之暗面长上下文" },
	{ id: "dashscope", name: "阿里云百炼", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", description: "通义千问全系列" },
	{ id: "volcengine", name: "火山引擎", api: "openai-completions", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", description: "豆包与方舟接入点" },
	{ id: "minimax", name: "MiniMax", api: "openai-completions", baseUrl: "https://api.minimax.chat/v1", description: "MiniMax 系列模型" },
	{ id: "ollama", name: "Ollama", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", noKey: true, description: "本机私有开源模型" },
	{ id: "lmstudio", name: "LM Studio", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", noKey: true, description: "本机桌面推理服务" },
];

export function useCustomProviders() {
	const [data, setData] = useState<{ providers: CustomProviderMeta[]; apis: { id: string; label: string }[]; classifierProtocols: string[] }>({ providers: [], apis: [], classifierProtocols: [] });
	const reload = () => api("/api/models/custom").then(setData);
	useEffect(() => {
		void reload();
	}, []);
	return { ...data, reload };
}

export function useChannelPresets(): CustomProviderPreset[] {
	const [presets, setPresets] = useState<CustomProviderPreset[]>(FALLBACK_PRESETS);
	useEffect(() => {
		api<{ presets?: CustomProviderPreset[] } | CustomProviderPreset[]>("/api/models/custom/presets")
			.then((r) => {
				const list = Array.isArray(r) ? r : Array.isArray(r?.presets) ? r.presets : [];
				if (list.length) setPresets(list);
			})
			.catch(() => {});
	}, []);
	return presets;
}

export const SOURCE: Record<string, string> = { detected: "自动识别", known: "预设", default: "默认", user: "手动", learned: "自动学习" };

export function fmtTokens(n?: number): string {
	if (!n) return "—";
	const trim = (v: number) => (v >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
	if (n >= 1_000_000) return `${trim(n % 1_048_576 === 0 ? n / 1_048_576 : n / 1_000_000)}M`;
	if (n >= 1000) return `${trim(n % 1024 === 0 ? n / 1024 : n / 1000)}K`;
	return String(n);
}

export function parseTokens(s: string): number | undefined {
	const m = s.trim().replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
	if (!m) return undefined;
	const v = Number(m[1]);
	const u = m[2]?.toLowerCase();
	const n = u === "m" ? v * 1_000_000 : u === "k" || v < 10_000 ? v * 1000 : v;
	return n >= 1000 ? Math.round(n) : undefined;
}

export const CTX_PRESETS: [string, number][] = [["32K", 32_768], ["64K", 65_536], ["128K", 131_072], ["200K", 200_000], ["1M", 1_048_576]];
export const OUT_PRESETS: [string, number][] = [["4K", 4096], ["8K", 8192], ["16K", 16_384], ["32K", 32_768], ["64K", 65_536]];

export function deleteImpact(r?: ProviderReferences): string {
	if (!r) return "";
	const lines: string[] = [];
	if (r.defaultModel) lines.push("• 默认模型会被清空，需要重新选一个");
	if (r.visionModel) lines.push("• 识图模型会改回自动选择");
	if (r.subagents) lines.push("• 帮手的固定模型会改回“跟随主会话模型”");
	if (r.subagentAgents.length) lines.push(`• ${r.subagentAgents.length} 个助理的帮手候选池里会去掉这个服务的模型`);
	if (r.agents.length) {
		const names = r.agents.slice(0, 3).join("、");
		lines.push(`• ${r.agents.length} 个助理（${names}${r.agents.length > 3 ? " 等" : ""}）的模型会回落到默认模型`);
	}
	return lines.length ? `\n\n会影响：\n${lines.join("\n")}` : "";
}

/** 构造 PUT /api/models/custom/:id 的完整可写载荷（去掉派生只读字段）。 */
export function buildCustomPutBody(
	meta: CustomProviderMeta,
	patch: Partial<{ name: string; api: string; baseUrl: string; apiKey: string; noKey: boolean; models: CustomModel[]; headers: { name: string; value?: string }[]; classifiers: { protocol: string; modelId: string }[]; protocolUrls: Record<string, string>; capabilityScope: RelayCapabilityScope | null }> = {},
) {
	const models = (patch.models ?? meta.models).map(({ apiEffective: _a, baseUrlEffective: _b, effectiveCapability: _c, ...m }) => m);
	return {
		name: meta.name,
		api: meta.api,
		baseUrl: meta.baseUrl,
		noKey: meta.noKey,
		headers: meta.headerNames.map((name) => ({ name })),
		classifiers: meta.classifiers?.map((c) => ({ protocol: c.protocol, modelId: c.modelId })) ?? [],
		...(meta.protocolUrls ? { protocolUrls: meta.protocolUrls } : {}),
		...(meta.capabilityScope !== undefined ? { capabilityScope: meta.capabilityScope } : {}),
		...patch,
		models,
	};
}

/** 应用单条模型增量补丁到旧模型对象（供 404/405 降级到 PUT 时复用）。 */
function applyModelPatch(m: CustomModel, p: CustomModelPatchItem): CustomModel {
	const next: CustomModel = { ...m };
	if (p.api !== undefined) next.api = p.api || undefined;
	if (p.capabilities !== undefined) next.capabilities = p.capabilities === null ? undefined : p.capabilities;
	if (p.vision !== undefined) {
		next.visionOverride = p.vision;
		if (p.vision === true) next.input = ["text", "image"];
		else if (p.vision === false) next.input = ["text"];
		else delete next.input;
	}
	if (p.reasoning !== undefined) {
		if (p.reasoning === null) {
			delete next.reasoning;
			delete next.reasoningAuto;
			delete next.thinkingLevelMap;
			delete next.thinkingLevelSource;
		} else if (p.reasoning === false) {
			next.reasoning = false;
			next.reasoningAuto = false;
			delete next.thinkingLevelMap;
			delete next.thinkingLevelSource;
		} else {
			next.reasoning = true;
			next.reasoningAuto = false;
		}
	}
	if (p.thinkingLevels !== undefined) {
		if (p.thinkingLevels === null) {
			delete next.thinkingLevelMap;
			delete next.thinkingLevelSource;
		} else {
			const map: Record<string, string | null> = {};
			for (const lv of p.thinkingLevels) map[lv] = lv === "off" ? null : (DEFAULT_LEVEL_VALUES[lv] ?? lv);
			next.thinkingLevelMap = map;
			next.thinkingLevelSource = "user";
		}
	}
	if (p.thinkingLevelMap !== undefined) {
		if (p.thinkingLevelMap === null) {
			delete next.thinkingLevelMap;
			delete next.thinkingLevelSource;
		} else {
			next.thinkingLevelMap = p.thinkingLevelMap;
			next.thinkingLevelSource = "user";
		}
	}
	if (p.contextWindow !== undefined) next.contextWindow = p.contextWindow === null ? undefined : p.contextWindow;
	if (p.maxTokens !== undefined) next.maxTokens = p.maxTokens === null ? undefined : p.maxTokens;
	if (p.contextWindow === null && p.maxTokens === null) delete next.limitsSource;
	else if (p.contextWindow !== undefined || p.maxTokens !== undefined) next.limitsSource = "user";
	return next;
}

/**
 * 原子批量更新/移除模型：优先走冻结接口 `PATCH /api/models/custom/:id/models`；
 * 若当前隔离服务尚未实现 PATCH（404/405），平滑降级为 `PUT /api/models/custom/:id`。
 */
export async function patchCustomModels(meta: CustomProviderMeta, req: CustomModelsPatchRequest): Promise<CustomProviderMeta> {
	try {
		const res = await api<CustomProviderMeta | { provider: CustomProviderMeta }>(`/api/models/custom/${encodeURIComponent(meta.id)}/models`, { method: "PATCH", json: req });
		return "provider" in res ? res.provider : res;
	} catch (e) {
		if (!(e instanceof ApiError && (e.status === 404 || e.status === 405))) throw e;
		const removeSet = new Set(req.remove ?? []);
		const updateMap = new Map((req.updates ?? []).map((u) => [u.id, u]));
		const nextModels = meta.models.filter((m) => !removeSet.has(m.id)).map((m) => {
			const patch = updateMap.get(m.id);
			return patch ? applyModelPatch(m, patch) : m;
		});
		return await api<CustomProviderMeta>(`/api/models/custom/${encodeURIComponent(meta.id)}`, {
			method: "PUT",
			json: buildCustomPutBody(meta, { models: nextModels }),
		});
	}
}

/** 判断思考档位映射中某档是否启用：off 省略参数（null）或字符串均为启用，仅 undefined 为禁用。 */
export function isThinkingLevelEnabled(map: Record<string, string | null> | undefined, lv: string): boolean {
	if (!map) return false;
	if (lv === "off") return map.off === null || typeof map.off === "string";
	return typeof map[lv] === "string";
}

/** 计算某个自定义模型当前的识图能力（优先手动设置，其次有效能力，再次 input）。 */
export function modelHasVision(m: CustomModel): boolean {
	if (m.visionOverride === true) return true;
	if (m.visionOverride === false) return false;
	if (m.effectiveCapability?.vision !== undefined) return m.effectiveCapability.vision;
	return !!m.input?.includes("image");
}

/** 计算某个自定义模型当前的思考开关与已启用的档位列表。 */
export function modelThinkingInfo(m: CustomModel): { enabled: boolean; levels: string[]; sourceLabel: string } {
	const enabled = m.reasoning !== undefined ? m.reasoning : !!m.effectiveCapability?.reasoning;
	const map = m.thinkingLevelMap ?? m.effectiveCapability?.levels;
	const levels = PI_THINKING_LEVEL_ORDER.filter((lv) => isThinkingLevelEnabled(map, lv));
	const sourceLabel = m.thinkingLevelSource === "user" || m.visionOverride != null || m.limitsSource === "user"
		? "手动"
		: m.listEvidence
			? "/models"
			: m.limitsSource && SOURCE[m.limitsSource]
				? SOURCE[m.limitsSource]
				: "预设";
	return { enabled, levels, sourceLabel };
}

export function thinkingSummaryText(m: CustomModel): string {
	const { enabled, levels } = modelThinkingInfo(m);
	if (!enabled) return "思考 · 未开启";
	if (!levels.length) return "思考 · 已开启";
	const short = levels.map((lv) => (lv === "off" ? "关" : (THINKING_LABEL[lv] ?? lv))).join("/");
	return `思考 · ${short}`;
}

export function LimitField({ label, value, presets, onChange, testid }: { label: string; value?: number; presets: [string, number][]; onChange: (v: number) => void; testid: string }) {
	const [text, setText] = useState(value ? fmtTokens(value) : "");
	const [bad, setBad] = useState(false);
	useEffect(() => setText(value ? fmtTokens(value) : ""), [value]);
	const commit = () => {
		const v = parseTokens(text);
		setBad(!v);
		if (v) onChange(v);
	};
	const enter = useImeEnter(commit);
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="text-[11px] text-mut">{label}</div>
			<div className="flex flex-wrap gap-1">
				{presets.map(([t, v]) => (
					<button key={t} type="button" onClick={() => onChange(v)} className={cx("rounded-full border px-2 py-0.5 text-[11px]", value === v ? "border-accent bg-accent-soft font-medium text-fg" : "border-line text-mut hover:text-fg")}>
						{t}
					</button>
				))}
			</div>
			<input
				className={cx("pa-input !h-7 !w-full !px-2 !text-xs", bad && "!border-red-500")}
				aria-label={label}
				data-testid={testid}
				placeholder="例如 128k、1m"
				value={text}
				onChange={(e) => (setText(e.target.value), setBad(false))}
				onBlur={commit}
				{...enter}
			/>
			{bad && <div className="text-[11px] text-red-600">填数字加单位（如 128k、1m），至少 1000</div>}
		</div>
	);
}
