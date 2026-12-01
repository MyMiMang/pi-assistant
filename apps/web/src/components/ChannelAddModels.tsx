/**
 * 模型能力预览胶囊（供添加渠道向导与追加模型面板共用）+ 已有自定义渠道的「+ 添加 / 获取模型」行内面板。
 */
import { Loader2, Plus, Search, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { THINKING_LABEL } from "../thinking-slider";
import type { CustomModel, CustomProviderMeta } from "../types";
import { buildCustomPutBody, fmtTokens, modelHasVision, modelThinkingInfo } from "./CustomProvider";
import { Badge, Button, cx, Input, useEscLayer } from "./ui";

/** 简洁能力预览胶囊：亮出已识别的识图、思考档位与上下文，不制造满屏“待确认”。 */
export function ModelPreviewChips({ m }: { m: CustomModel }) {
	const vision = modelHasVision(m);
	const { enabled, levels } = modelThinkingInfo(m);
	const ctx = m.contextWindow ? fmtTokens(m.contextWindow) : "";
	const levelStr = levels.length ? levels.slice(0, 4).map((l) => (l === "off" ? "关" : (THINKING_LABEL[l] ?? l))).join("/") : "";
	return (
		<span className="flex flex-wrap items-center gap-1">
			{vision && <Badge tone="green">识图</Badge>}
			{enabled && <Badge tone="accent">{levelStr ? `思考·${levelStr}` : "思考"}</Badge>}
			{ctx && <span className="rounded bg-hover px-1.5 py-0.5 font-mono text-[10.5px] text-mut">{ctx}</span>}
		</span>
	);
}

/** 已有自定义渠道：追加 / 重新获取模型行内面板（支持目录多选、单号能力预览与防竞态、批量粘贴、刷新已有能力）。 */
export function AddModelsModal({ open, meta, onClose, onAdded }: { open: boolean; meta: CustomProviderMeta; onClose: () => void; onAdded: () => Promise<void> | void }) {
	useEscLayer(open, onClose);
	const [mode, setMode] = useState<"list" | "paste">("list");
	const [fetched, setFetched] = useState<CustomModel[]>([]);
	const [selected, setSelected] = useState<string[]>([]);
	const [paste, setPaste] = useState("");
	const [preview, setPreview] = useState<CustomModel | null>(null);
	const [search, setSearch] = useState("");
	const [loading, setLoading] = useState(open);
	const [saving, setSaving] = useState(false);
	const [err, setErr] = useState("");
	const fetchCtrl = useRef<AbortController | null>(null);
	const existing = useMemo(() => new Set(meta.models.map((m) => m.id)), [meta.models]);

	const loadList = async () => {
		fetchCtrl.current?.abort();
		const ctrl = new AbortController();
		fetchCtrl.current = ctrl;
		setLoading(true);
		setErr("");
		setFetched([]);
		try {
			const r = await api<{ models: CustomModel[] }>("/api/models/custom/fetch-models", {
				method: "POST",
				json: { id: meta.id, api: meta.api, baseUrl: meta.baseUrl, headers: meta.headerNames.map((name) => ({ name })) },
				signal: ctrl.signal,
			});
			if (ctrl.signal.aborted) return;
			const list = Array.isArray(r?.models) ? r.models : [];
			const idSet = new Set(list.map((m) => m.id));
			setFetched(list);
			setSelected((cur) => cur.filter((id) => idSet.has(id) && !existing.has(id)));
		} catch (e) {
			if (!ctrl.signal.aborted) {
				setFetched([]);
				setErr(`获取目录失败：${e instanceof Error ? e.message : String(e)}（可重试或切到「手动输入」）`);
			}
		} finally {
			if (!ctrl.signal.aborted) setLoading(false);
		}
	};

	useEffect(() => {
		if (!open) {
			fetchCtrl.current?.abort();
			return;
		}
		setSelected([]);
		setPaste("");
		setPreview(null);
		setSearch("");
		setMode("list");
		void loadList();
		return () => fetchCtrl.current?.abort();
	}, [open, meta.id]);

	const trimmedPaste = paste.trim();
	const isMultiPaste = /[\n,]/.test(trimmedPaste);
	const singleManualId = !isMultiPaste && trimmedPaste ? trimmedPaste : "";
	const duplicateSingle = !!singleManualId && existing.has(singleManualId);

	useEffect(() => {
		setPreview(null);
		if (!open || mode !== "paste" || !singleManualId || duplicateSingle) return;
		const ctrl = new AbortController();
		const timer = window.setTimeout(() => {
			void api<{ model?: CustomModel }>(`/api/models/custom/${encodeURIComponent(meta.id)}/add-preview`, {
				method: "POST",
				json: { modelId: singleManualId },
				signal: ctrl.signal,
			})
				.then((r) => {
					if (!ctrl.signal.aborted && r?.model?.id === singleManualId) setPreview(r.model);
				})
				.catch(() => {});
		}, 150);
		return () => {
			window.clearTimeout(timer);
			ctrl.abort();
		};
	}, [open, mode, meta.id, singleManualId, duplicateSingle]);

	const filtered = useMemo(() => {
		const kw = search.trim().toLowerCase();
		return fetched.filter((m) => !kw || m.id.toLowerCase().includes(kw));
	}, [fetched, search]);

	const incoming: CustomModel[] = useMemo(() => {
		if (mode === "paste") {
			if (!trimmedPaste || duplicateSingle) return [];
			if (singleManualId) return [{ id: singleManualId }];
			return Array.from(new Set(paste.split(/[\n,]+/).map((s) => s.trim()).filter((id) => id && !existing.has(id)))).map((id) => ({ id }));
		}
		const sel = new Set(selected);
		return fetched.filter((m) => sel.has(m.id) && !existing.has(m.id));
	}, [mode, paste, trimmedPaste, duplicateSingle, singleManualId, selected, fetched, existing]);

	const submit = async () => {
		if (!incoming.length) return;
		setSaving(true);
		setErr("");
		try {
			await api(`/api/models/custom/${encodeURIComponent(meta.id)}`, {
				method: "PUT",
				json: buildCustomPutBody(meta, { models: [...meta.models, ...incoming] }),
			});
			await onAdded();
			onClose();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	};

	const refreshExisting = async () => {
		if (!fetched.length) return;
		setSaving(true);
		setErr("");
		try {
			const byId = new Map(fetched.map((m) => [m.id, m]));
			const updated = meta.models.map((m) => {
				const found = byId.get(m.id);
				byId.delete(m.id);
				return found?.listEvidence ? { ...m, listEvidence: found.listEvidence } : m;
			});
			await api(`/api/models/custom/${encodeURIComponent(meta.id)}`, {
				method: "PUT",
				json: buildCustomPutBody(meta, { models: [...updated, ...byId.values()] }),
			});
			await onAdded();
			onClose();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	};

	if (!open) return null;

	return (
		<section className="space-y-3 rounded-xl border border-accent/40 bg-card p-3.5" data-testid="relay-add-panel">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h4 className="text-sm font-semibold text-fg">添加模型 · {meta.name}</h4>
					<p className="text-[11px] text-mut">先看识图与思考档位预览，再添加到当前渠道。</p>
				</div>
				<div className="flex rounded-lg bg-hover p-0.5 text-xs">
					<button type="button" onClick={() => setMode("list")} className={cx("rounded-md px-2.5 py-1", mode === "list" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")} data-testid="relay-add-catalog">
						从渠道获取
					</button>
					<button type="button" onClick={() => setMode("paste")} className={cx("rounded-md px-2.5 py-1", mode === "paste" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")} data-testid="relay-add-manual">
						手动输入 / 粘贴
					</button>
				</div>
			</div>

			{mode === "list" && (
				<div className="flex flex-wrap items-center gap-2">
					<div className="relative min-w-[160px] flex-1">
						<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
						<Input placeholder="搜索模型…" value={search} onChange={(e) => setSearch(e.target.value)} className="!h-8 !pl-7 !text-xs" />
					</div>
					<Button size="sm" variant="outline" disabled={loading} onClick={() => void loadList()} data-testid="relay-fetch">
						{loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} 重新获取
					</Button>
				</div>
			)}

			{mode === "list" ? (
				<div className="max-h-[42dvh] divide-y divide-line overflow-y-auto rounded-xl border border-line" data-testid="relay-fetched">
					{loading && <div className="flex items-center gap-2 p-4 text-xs text-mut"><Loader2 size={14} className="animate-spin" /> 正在获取渠道模型列表…</div>}
					{!loading && !filtered.length && <div className="p-4 text-xs text-mut">{fetched.length ? "没有匹配的模型" : "渠道未返回列表，可重试或切到「手动输入 / 粘贴」。"}</div>}
					{!loading && filtered.map((m) => {
						const exists = existing.has(m.id);
						const checked = selected.includes(m.id);
						return (
							<label key={m.id} className={cx("flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-xs", exists ? "opacity-50" : checked ? "bg-accent-soft" : "hover:bg-hover/60")} data-testid="relay-add-directory-row" data-model={m.id}>
								<input type="checkbox" disabled={exists} checked={checked || exists} onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))} />
								<span className="min-w-0 flex-1 truncate font-mono text-fg" title={m.id}>{m.id}</span>
								{exists ? <span className="text-[11px] text-mut2">已添加</span> : <ModelPreviewChips m={m} />}
							</label>
						);
					})}
				</div>
			) : (
				<div className="space-y-2">
					<textarea
						className="pa-input min-h-[100px] w-full resize-y py-2 font-mono text-xs"
						placeholder="输入单个模型 ID 可预览能力，也可每行粘贴一个模型 ID 批量添加"
						value={paste}
						onChange={(e) => setPaste(e.target.value)}
						data-testid="relay-add-input"
					/>
					{duplicateSingle && <p className="text-xs text-mut">当前渠道已有这个型号。</p>}
					{preview && preview.id === singleManualId && (
						<div className="flex flex-wrap items-center gap-2 rounded-lg border border-line p-2 text-xs" data-testid="relay-add-preview">
							<code className="break-all font-mono text-fg">{preview.id}</code>
							<ModelPreviewChips m={preview} />
							{(preview.effectiveCapability?.vision === undefined || preview.effectiveCapability?.reasoning === undefined) && (
								<span className="text-[11px] text-mut2">能力待确认（添加后可随时调整）</span>
							)}
						</div>
					)}
				</div>
			)}

			{err && <p className="text-xs text-red-500 [overflow-wrap:anywhere]" role="alert">{err}</p>}

			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
				<span className="text-xs text-mut">将新增 {incoming.length} 个模型</span>
				<div className="flex gap-2">
					<Button size="sm" variant="ghost" disabled={saving} onClick={onClose} data-testid="relay-add-cancel">取消</Button>
					<Button size="sm" variant="primary" disabled={saving || !incoming.length} onClick={() => void submit()} data-testid="relay-add-save">
						{saving ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} 添加到当前渠道
					</Button>
				</div>
			</div>

			{mode === "list" && !loading && fetched.length > 0 && (
				<details className="text-xs text-mut">
					<summary className="cursor-pointer select-none hover:text-fg" data-testid="relay-add-refresh-options">批量添加并刷新已有能力</summary>
					<p className="my-1.5">此操作不按勾选范围：添加当前目录的所有新型号，并刷新已有型号的列表能力；手动设置保留。</p>
					<Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void refreshExisting()} data-testid="relay-add-refresh-existing">
						添加新模型并更新已有能力
					</Button>
				</details>
			)}
		</section>
	);
}
