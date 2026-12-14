/**
 * 自定义 / 中转渠道右侧工作台（零套娃，仅 2 个清爽页签：模型与能力 / 连接与高级）。
 * - 单模型直接可点「识图」胶囊开关、「思考」胶囊浮层（直接勾选档位，不强制填协议值）、「上下文/输出」快选；
 * - 多选支持批量开启思考 / 批量关闭思考 / 批量开启识图 / 批量移除（单次原子 PATCH /api/models/custom/:id/models）；
 * - 「连接与高级」保留完整能力范围设置（收进已折叠的高级区）且切页签保留未保存草稿。
 */
import { PI_THINKING_LEVEL_ORDER } from "@pi-assistant/shared";
import { Activity, Brain, Check, CheckCircle2, Eye, Loader2, Plus, RotateCcw, Search, Settings2, SlidersHorizontal, Trash2, X, XCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { THINKING_LABEL } from "../thinking-slider";
import type { CustomModel, CustomModelPatchItem, CustomProviderMeta, RegistryProvider } from "../types";
import { AddModelsModal } from "./ChannelAddModels";
import { ConnectionAndAdvancedTab } from "./CustomChannelConnection";
import { API_SHORT, CTX_PRESETS, DEFAULT_LEVEL_VALUES, fmtTokens, isThinkingLevelEnabled, LimitField, modelHasVision, modelThinkingInfo, OUT_PRESETS, patchCustomModels, RELAY_APIS, thinkingSummaryText } from "./CustomProvider";
import type { ImageModelsData } from "./ImageModels";
import { ServiceIcon } from "./OfficialChannelDetail";
import { Button, cx, Input, Select } from "./ui";

type DetailTab = "models" | "connection";
type RowTest = { s: "running" } | { s: "ok"; ms: number } | { s: "fail"; msg: string };

export function CustomChannelDetail({
	provider,
	meta,
	apis,
	classifierProtocols,
	images,
	onReload,
	onDelete,
}: {
	provider: RegistryProvider;
	meta: CustomProviderMeta;
	apis: { id: string; label: string }[];
	classifierProtocols: string[];
	images: ImageModelsData | null;
	onReload: () => Promise<void> | void;
	onDelete: () => Promise<void>;
}) {
	const [tab, setTab] = useState<DetailTab>("models");
	const [q, setQ] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [openPanel, setOpenPanel] = useState<{ id: string; kind: "thinking" | "limits" } | null>(null);
	const addSeq = useRef(0);
	const [addSession, setAddSession] = useState<number | null>(null);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const [tests, setTests] = useState<Record<string, RowTest>>({});
	const [headTest, setHeadTest] = useState<RowTest | null>(null);

	useEffect(() => {
		setTab("models");
		setQ("");
		setSelected([]);
		setOpenPanel(null);
		setAddSession(null);
		setErr("");
		setTests({});
		setHeadTest(null);
	}, [meta.id]);

	const filtered = useMemo(() => {
		const kw = q.trim().toLowerCase();
		return meta.models.filter((m) => !kw || m.id.toLowerCase().includes(kw));
	}, [meta.models, q]);

	const runPatch = async (req: { updates?: CustomModelPatchItem[]; remove?: string[] }) => {
		setBusy(true);
		setErr("");
		try {
			await patchCustomModels(meta, req);
			if (req.remove?.length) setSelected((cur) => cur.filter((id) => !req.remove!.includes(id)));
			await onReload();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const toggleVision = (m: CustomModel) => {
		const next = !modelHasVision(m);
		void runPatch({ updates: [{ id: m.id, vision: next }] });
	};

	const batchThinking = (on: boolean) => {
		const updates: CustomModelPatchItem[] = selected.map((id) =>
			on ? { id, reasoning: true, thinkingLevels: ["off", "low", "medium", "high"] } : { id, reasoning: false },
		);
		void runPatch({ updates }).then(() => setSelected([]));
	};

	const batchVision = () => {
		const updates: CustomModelPatchItem[] = selected.map((id) => ({ id, vision: true }));
		void runPatch({ updates }).then(() => setSelected([]));
	};

	const batchRemove = () => {
		if (selected.length >= meta.models.length) {
			setErr("渠道至少需保留 1 个模型；如果要清空整个渠道，请点右上角删除。");
			return;
		}
		void runPatch({ remove: selected }).then(() => setSelected([]));
	};

	const testOne = async (modelId: string, isHeader = false) => {
		const setRes = (v: RowTest) => (isHeader ? setHeadTest(v) : setTests((t) => ({ ...t, [modelId]: v })));
		setRes({ s: "running" });
		const t0 = Date.now();
		try {
			const r = await api<{ ok: boolean; message: string; detail?: string }>("/api/models/test", { method: "POST", json: { provider: meta.id, model: modelId } });
			setRes(r.ok ? { s: "ok", ms: Math.max(1, Date.now() - t0) } : { s: "fail", msg: r.message });
		} catch (e) {
			setRes({ s: "fail", msg: e instanceof Error ? e.message : String(e) });
		}
	};

	const allFilteredChecked = filtered.length > 0 && filtered.every((m) => selected.includes(m.id));
	const auto = meta.api === "auto";

	return (
		<div className="space-y-4" data-testid="relay-detail">
			{/* 顶部头 */}
			<div className="flex flex-wrap items-center gap-3 border-b border-line pb-3">
				<ServiceIcon provider={provider} />
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<h3 className="truncate text-base font-semibold text-fg">{meta.name}</h3>
						<span className={cx("inline-flex items-center gap-1 text-xs", meta.configured || meta.noKey ? "text-emerald-600 dark:text-emerald-400" : "text-mut2")}>
							<span className={cx("size-2 rounded-full", meta.configured || meta.noKey ? "bg-emerald-500" : "bg-zinc-400")} />
							{meta.noKey ? "免 Key" : meta.configured ? "已配置" : "未填 Key"}
						</span>
					</div>
					<div className="truncate font-mono text-xs text-mut" title={meta.baseUrl}>
						{meta.baseUrl} · {API_SHORT[meta.api] ?? meta.api}
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-1.5">
					<Button
						size="sm"
						variant="outline"
						disabled={!meta.models.length || headTest?.s === "running"}
						onClick={() => meta.models[0] && void testOne(meta.models[0].id, true)}
						data-testid={`service-test-run-${meta.id}`}
					>
						{headTest?.s === "running" ? <Loader2 size={13} className="animate-spin" /> : <Activity size={13} />} 测试连接
					</Button>
					<Button size="sm" variant="ghost" className="text-red-600 hover:text-red-600" onClick={() => void onDelete()} data-testid="relay-delete" aria-label="删除渠道">
						<Trash2 size={14} /> 删除
					</Button>
				</div>
			</div>

			{headTest && headTest.s !== "running" && (
				<div className={cx("flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs", headTest.s === "ok" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-red-500/10 text-red-700 dark:text-red-300")} data-testid={`service-test-result-${meta.id}`} data-ok={String(headTest.s === "ok")}>
					{headTest.s === "ok" ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
					<span className="break-all">{headTest.s === "ok" ? `连接正常 · ${headTest.ms}ms` : headTest.msg}</span>
				</div>
			)}

			{/* 仅 2 个清爽页签 */}
			<div className="flex flex-wrap items-center gap-2 border-b border-line pb-2.5">
				<div className="flex gap-1.5" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={tab === "models"}
						onClick={() => setTab("models")}
						data-testid="channel-tab-models"
						className={cx("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition", tab === "models" ? "bg-accent text-accent-fg" : "text-mut hover:bg-hover hover:text-fg")}
					>
						<SlidersHorizontal size={13} /> 模型与能力（{meta.models.length}）
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "connection"}
						onClick={() => setTab("connection")}
						data-testid="channel-tab-connection"
						className={cx("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition", tab === "connection" ? "bg-accent text-accent-fg" : "text-mut hover:bg-hover hover:text-fg")}
					>
						<Settings2 size={13} /> 连接与高级
					</button>
				</div>
				<Button
					size="sm"
					variant="primary"
					className="ml-auto"
					onClick={() => {
						setTab("models");
						setAddSession(++addSeq.current);
					}}
					data-testid="relay-add-open"
				>
					<Plus size={13} /> 添加 / 获取模型
				</Button>
			</div>

			{err && <div className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-600 [overflow-wrap:anywhere] dark:text-red-400" role="alert">{err}</div>}

			<div className={cx("space-y-2.5", tab !== "models" && "hidden")} data-testid="relay-models">
				{/* 工具行 */}
				<div className="flex flex-wrap items-center gap-2">
					<div className="relative min-w-[160px] flex-1">
						<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
						<Input placeholder="搜索模型…" value={q} onChange={(e) => setQ(e.target.value)} className="!h-8 !pl-7 !text-xs" data-testid="relay-model-search" />
					</div>
				</div>

				{addSession !== null && (
					<AddModelsModal
						key={addSession}
						open
						meta={meta}
						onClose={() => setAddSession((cur) => (cur === addSession ? null : cur))}
						onAdded={onReload}
					/>
				)}

					{/* 多选批量操作条 */}
					{selected.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-accent/35 bg-accent-soft px-3 py-2 text-xs" data-testid="batch-action-bar">
							<span className="font-medium text-fg">已选 {selected.length} 项</span>
							<Button size="sm" variant="outline" disabled={busy} onClick={() => batchThinking(true)} data-testid="batch-thinking-on">批量开启思考</Button>
							<Button size="sm" variant="outline" disabled={busy} onClick={() => batchThinking(false)} data-testid="batch-thinking-off">批量关闭思考</Button>
							<Button size="sm" variant="outline" disabled={busy} onClick={batchVision} data-testid="batch-vision-on">批量开启识图</Button>
							<Button size="sm" variant="ghost" className="text-red-600" disabled={busy} onClick={batchRemove} data-testid="batch-remove">批量移除</Button>
							<button type="button" onClick={() => setSelected([])} className="ml-auto text-mut hover:text-fg">取消</button>
						</div>
					)}

					{/* 清爽模型列表 */}
					<div className="divide-y divide-line border-t border-line" data-testid={`service-models-${meta.id}`}>
						{filtered.length > 1 && (
							<div className="flex items-center gap-2 bg-side/45 px-2.5 py-1.5 text-[11px] text-mut">
								<input
									type="checkbox"
									checked={allFilteredChecked}
									aria-label="全选当前模型"
									onChange={(e) => {
										const ids = filtered.map((m) => m.id);
										setSelected((cur) => (e.target.checked ? Array.from(new Set([...cur, ...ids])) : cur.filter((x) => !ids.includes(x))));
									}}
								/>
								<span>模型 ID</span>
								<span className="ml-auto">直接点击胶囊即可切换能力</span>
							</div>
						)}
						{!filtered.length && <div className="p-4 text-center text-xs text-mut">{meta.models.length ? "没有匹配的模型" : "还没有模型，点右上角「添加 / 获取模型」"}</div>}
						{filtered.map((m) => {
							const vision = modelHasVision(m);
							const tInfo = modelThinkingInfo(m);
							const rowTest = tests[m.id];
							const showThinking = openPanel?.id === m.id && openPanel.kind === "thinking";
							const showLimits = openPanel?.id === m.id && openPanel.kind === "limits";
							return (
								<div key={m.id} className="px-2 py-2.5 hover:bg-hover/30" data-testid="service-model" data-model={m.id}>
									<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
										<input
											type="checkbox"
											checked={selected.includes(m.id)}
											aria-label={`选择 ${m.id}`}
											onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))}
										/>
										<div className="min-w-[140px] flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="truncate font-mono text-xs font-medium text-fg" title={m.id}>{m.id}</span>
												{auto && m.apiEffective && <span className="rounded bg-hover px-1.5 py-px text-[10px] text-mut">{API_SHORT[m.apiEffective] ?? m.apiEffective}</span>}
												<span className="text-[10.5px] text-mut2">{tInfo.sourceLabel}</span>
											</div>
										</div>

										{/* 直接可点的「识图」胶囊开关 */}
										<button
											type="button"
											disabled={busy}
											onClick={() => toggleVision(m)}
											data-testid={`model-vision-${m.id}`}
											aria-pressed={vision}
											className={cx(
												"inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition",
												vision ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300" : "border-line text-mut hover:border-line-strong hover:text-fg",
											)}
										>
											<Eye size={11} /> 识图
										</button>

										{/* 直接可点的「思考」胶囊 */}
										<button
											type="button"
											disabled={busy}
											onClick={() => setOpenPanel(showThinking ? null : { id: m.id, kind: "thinking" })}
											data-testid={`model-thinking-${m.id}`}
											aria-expanded={showThinking}
											className={cx(
												"inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition",
												tInfo.enabled ? "border-accent/40 bg-accent-soft text-fg" : "border-line text-mut hover:border-line-strong hover:text-fg",
											)}
										>
											<Brain size={11} /> {thinkingSummaryText(m)}
										</button>

										{/* 上下文 / 输出简写 */}
										<button
											type="button"
											disabled={busy}
											onClick={() => setOpenPanel(showLimits ? null : { id: m.id, kind: "limits" })}
											data-testid={`model-limits-${m.id}`}
											title="点击调整上下文长度与最大输出"
											className="rounded-full border border-line px-2 py-0.5 font-mono text-[11px] text-mut transition hover:border-line-strong hover:text-fg"
										>
											{fmtTokens(m.contextWindow)} / {fmtTokens(m.maxTokens)}
										</button>

										{/* 单行测试与移除 */}
										<div className="flex items-center gap-1">
											{rowTest?.s === "ok" && <span className="font-mono text-[11px] text-emerald-600 dark:text-emerald-400">{rowTest.ms}ms</span>}
											{rowTest?.s === "fail" && <span className="max-w-[90px] truncate text-[11px] text-red-500" title={rowTest.msg}>失败</span>}
											<button
												type="button"
												title="测试这个模型"
												aria-label={`测试 ${m.id}`}
												disabled={rowTest?.s === "running"}
												onClick={() => void testOne(m.id)}
												className="rounded-lg p-1 text-mut hover:bg-hover hover:text-fg"
												data-testid={`model-test-${m.id}`}
											>
												{rowTest?.s === "running" ? <Loader2 size={13} className="animate-spin" /> : <Activity size={13} />}
											</button>
											<button
												type="button"
												title="移除模型"
												aria-label={`移除 ${m.id}`}
												disabled={busy || meta.models.length <= 1}
												onClick={() => void runPatch({ remove: [m.id] })}
												className="rounded-lg p-1 text-mut hover:bg-hover hover:text-red-500 disabled:opacity-35"
												data-testid={`model-remove-${m.id}`}
											>
												<X size={13} />
											</button>
										</div>
									</div>

									{/* 轻量行内思考档位面板 */}
									{showThinking && (
										<ThinkingPopover
											model={m}
											busy={busy}
											onClose={() => setOpenPanel(null)}
											onSave={(patch) => void runPatch({ updates: [{ id: m.id, ...patch }] }).then(() => setOpenPanel(null))}
										/>
									)}

									{/* 轻量行内上下文 / 输出面板 */}
									{showLimits && (
										<LimitsPopover
											model={m}
											auto={auto}
											busy={busy}
											onClose={() => setOpenPanel(null)}
											onSave={(patch) => void runPatch({ updates: [{ id: m.id, ...patch }] }).then(() => setOpenPanel(null))}
										/>
									)}
								</div>
							);
						})}
					</div>
			</div>

			<div className={tab === "connection" ? undefined : "hidden"}>
				<ConnectionAndAdvancedTab key={meta.id} meta={meta} provider={provider} apis={apis} classifierProtocols={classifierProtocols} images={images} onReload={onReload} />
			</div>
		</div>
	);
}

/** 轻量思考档位编辑器：总开关 + 直接勾选 7 档胶囊 + 恢复自动预设，仅最底折叠非标自定义协议值。 */
function ThinkingPopover({ model, busy, onSave, onClose }: { model: CustomModel; busy: boolean; onSave: (patch: Omit<CustomModelPatchItem, "id">) => void; onClose: () => void }) {
	const init = modelThinkingInfo(model);
	const [enabled, setEnabled] = useState(init.enabled);
	const [levelsOn, setLevelsOn] = useState<Record<string, boolean>>(() => {
		const src = model.thinkingLevelMap ?? model.effectiveCapability?.levels;
		const out: Record<string, boolean> = {};
		for (const lv of PI_THINKING_LEVEL_ORDER) out[lv] = isThinkingLevelEnabled(src, lv);
		if (init.enabled && !PI_THINKING_LEVEL_ORDER.some((lv) => lv !== "off" && out[lv])) {
			out.off = true;
			out.low = true;
			out.medium = true;
			out.high = true;
		}
		return out;
	});
	const [values, setValues] = useState<Record<string, string>>(() => {
		const src = model.thinkingLevelMap ?? model.effectiveCapability?.levels;
		const out: Record<string, string> = {};
		for (const lv of PI_THINKING_LEVEL_ORDER) {
			out[lv] = typeof src?.[lv] === "string" ? src[lv] : (DEFAULT_LEVEL_VALUES[lv] ?? "");
		}
		return out;
	});

	const toggleLevel = (lv: string) => {
		setLevelsOn((cur) => {
			const next = !cur[lv];
			if (next && lv !== "off") setValues((vals) => (vals[lv]?.trim() ? vals : { ...vals, [lv]: DEFAULT_LEVEL_VALUES[lv] ?? lv }));
			return { ...cur, [lv]: next };
		});
	};

	const enabledLevels = PI_THINKING_LEVEL_ORDER.filter((lv) => levelsOn[lv]);
	const activeCount = enabledLevels.filter((lv) => lv !== "off").length;

	const save = () => {
		if (!enabled) {
			onSave({ reasoning: false });
			return;
		}
		const hasCustomValue = enabledLevels.some((lv) => {
			const trimmed = (values[lv] ?? "").trim();
			if (lv === "off") return trimmed.length > 0;
			return trimmed.length > 0 && trimmed !== (DEFAULT_LEVEL_VALUES[lv] ?? lv);
		});
		if (!hasCustomValue) {
			onSave({ reasoning: true, thinkingLevels: enabledLevels });
			return;
		}
		const customMap: Record<string, string | null> = {};
		for (const lv of enabledLevels) {
			const trimmed = (values[lv] ?? "").trim();
			if (lv === "off") customMap.off = trimmed ? trimmed : null;
			else customMap[lv] = trimmed || (DEFAULT_LEVEL_VALUES[lv] ?? lv);
		}
		onSave({ reasoning: true, thinkingLevelMap: customMap });
	};

	const resetAuto = () => {
		onSave({ reasoning: null, thinkingLevels: null });
	};

	return (
		<div className="mt-2.5 space-y-3 rounded-xl border border-line bg-hover/40 p-3 text-xs" data-testid="thinking-inline-panel">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<label className="flex items-center gap-2 font-medium text-fg">
					<input
						type="checkbox"
						checked={enabled}
						onChange={(e) => {
							const next = e.target.checked;
							setEnabled(next);
							if (next && activeCount === 0) setLevelsOn((cur) => ({ ...cur, off: true, low: true, medium: true, high: true }));
						}}
						data-testid="thinking-toggle"
					/>
					支持深度思考
				</label>
				<button type="button" onClick={resetAuto} className="inline-flex items-center gap-1 text-[11px] text-mut hover:text-fg" data-testid="thinking-reset-auto">
					<RotateCcw size={11} /> 恢复自动预设
				</button>
			</div>

			{enabled && (
				<>
					<div className="flex flex-wrap gap-1.5">
						{PI_THINKING_LEVEL_ORDER.map((lv) => {
							const on = !!levelsOn[lv];
							return (
								<button
									key={lv}
									type="button"
									onClick={() => toggleLevel(lv)}
									data-testid={`thinking-level-${lv}`}
									aria-pressed={on}
									className={cx("rounded-full border px-2.5 py-1 text-xs transition", on ? "border-accent bg-accent text-accent-fg font-medium" : "border-line bg-card text-mut hover:text-fg")}
								>
									{THINKING_LABEL[lv] ?? lv}
								</button>
							);
						})}
					</div>

					<details className="text-[11px] text-mut">
						<summary className="cursor-pointer select-none hover:text-fg">非标中转自定义协议值（一般无需修改）</summary>
						<p className="mt-1.5 text-[11px] text-mut2">「关闭」留空即省略参数（兼容绝大多数中转），仅非标中转才需手填如 none。</p>
						<div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
							{enabledLevels.map((lv) => (
								<label key={lv} className="flex items-center gap-1.5">
									<span className="w-8 shrink-0 text-mut2">{THINKING_LABEL[lv]}</span>
									<Input
										value={values[lv] ?? ""}
										placeholder={lv === "off" ? "留空即省略" : lv}
										onChange={(e) => setValues((cur) => ({ ...cur, [lv]: e.target.value }))}
										className="!h-7 !text-xs font-mono"
									/>
								</label>
							))}
						</div>
					</details>
				</>
			)}

			<div className="flex items-center justify-end gap-2">
				<Button size="sm" variant="ghost" onClick={onClose}>取消</Button>
				<Button size="sm" variant="primary" disabled={busy || (enabled && activeCount === 0)} onClick={save} data-testid="thinking-save">
					<Check size={13} /> 应用
				</Button>
			</div>
		</div>
	);
}

/** 轻量上下文 / 输出与单模型协议快选面板。 */
function LimitsPopover({ model, auto, busy, onSave, onClose }: { model: CustomModel; auto: boolean; busy: boolean; onSave: (patch: Omit<CustomModelPatchItem, "id">) => void; onClose: () => void }) {
	const [ctx, setCtx] = useState<number | undefined>(model.contextWindow);
	const [out, setOut] = useState<number | undefined>(model.maxTokens);
	const [apiOverride, setApiOverride] = useState(model.api ?? "");

	return (
		<div className="mt-2.5 space-y-3 rounded-xl border border-line bg-hover/40 p-3 text-xs" data-testid="limits-inline-panel">
			<div className="grid gap-3 sm:grid-cols-2">
				<LimitField label="上下文长度" testid="ctx-input" value={ctx} presets={CTX_PRESETS} onChange={setCtx} />
				<LimitField label="最大输出" testid="out-input" value={out} presets={OUT_PRESETS} onChange={setOut} />
			</div>
			{auto && (
				<label className="block space-y-1">
					<span className="text-[11px] text-mut">该模型协议覆盖（智能自动识别模式可选）</span>
					<Select
						value={apiOverride}
						ariaLabel="模型协议"
						options={[{ value: "", label: "按模型名自动识别" }, ...RELAY_APIS.map((a) => ({ value: a, label: API_SHORT[a] ?? a }))]}
						onChange={setApiOverride}
					/>
				</label>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<button type="button" onClick={() => onSave({ contextWindow: null, maxTokens: null, ...(auto ? { api: null } : {}) })} className="inline-flex items-center gap-1 text-[11px] text-mut hover:text-fg">
					<RotateCcw size={11} /> 恢复自动
				</button>
				<div className="flex gap-2">
					<Button size="sm" variant="ghost" onClick={onClose}>取消</Button>
					<Button size="sm" variant="primary" disabled={busy} onClick={() => onSave({ contextWindow: ctx, maxTokens: out, ...(auto ? { api: apiOverride || null } : {}) })} data-testid="limits-save">
						<Check size={13} /> 应用
					</Button>
				</div>
			</div>
		</div>
	);
}
