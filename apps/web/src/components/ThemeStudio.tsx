import { Check, Code2, Copy, Download, Eye, EyeOff, FolderOpen, Loader2, Palette, Sparkles, Undo2, Upload, Wand2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { stripReferenceImages, type ThemeDraftRequest, type ThemeDraftResult, type ThemeImageRef, type ThemeManifestV1, type ThemeModelRef } from "@pi-assistant/shared";
import { copyText } from "../clipboard";
import { setAppearance, useStore } from "../store";
import type { UploadFn } from "../upload";
import type { ThemeSchemaInfo } from "../types";
import { exportCustomTheme, fetchThemeSchema, newThemeId, saveThemeToServer } from "../themes/custom-store";
import { DraftTurns } from "../themes/design-session";
import { clearGlobalThemePreview, startGlobalThemePreview, useThemeLibrary } from "../themes/live-preview";
import { customSkinId, manifestToCss, themeDefFromManifest, validateThemeManifestCompat } from "../themes/manifest";
import { buildThemeModelChoice, refVisionStatus, themeModelButtonText } from "../themes/model-choice";
import type { Mode } from "../themes/registry";
import { buildThemeSpecPrompt, createStarterManifest, fallbackThemeSchema } from "../themes/studio-helpers";
import { ModelPickerButton, useConfiguredModels, useModelPicks } from "./ModelPicker";
import { ThemeImagePicker } from "./ThemeImagePicker";
import { ThemePreview } from "./ThemePreview";
import { ThemeStudioVisual } from "./ThemeStudioVisual";
import { Button, cx, Help, Modal } from "./ui";

const STUDIO_PREVIEW_STYLE_ID = "pa-theme-studio-card";
type StudioTab = "visual" | "ai" | "json";

export interface ThemeStudioProps {
	open: boolean;
	onClose: () => void;
	/** 编辑已有主题或基于默认新建时传入；新建时 isExisting = false */
	initial?: ThemeManifestV1 | null;
	isExisting?: boolean;
	onThemeDraft?: (req: ThemeDraftRequest, opts?: { signal?: AbortSignal }) => Promise<ThemeDraftResult>;
	uploadFn?: UploadFn;
	agentId?: string;
	onOpenModels?: () => void;
	onSaved?: (m: ThemeManifestV1) => void;
}

export function ThemeStudio({ open, onClose, initial, isExisting = false, onThemeDraft, uploadFn, agentId, onOpenModels, onSaved }: ThemeStudioProps) {
	const themesDir = useThemeLibrary((s) => s.themesDir);
	const [tab, setTab] = useState<StudioTab>("visual");
	const [editMode, setEditMode] = useState<Mode>(() => (useStore.getState().theme === "dark" ? "dark" : "light"));
	const [draft, setDraft] = useState<ThemeManifestV1>(() => initial ?? createStarterManifest());
	const [history, setHistory] = useState<ThemeManifestV1[]>([]);
	const [fullPreview, setFullPreview] = useState(false);
	const [jsonText, setJsonText] = useState("");
	const [jsonErrors, setJsonErrors] = useState<string[]>([]);
	const [schema, setSchema] = useState<ThemeSchemaInfo>(() => fallbackThemeSchema());
	const [copiedSpec, setCopiedSpec] = useState(false);
	const [copiedDir, setCopiedDir] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveErr, setSaveErr] = useState("");

	// AI 生成页签状态
	const [prompt, setPrompt] = useState("");
	const [images, setImages] = useState<ThemeImageRef[]>([]);
	const [aiBusy, setAiBusy] = useState(false);
	const [aiErrors, setAiErrors] = useState<string[]>([]);
	const [aiText, setAiText] = useState("");
	const [visionHint, setVisionHint] = useState(false);
	const [picked, setPicked] = useState<ThemeModelRef | null>(null);
	const [resolvedModel, setResolvedModel] = useState<ThemeModelRef | null>(null);
	const turns = useRef(new DraftTurns());
	const fileRef = useRef<HTMLInputElement>(null);

	const { models: configuredModels, providers, error: modelsError, reload: reloadModels } = useConfiguredModels();
	const { picks } = useModelPicks();
	const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
	const choice = useMemo(
		() =>
			buildThemeModelChoice({
				models: configuredModels.map((m) => ({ provider: m.provider, id: m.id, name: m.name, providerName: m.providerName, input: m.input })),
				providers: providers.map((p) => ({ id: p.id, name: p.name })),
				agentModel: agent?.model ?? null,
				agentExplicit: !!(agent?.model_provider && agent?.model_id),
				hasImages: images.length > 0,
			}),
		[configuredModels, providers, agent?.model, agent?.model_provider, agent?.model_id, images.length],
	);
	const selectedModel = picked ?? choice.initial;
	const blockedByVision = images.length > 0 && refVisionStatus(selectedModel, choice.options) !== true;
	const noModel = !selectedModel;

	useEffect(() => {
		if (!open) return;
		const start = initial ?? createStarterManifest();
		setDraft(start);
		setHistory([]);
		setJsonText(JSON.stringify(start, null, 2));
		setJsonErrors([]);
		setFullPreview(false);
		setSaveErr("");
		setAiErrors([]);
		setAiText("");
		setVisionHint(false);
		setPicked(null);
		setResolvedModel(null);
		setTab("visual");
		void fetchThemeSchema().then(setSchema);
	}, [open, initial]);

	// 实时把草稿 CSS 注入给右侧浅+深缩略卡片使用
	useEffect(() => {
		if (!open || typeof document === "undefined") return;
		let el = document.getElementById(STUDIO_PREVIEW_STYLE_ID) as HTMLStyleElement | null;
		if (!el) {
			el = document.createElement("style");
			el.id = STUDIO_PREVIEW_STYLE_ID;
			document.head.appendChild(el);
		}
		el.textContent = manifestToCss(draft);
		return () => el?.remove();
	}, [open, draft]);

	// 开启全屏实时预览时实时同步到整个页面（绝不覆盖 localStorage）
	useEffect(() => {
		if (!open || !fullPreview) return;
		startGlobalThemePreview(draft, "主题工作台", { syncServer: true });
	}, [open, fullPreview, draft]);

	// 弹窗关闭或卸载时清理全屏预览和在飞请求
	const handleClose = () => {
		turns.current.cancel();
		setAiBusy(false);
		if (fullPreview) {
			clearGlobalThemePreview(true, { syncServer: true });
			setFullPreview(false);
		}
		onClose();
	};
	useEffect(() => {
		if (!open) {
			turns.current.cancel();
			setAiBusy(false);
		}
	}, [open]);

	const validation = useMemo(() => validateThemeManifestCompat(draft), [draft]);
	const warnings = validation.warnings;
	const previewDef = useMemo(() => themeDefFromManifest(draft), [draft]);

	const updateDraft = (next: ThemeManifestV1, pushHistory = false) => {
		if (pushHistory) setHistory((h) => [...h.slice(-15), draft]);
		setDraft(next);
		setJsonText(JSON.stringify(next, null, 2));
		setJsonErrors([]);
		setSaveErr("");
	};

	const toggleFullPreview = () => {
		if (fullPreview) {
			clearGlobalThemePreview(true, { syncServer: true });
			setFullPreview(false);
		} else {
			setFullPreview(true);
		}
	};

	const handleJsonInput = (raw: string) => {
		setJsonText(raw);
		try {
			const parsed: unknown = JSON.parse(raw);
			const r = validateThemeManifestCompat(parsed);
			if (r.ok) {
				setDraft(r.manifest);
				setJsonErrors([]);
			} else {
				setJsonErrors(r.errors.map((e) => (e.path ? `${e.path}：${e.message}` : e.message)));
			}
		} catch (e) {
			setJsonErrors([`JSON 语法错误：${e instanceof Error ? e.message : String(e)}`]);
		}
	};

	const doGenerate = async () => {
		if (!onThemeDraft || !prompt.trim()) return;
		const { turnId, signal } = turns.current.begin();
		setAiBusy(true);
		setAiErrors([]);
		setVisionHint(false);
		try {
			const req: ThemeDraftRequest = { turnId, prompt: prompt.trim(), previousManifest: draft };
			if (agentId) req.agentId = agentId;
			if (selectedModel) req.model = { provider: selectedModel.provider, id: selectedModel.id };
			if (images.length) req.images = images;
			const res = await onThemeDraft(req, { signal });
			if (!turns.current.isCurrent(turnId)) return;
			setResolvedModel(res.model ?? null);
			if (res.ok) {
				setAiText(res.text);
				updateDraft(res.manifest, true);
				setFullPreview(true);
			} else {
				setAiErrors(res.errors.map((e) => (e.path ? `${e.path}：${e.message}` : e.message)));
				setVisionHint(!!res.visionUnsupported);
				setAiText(res.text ?? "");
			}
		} catch (e) {
			if (signal.aborted || !turns.current.isCurrent(turnId)) return;
			setAiErrors([e instanceof Error ? e.message : String(e)]);
		} finally {
			if (turns.current.finish(turnId)) setAiBusy(false);
		}
	};

	const doUndo = () => {
		if (!history.length) return;
		const prev = history[history.length - 1];
		setHistory((h) => h.slice(0, -1));
		setDraft(prev);
		setJsonText(JSON.stringify(prev, null, 2));
		setJsonErrors([]);
	};

	const doSave = async (asNew: boolean) => {
		const target = asNew ? { ...draft, id: newThemeId(), name: `${draft.name} 副本`.slice(0, 24) } : draft;
		const r = validateThemeManifestCompat(target);
		if (!r.ok) {
			setSaveErr(r.errors.map((e) => (e.path ? `${e.path}：${e.message}` : e.message)).join("；"));
			return;
		}
		setSaving(true);
		setSaveErr("");
		const saved = await saveThemeToServer(r.manifest, isExisting && !asNew);
		setSaving(false);
		if (!saved.ok) {
			setSaveErr(saved.errors.map((e) => (e.path ? `${e.path}：${e.message}` : e.message)).join("；"));
			return;
		}
		if (fullPreview) {
			clearGlobalThemePreview(false, { syncServer: true });
			setFullPreview(false);
		}
		setAppearance({ skin: customSkinId(saved.manifest.id), accent: "" });
		void useThemeLibrary.getState().refresh();
		onSaved?.(saved.manifest);
		onClose();
	};

	const doImportFile = async (file: File) => {
		const raw = await file.text();
		handleJsonInput(raw);
		setTab("json");
	};

	const doExport = () => {
		const json = exportCustomTheme(stripReferenceImages(draft));
		const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = `theme-${draft.name || draft.id}.json`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 30_000);
	};

	const copySpec = async () => {
		if (await copyText(buildThemeSpecPrompt(schema, draft))) {
			setCopiedSpec(true);
			setTimeout(() => setCopiedSpec(false), 1800);
		}
	};

	const copyDir = async () => {
		if (themesDir && (await copyText(themesDir))) {
			setCopiedDir(true);
			setTimeout(() => setCopiedDir(false), 1800);
		}
	};

	const allErrors = [...jsonErrors, ...aiErrors, ...(saveErr ? [saveErr] : []), ...(!validation.ok ? validation.errors.map((e) => (e.path ? `${e.path}：${e.message}` : e.message)) : [])];

	return (
		<Modal open={open} onClose={handleClose} title="主题工作台" wide testId="theme-designer">
			<div className="flex flex-col gap-5 p-5 lg:flex-row">
				{/* 左侧：3 个清晰页签 */}
				<div className="min-w-0 flex-1 space-y-4">
					<div className="flex flex-wrap items-center gap-1.5 border-b border-line pb-3" role="tablist" aria-label="主题编辑方式">
						{(
							[
								["visual", "可视化调色", Palette],
								["ai", "AI 生成", Sparkles],
								["json", "开发者 / JSON", Code2],
							] as const
						).map(([id, label, Icon]) => (
							<button
								key={id}
								type="button"
								role="tab"
								aria-selected={tab === id}
								data-testid={`theme-studio-tab-${id}`}
								onClick={() => setTab(id)}
								className={cx("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium", tab === id ? "bg-accent text-accent-fg" : "text-mut hover:bg-hover hover:text-fg")}
							>
								<Icon size={14} /> {label}
							</button>
						))}
						<Button size="sm" variant={fullPreview ? "primary" : "outline"} className="ml-auto" onClick={toggleFullPreview} data-testid="theme-full-preview">
							{fullPreview ? <EyeOff size={13} /> : <Eye size={13} />}
							{fullPreview ? "退出全屏预览" : "套用全屏预览"}
						</Button>
					</div>

					{tab === "visual" && <ThemeStudioVisual draft={draft} editMode={editMode} onEditMode={setEditMode} onChange={(next) => updateDraft(next)} />}

					{tab === "ai" && (
						<div className="space-y-3">
							<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
								<span className="text-mut">用一句话描述风格或附参考图，AI 自动生成浅+深双模式主题。</span>
								{choice.options.length > 0 ? (
									<ModelPickerButton
										testid="theme-model-picker"
										models={configuredModels}
										providers={providers}
										picks={picks}
										value={selectedModel ? { provider: selectedModel.provider, id: selectedModel.id } : null}
										text={selectedModel ? themeModelButtonText(selectedModel, choice.options, { defaultPrefix: !picked && choice.source === "default" }) : "选择模型"}
										onPick={(m) => setPicked({ provider: m.provider, id: m.id })}
									/>
								) : (
									<Button size="sm" variant="outline" onClick={onOpenModels}>去配置模型</Button>
								)}
							</div>
							{modelsError && (
								<div className="flex items-center gap-2 text-xs text-red-500">
									<span>读取模型列表失败：{modelsError}</span>
									<button type="button" className="underline" onClick={() => void reloadModels()}>重试</button>
								</div>
							)}
							<textarea
								className="pa-input min-h-[84px] w-full resize-y py-2 text-sm"
								placeholder="例如：像 Notion 一样干净的纯白与极夜黑，微弱灰线，克制蓝强调色…"
								value={prompt}
								onChange={(e) => setPrompt(e.target.value)}
								data-testid="theme-prompt"
							/>
							{uploadFn && <ThemeImagePicker value={images} onChange={setImages} uploadFn={uploadFn} />}
							{!onThemeDraft && (
								<div className="rounded-xl border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300" data-testid="theme-ai-offline">
									AI 生成需要先配置一个助理与可用模型；你仍可直接使用「可视化调色」或「开发者 / JSON」。
								</div>
							)}
							{visionHint && <div className="rounded-xl border border-line bg-hover px-3 py-2 text-xs text-mut">所选模型不支持看图：请换一个支持识图的模型，或移除参考图只用文字描述。</div>}
							{resolvedModel && <div className="text-[11px] text-mut2">本次使用模型：{themeModelButtonText(resolvedModel, choice.options)}</div>}
							{aiText && <p className="text-xs text-mut">{aiText}</p>}
							<div className="flex flex-wrap gap-2">
								<Button variant="primary" size="sm" onClick={() => void doGenerate()} disabled={aiBusy || !onThemeDraft || !prompt.trim() || noModel || blockedByVision} data-testid="theme-generate">
									{aiBusy ? <Loader2 size={14} className="animate-spin" /> : history.length ? <Wand2 size={14} /> : <Sparkles size={14} />}
									{history.length ? "继续修改" : "生成主题"}
								</Button>
								<Button size="sm" variant="outline" onClick={doUndo} disabled={aiBusy || !history.length} data-testid="theme-undo">
									<Undo2 size={14} /> 上一版
								</Button>
							</div>
						</div>
					)}

					{tab === "json" && (
						<div className="space-y-3">
							{themesDir && (
								<div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-hover/40 px-3 py-2 text-xs">
									<FolderOpen size={14} className="shrink-0 text-mut" />
									<div className="min-w-0 flex-1">
										<div className="font-medium text-fg">本机主题目录（放入 .json 文件自动热更新）</div>
										<div className="truncate font-mono text-[11px] text-mut" title={themesDir} data-testid="theme-dir-path">{themesDir}</div>
									</div>
									<Button size="sm" variant="outline" onClick={() => void copyDir()} data-testid="theme-copy-dir">
										{copiedDir ? <Check size={13} /> : <Copy size={13} />} {copiedDir ? "已复制" : "复制目录路径"}
									</Button>
								</div>
							)}
							<div className="flex flex-wrap items-center gap-2">
								<Button size="sm" variant="outline" onClick={() => void copySpec()} data-testid="theme-copy-spec">
									{copiedSpec ? <Check size={13} /> : <Copy size={13} />}
									{copiedSpec ? "已复制规范与模板" : "复制主题规范与模板（可发给任意 AI）"}
								</Button>
								<Button size="sm" variant="outline" onClick={() => fileRef.current?.click()} data-testid="theme-import">
									<Upload size={13} /> 导入 JSON
								</Button>
								<input ref={fileRef} type="file" accept="application/json,.json" hidden data-testid="theme-import-input" onChange={(e) => (e.target.files?.[0] && void doImportFile(e.target.files[0]), (e.target.value = ""))} />
								<Button size="sm" variant="outline" onClick={doExport} data-testid="theme-export">
									<Download size={13} /> 导出 JSON
								</Button>
								<Help>导出 JSON 默认不含参考图。直接编辑下方 JSON 会即时校验并同步到右侧浅+深双预览。</Help>
							</div>
							<textarea
								className="pa-input min-h-[260px] w-full resize-y py-2 font-mono text-xs leading-relaxed"
								value={jsonText}
								onChange={(e) => handleJsonInput(e.target.value)}
								spellCheck={false}
								aria-label="主题 JSON"
								data-testid="theme-json-editor"
							/>
						</div>
					)}

					{allErrors.length > 0 && (
						<ul className="space-y-0.5 rounded-xl border border-red-300/60 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300" data-testid="theme-errors">
							{allErrors.map((e, i) => <li key={i}>{e}</li>)}
						</ul>
					)}
					{warnings.length > 0 && (
						<ul className="space-y-0.5 rounded-xl border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300" data-testid="theme-warnings">
							{warnings.map((w, i) => <li key={i}>{w}</li>)}
						</ul>
					)}

					<div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
						<Button variant="primary" disabled={saving || !validation.ok || jsonErrors.length > 0} onClick={() => void doSave(false)} data-testid="theme-apply">
							{saving && <Loader2 size={14} className="animate-spin" />}
							保存并应用
						</Button>
						{isExisting && (
							<Button variant="outline" disabled={saving || !validation.ok || jsonErrors.length > 0} onClick={() => void doSave(true)} data-testid="theme-save-as">
								另存为新主题
							</Button>
						)}
						<Button variant="ghost" onClick={handleClose} className="ml-auto" data-testid="theme-cancel">
							取消
						</Button>
					</div>
				</div>

				{/* 右侧：常驻浅色 + 深色双模式实时缩略预览 */}
				<div className="w-full shrink-0 space-y-3 lg:w-72">
					<div className="text-xs font-medium text-mut">双模式实时预览</div>
					<div className="space-y-1.5">
						<div className="text-[11px] text-mut2">浅色模式</div>
						<div className="overflow-hidden rounded-xl border border-line">
							<ThemePreview theme={previewDef} mode="light" />
						</div>
					</div>
					<div className="space-y-1.5">
						<div className="text-[11px] text-mut2">深色模式</div>
						<div className="overflow-hidden rounded-xl border border-line">
							<ThemePreview theme={previewDef} mode="dark" />
						</div>
					</div>
				</div>
			</div>
		</Modal>
	);
}
