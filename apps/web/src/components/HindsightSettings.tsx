import { Check, RefreshCw } from "lucide-react";
import { modelLabel } from "./ModelOptions";
import { ModelPickerButton, useConfiguredModels, useModelPicks, type ModelEntry } from "./ModelPicker";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { pickKey } from "../modelMenu";
import { useSettingsDirtyGuard } from "../settings-dirty";
import { useStore } from "../store";
import type { Provider } from "../types";
import { Badge, Button, cx, Help, Input, ErrorBox } from "./ui";
import { Downloads } from "./Downloads";

type Emb = { kind: "local"; model: string } | { kind: "openai"; baseUrl: string; model: string; dimensions?: number };
type Rr = { kind: "local"; model: string } | { kind: "siliconflow"; model: string; baseUrl?: string } | { kind: "alibaba"; model: string } | { kind: "off" };
interface S {
	mode: "local" | "remote";
	remoteUrl?: string;
	llm: { provider: string; id: string } | null;
	/** 备用记忆模型：主模型连续失败时网关按顺序换用（最多 3 个） */
	llmFallbacks: { provider: string; id: string }[];
	embedding: Emb;
	reranker: Rr;
	mirror: "auto" | "official" | "china";
	embeddingKey: string;
	rerankerKey: string;
	remoteKey: string;
}
type Health = {
	level: "ok" | "slow" | "failing";
	summary: string;
	ops: Partial<Record<"recall" | "reflect" | "boot" | "model" | "sidecar", { total: number; failed: number; slow: number; lastMs?: number; lastError?: string }>>;
	model?: { active: string; primary: string };
};
type Step = { name: string; ok: boolean; ms: number; detail: string; skipped?: boolean };
export type ModelSpeed = { avgModelMs: number; level: "fast" | "moderate" | "slow"; hint: string };
export function speedBadgeMeta(speed: Pick<ModelSpeed, "level">) {
	if (speed.level === "fast") {
		return { label: "很快", tone: "green" as const, boxClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" };
	}
	if (speed.level === "moderate") {
		return { label: "速度一般", tone: "amber" as const, boxClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300" };
	}
	return { label: "偏慢", tone: "red" as const, boxClass: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300" };
}
const OP_LABEL = { recall: "召回", reflect: "反思", boot: "读取整理好的记忆", model: "记忆模型", sidecar: "附属进程" } as const;
const SCOPE_LABEL: Record<string, string> = { reflect: "反思", extract: "整理事实", text: "其他" };
export interface MemoryModelSource {
	provider: string;
	id: string;
	name: string;
	providerName?: string;
	type?: string;
	capabilities?: string[];
	input?: string[];
	reasoning?: boolean;
	thinking?: string[];
}
interface Data {
	settings: S;
	status: { state: string; detail: string; pending: number; lastError: string | null; restarts: number; mirror?: string; port?: number; health?: Health; version?: string | null };
	inUse: boolean;
	models: MemoryModelSource[];
	autoModel: { provider: string; id: string } | null;
	effectiveModel: { provider: string; id: string } | null;
	localEmbeddings: { id: string; name: string }[];
	localRerankers: { id: string; name: string }[];
	usage: { requests: number; errors: number; input: number; output: number; scopes?: Record<string, { requests: number; errors: number; lastError?: string }> };
}
const PURE_IMAGE_ID_RE = /(?:^|[-_])(gpt-image|dall-?e|imagen|flux|stable-?diffusion|sdxl|sd3|midjourney|ideogram|recraft|kolors|seedream|seededit|wanx|wan\d+(?:\.\d+)?-(?:t2i|i2i)|qwen-image|hunyuan-image|cogview|nano-banana)(?:[-_.\d]|$)|^gemini-[^/]*-image(?:-preview|-generation)?$|^grok-[^-]*-image(?:-|$)|-image-generation$/i;

/** 过滤明确属于纯生图（无对话能力）的模型；带有 chat 能力或常规对话模型绝不误伤。 */
export function isPureImageModel(model: { id: string; type?: string; capabilities?: readonly string[] }): boolean {
	if (model.type === "image") return true;
	if (Array.isArray(model.capabilities) && model.capabilities.length > 0) {
		if (model.capabilities.includes("chat")) return false;
		if (model.capabilities.includes("image")) return true;
	}
	const shortId = model.id.trim().toLowerCase().split("/").pop() ?? "";
	return PURE_IMAGE_ID_RE.test(shortId);
}

/** 合并后端 /api/memory/hindsight 与 /api/models/providers 的渠道列表，补全显示名。 */
export function mergeMemoryProviders(rawModels: readonly MemoryModelSource[], configuredProviders: readonly Provider[]): Provider[] {
	const map = new Map<string, Provider>();
	for (const p of configuredProviders) map.set(p.id, p);
	for (const m of rawModels) {
		if (!map.has(m.provider)) {
			map.set(m.provider, { id: m.provider, name: m.providerName || m.provider, configured: true, modelCount: 0 });
		}
	}
	return [...map.values()];
}

/** 以 d.models 为基准合并已配置模型元数据、补全 providerName 并过滤纯生图模型（保留当前已选中项）。 */
export function buildMemoryPickerModels(
	rawModels: readonly MemoryModelSource[],
	configuredModels: readonly ModelEntry[],
	providers: readonly Provider[],
	selectedRefs: readonly ({ provider: string; id: string } | null | undefined)[] = [],
): ModelEntry[] {
	const cfgMap = new Map(configuredModels.map((m) => [pickKey(m), m]));
	const pNames = new Map(providers.map((p) => [p.id, p.name]));
	const selectedKeys = new Set(selectedRefs.filter((r): r is { provider: string; id: string } => !!r).map((r) => pickKey(r)));
	const out: ModelEntry[] = [];
	for (const m of rawModels) {
		const k = pickKey(m);
		const cfg = cfgMap.get(k);
		const merged = { ...(cfg ?? {}), ...m, name: m.name || cfg?.name || m.id, providerName: m.providerName ?? cfg?.providerName ?? pNames.get(m.provider) ?? m.provider };
		if (!selectedKeys.has(k) && isPureImageModel(merged)) continue;
		out.push(merged);
	}
	return out;
}

export function formatMemoryModelText(
	ref: { provider: string; id: string },
	models: readonly { provider: string; id: string; name?: string; providerName?: string }[],
	providers: readonly { id: string; name: string }[],
): string {
	const entry = models.find((m) => m.provider === ref.provider && m.id === ref.id);
	const providerName = entry?.providerName ?? providers.find((p) => p.id === ref.provider)?.name ?? ref.provider;
	return modelLabel({ provider: ref.provider, providerName, id: ref.id, name: entry?.name });
}
const EMB_PRESETS = [
	{ name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "BAAI/bge-m3" },
	{ name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "text-embedding-v4" },
	{ name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "text-embedding-3-small" },
];
const STATE: Record<string, { label: string; tone: "green" | "amber" | "red" | "zinc" }> = {
	ready: { label: "运行中", tone: "green" },
	installing: { label: "安装中", tone: "amber" },
	starting: { label: "启动中", tone: "amber" },
	down: { label: "无响应", tone: "red" },
	error: { label: "出错", tone: "red" },
	off: { label: "未启用", tone: "zinc" },
};

/** 设置 › 记忆 › 高级记忆（Hindsight）：运行方式、三个模型（记忆用 LLM / 向量 / 重排序）、下载源 */
export function HindsightSettings() {
	const version = useStore((s) => s.hindsightVersion);
	const configured = useConfiguredModels();
	const { picks, record } = useModelPicks();
	const [d, setD] = useState<Data | null>(null);
	const [s, setS] = useState<S | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [steps, setSteps] = useState<Step[] | null>(null);
	const [speed, setSpeed] = useState<ModelSpeed | null>(null);
	const [testing, setTesting] = useState(false);
	const testSeqRef = useRef(0);
	// 高级（运行方式 / 模型 / 下载源）默认收起；远程模式需要填地址时自动展开
	const [advOpen, setAdvOpen] = useState(false);
	const load = () =>
		api<Data>("/api/memory/hindsight").then((j) => {
			setD(j);
			setS((cur) => cur ?? j.settings);
		});
	useEffect(() => {
		void load();
	}, [version]);
	const dirty = Boolean(d && s && JSON.stringify(s) !== JSON.stringify(d.settings));
	useSettingsDirtyGuard("hindsight", "高级记忆设置", dirty);
	if (!d || !s) return null;
	const st = STATE[d.status.state] ?? STATE.off;
	// 运行中但最近慢 / 出错：角标换成黄色「变慢」/ 红色「有问题」，下面一句话说清楚，细节放在 ? 里
	const h = d.inUse && d.status.state === "ready" ? d.status.health : undefined;
	const badge = h?.level === "failing" ? { label: "有问题", tone: "red" as const } : h?.level === "slow" ? { label: "变慢", tone: "amber" as const } : st;
	const fallbacks = s.llmFallbacks ?? [];
	const pickerProviders = mergeMemoryProviders(d.models, configured.providers);
	const pickerModels = buildMemoryPickerModels(d.models, configured.models, pickerProviders, [s.llm, ...fallbacks]);
	const autoText = `自动（当前：${d.autoModel ? formatMemoryModelText(d.autoModel, pickerModels.length ? pickerModels : d.models, pickerProviders) : "无可用模型"}）`;
	const llmText = s.llm ? formatMemoryModelText(s.llm, pickerModels, pickerProviders) : autoText;
	// 备用模型和主模型走同一个渠道（同一中转站 / 同一个 Key）：额度用完或限流时会一起失败，换了等于没换
	const primaryProvider = (s.llm ?? d.autoModel)?.provider;
	const sameChannel = !!primaryProvider && fallbacks.some((f) => f.provider === primaryProvider);
	const embChanged = JSON.stringify(s.embedding) !== JSON.stringify(d.settings.embedding);
	const save = async () => {
		setMsg(null);
		try {
			const r = await api("/api/memory/hindsight", { method: "PUT", json: s });
			setMsg({ ok: true, text: r.rebuild ? "已保存，正在用新的向量模型在后台重建记忆…" : r.restarting ? "已保存，Hindsight 正在重启…" : "已保存" });
			setS(null);
			await load();
		} catch (e) {
			setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
		}
	};
	const clearModelTest = () => {
		testSeqRef.current++;
		setTesting(false);
		setSteps(null);
		setSpeed(null);
		setMsg(null);
	};
	const test = async () => {
		const seq = ++testSeqRef.current;
		setTesting(true);
		setSteps(null);
		setSpeed(null);
		setMsg(null);
		try {
			const r = await api<{ ok: boolean; message: string; steps?: Step[]; speed?: ModelSpeed | null }>("/api/memory/hindsight/test-model", { method: "POST", json: { llm: s.llm } });
			if (seq !== testSeqRef.current) return;
			setSteps(r.steps ?? null);
			setSpeed(r.speed ?? null);
			setMsg({ ok: r.ok, text: r.message });
		} catch (e) {
			if (seq !== testSeqRef.current) return;
			setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
		} finally {
			if (seq === testSeqRef.current) setTesting(false);
		}
	};
	const radio = (name: string, checked: boolean, onChange: () => void, label: React.ReactNode, testid?: string) => (
		<label className="flex cursor-pointer items-center gap-2 text-sm" data-testid={testid}>
			<input type="radio" name={name} checked={checked} onChange={onChange} />
			{label}
		</label>
	);
	return (
		<div className="pa-card space-y-4 !p-4" data-testid="hindsight-settings">
			<div className="flex items-center gap-2">
				<b className="text-sm">高级记忆（Hindsight）</b>
				<span data-testid="hs-badge" data-level={h?.level ?? (st.tone === "red" ? "failing" : "ok")}>
					<Badge tone={badge.tone}>{badge.label}</Badge>
				</span>
				{d.status.state !== "off" && (
					<button className="pa-icon-btn ghost ml-auto" title="重启 Hindsight" aria-label="重启 Hindsight" onClick={() => void api("/api/memory/hindsight/restart", { method: "POST" })}>
						<RefreshCw className="pa-ic" />
					</button>
				)}
			</div>
			<p className="text-xs text-mut">
				自动整理事实和时间线，支持“问问记忆”。
				<Help className="ml-1">在本机单独运行（自带 Python 环境、数据库和数据目录，不碰你电脑上已有的 Python / Hindsight）。首次启用会下载约 300–600 MB 运行环境和约 500 MB 模型，常驻内存约 1–1.5 GB。不可用时自动退回基础记忆，新记忆先排队，恢复后补写。</Help>
			</p>
			{s.mode === "local" && (
				<details className="space-y-1" data-testid="hs-downloads">
					<summary className="cursor-pointer text-xs font-medium text-mut">需要下载的内容（首次启用自动下载）</summary>
					<Downloads group="高级记忆" />
				</details>
			)}
			<div className="min-w-0 space-y-1" data-testid="hindsight-detail">
				{d.inUse && (d.status.state === "error" || d.status.state === "down") ? (
					<ErrorBox text={d.status.detail ?? "出错了"} />
				) : (
					<div className="text-xs text-mut [overflow-wrap:anywhere]">{d.inUse ? d.status.detail : "还没有助理在用高级记忆：在上面选“高级记忆”或在助理的「记忆」页单独选择后自动安装并启动。"}</div>
				)}
				{h && h.level !== "ok" && (
					<div className={cx("flex items-start gap-1 text-xs [overflow-wrap:anywhere]", h.level === "failing" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400")} data-testid="hs-health">
						<span>{h.summary}</span>
						<Help>
							{(Object.keys(OP_LABEL) as (keyof typeof OP_LABEL)[]).filter((k) => h.ops[k]).map((k) => {
								const o = h.ops[k]!;
								return (
									<span key={k} className="block">
										{OP_LABEL[k]}：{o.total} 次，失败 {o.failed}
										{o.slow ? `，慢 ${o.slow}` : ""}
										{o.lastMs !== undefined ? `，上次 ${(o.lastMs / 1000).toFixed(1)} 秒` : ""}
										{o.lastError ? `；最近错误：${o.lastError}` : ""}
									</span>
								);
							})}
							<span className="mt-1 block">召回失败或超时时这一轮自动用基础记忆；新记忆照常写，恢复后补写，不会丢。</span>
						</Help>
					</div>
				)}
				{d.status.pending > 0 && <div className="text-xs text-mut">待同步 {d.status.pending} 条</div>}
				{d.status.lastError && d.status.pending > 0 && <ErrorBox text={`最近错误：${d.status.lastError}`} />}
			</div>

			<details className="rounded-xl border border-line" open={advOpen || s.mode === "remote"} onToggle={(e) => setAdvOpen(e.currentTarget.open)} data-testid="hs-advanced">
				<summary className="cursor-pointer px-3 py-2 text-sm font-semibold">
					高级 <span className="ml-1 text-xs font-normal text-mut">运行方式、三个模型、下载源；默认值即可</span>
				</summary>
				<div className="space-y-4 px-3 pb-3">
				<section className="space-y-2">
					<div className="text-xs font-medium text-mut">运行方式</div>
					<div className="flex flex-wrap gap-4">
						{radio("hs-mode", s.mode === "local", () => setS({ ...s, mode: "local" }), "本机运行（推荐）")}
						{radio("hs-mode", s.mode === "remote", () => setS({ ...s, mode: "remote" }), "连接远程 Hindsight")}
					</div>
					{s.mode === "remote" && (
						<div className="grid gap-2 sm:grid-cols-2">
							<Input placeholder="https://hindsight.example.com" value={s.remoteUrl ?? ""} onChange={(e) => setS({ ...s, remoteUrl: e.target.value })} />
							<Input placeholder="API Key" type="password" value={s.remoteKey} onChange={(e) => setS({ ...s, remoteKey: e.target.value })} />
						</div>
					)}
				</section>

				<section className="space-y-2">
					<div className="flex items-center gap-1 text-xs font-medium text-mut">
						① 记忆用模型 <Help>整理、反思记忆时调用。建议选便宜快速的，与聊天模型分开。</Help>
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-2">
						<div className="min-w-0 flex-1">
							<ModelPickerButton
								testid="hs-llm-picker"
								ariaLabel="记忆用模型"
								models={pickerModels}
								providers={pickerProviders}
								value={s.llm}
								thinking={null}
								picks={picks}
								groupByProvider
								defaultCollapsedGroups
								placement="down"
								buttonClass="max-w-full text-fg"
								text={llmText}
								title="选择记忆用模型"
								loading={configured.loading && !pickerModels.length}
								onOpen={configured.reload}
								onPick={(m) => {
									record(m);
									setS({ ...s, llm: { provider: m.provider, id: m.id } });
									clearModelTest();
								}}
								header={(close) => (
									<button
										type="button"
										className="mb-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-fg hover:bg-hover"
										data-testid="hs-llm-auto"
										onClick={() => {
											setS({ ...s, llm: null });
											clearModelTest();
											close();
										}}
									>
										<span className="min-w-0 flex-1 truncate">{autoText}</span>
										{!s.llm && <Check size={14} className="shrink-0 text-accent" />}
									</button>
								)}
							/>
						</div>
						<Button variant="outline" disabled={testing} onClick={() => void test()}>
							{testing ? "测试中…" : "测试"}
						</Button>
					</div>
					{speed && (() => {
						const meta = speedBadgeMeta(speed);
						return (
							<div
								data-testid="hs-test-speed"
								data-level={speed.level}
								role="status"
								className={cx("flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-2 text-xs", meta.boxClass)}
							>
								<Badge tone={meta.tone}>{meta.label}</Badge>
								<span className="font-medium tabular-nums">平均单次 {(speed.avgModelMs / 1000).toFixed(1)} 秒</span>
								<span className="min-w-0 [overflow-wrap:anywhere]">{speed.hint}</span>
							</div>
						);
					})()}
					{steps && (
						<ul className="space-y-0.5 text-xs" data-testid="hs-test-steps">
							{steps.map((x) => (
								<li key={x.name} className={cx("[overflow-wrap:anywhere]", x.skipped ? "text-mut" : x.ok ? "text-green-600" : "text-red-500")} data-ok={x.ok} data-skipped={x.skipped ? true : undefined}>
									{x.skipped ? "–" : x.ok ? "✓" : "✗"} {x.name} {!x.skipped && <span className="text-mut">· {(x.ms / 1000).toFixed(1)} 秒</span>}
									{x.detail && <span className="text-mut"> · {x.detail}</span>}
								</li>
							))}
						</ul>
					)}
					<div className="space-y-1.5" data-testid="hs-fallbacks">
						<div className="flex items-center gap-1 text-xs text-mut">
							备用模型 <Help>主模型连续失败时自动按顺序换用，并通知你；主模型恢复后自动换回。建议选不同渠道的模型。</Help>
						</div>
						<div className="flex flex-col gap-2">
							{[...fallbacks, null].slice(0, 3).map((f, i) => (
								<div key={i} className="min-w-0 max-w-full">
									<ModelPickerButton
										testid={`hs-fallback-picker-${i + 1}`}
										ariaLabel={`备用模型 ${i + 1}`}
										models={pickerModels}
										providers={pickerProviders}
										value={f}
										thinking={null}
										picks={picks}
										groupByProvider
										defaultCollapsedGroups
										placement="down"
										buttonClass={cx("max-w-full", f ? "text-fg" : "text-mut")}
										text={f ? formatMemoryModelText(f, pickerModels, pickerProviders) : "添加备用模型…"}
										title={`选择备用模型 ${i + 1}`}
										loading={configured.loading && !pickerModels.length}
										onOpen={configured.reload}
										onPick={(m) => {
											record(m);
											const next = [...fallbacks];
											next[i] = { provider: m.provider, id: m.id };
											setS({ ...s, llmFallbacks: next });
										}}
										header={f ? (close) => (
											<button
												type="button"
												className="mb-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-fg hover:bg-hover"
												data-testid={`hs-fallback-clear-${i + 1}`}
												onClick={() => {
													const next = [...fallbacks];
													next.splice(i, 1);
													setS({ ...s, llmFallbacks: next });
													close();
												}}
											>
												<span className="min-w-0 flex-1 truncate">不用这个备用模型</span>
											</button>
										) : undefined}
									/>
								</div>
							))}
						</div>
						{sameChannel && (
							<p className="text-xs text-amber-600" data-testid="hs-fallback-same-channel">备用模型和主模型在同一个渠道（{primaryProvider}）：额度用完、限流或冷却时会一起失败，起不到备用作用。建议选另一个渠道的模型。</p>
						)}
					</div>
					<p className="text-xs text-mut" data-testid="hs-usage">
						已用 {d.usage.requests} 次，约 {d.usage.input + d.usage.output} tokens
						{d.usage.errors > 0 && <span className="text-red-500">，失败 {d.usage.errors} 次</span>}
						{h?.model && h.model.active !== h.model.primary && <span className="text-amber-600">，当前用备用模型 {h.model.active}</span>}
						<Help className="ml-1">
							经本机网关调用你在「模型」里配置的渠道，密钥不会交给 Hindsight。
							{d.usage.scopes &&
								Object.entries(d.usage.scopes).map(([k, v]) => (
									<span key={k} className="block">
										{SCOPE_LABEL[k] ?? k}：{v.requests} 次，失败 {v.errors}
										{v.lastError ? `；最近错误：${v.lastError}` : ""}
									</span>
								))}
							{d.status.version && <span className="block">Hindsight {d.status.version}（版本随安装包固定）</span>}
						</Help>
					</p>
				</section>

				<section className="space-y-2" data-testid="hs-embedding">
					<div className="flex items-center gap-1 text-xs font-medium text-mut">
						② 向量模型 <Help>决定“按意思找记忆”的效果。更换后会在后台用记忆原文重新生成全部向量，记忆不会丢。</Help>
					</div>
					{d.localEmbeddings.map((e) => radio("hs-emb", s.embedding.kind === "local" && s.embedding.model === e.id, () => setS({ ...s, embedding: { kind: "local", model: e.id } }), <>本地 · {e.name}</>))}
					{radio("hs-emb", s.embedding.kind === "openai", () => setS({ ...s, embedding: { kind: "openai", baseUrl: EMB_PRESETS[0].baseUrl, model: EMB_PRESETS[0].model } }), "在线（OpenAI 兼容接口）")}
					{s.embedding.kind === "openai" && (
						<div className="space-y-2 pl-6">
							<div className="flex flex-wrap gap-1">
								{EMB_PRESETS.map((p) => (
									<button key={p.name} className="pa-chip sm" onClick={() => setS({ ...s, embedding: { kind: "openai", baseUrl: p.baseUrl, model: p.model } })}>
										{p.name}
									</button>
								))}
							</div>
							<div className="grid gap-2 sm:grid-cols-2">
								<Input placeholder="接口地址" value={s.embedding.baseUrl} onChange={(e) => setS({ ...s, embedding: { ...(s.embedding as Emb & { kind: "openai" }), baseUrl: e.target.value } })} />
								<Input placeholder="模型名" value={s.embedding.model} onChange={(e) => setS({ ...s, embedding: { ...(s.embedding as Emb & { kind: "openai" }), model: e.target.value } })} />
								<Input placeholder="API Key" type="password" value={s.embeddingKey} onChange={(e) => setS({ ...s, embeddingKey: e.target.value })} />
								<Input placeholder="维度（可选）" inputMode="numeric" value={s.embedding.dimensions ?? ""} onChange={(e) => setS({ ...s, embedding: { ...(s.embedding as Emb & { kind: "openai" }), dimensions: Number(e.target.value) || undefined } })} />
							</div>
						</div>
					)}
					{embChanged && <p className="text-xs text-amber-600">保存后会用新模型重建向量，记忆不会丢。</p>}
				</section>

				<section className="space-y-2" data-testid="hs-reranker">
					<div className="flex items-center gap-1 text-xs font-medium text-mut">
						③ 重排序 <Help>对找到的记忆再精排；关闭则只做多路融合。本地多语言重排序已自动限制精排条数以平衡速度；追求最快召回可选云端重排序或关闭重排序。</Help>
					</div>
					<div className="flex flex-wrap gap-4">
						{radio("hs-rr", s.reranker.kind === "local", () => setS({ ...s, reranker: { kind: "local", model: d.localRerankers[0].id } }), "本地")}
						{radio("hs-rr", s.reranker.kind === "siliconflow", () => setS({ ...s, reranker: { kind: "siliconflow", model: "BAAI/bge-reranker-v2-m3" } }), "硅基流动")}
						{radio("hs-rr", s.reranker.kind === "alibaba", () => setS({ ...s, reranker: { kind: "alibaba", model: "qwen3-rerank" } }), "阿里云百炼")}
						{radio("hs-rr", s.reranker.kind === "off", () => setS({ ...s, reranker: { kind: "off" } }), "关闭", "hs-rr-off")}
					</div>
					{s.reranker.kind === "local" && (
						<select className="pa-input" aria-label="本地重排序模型" value={s.reranker.model} onChange={(e) => setS({ ...s, reranker: { kind: "local", model: e.target.value } })}>
							{d.localRerankers.map((r) => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</select>
					)}
					{(s.reranker.kind === "siliconflow" || s.reranker.kind === "alibaba") && (
						<div className="grid gap-2 sm:grid-cols-2">
							<Input placeholder="模型名" value={s.reranker.model} onChange={(e) => setS({ ...s, reranker: { ...(s.reranker as Rr & { model: string }), model: e.target.value } as Rr })} />
							<Input placeholder="API Key" type="password" value={s.rerankerKey} onChange={(e) => setS({ ...s, rerankerKey: e.target.value })} />
						</div>
					)}
				</section>

				{s.mode === "local" && (
					<section className="space-y-2">
						<div className="text-xs font-medium text-mut">下载源（Python 依赖、模型）</div>
						<div className="flex flex-wrap gap-4">
							{radio("hs-mirror", s.mirror === "auto", () => setS({ ...s, mirror: "auto" }), "自动（官方源连不上就用国内镜像）")}
							{radio("hs-mirror", s.mirror === "official", () => setS({ ...s, mirror: "official" }), "官方源")}
							{radio("hs-mirror", s.mirror === "china", () => setS({ ...s, mirror: "china" }), "国内镜像（清华 PyPI / hf-mirror）")}
						</div>
					</section>
				)}

				</div>
			</details>

			<div className="flex items-center gap-3">
				<Button disabled={!dirty} onClick={() => void save()}>
					保存
				</Button>
				{dirty && (
					<Button variant="ghost" onClick={() => setS(d.settings)}>
						还原
					</Button>
				)}
				{msg && <span className={cx("text-xs", msg.ok ? "text-green-600" : "text-red-500")} data-testid="hs-msg">{msg.text}</span>}
			</div>
		</div>
	);
}
