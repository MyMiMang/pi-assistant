import { isPiThinkingLevel, PI_THINKING_LEVEL_ORDER } from "@pi-assistant/shared";
import { MODEL_CAPABILITIES, type CustomModel, type CustomProviderMeta } from "./custom-providers.ts";
import { effectiveApi, effectiveBaseUrl } from "./relay-protocols.ts";
import { validDirectoryLevels } from "./relay-directory-effort.ts";
import { getModels, getProviders } from "@earendil-works/pi-ai/compat";
import { modelDb } from "../model-db.ts";
import { knownVision } from "./model-limits.ts";

const builtinCapabilities = getProviders().flatMap((provider) => getModels(provider)).map((m) => ({ id: m.id, provider: m.provider, vision: m.input.includes("image") }));

export interface CapabilityFacts {
 vision?: boolean;
 reasoning?: boolean;
 /** A string is a documented protocol value. For off, null means omit; absent means unknown. */
 levels?: Record<string, string | null>;
}
export interface CapabilityScope {
 api: string;
 baseUrl: string;
 source: string;
 appliesTo: "all-chat" | string[];
 defaults: CapabilityFacts;
 exceptions?: Record<string, CapabilityFacts>;
}
export interface ModelListEvidence extends CapabilityFacts {
 provider?: string;
 model: string;
 api: string;
 baseUrl: string;
}

/** Expand SDK defaults into explicit capability levels; null in the SDK disables a level. */
export function sdkThinkingToLevels(sdkMap: Record<string, string | null>): Record<string, string | null> {
 const levels: Record<string, string | null> = {};
 for (const level of PI_THINKING_LEVEL_ORDER) {
  const value = sdkMap[level];
  if (typeof value === "string" && value.trim()) levels[level] = value;
  else if (value === undefined && level !== "xhigh" && level !== "max") levels[level] = level === "off" ? null : level;
 }
 return levels;
}

/** SDK uses absent off for omission, but null for an unsupported level. */
export function piThinkingMap(levels: Record<string, string | null>) {
 return Object.fromEntries(PI_THINKING_LEVEL_ORDER.filter((level) => level !== "off" || levels.off !== null).map((level) => [level, levels[level]?.trim() || null]));
}

export function patchModels(meta: CustomProviderMeta, body: unknown): CustomModel[] {
 if (!record(body) || Object.keys(body).some((k) => !["updates", "add", "remove"].includes(k))) throw new Error("模型修改格式无效");
 const { updates = [], add = [], remove = [] } = body;
 if (!Array.isArray(updates) || !Array.isArray(add) || !Array.isArray(remove)) throw new Error("模型修改必须为数组");
 const touched = new Set<string>();
 const claim = (id: unknown) => {
  if (typeof id !== "string" || !id.trim() || id !== id.trim() || touched.has(id)) throw new Error("模型 ID 无效或操作重复");
  touched.add(id); return id;
 };
 const result = new Map(meta.models.map((m) => [m.id, m]));
 for (const id of remove) { const key = claim(id); if (!result.delete(key)) throw new Error("模型不存在"); }
 for (const [rows, adding] of [[updates, false], [add, true]] as const) for (const row of rows) {
  if (!record(row)) throw new Error("模型修改格式无效");
  const id = claim(row.id);
  if (adding === result.has(id)) throw new Error(adding ? "模型已存在" : "模型不存在");
  const m: CustomModel = { ...(result.get(id) ?? { id }) };
  for (const [key, value] of Object.entries(row)) {
   if (key === "id") continue;
   if (key === "vision") {
    if (value !== null && typeof value !== "boolean") throw new Error("识图设置无效");
    m.visionOverride = value; delete m.input; m.inputAuto = true;
    if (value !== null) { m.input = value ? ["text", "image"] : ["text"]; m.inputAuto = false; }
   } else if (key === "reasoning") {
    if (value !== null && typeof value !== "boolean") throw new Error("思考设置无效");
    m.reasoning = value ?? undefined; m.reasoningAuto = value === null;
   } else if (key === "thinkingLevels") {
    if (value === null) { delete m.thinkingLevelMap; delete m.thinkingLevelSource; }
    else {
     if (!Array.isArray(value) || !value.length || !value.every(isPiThinkingLevel)) throw new Error("思考档位无效");
     m.thinkingLevelMap = Object.fromEntries(value.map((level) => [level, level === "off" ? null : level])); m.thinkingLevelSource = "user";
    }
   } else if (key === "thinkingLevelMap") { /* Applied after thinkingLevels regardless of JSON key order. */
   } else if (key === "contextWindow" || key === "maxTokens") {
    if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) throw new Error("模型长度必须为正整数");
    m[key] = value ?? undefined; m.limitsSource = value === null ? undefined : "user";
   } else if (key === "api") {
    if (value !== null && typeof value !== "string") throw new Error("模型接口格式无效");
    m.api = value ?? undefined;
   } else if (key === "capabilities") {
    if (value !== null && (!Array.isArray(value) || !value.every((v) => MODEL_CAPABILITIES.includes(v)))) throw new Error("模型能力无效");
    m.capabilities = value === null ? undefined : value as CustomModel["capabilities"];
   } else throw new Error(`不支持修改模型字段：${key}`);
  }
  if (Object.hasOwn(row, "thinkingLevelMap")) {
   if (row.thinkingLevelMap === null) { delete m.thinkingLevelMap; delete m.thinkingLevelSource; }
   else {
    if (!validFacts({ levels: row.thinkingLevelMap })) throw new Error("思考档位映射无效");
    m.thinkingLevelMap = { ...(Object.hasOwn(row, "thinkingLevels") ? m.thinkingLevelMap : {}), ...row.thinkingLevelMap as Record<string, string | null> }; m.thinkingLevelSource = "user";
   }
  }
  if (m.reasoning === false && !m.reasoningAuto) { delete m.thinkingLevelMap; delete m.thinkingLevelSource; }
  result.set(id, m);
 }
 return [...result.values()];
}

export const scopedProtocol = (api: string) => api === "openai-completions" || api === "openai-responses";
export const cleanEndpoint = (url: string) => url.trim().replace(/\/+$/, "");
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const validFacts = (v: unknown, allowLevels = true): v is CapabilityFacts => record(v) && Object.entries(v).every(([k, x]) => {
 if (k === "vision" || k === "reasoning") return typeof x === "boolean";
 return allowLevels && k === "levels" && record(x) && Object.entries(x).every(([level, value]) => isPiThinkingLevel(level) && (value === null || (typeof value === "string" && !!value.trim())));
});

export function validScope(v: unknown): v is CapabilityScope {
 if (!record(v) || typeof v.api !== "string" || !scopedProtocol(v.api) || typeof v.baseUrl !== "string" || !/^https?:\/\//.test(v.baseUrl) || typeof v.source !== "string" || !v.source.trim()) return false;
 if (v.appliesTo !== "all-chat" && (!Array.isArray(v.appliesTo) || !v.appliesTo.length || !v.appliesTo.every((id) => typeof id === "string" && id.trim() && id === id.trim()))) return false;
 return validFacts(v.defaults) && (v.exceptions === undefined || (record(v.exceptions) && Object.entries(v.exceptions).every(([id, facts]) => !!id.trim() && validFacts(facts))));
}

export function matchingEvidence(meta: Pick<CustomProviderMeta, "id" | "api" | "baseUrl" | "protocolUrls">, m: CustomModel, allowUnbound = false) {
 const e = m.listEvidence;
 if (!e || (e.provider !== meta.id && !(allowUnbound && e.provider === undefined)) || e.model !== m.id || !scopedProtocol(e.api) || e.api !== effectiveApi(meta, m) || e.baseUrl !== cleanEndpoint(effectiveBaseUrl(meta, m))) return undefined;
 if (!validFacts({ ...(e.vision !== undefined ? { vision: e.vision } : {}), ...(e.reasoning !== undefined ? { reasoning: e.reasoning } : {}) }, false)) return undefined;
 const { levels, ...evidence } = e;
 return { ...evidence, ...(e.reasoning === true && validDirectoryLevels(e.api, e.baseUrl, levels) ? { levels } : {}) };
}

/** Single effective projection for UI, metadata registry and Pi registration; never written back as manual settings. */
export function effectiveRelayModel(meta: CustomProviderMeta, m: CustomModel) {
 const api = effectiveApi(meta, m);
 if (!scopedProtocol(api)) return { ...m, effectiveCapability: undefined };
 const scope = meta.capabilityScope;
 const covered = scope && scope.api === api && cleanEndpoint(scope.baseUrl) === cleanEndpoint(effectiveBaseUrl(meta, m)) && m.detectedType !== "classifier" && !meta.classifiers?.some((c) => c.modelId === m.id) && !meta.discoveredClassifiers?.some((c) => c.modelId === m.id)
  && (scope.appliesTo === "all-chat" ? !m.capabilities || m.capabilities.includes("chat") : scope.appliesTo.includes(m.id)) ? scope : undefined;
 const exact = covered && Object.hasOwn(covered.exceptions ?? {}, m.id) ? covered.exceptions?.[m.id] : undefined;
 const remote = matchingEvidence(meta, m);
 // Revalidate automatic facts against the catalog; legacy inputAuto is not evidence for an unknown alias.
 const visionPreset = knownVision(m.id, modelDb()) ?? knownVision(m.id, builtinCapabilities);
 const reasoningPreset = m.reasoningAuto ? m.reasoning : undefined;
 const defaults: CapabilityFacts = { vision: visionPreset, reasoning: reasoningPreset, levels: m.thinkingLevelSource !== "user" ? m.thinkingLevelMap : undefined };
 const candidates = [[exact, "渠道例外"], [remote, "/models"], [covered?.defaults, "渠道范围"], [defaults, "默认预设"]] as const;
 const vision = m.visionOverride !== undefined ? m.visionOverride ?? undefined : m.input && !m.inputAuto ? m.input.includes("image") : m.capabilities?.includes("vision") ? true : undefined;
 const manual: CapabilityFacts = { vision, reasoning: m.reasoningAuto ? undefined : m.reasoning, levels: m.thinkingLevelSource === "user" ? m.thinkingLevelMap : undefined };
 const evidence = <K extends keyof CapabilityFacts>(key: K) => ([[manual, "手动"], ...candidates] as const).find(([facts]) => facts?.[key] !== undefined);
 const v = evidence("vision");
 const r = evidence("reasoning");
 const l = evidence("levels");
 const image = v?.[0]?.vision;
 const reasoning = r?.[0]?.reasoning;
 const levels = reasoning === true ? l?.[0]?.levels : undefined;
 const off = levels?.off;
 return {
  ...m,
  input: image === undefined ? undefined : image ? ["text", "image"] as ("text" | "image")[] : ["text"] as ("text" | "image")[],
  reasoning,
  thinkingLevelMap: reasoning === true && levels ? piThinkingMap(levels) : undefined,
  effectiveCapability: { vision: image, visionSource: v?.[1], reasoning, reasoningSource: r?.[1], levels, levelsSource: levels ? l?.[1] : undefined, off: off === undefined ? "unknown" : off === null ? "omit" : "value", source: covered?.source },
 };
}
