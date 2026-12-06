/**
 * 全新「+ 添加渠道」统一引导弹窗 + 自定义 2 步向导（同时供 Onboarding 复用）。
 */
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Image, Loader2, Search, Server } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { CustomModel, CustomProviderMeta, CustomProviderPreset, Provider } from "../types";
import { ModelPreviewChips } from "./ChannelAddModels";
import { API_SHORT, useChannelPresets } from "./CustomProvider";
import { ImageProviderForm, type ImageModelsData } from "./ImageModels";
import { ProviderSetup } from "./Models";
import { ServiceIcon } from "./OfficialChannelDetail";
import { Badge, Button, cx, Input, Modal, Select } from "./ui";

const DEFAULT_API_OPTIONS = [
	{ id: "openai-completions", label: "OpenAI 兼容（推荐）" },
	{ id: "auto", label: "智能自动识别（多协议中转）" },
	{ id: "openai-responses", label: "OpenAI Responses" },
	{ id: "anthropic-messages", label: "Anthropic Messages" },
	{ id: "google-generative-ai", label: "Google Gemini" },
];

/** 2 步向导主体：新建自定义渠道（可预填常用服务商模板；Onboarding 也直接复用此向导）。 */
export function CustomChannelWizard({
	apis,
	preset,
	onSaved,
	onBack,
}: {
	apis: { id: string; label: string }[];
	preset?: CustomProviderPreset | null;
	onSaved: (meta: CustomProviderMeta) => void;
	onBack?: () => void;
}) {
	const apiOptions = apis.length ? apis.map((a) => ({ value: a.id, label: API_SHORT[a.id] ?? a.label })) : DEFAULT_API_OPTIONS.map((a) => ({ value: a.id, label: a.label }));
	const [step, setStep] = useState<1 | 2>(1);
	const [name, setName] = useState(preset?.name ?? "");
	const [apiType, setApiType] = useState(preset?.api ?? "openai-completions");
	const [baseUrl, setBaseUrl] = useState(preset?.baseUrl ?? "");
	const [apiKey, setApiKey] = useState("");
	const [noKey, setNoKey] = useState(!!preset?.noKey);
	const [apiTouched, setApiTouched] = useState(!!preset);
	const [fetched, setFetched] = useState<CustomModel[]>([]);
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	const [pickMode, setPickMode] = useState<"list" | "paste">("list");
	const [pasteText, setPasteText] = useState("");
	const [search, setSearch] = useState("");
	const [busy, setBusy] = useState<"" | "fetch" | "save">("");
	const [err, setErr] = useState("");
	const keyInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (preset && !preset.noKey) keyInputRef.current?.focus();
	}, [preset]);

	const guessFromUrl = async (url: string) => {
		if (!url.trim() || preset) return;
		const g = await api<{ api?: string; name?: string }>(`/api/models/custom/guess?url=${encodeURIComponent(url)}`).catch(() => ({}) as { api?: string; name?: string });
		if (g.api && !apiTouched && apiOptions.some((a) => a.value === g.api)) setApiType(g.api);
		if (g.name) setName((cur) => cur || g.name!);
	};

	const validateStep1 = () => {
		if (!name.trim()) return "请填写渠道名称";
		if (!baseUrl.trim()) return "请填写接口地址（Base URL）";
		if (!noKey && !apiKey.trim()) return "请填写 API Key（本地模型可勾选「无需 Key」）";
		return "";
	};

	const goFetch = async () => {
		const msg = validateStep1();
		if (msg) return setErr(msg);
		setBusy("fetch");
		setErr("");
		try {
			const r = await api<{ models: CustomModel[] }>("/api/models/custom/fetch-models", {
				method: "POST",
				json: { api: apiType, baseUrl: baseUrl.trim(), apiKey: noKey ? undefined : apiKey.trim() },
			});
			const list = Array.isArray(r?.models) ? r.models : [];
			setFetched(list);
			setSelectedIds(list.length <= 8 ? list.map((m) => m.id) : []);
			setPickMode(list.length ? "list" : "paste");
			setStep(2);
		} catch (e) {
			setErr(`获取模型失败：${e instanceof Error ? e.message : String(e)}（也可直接点「手动填写模型」）`);
		} finally {
			setBusy("");
		}
	};

	const goManual = () => {
		const msg = validateStep1();
		if (msg) return setErr(msg);
		setErr("");
		setPickMode("paste");
		setStep(2);
	};

	const filtered = useMemo(() => {
		const kw = search.trim().toLowerCase();
		return fetched.filter((m) => !kw || m.id.toLowerCase().includes(kw));
	}, [fetched, search]);

	const toggleSelectAllFiltered = () => {
		const ids = filtered.map((m) => m.id);
		const allIn = ids.length > 0 && ids.every((id) => selectedIds.includes(id));
		setSelectedIds((cur) => (allIn ? cur.filter((id) => !ids.includes(id)) : Array.from(new Set([...cur, ...ids]))));
	};

	const pastedIds = useMemo(() => Array.from(new Set(pasteText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))), [pasteText]);

	const chosenModels: CustomModel[] = useMemo(() => {
		if (pickMode === "paste") {
			const map = new Map(fetched.map((m) => [m.id, m]));
			return pastedIds.map((id) => map.get(id) ?? { id });
		}
		const sel = new Set(selectedIds);
		return fetched.filter((m) => sel.has(m.id));
	}, [pickMode, fetched, selectedIds, pastedIds]);

	const finish = async () => {
		if (!chosenModels.length) return setErr("请至少选择或输入 1 个模型");
		setBusy("save");
		setErr("");
		try {
			const saved = await api<CustomProviderMeta>("/api/models/custom", {
				method: "POST",
				json: {
					name: name.trim(),
					api: apiType,
					baseUrl: baseUrl.trim(),
					apiKey: noKey ? undefined : apiKey.trim(),
					noKey,
					models: chosenModels.map(({ apiEffective: _a, baseUrlEffective: _b, effectiveCapability: _c, ...m }) => m),
				},
			});
			onSaved(saved);
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy("");
		}
	};

	if (step === 1) {
		return (
			<div className="space-y-4" data-testid="custom-wizard-step1">
				<div className="flex items-center gap-2">
					{onBack && (
						<Button size="sm" variant="ghost" onClick={onBack}>
							<ArrowLeft size={14} /> 返回
						</Button>
					)}
					<div className="text-sm font-semibold">{preset ? `配置 ${preset.name}` : "添加自定义中转站"}</div>
					<span className="ml-auto text-xs text-mut2">第 1 / 2 步 · 连接信息</span>
				</div>
				<div className="grid gap-3 sm:grid-cols-2">
					<label className="space-y-1">
						<span className="text-xs font-medium text-mut">渠道名称</span>
						<Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 我的中转站 / DeepSeek" data-testid="wizard-name" />
					</label>
					<label className="space-y-1">
						<span className="text-xs font-medium text-mut">接口格式</span>
						<Select value={apiType} ariaLabel="接口格式" testId="wizard-api" options={apiOptions} onChange={(v) => (setApiType(v), setApiTouched(true))} className="w-full" />
					</label>
				</div>
				<label className="block space-y-1">
					<span className="text-xs font-medium text-mut">接口地址（Base URL）</span>
					<Input
						value={baseUrl}
						onChange={(e) => setBaseUrl(e.target.value)}
						onBlur={(e) => void guessFromUrl(e.target.value)}
						placeholder="https://api.example.com/v1"
						data-testid="wizard-url"
					/>
				</label>
				<div className="space-y-1">
					<div className="flex items-center justify-between">
						<span className="text-xs font-medium text-mut">API Key</span>
						<label className="flex items-center gap-1.5 text-xs text-mut">
							<input type="checkbox" checked={noKey} onChange={(e) => setNoKey(e.target.checked)} data-testid="wizard-nokey" /> 无需 Key（本机模型）
						</label>
					</div>
					<Input
						ref={keyInputRef}
						type="password"
						autoComplete="off"
						disabled={noKey}
						value={apiKey}
						onChange={(e) => setApiKey(e.target.value)}
						placeholder={noKey ? "本机服务无需填写 Key" : "粘贴你的 sk-... 密钥（仅加密保存在本机）"}
						data-testid="wizard-key"
					/>
				</div>
				{err && <p className="text-xs text-red-500 [overflow-wrap:anywhere]" role="alert">{err}</p>}
				<div className="flex flex-wrap items-center justify-end gap-2 pt-1">
					<Button variant="outline" disabled={busy !== ""} onClick={goManual} data-testid="wizard-manual">
						手动填写模型
					</Button>
					<Button variant="primary" disabled={busy !== ""} onClick={() => void goFetch()} data-testid="wizard-next">
						{busy === "fetch" ? <Loader2 size={14} className="animate-spin" /> : <ArrowRight size={14} />}
						下一步：获取模型
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-3" data-testid="custom-wizard-step2">
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" variant="ghost" onClick={() => (setStep(1), setErr(""))}>
					<ArrowLeft size={14} /> 修改连接
				</Button>
				<div className="text-sm font-semibold">{name}</div>
				<span className="ml-auto text-xs text-mut2">第 2 / 2 步 · 选择模型</span>
			</div>

			<div className="flex flex-wrap items-center gap-2">
				{fetched.length > 0 && (
					<div className="flex rounded-lg bg-hover p-0.5 text-xs">
						<button type="button" onClick={() => setPickMode("list")} className={cx("rounded-md px-2.5 py-1", pickMode === "list" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")}>
							从列表勾选（{fetched.length}）
						</button>
						<button type="button" onClick={() => setPickMode("paste")} className={cx("rounded-md px-2.5 py-1", pickMode === "paste" ? "bg-card font-medium text-fg shadow-xs" : "text-mut")}>
							批量粘贴模型 ID
						</button>
					</div>
				)}
				{pickMode === "list" && fetched.length > 0 && (
					<>
						<div className="relative min-w-[160px] flex-1">
							<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
							<Input placeholder="搜索模型…" value={search} onChange={(e) => setSearch(e.target.value)} className="!h-8 !pl-7 !text-xs" data-testid="wizard-model-search" />
						</div>
						<Button size="sm" variant="outline" onClick={toggleSelectAllFiltered} data-testid="wizard-select-all">
							全选当前筛选
						</Button>
					</>
				)}
			</div>

			{pickMode === "list" && fetched.length > 0 ? (
				<div className="max-h-[42dvh] divide-y divide-line overflow-y-auto rounded-xl border border-line" data-testid="wizard-model-list">
					{filtered.map((m) => {
						const on = selectedIds.includes(m.id);
						return (
							<label key={m.id} className={cx("flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-xs transition hover:bg-hover/60", on && "bg-accent-soft")}>
								<input type="checkbox" checked={on} onChange={(e) => setSelectedIds((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))} />
								<span className="min-w-0 flex-1 truncate font-mono text-fg" title={m.id}>{m.id}</span>
								<ModelPreviewChips m={m} />
							</label>
						);
					})}
					{!filtered.length && <div className="p-3 text-xs text-mut">没有匹配的模型</div>}
				</div>
			) : (
				<div className="space-y-1.5">
					<p className="text-xs text-mut">每行粘贴一个模型 ID（也支持逗号分隔），保存后随时可继续补充和调整能力。</p>
					<textarea
						className="pa-input min-h-[140px] w-full resize-y py-2 font-mono text-xs"
						placeholder={"gpt-4o\nclaude-sonnet-4-5\ndeepseek-reasoner"}
						value={pasteText}
						onChange={(e) => setPasteText(e.target.value)}
						data-testid="wizard-paste-input"
					/>
				</div>
			)}

			{err && <p className="text-xs text-red-500 [overflow-wrap:anywhere]" role="alert">{err}</p>}
			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
				<span className="text-xs text-mut">已选 {chosenModels.length} 个模型</span>
				<Button variant="primary" disabled={busy === "save" || !chosenModels.length} onClick={() => void finish()} data-testid="wizard-finish">
					{busy === "save" ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
					完成添加
				</Button>
			</div>
		</div>
	);
}

/** 统一「+ 添加渠道」引导弹窗：自定义中转站 + 常用服务商模板 + 官方服务与账号登录 + 独立生图入口。 */
export function AddChannelModal({
	open,
	onClose,
	initialPreset,
	official,
	apis,
	images,
	onCreated,
}: {
	open: boolean;
	onClose: () => void;
	initialPreset?: CustomProviderPreset | null;
	official: Provider[];
	apis: { id: string; label: string }[];
	images: ImageModelsData | null;
	onCreated: (selectedId?: string) => void;
}) {
	const presets = useChannelPresets();
	const [view, setView] = useState<"home" | "custom" | "official" | "image">("home");
	const [preset, setPreset] = useState<CustomProviderPreset | null>(null);
	const [pickedOfficial, setPickedOfficial] = useState<Provider | null>(null);
	const [q, setQ] = useState("");

	useEffect(() => {
		if (!open) return;
		if (initialPreset) {
			setPreset(initialPreset);
			setView("custom");
		} else {
			setPreset(null);
			setView("home");
		}
		setPickedOfficial(null);
		setQ("");
	}, [open, initialPreset]);

	const builtins = useMemo(() => {
		const kw = q.trim().toLowerCase();
		return official
			.filter((p) => !p.custom && p.id !== "mock" && (!kw || `${p.name} ${p.id}`.toLowerCase().includes(kw)))
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
	}, [official, q]);

	return (
		<Modal open={open} onClose={onClose} title="添加渠道" wide testId="add-service">
			<div className="p-5">
				{view === "home" && (
					<div className="space-y-5">
						{/* 1. 最突出入口：自定义中转站 */}
						<button
							type="button"
							onClick={() => (setPreset(null), setView("custom"))}
							data-testid="add-custom-relay"
							className="flex w-full items-center gap-3.5 rounded-2xl border border-accent/40 bg-accent-soft p-4 text-left transition hover:border-accent"
						>
							<span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-fg">
								<Server size={20} />
							</span>
							<span className="min-w-0 flex-1">
								<span className="flex items-center gap-2 text-sm font-semibold text-fg">
									自定义中转站 / 兼容接口
									<Badge tone="accent">推荐</Badge>
								</span>
								<span className="mt-0.5 block text-xs text-mut">适配 One-API、New-API、企业网关或任意 OpenAI / Anthropic / Gemini 兼容地址，两步完成。</span>
							</span>
							<ArrowRight size={16} className="shrink-0 text-mut" />
						</button>

						{/* 2. 常用服务商快捷模板 */}
						<section className="space-y-2">
							<div className="text-xs font-semibold text-fg">常用服务商快捷模板（已预填地址，粘贴 Key 即可）</div>
							<div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-5" data-testid="channel-presets-grid">
								{presets.map((p) => (
									<button
										key={p.id}
										type="button"
										onClick={() => (setPreset(p), setView("custom"))}
										data-testid={`channel-preset-${p.id}`}
										className="flex min-w-0 flex-col rounded-xl border border-line bg-card px-3 py-2.5 text-left transition hover:border-accent hover:bg-hover/50"
									>
										<span className="truncate text-xs font-semibold text-fg">{p.name}</span>
										<span className="mt-0.5 truncate text-[11px] text-mut2">{p.description ?? p.tagline ?? (p.noKey ? "本机免 Key" : "填 Key 即用")}</span>
									</button>
								))}
							</div>
						</section>

						{/* 3. 官方服务与账号登录 */}
						<section className="space-y-2">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-xs font-semibold text-fg">官方服务与账号登录</span>
								<div className="relative min-w-[180px]">
									<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
									<Input placeholder="搜索官方服务…" value={q} onChange={(e) => setQ(e.target.value)} className="!h-8 !pl-7 !text-xs" data-testid="add-service-official-search" />
								</div>
							</div>
							<div className="grid max-h-52 grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2" data-testid="add-service-official-grid">
								{builtins.map((p) => (
									<button
										key={p.id}
										type="button"
										onClick={() => (setPickedOfficial(p), setView("official"))}
										data-testid={`official-provider-${p.id}`}
										className="flex items-center gap-2.5 rounded-xl border border-line p-2.5 text-left transition hover:border-accent"
									>
										<ServiceIcon provider={{ id: p.id, name: p.name, kind: "builtin" }} size="sm" />
										<span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{p.name}</span>
										{p.configured ? <CheckCircle2 size={14} className="shrink-0 text-emerald-500" /> : <span className="shrink-0 text-[11px] text-mut2">{p.oauth ? "账号登录" : "API Key"}</span>}
									</button>
								))}
							</div>
						</section>

						{images && (
							<div className="flex justify-end border-t border-line pt-3">
								<button type="button" onClick={() => setView("image")} className="inline-flex items-center gap-1.5 text-xs text-mut hover:text-fg" data-testid="add-standalone-image">
									<Image size={13} /> 添加独立生图服务
								</button>
							</div>
						)}
					</div>
				)}

				{view === "custom" && (
					<CustomChannelWizard
						apis={apis}
						preset={preset}
						onBack={() => (setPreset(null), setView("home"))}
						onSaved={(m) => {
							onCreated(m.id);
							onClose();
						}}
					/>
				)}

				{view === "official" && pickedOfficial && (
					<div className="space-y-3">
						<div className="flex items-center gap-2">
							<Button size="sm" variant="ghost" onClick={() => setView("home")} data-testid="official-back">
								<ArrowLeft size={14} /> 返回
							</Button>
							<ServiceIcon provider={{ id: pickedOfficial.id, name: pickedOfficial.name, kind: "builtin" }} size="sm" />
							<span className="text-sm font-semibold">{pickedOfficial.name}</span>
						</div>
						<div className="rounded-xl border border-line p-3.5" data-testid={`official-login-${pickedOfficial.id}`}>
							<ProviderSetup
								provider={pickedOfficial}
								onUpdated={pickedOfficial.id === "openai-codex" ? () => onCreated(pickedOfficial.id) : undefined}
								onConfigured={() => {
									onCreated(pickedOfficial.id);
									onClose();
								}}
							/>
						</div>
						{pickedOfficial.id === "openai-codex" && (
							<div className="flex justify-end">
								<Button variant="primary" size="sm" onClick={() => { onCreated(pickedOfficial.id); onClose(); }} data-testid="codex-wizard-done">
									完成
								</Button>
							</div>
						)}
					</div>
				)}

				{view === "image" && images && (
					<div className="space-y-3">
						<div className="flex items-center gap-2">
							<Button size="sm" variant="ghost" onClick={() => setView("home")}>
								<ArrowLeft size={14} /> 返回
							</Button>
							<span className="text-sm font-semibold">添加独立生图服务</span>
						</div>
						<ImageProviderForm
							data={images}
							onDone={() => {
								onCreated();
								onClose();
							}}
							onCancel={() => setView("home")}
						/>
					</div>
				)}
			</div>
		</Modal>
	);
}
