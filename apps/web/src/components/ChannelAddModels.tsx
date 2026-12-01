/**
 * 模型能力预览胶囊（供添加渠道向导与追加模型弹窗共用）+ 已有自定义渠道的「+ 添加 / 获取模型」弹窗。
 */
import { Loader2, Plus, Search, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { THINKING_LABEL } from "../thinking-slider";
import type { CustomModel, CustomProviderMeta } from "../types";
import { buildCustomPutBody, fmtTokens, modelHasVision, modelThinkingInfo } from "./CustomProvider";
import { Badge, Button, cx, Input, Modal } from "./ui";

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

/** 已有自定义渠道：追加 / 重新获取模型弹窗（支持多选预览能力与批量粘贴）。 */
export function AddModelsModal({ open, meta, onClose, onAdded }: { open: boolean; meta: CustomProviderMeta; onClose: () => void; onAdded: () => void }) {
	const [mode, setMode] = useState<"list" | "paste">("list");
	const [fetched, setFetched] = useState<CustomModel[]>([]);
	const [selected, setSelected] = useState<string[]>([]);
	const [paste, setPaste] = useState("");
	const [search, setSearch] = useState("");
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [err, setErr] = useState("");
	const existing = useMemo(() => new Set(meta.models.map((m) => m.id)), [meta.models]);

	const loadList = async () => {
		setLoading(true);
		setErr("");
		try {
			const r = await api<{ models: CustomModel[] }>("/api/models/custom/fetch-models", {
				method: "POST",
				json: { id: meta.id, api: meta.api, baseUrl: meta.baseUrl, headers: meta.headerNames.map((name) => ({ name })) },
			});
			setFetched(Array.isArray(r?.models) ? r.models : []);
		} catch (e) {
			setErr(`获取目录失败：${e instanceof Error ? e.message : String(e)}（可切到「批量粘贴」手动添加）`);
			setMode("paste");
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		if (!open) return;
		setSelected([]);
		setPaste("");
		setSearch("");
		setMode("list");
		void loadList();
	}, [open, meta.id]);

	const filtered = useMemo(() => {
		const kw = search.trim().toLowerCase();
		return fetched.filter((m) => !kw || m.id.toLowerCase().includes(kw));
	}, [fetched, search]);

	const incoming: CustomModel[] = useMemo(() => {
		if (mode === "paste") {
			return Array.from(new Set(paste.split(/[\n,]+/).map((s) => s.trim()).filter((id) => id && !existing.has(id)))).map((id) => ({ id }));
		}
		const sel = new Set(selected);
		return fetched.filter((m) => sel.has(m.id) && !existing.has(m.id));
	}, [mode, paste, selected, fetched, existing]);

	const submit = async () => {
		if (!incoming.length) return;
		setSaving(true);
		setErr("");
		try {
			await api(`/api/models/custom/${encodeURIComponent(meta.id)}`, {
				method: "PUT",
				json: buildCustomPutBody(meta, { models: [...meta.models, ...incoming] }),
			});
			onAdded();
			onClose();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Modal open={open} onClose={onClose} title={`添加模型 · ${meta.name}`} wide testId="relay-add-panel">
			<div className="space-y-3 p-5">
				<div className="flex flex-wrap items-center gap-2">
					<div className="flex rounded-lg bg-hover p-0.5 text-xs">
						<button type="button" onClick={() => setMode("list")} className={cx("rounded-md px-2.5 py-1", mode === "list" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")} data-testid="relay-add-catalog">
							从渠道获取
						</button>
						<button type="button" onClick={() => setMode("paste")} className={cx("rounded-md px-2.5 py-1", mode === "paste" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")} data-testid="relay-add-manual">
							批量粘贴 ID
						</button>
					</div>
					{mode === "list" && (
						<>
							<div className="relative min-w-[160px] flex-1">
								<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
								<Input placeholder="搜索模型…" value={search} onChange={(e) => setSearch(e.target.value)} className="!h-8 !pl-7 !text-xs" />
							</div>
							<Button size="sm" variant="outline" disabled={loading} onClick={() => void loadList()} data-testid="relay-fetch">
								{loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} 重新获取
							</Button>
						</>
					)}
				</div>

				{mode === "list" ? (
					<div className="max-h-[46dvh] divide-y divide-line overflow-y-auto rounded-xl border border-line" data-testid="relay-fetched">
						{loading && <div className="flex items-center gap-2 p-4 text-xs text-mut"><Loader2 size={14} className="animate-spin" /> 正在获取渠道模型列表…</div>}
						{!loading && !filtered.length && <div className="p-4 text-xs text-mut">{fetched.length ? "没有匹配的模型" : "渠道未返回列表，可切到「批量粘贴 ID」手动添加。"}</div>}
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
					<textarea
						className="pa-input min-h-[150px] w-full resize-y py-2 font-mono text-xs"
						placeholder="每行粘贴一个模型 ID，已存在的会自动跳过"
						value={paste}
						onChange={(e) => setPaste(e.target.value)}
						data-testid="relay-add-input"
					/>
				)}

				{err && <p className="text-xs text-red-500 [overflow-wrap:anywhere]" role="alert">{err}</p>}
				<div className="flex items-center justify-between gap-2 border-t border-line pt-3">
					<span className="text-xs text-mut">将新增 {incoming.length} 个模型</span>
					<div className="flex gap-2">
						<Button size="sm" variant="ghost" onClick={onClose} data-testid="relay-add-cancel">取消</Button>
						<Button size="sm" variant="primary" disabled={saving || !incoming.length} onClick={() => void submit()} data-testid="relay-add-save">
							{saving ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} 添加到当前渠道
						</Button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
