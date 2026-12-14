/**
 * 本机编程工具「上下文窗口」设置区（挂在已注册的 CliAgentCard 底部，默认折叠）。
 * - 复用 CustomProvider.tsx 的 fmtTokens / parseTokens / LimitField / OUT_PRESETS 与 ui.tsx 的 Fold / Badge / Button。
 * - 按后端声明的 mode 严格区分 UI：readonly 工具绝不渲染编辑/保存/恢复按钮。
 */
import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { LimitField, OUT_PRESETS, fmtTokens, parseTokens } from "./CustomProvider";
import { Badge, Button, Fold, cx } from "./ui";

export type CliContextSource = "user" | "official" | "learned" | "known" | "default";
export type CliContextMode = "window_and_compact" | "auto_compact_window" | "model_limit" | "readonly";

export interface CliModelLimitView {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	contextWindowSource: CliContextSource;
	autoContextWindow: number;
	autoContextWindowSource: Exclude<CliContextSource, "user">;
	autoCompactLimit: number | null;
	officialAutoCompactLimit: number | null;
	hasUserOverride: boolean;
	editable: boolean;
	mode: CliContextMode;
}

export interface CliProviderLimitsResponse {
	provider: string;
	editable: boolean;
	mode: CliContextMode;
	minWindow?: number;
	maxWindow?: number;
	minCompact?: number;
	models: CliModelLimitView[];
}

export interface CliLimitPutBody {
	modelId: string;
	contextWindow?: number | null;
	autoCompactLimit?: number | null;
	maxTokens?: number | null;
}

export const CODEX_CTX_PRESETS: [string, number][] = [["128K", 128_000], ["258K", 258_400], ["400K", 400_000], ["1M", 1_000_000]];
export const OPENCODE_CTX_PRESETS: [string, number][] = [["64K", 65_536], ["128K", 131_072], ["200K", 200_000], ["400K", 400_000], ["1M", 1_000_000]];
const CLAUDE_COMPACT_200K: [string, number][] = [["100K", 100_000], ["150K", 150_000], ["180K", 180_000]];
const CLAUDE_COMPACT_LARGE: [string, number][] = [["150K", 150_000], ["400K", 400_000], ["800K", 800_000], ["1M", 1_000_000]];

const SOURCE_LABEL: Record<CliContextSource, string> = {
	official: "官方", learned: "自动校准", known: "内置参数", default: "默认估算", user: "手动调整",
};
const SOURCE_TONE: Record<CliContextSource, "green" | "sky" | "zinc" | "accent"> = {
	official: "green", learned: "sky", known: "zinc", default: "zinc", user: "accent",
};
const MODE_DESC: Record<CliContextMode, string> = {
	readonly: "该工具不支持从外部修改上下文窗口，这里仅显示官方获取或运行时自动校准的结果。",
	window_and_compact: "默认使用 Codex 官方获取或运行时校准值；修改后将在下一轮新开线程生效。",
	auto_compact_window: "Claude Code 仅支持调整自动压缩阈值（100K 起，不超过模型本身上限）；需要 1M 窗口请直接选择带 1M 的模型。",
	model_limit: "默认使用 OpenCode 官方模型列表上限；修改后将在下一轮重建进程时生效。",
};
const MODE_HINT: Record<CliContextMode, string> = {
	readonly: "官方自动获取，不支持修改",
	window_and_compact: "官方自动获取，可按模型调整",
	auto_compact_window: "仅支持调整自动压缩阈值",
	model_limit: "官方列表上限，可按模型调整",
};

export const cliContextSourceLabel = (source: CliContextSource | string): string => SOURCE_LABEL[source as CliContextSource] ?? "默认估算";

export function claudeCompactPresets(contextWindow: number, minCompact = 100_000): [string, number][] {
	const base = contextWindow >= 400_000 ? CLAUDE_COMPACT_LARGE : CLAUDE_COMPACT_200K;
	return base.filter(([, v]) => v >= minCompact && v <= contextWindow);
}

export function cliLimitDeleteUrl(provider: string, modelId: string): string {
	return `/api/models/${encodeURIComponent(provider)}/limits?modelId=${encodeURIComponent(modelId)}`;
}

/** 按工具能力模式构造 PUT /api/models/:provider/limits 请求体，确保绝不传出该工具不支持的字段。 */
export function buildCliLimitPutBody(
	mode: CliContextMode,
	input: { modelId: string; contextWindow?: number | null; autoCompactLimit?: number | null; maxTokens?: number | null },
): CliLimitPutBody | null {
	if (mode === "readonly") return null;
	if (mode === "auto_compact_window") return { modelId: input.modelId, autoCompactLimit: input.autoCompactLimit ?? null };
	if (mode === "window_and_compact") {
		return { modelId: input.modelId, ...(input.contextWindow != null ? { contextWindow: input.contextWindow } : {}), autoCompactLimit: input.autoCompactLimit ?? null };
	}
	return { modelId: input.modelId, ...(input.contextWindow != null ? { contextWindow: input.contextWindow } : {}), ...(input.maxTokens != null ? { maxTokens: input.maxTokens } : {}) };
}

function OptionalTokenInput({
	label, value, placeholder, presets, testid, onChange,
}: {
	label: string; value: string; placeholder: string; presets?: [string, number][]; testid: string; onChange: (next: string) => void;
}) {
	const trimmed = value.trim();
	const parsed = trimmed ? parseTokens(trimmed) : undefined;
	const invalid = !!trimmed && !parsed;
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="text-[11px] text-mut">{label}</div>
			{presets && presets.length > 0 && (
				<div className="flex flex-wrap gap-1">
					{presets.map(([t, v]) => (
						<button key={t} type="button" onClick={() => onChange(fmtTokens(v))} className={cx("rounded-full border px-2 py-0.5 text-[11px]", parsed === v ? "border-accent bg-accent-soft font-medium text-fg" : "border-line text-mut hover:text-fg")}>{t}</button>
					))}
				</div>
			)}
			<input className={cx("pa-input !h-7 !w-full !px-2 !text-xs", invalid && "!border-red-500")} aria-label={label} data-testid={testid} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
			{invalid && <div className="text-[11px] text-red-600">填数字加单位（如 200k、1m），至少 1000，或留空</div>}
		</div>
	);
}

interface DraftState { ctx?: number; compactVal?: number; compactText: string; maxTokensText: string }

function initialDraft(m: CliModelLimitView): DraftState {
	const customCodexCompact = m.mode === "window_and_compact" && m.hasUserOverride
		&& m.autoCompactLimit != null && m.autoCompactLimit !== Math.floor(m.contextWindow * 0.9);
	return { ctx: m.contextWindow, compactVal: m.autoCompactLimit ?? undefined, compactText: customCodexCompact ? fmtTokens(m.autoCompactLimit!) : "", maxTokensText: "" };
}

export function CliModelLimitsSection({ kind, onChanged }: { kind: string; onChanged?: () => void }) {
	const settingsVersion = useStore((s) => s.settingsVersion);
	const [open, setOpen] = useState(false);
	const [data, setData] = useState<CliProviderLimitsResponse | null>(null);
	const [loadErr, setLoadErr] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [draft, setDraft] = useState<DraftState>({ compactText: "", maxTokensText: "" });
	const draftRef = useRef<DraftState>(draft);
	const [busy, setBusy] = useState(false);
	const [saveErr, setSaveErr] = useState("");
	const reqGenRef = useRef(0);

	const updateDraft = useCallback((fn: (prev: DraftState) => DraftState) => {
		const next = fn(draftRef.current);
		draftRef.current = next;
		setDraft(next);
	}, []);

	const load = useCallback((signal?: AbortSignal) => {
		const gen = ++reqGenRef.current;
		api<CliProviderLimitsResponse>(`/api/models/${encodeURIComponent(kind)}/limits`, { signal })
			.then((res) => {
				if (signal?.aborted || gen !== reqGenRef.current) return;
				if (res && Array.isArray(res.models)) { setData(res); setLoadErr(""); }
			})
			.catch((e: unknown) => {
				if (signal?.aborted || (e as { name?: string })?.name === "AbortError" || gen !== reqGenRef.current) return;
				setLoadErr(e instanceof Error ? e.message : "未能读取上下文窗口设置");
			});
	}, [kind]);

	useEffect(() => { setOpen(false); setData(null); setLoadErr(""); setEditingId(null); setSaveErr(""); }, [kind]);
	useEffect(() => {
		const ctrl = new AbortController();
		load(ctrl.signal);
		return () => ctrl.abort();
	}, [load, settingsVersion]);

	const overrideCount = useMemo(() => (data?.models ?? []).filter((m) => m.hasUserOverride).length, [data]);
	if ((!data && !loadErr) || (data && data.models.length === 0)) return null;

	const mode: CliContextMode = data?.mode ?? "readonly";
	const editable = !!data?.editable && mode !== "readonly";
	const hint = loadErr && !data ? "暂未获取到列表" : overrideCount > 0 ? `已调整 ${overrideCount} 项` : MODE_HINT[mode];

	const startEdit = (m: CliModelLimitView) => {
		const next = initialDraft(m);
		draftRef.current = next;
		setDraft(next);
		setEditingId(m.id);
		setSaveErr("");
	};

	const save = async (m: CliModelLimitView) => {
		const cur = draftRef.current;
		let body: CliLimitPutBody | null = null;
		if (m.mode === "window_and_compact") {
			const ct = cur.compactText.trim(), compact = ct ? parseTokens(ct) : null;
			if (ct && !compact) { setSaveErr("自动压缩阈值格式无效，请填数字加单位（如 200k）或留空"); return; }
			body = buildCliLimitPutBody(m.mode, { modelId: m.id, contextWindow: cur.ctx, autoCompactLimit: compact });
		} else if (m.mode === "auto_compact_window") {
			if (!cur.compactVal) { setSaveErr("请填写自动压缩阈值（如 150k）"); return; }
			body = buildCliLimitPutBody(m.mode, { modelId: m.id, autoCompactLimit: cur.compactVal });
		} else if (m.mode === "model_limit") {
			const mt = cur.maxTokensText.trim(), maxTokens = mt ? parseTokens(mt) : null;
			if (mt && !maxTokens) { setSaveErr("最大输出格式无效，请填数字加单位（如 16k）或留空"); return; }
			body = buildCliLimitPutBody(m.mode, { modelId: m.id, contextWindow: cur.ctx, maxTokens });
		}
		if (!body) return;
		setBusy(true);
		setSaveErr("");
		try {
			const res = await api<CliProviderLimitsResponse>(`/api/models/${encodeURIComponent(kind)}/limits`, { method: "PUT", json: body });
			setData(res);
			setEditingId(null);
			onChanged?.();
		} catch (e: unknown) {
			setSaveErr(e instanceof Error ? e.message : "保存失败，请稍后重试");
		} finally { setBusy(false); }
	};

	const reset = async (m: CliModelLimitView) => {
		setBusy(true);
		setSaveErr("");
		try {
			const res = await api<CliProviderLimitsResponse>(cliLimitDeleteUrl(kind, m.id), { method: "DELETE" });
			setData(res);
			setEditingId(null);
			onChanged?.();
		} catch (e: unknown) {
			setSaveErr(e instanceof Error ? e.message : "恢复失败，请稍后重试");
		} finally { setBusy(false); }
	};

	return (
		<div className="border-t border-line pt-4 text-xs" data-testid={`${kind}-limits-section`}>
			<Fold title="上下文窗口" count={data?.models.length} hint={hint} open={open} onToggle={() => setOpen((v) => !v)} testId={`${kind}-limits-fold`}>
				{loadErr && !data ? (
					<div className="flex flex-wrap items-center gap-2 text-xs text-red-500" role="alert">
						<span className="break-words">{loadErr}</span>
						<Button size="sm" variant="outline" onClick={() => load()}>重试</Button>
					</div>
				) : data ? (
					<div className="space-y-2.5" data-testid={editable ? undefined : "cli-limits-readonly"}>
						<p className="text-[11px] leading-relaxed text-mut">{MODE_DESC[mode]}</p>
						<ul className="scrollbar-thin max-h-72 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-card/50">
							{data.models.map((m) => {
								const rowEditable = editable && m.editable && m.mode !== "readonly";
								const isEditing = rowEditable && editingId === m.id;
								const compactLabel = m.mode === "auto_compact_window" ? "压缩阈值" : "自动压缩";
								return (
									<li key={m.id} className="space-y-2 px-3 py-2" data-testid="cli-limit-row" data-model-id={m.id}>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="min-w-0 flex-1 space-y-0.5">
												<div className="truncate font-medium text-fg" title={m.name || m.id}>{m.name || m.id}</div>
												<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-mut">
													<span className="font-mono text-fg" title={`${m.contextWindow.toLocaleString()} tokens`}>{fmtTokens(m.contextWindow)}</span>
													<Badge tone={SOURCE_TONE[m.contextWindowSource]}>{cliContextSourceLabel(m.contextWindowSource)}</Badge>
													{m.autoCompactLimit != null && <span title={`${m.autoCompactLimit.toLocaleString()} tokens`}>· {compactLabel} {fmtTokens(m.autoCompactLimit)}</span>}
													{m.mode === "model_limit" && m.maxTokens > 0 && <span title={`${m.maxTokens.toLocaleString()} tokens`}>· 最大输出 {fmtTokens(m.maxTokens)}</span>}
												</div>
											</div>
											{rowEditable && !isEditing && (
												<Button size="sm" variant="outline" className="!h-7 !px-2.5 !text-xs" onClick={() => startEdit(m)} data-testid="cli-limit-edit">
													{m.mode === "auto_compact_window" ? "调压缩阈值" : "调整"}
												</Button>
											)}
										</div>
										{isEditing && (
											<div className="space-y-2.5 rounded-lg border border-line bg-hover/35 p-2.5" data-testid="cli-limit-editor">
												{m.mode === "window_and_compact" && (
													<>
														<LimitField label="上下文窗口" value={draft.ctx} presets={CODEX_CTX_PRESETS} onChange={(v) => updateDraft((d) => ({ ...d, ctx: v }))} testid="cli-limit-ctx-input" />
														<OptionalTokenInput label="自动压缩阈值（选填，留空按官方约 90%）" value={draft.compactText} placeholder={m.autoCompactLimit ? `留空按官方约 90%（当前 ${fmtTokens(m.autoCompactLimit)}）` : "留空按官方约 90%，如 200k"} testid="cli-limit-compact-input" onChange={(v) => updateDraft((d) => ({ ...d, compactText: v }))} />
													</>
												)}
												{m.mode === "auto_compact_window" && (
													<LimitField label="自动压缩阈值" value={draft.compactVal} presets={claudeCompactPresets(m.contextWindow, data.minCompact ?? 100_000)} onChange={(v) => updateDraft((d) => ({ ...d, compactVal: v }))} testid="cli-limit-compact-input" />
												)}
												{m.mode === "model_limit" && (
													<>
														<LimitField label="上下文窗口" value={draft.ctx} presets={OPENCODE_CTX_PRESETS} onChange={(v) => updateDraft((d) => ({ ...d, ctx: v }))} testid="cli-limit-ctx-input" />
														<OptionalTokenInput label="最大输出（选填，留空按官方默认）" value={draft.maxTokensText} placeholder={`留空按官方默认（当前 ${fmtTokens(m.maxTokens)}）`} presets={OUT_PRESETS.filter(([, v]) => !draft.ctx || v <= draft.ctx)} testid="cli-limit-max-input" onChange={(v) => updateDraft((d) => ({ ...d, maxTokensText: v }))} />
													</>
												)}
												{saveErr && <div role="alert" className="break-words text-[11px] text-red-500" data-testid="cli-limit-error">{saveErr}</div>}
												<div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
													{m.hasUserOverride && (
														<Button size="sm" variant="ghost" className="mr-auto !h-7 !px-2 !text-xs text-mut" disabled={busy} title={`恢复为官方自动值（${fmtTokens(m.autoContextWindow)}）`} onClick={() => void reset(m)} data-testid="cli-limit-reset">
															<RotateCcw size={12} /> {m.mode === "auto_compact_window" ? "恢复官方自动" : `恢复官方自动（${fmtTokens(m.autoContextWindow)}）`}
														</Button>
													)}
													<Button size="sm" variant="ghost" className="!h-7 !px-2.5 !text-xs" disabled={busy} onClick={() => { setEditingId(null); setSaveErr(""); }} data-testid="cli-limit-cancel">取消</Button>
													<Button size="sm" variant="primary" className="!h-7 !px-3 !text-xs" disabled={busy} onClick={() => void save(m)} data-testid="cli-limit-save">{busy ? "保存中…" : "保存"}</Button>
												</div>
											</div>
										)}
									</li>
								);
							})}
						</ul>
					</div>
				) : null}
			</Fold>
		</div>
	);
}
