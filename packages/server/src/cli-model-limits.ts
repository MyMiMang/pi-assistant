/** CLI 窗口只来自官方目录、运行时报告、离线目录或显式设置。绝不以注册表的有效值反推官方值。 */
import { NATIVE_ACP_AGENTS } from "@pi-assistant/shared";
import { getSetting, now, setSetting } from "./db.ts";
import { bus } from "./bus.ts";
import type { PiModels } from "./pi-adapter/index.ts";
import type { CliModelSpec, CliProviderSpec } from "./pi-adapter/cli-models/provider.ts";

export const CLI_PROVIDER_IDS: readonly string[] = ["claude-code", "codex", "antigravity", "opencode-cli", ...NATIVE_ACP_AGENTS.map(a => a.provider)];
export const READONLY_LIMITS = "该工具不支持外部修改上下文窗口设置，仅支持自动获取与运行时校准";
export function cliLimitCapability(provider: string) {
	switch (provider) {
		case "codex": return { editable: true, mode: "window_and_compact", minWindow: 32_000, maxWindow: 2_000_000, minCompact: 16_000 } as const;
		case "claude-code": return { editable: true, mode: "auto_compact_window", minWindow: 100_000, maxWindow: 1_000_000, minCompact: 100_000 } as const;
		case "opencode-cli": return { editable: true, mode: "model_limit", minWindow: 8_000, maxWindow: 4_000_000 } as const;
		default: return { editable: false, mode: "readonly" } as const;
	}
}

const LEARNED = "cliModelLimitsLearned", OVERRIDES = "cliModelLimitsOverrides";
type Budget = { contextWindow: number; maxTokens: number };
export type CliLimitOverride = Partial<Budget> & { autoCompactLimit?: number };
type Learned = { contextWindow: number; maxTokens?: number };
type Table<T> = Record<string, Record<string, T & { updatedAt: number }>>;
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const valid = (v: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): v is number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const windowSize = (v: unknown): v is number => valid(v, 4096, 10_000_000);

function table<T>(key: string): Table<T> {
	const data = getSetting<Table<T>>(key, {});
	return record(data) ? data : {};
}
function read<T>(key: string, provider: string) {
	const rows = table<T>(key)[provider];
	return record(rows) ? rows : {};
}
function write<T>(key: string, provider: string, id: string, value?: T) {
	const data = table<T>(key);
	// 模型 ID 来自外部程序，不能用普通对象的 __proto__ setter 赋值。
	const rows = { ...data[provider], ...(value && { [id]: { ...value, updatedAt: now() } }) };
	if (!value) delete rows[id];
	if (Object.keys(rows).length) data[provider] = rows;
	else delete data[provider];
	setSetting(key, data);
}

/** 只允许经原生协议落地的组合。PUT 是替换，null 和缺省都表示不指定该项。 */
function validate(provider: string, input: Record<string, unknown>, automatic: number): CliLimitOverride {
	const cap = cliLimitCapability(provider);
	if (!cap.editable) throw new Error(READONLY_LIMITS);
	const { contextWindow, autoCompactLimit, maxTokens } = input;
	const result: CliLimitOverride = {};
	if (contextWindow != null) {
		if (cap.mode === "auto_compact_window") throw new Error("Claude Code 仅支持调整自动压缩阈值，1M 窗口请直接选择带 [1m] 的模型");
		if (!valid(contextWindow, cap.minWindow, cap.maxWindow)) throw new Error("上下文窗口须为 " + cap.minWindow + " 到 " + cap.maxWindow + " 之间的整数");
		result.contextWindow = contextWindow;
	}
	const size = result.contextWindow ?? automatic;
	if (autoCompactLimit != null) {
		if (cap.mode === "model_limit") throw new Error("OpenCode 不支持修改自动压缩阈值");
		if (!valid(autoCompactLimit, cap.minCompact, size)) throw new Error("自动压缩阈值须为不小于 " + cap.minCompact + " 且不超过当前上下文窗口的整数");
		result.autoCompactLimit = autoCompactLimit;
	}
	if (maxTokens != null) {
		if (cap.mode !== "model_limit") throw new Error("该工具不支持修改最大输出");
		if (!valid(maxTokens, 1, size)) throw new Error("最大输出须为不超过上下文窗口的正整数");
		result.maxTokens = maxTokens;
	}
	if (!Object.keys(result).length) throw new Error("请填写要调整的值，恢复自动请删除设置");
	return result;
}

export const codexCompactLimit = (ov: CliLimitOverride) => ov.autoCompactLimit ?? (ov.contextWindow ? Math.floor(ov.contextWindow * 0.9) : undefined);

type AutomaticSource = "official" | "learned" | "known" | "default";
export interface CliLimitMeta extends Budget {
	id: string;
	name: string;
	contextWindowSource: AutomaticSource | "user";
	autoContextWindow: number;
	autoContextWindowSource: AutomaticSource;
	autoCompactLimit: number | null;
	officialAutoCompactLimit: number | null;
	hasUserOverride: boolean;
	editable: boolean;
	mode: ReturnType<typeof cliLimitCapability>["mode"];
}
type Registration = {
	spec: CliProviderSpec;
	known: Map<string, Budget>;
	install: (rows: ReadonlyMap<string, CliLimitMeta>) => void;
	rows: Map<string, CliLimitMeta>;
	overrides: Record<string, CliLimitOverride>;
};
const registries = new WeakMap<PiModels, Map<string, Registration>>();
const registration = (models: PiModels, provider: string) => registries.get(models)?.get(provider);
export const getCliModelLimitMeta = (models: PiModels, provider: string, id: string) => registration(models, provider)?.rows.get(id);
export const listCliModelLimits = (models: PiModels, provider: string) => [...(registration(models, provider)?.rows.values() ?? [])];
export const cliLimitOverrides = (models: PiModels, provider: string): Readonly<Record<string, CliLimitOverride>> =>
	registration(models, provider)?.overrides ?? Object.create(null);
export function forgetCliProviderLimits(models: PiModels, provider: string) {
	registries.get(models)?.delete(provider);
}

function automaticLimits(m: CliModelSpec, known?: Budget, learned?: Learned) {
	const official = m.contextWindowSource === "official" && valid(m.contextWindow);
	const observed = windowSize(learned?.contextWindow) ? learned : undefined;
	const source: AutomaticSource = official ? "official" : observed ? "learned" : known ? "known" : "default";
	const size = official ? m.contextWindow : observed?.contextWindow ?? known?.contextWindow ?? m.contextWindow;
	const output = m.maxTokensSource === "official" ? m.maxTokens : valid(observed?.maxTokens) ? observed.maxTokens
		: official ? m.maxTokens : known?.maxTokens ?? m.maxTokens;
	return { size, output, source };
}

/** 缓存原始目录和一次性匹配结果；校准时只重算本渠道，不重新拉目录、启动工具或设置认证。 */
function apply(entry: Registration, initial = false) {
	const provider = entry.spec.id;
	const { editable, mode } = cliLimitCapability(provider);
	const learned = read<Learned>(LEARNED, provider);
	const saved = editable ? read<CliLimitOverride>(OVERRIDES, provider) : {};
	const overrides: Record<string, CliLimitOverride> = Object.create(null);
	const rows = new Map<string, CliLimitMeta>();
	let changed = initial;
	for (const m of entry.spec.models) {
		const { size, source, output } = automaticLimits(m, entry.known.get(m.id), learned[m.id]);
		const raw = saved[m.id];
		if (editable && Object.hasOwn(saved, m.id) && record(raw)) {
			// 目录可能已缩窗：不能把旧的越界阈值传进新会话。
			try { overrides[m.id] = validate(provider, raw, size); } catch { /* 忽略损坏或过期的设置 */ }
		}
		const ov = overrides[m.id];
		const contextWindow = ov?.contextWindow ?? size;
		const maxTokens = ov?.maxTokens ?? Math.min(output, contextWindow);
		const officialAutoCompactLimit = m.officialAutoCompactLimit ?? null;
		const autoCompactLimit = provider === "codex" && ov ? codexCompactLimit(ov) : ov?.autoCompactLimit;
		const previous = entry.rows.get(m.id);
		if (previous?.contextWindow !== contextWindow || previous.maxTokens !== maxTokens) changed = true;
		rows.set(m.id, {
			id: m.id, name: m.name, contextWindow, maxTokens, contextWindowSource: ov?.contextWindow ? "user" : source,
			autoContextWindow: size, autoContextWindowSource: source, autoCompactLimit: autoCompactLimit ?? officialAutoCompactLimit,
			officialAutoCompactLimit, hasUserOverride: !!ov, editable, mode,
		});
	}
	if (changed) entry.install(rows);
	entry.rows = rows;
	entry.overrides = overrides;
	return changed;
}

export function registerCliLimits(models: PiModels, spec: CliProviderSpec, known: Map<string, Budget>, install: Registration["install"]) {
	const entry: Registration = { spec, known, install, rows: new Map(), overrides: Object.create(null) };
	apply(entry, true);
	let providers = registries.get(models);
	if (!providers) registries.set(models, providers = new Map());
	providers.set(spec.id, entry);
}

export function reapplyCliProviderLimits(models: PiModels, provider: string) {
	const entry = registration(models, provider);
	return entry ? apply(entry) : false;
}

export function observeCliModelLimit(models: PiModels, provider: string, modelId: string, observed: Partial<Budget>) {
	const { contextWindow } = observed;
	if (!windowSize(contextWindow) || !CLI_PROVIDER_IDS.includes(provider) || !modelId) return;
	// 回显的是用户指定的窗口时，不能把它学成“恢复自动”的依据。Claude 的阈值不改变窗口。
	if (provider === "codex" || provider === "opencode-cli") {
		// 重新探测、注销和重建注册表期间，旧进程仍可能上报用量。
		if (cliLimitOverrides(models, provider)[modelId]?.contextWindow || windowSize(read<CliLimitOverride>(OVERRIDES, provider)[modelId]?.contextWindow)) return;
	}
	const old = read<Learned>(LEARNED, provider)[modelId];
	const maxTokens = valid(observed.maxTokens, 1, contextWindow) ? observed.maxTokens
		: valid(old?.maxTokens, 1, contextWindow) ? old.maxTokens : undefined;
	if (old?.contextWindow === contextWindow && old.maxTokens === maxTokens) return;
	write(LEARNED, provider, modelId, { contextWindow, maxTokens });
	if (reapplyCliProviderLimits(models, provider)) bus.emit({ type: "models.changed", provider });
}

export function saveCliModelLimit(models: PiModels, provider: string, body: unknown, remove = false) {
	if (!cliLimitCapability(provider).editable) throw new Error(READONLY_LIMITS);
	if (!record(body) || typeof body.modelId !== "string" || !body.modelId.trim()) throw new Error("请指定模型 ID");
	if (Object.keys(body).some(k => !["modelId", "contextWindow", "autoCompactLimit", "maxTokens"].includes(k))) throw new Error("包含不支持的设置");
	const id = body.modelId;
	const meta = getCliModelLimitMeta(models, provider, id);
	if (!meta) return false;
	if (provider === "opencode-cli" && !/^[^/]+\/.+$/.test(id)) throw new Error("OpenCode 模型 ID 必须包含服务商和模型名");
	write(OVERRIDES, provider, id, remove ? undefined : validate(provider, body, meta.autoContextWindow));
	reapplyCliProviderLimits(models, provider);
	bus.emit({ type: "models.changed", provider });
	bus.emit({ type: "settings.changed" });
	return true;
}
