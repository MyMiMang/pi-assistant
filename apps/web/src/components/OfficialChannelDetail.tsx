/**
 * 官方内置渠道 / 独立生图渠道右侧详情，以及渠道图标、生图适配、语音识别适配、连接测试等共用子组件。
 */
import { Activity, CheckCircle2, Loader2, Pencil, Plus, Search, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { ModelCapability, ModelType, Provider, RegistryModel, RegistryProvider } from "../types";
import { ImageProviderForm, type ImageModelsData } from "./ImageModels";
import { ProviderSetup } from "./Models";
import { StrengthTags, useModelStrengths } from "./ModelStrengths";
import { PROVIDER_ICONS } from "./provider-icons";
import { Badge, Button, cx, Help, Input, Select } from "./ui";

const CAP_LABEL: Record<ModelCapability, string> = { chat: "对话", vision: "识图", image: "生图", classifier: "分类器" };
const TYPE_LABEL: Record<ModelType, string> = { chat: "对话", image: "生图", classifier: "分类器" };

function initials(name: string) {
	const ascii = name.trim().match(/[A-Za-z0-9]+/g) ?? [];
	if (ascii.length >= 2) return ((ascii[0]?.[0] ?? "") + (ascii[ascii.length - 1]?.[0] ?? "")).toUpperCase();
	const one = ascii[0];
	if (one && one.length >= 2) return one.slice(0, 2).toUpperCase();
	const chars = [...name.trim()].filter((c) => c.trim());
	return ((chars[0] ?? "") + (chars[chars.length - 1] ?? "")).toUpperCase();
}

export function ServiceIcon({ provider, size = "md" }: { provider: Pick<RegistryProvider, "id" | "name" | "kind">; size?: "sm" | "md" }) {
	const box = size === "sm" ? "size-7 rounded-lg text-[11px]" : "size-9 rounded-xl text-xs";
	const svgSize = size === "sm" ? "[&>svg]:size-4" : "[&>svg]:size-5";
	const brand = provider.kind === "builtin" ? PROVIDER_ICONS[provider.id] : undefined;
	if (brand) {
		return (
			<span
				aria-hidden
				className={cx("flex shrink-0 items-center justify-center border border-line bg-card text-fg", box, svgSize)}
				data-testid="service-icon"
				data-service-icon={provider.id}
				data-service-icon-kind="brand"
				dangerouslySetInnerHTML={{ __html: brand }}
			/>
		);
	}
	return (
		<span
			aria-hidden
			className={cx("flex shrink-0 items-center justify-center border border-line bg-hover font-semibold text-mut", box)}
			data-testid="service-icon"
			data-service-icon={provider.id}
			data-service-icon-kind={provider.kind}
		>
			{initials(provider.name)}
		</span>
	);
}

/** 生图适配：把本服务的生图模型绑定到同一个 provider（keyFrom），不新建第二套 Key。 */
export function ImageAdapterSection({ provider, images, onReload }: { provider: RegistryProvider; images: ImageModelsData | null; onReload: () => void }) {
	const [editing, setEditing] = useState(false);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	if (provider.kind !== "custom" || !images) return null;
	const bound = images.providers.find((p) => p.keyFrom === provider.id);
	const imageModelIds = provider.models.filter((m) => m.capabilities.includes("image") && m.type === "chat").map((m) => m.id);
	if (!bound && !imageModelIds.length) return null;
	const bind = async () => {
		setBusy(true);
		setErr("");
		try {
			await api("/api/image-models/providers", { method: "POST", json: { kind: "openai", name: provider.name, baseUrl: provider.baseUrl, keyFrom: provider.id, models: imageModelIds } });
			onReload();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const unbind = async () => {
		if (!bound) return;
		setBusy(true);
		setErr("");
		try {
			await api(`/api/image-models/providers/${bound.id}`, { method: "DELETE" });
			onReload();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	if (editing && images) return <ImageProviderForm data={images} initial={bound} onDone={() => (setEditing(false), onReload())} onCancel={() => setEditing(false)} />;
	return (
		<div className="space-y-1.5 rounded-xl border border-line p-3" data-testid={`image-adapter-section-${provider.id}`} data-bound={String(!!bound)}>
			<div className="flex flex-wrap items-center gap-2 text-xs">
				<span className="font-medium">生图适配</span>
				{bound ? (
					<span className="text-mut" data-testid={`image-adapter-bound-${provider.id}`}>已绑定（复用本服务 Key）：{bound.models.join("、")}</span>
				) : (
					<span className="text-mut2" data-testid={`image-adapter-unbound-${provider.id}`}>复用同一份 Key 绑定生图能力，无需单独填 Key。</span>
				)}
				<div className="ml-auto flex items-center gap-1.5">
					{!bound ? (
						<Button size="sm" variant="outline" disabled={busy} onClick={() => void bind()} data-testid={`image-adapter-bind-${provider.id}`}>
							{busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} 绑定生图
						</Button>
					) : (
						<>
							<Button size="sm" variant="ghost" onClick={() => setEditing(true)} data-testid={`image-adapter-edit-${provider.id}`}>
								<Pencil size={13} /> 编辑
							</Button>
							<Button size="sm" variant="ghost" className="text-red-600" disabled={busy} onClick={() => void unbind()} data-testid={`image-adapter-unbind-${provider.id}`}>
								解除绑定
							</Button>
						</>
					)}
				</div>
			</div>
			{err && <div className="text-[11px] text-red-600">{err}</div>}
		</div>
	);
}

interface AsrProvidersData {
	protocols: string[];
	providers: { provider: string; model: string; protocol?: string }[];
}

/** 语音识别（ASR）适配：复用本服务地址 / Key，只声明能力不新建第二套 Key。 */
export function AsrAdapterSection({ provider, onReload }: { provider: RegistryProvider; onReload: () => void }) {
	const [data, setData] = useState<AsrProvidersData | null>(null);
	const [model, setModel] = useState("");
	const [protocol, setProtocol] = useState("openai-audio-transcriptions");
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	useEffect(() => {
		api<AsrProvidersData>("/api/audio/asr/providers").then(setData).catch(() => setData(null));
	}, [provider.id]);
	if (provider.kind === "local" || provider.kind === "imagegen") return null;
	const mine = (data?.providers ?? []).filter((d) => d.provider === provider.id);
	const cloudProtocols = (data?.protocols ?? ["openai-audio-transcriptions"]).filter((p) => p !== "local-asr-http");
	const options = provider.models.map((m) => ({ value: m.id, label: m.type === "chat" ? m.id : `${m.id}（${TYPE_LABEL[m.type]}）` }));
	const save = async () => {
		const id = model.trim();
		if (!id) return;
		setBusy(true);
		setErr("");
		try {
			setData(await api<AsrProvidersData>("/api/audio/asr/providers", { method: "POST", json: { provider: provider.id, model: id, protocol, name: provider.name } }));
			setModel("");
			onReload();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const remove = async (m: string) => {
		setBusy(true);
		setErr("");
		try {
			setData(await api<AsrProvidersData>(`/api/audio/asr/providers/${encodeURIComponent(provider.id)}/${encodeURIComponent(m)}`, { method: "DELETE" }));
			onReload();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="space-y-2 rounded-xl border border-line p-3" data-testid={`asr-adapter-section-${provider.id}`} data-bound={String(mine.length > 0)}>
			<div className="flex items-center gap-1.5 text-xs font-medium text-fg">
				语音识别（ASR）声明
				<Help>只声明能力，真正启用在「设置 › 语音」里选。复用本渠道的地址与 Key，不新建第二套 Key。</Help>
			</div>
			{mine.length ? (
				<div className="space-y-1">
					{mine.map((d) => (
						<div key={d.model} className="flex items-center gap-2 text-xs" data-testid={`asr-bound-${provider.id}-${d.model}`}>
							<Badge tone="zinc">语音</Badge>
							<span className="min-w-0 flex-1 truncate font-mono">{d.model}</span>
							<button className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-red-600 hover:bg-hover" disabled={busy} onClick={() => void remove(d.model)} data-testid={`asr-unbind-${provider.id}-${d.model}`}>
								解除
							</button>
						</div>
					))}
				</div>
			) : (
				<div className="text-[11px] text-mut2">尚未添加语音识别模型</div>
			)}
			<div className="flex flex-wrap items-center gap-2">
				{options.length > 0 && <Select value={model} placeholder="从模型选…" ariaLabel="选择语音模型" options={options} onChange={setModel} className="max-w-[200px]" />}
				<Input placeholder="或填模型 ID（如 whisper-1）" value={model} onChange={(e) => setModel(e.target.value)} className="!h-8 min-w-[160px] flex-1 !text-xs" data-testid={`asr-model-input-${provider.id}`} />
				{cloudProtocols.length > 1 && <Select value={protocol} ariaLabel="语音协议" options={cloudProtocols.map((p) => ({ value: p, label: p }))} onChange={setProtocol} />}
				<Button size="sm" variant="outline" disabled={busy || !model.trim()} onClick={() => void save()} data-testid={`asr-bind-${provider.id}`}>
					{busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} 绑定
				</Button>
			</div>
			{err && <div className="text-[11px] text-red-600">{err}</div>}
		</div>
	);
}

/** 官方内置渠道 / 独立生图渠道详情页 */
export function OfficialChannelDetail({
	provider,
	official,
	images,
	strengths,
	onReload,
}: {
	provider: RegistryProvider;
	official?: Provider;
	images: ImageModelsData | null;
	strengths: ReturnType<typeof useModelStrengths>;
	onReload: () => void;
}) {
	const [q, setQ] = useState("");
	const [testModel, setTestModel] = useState(provider.models[0]?.id ?? "");
	const [testState, setTestState] = useState<"idle" | "running" | { ok: boolean; message: string; detail?: string }>("idle");
	const [editImage, setEditImage] = useState(false);
	const [openStrength, setOpenStrength] = useState<string | null>(null);

	useEffect(() => {
		setQ("");
		setTestState("idle");
		setEditImage(false);
		setOpenStrength(null);
		setTestModel(provider.models[0]?.id ?? "");
	}, [provider.id]);

	const filtered = useMemo(() => {
		const kw = q.trim().toLowerCase();
		return provider.models.filter((m) => !kw || `${m.id} ${m.name}`.toLowerCase().includes(kw));
	}, [provider.models, q]);

	const runTest = async () => {
		const target = testModel || provider.models[0]?.id;
		if (!target) return;
		setTestState("running");
		try {
			const r = await api<{ ok: boolean; message: string; detail?: string }>("/api/models/test", { method: "POST", json: { provider: provider.id, model: target } });
			setTestState({ ok: r.ok, message: r.message, detail: r.detail });
		} catch (e) {
			setTestState({ ok: false, message: e instanceof Error ? e.message : String(e) });
		}
	};

	const labels = strengths.data?.labels ?? [];

	return (
		<div className="space-y-4" data-testid={`official-detail-${provider.id}`}>
			{/* 头部 */}
			<div className="flex flex-wrap items-center gap-3 border-b border-line pb-3">
				<ServiceIcon provider={provider} />
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<h3 className="truncate text-base font-semibold">{provider.name}</h3>
						{provider.configured && <span className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400"><CheckCircle2 size={13} /> 已接入</span>}
						{provider.kind === "imagegen" && <Badge tone="zinc">独立生图</Badge>}
					</div>
					<div className="text-xs text-mut">{provider.models.length} 个可用模型</div>
				</div>
				{provider.models.length > 0 && provider.kind !== "imagegen" && (
					<div className="flex items-center gap-2">
						<Button size="sm" variant="outline" disabled={testState === "running"} onClick={() => void runTest()} data-testid={`service-test-run-${provider.id}`}>
							{testState === "running" ? <Loader2 size={13} className="animate-spin" /> : <Activity size={13} />} 测试连接
						</Button>
					</div>
				)}
			</div>

			{testState !== "idle" && testState !== "running" && (
				<div className={cx("flex items-start gap-1.5 rounded-xl p-2.5 text-xs", testState.ok ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-red-500/10 text-red-700 dark:text-red-300")} data-testid={`service-test-result-${provider.id}`} data-ok={String(testState.ok)}>
					{testState.ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0" />}
					<span className="break-all">{testState.ok ? `连接成功：${testState.message}` : testState.message}{!testState.ok && testState.detail && <Help className="ml-1">{testState.detail}</Help>}</span>
				</div>
			)}

			{provider.kind === "builtin" && official && (
				<div className="rounded-xl border border-line p-3.5" data-testid={`official-setup-${provider.id}`}>
					{provider.id !== "openai-codex" && (
						<div className="mb-2 text-xs font-semibold text-fg">{official.configured ? "账号与凭据" : "接入官方服务"}</div>
					)}
					<ProviderSetup provider={official} onConfigured={onReload} />
				</div>
			)}

			{provider.kind === "imagegen" && images && (
				<div className="rounded-xl border border-line p-3.5">
					{editImage ? (
						<ImageProviderForm data={images} initial={images.providers.find((p) => p.id === provider.id)} onDone={() => (setEditImage(false), onReload())} onCancel={() => setEditImage(false)} />
					) : (
						<Button size="sm" variant="outline" onClick={() => setEditImage(true)} data-testid={`image-edit-${provider.id}`}>
							<Pencil size={13} /> 编辑生图服务
						</Button>
					)}
				</div>
			)}

			{/* 模型列表 */}
			<div className="space-y-2">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-xs font-semibold text-fg">模型列表（{provider.models.length}）</span>
					{provider.models.length > 6 && (
						<div className="relative ml-auto min-w-[180px]">
							<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
							<Input placeholder="筛选模型…" value={q} onChange={(e) => setQ(e.target.value)} className="!h-8 !pl-7 !text-xs" />
						</div>
					)}
				</div>
				<div className="scrollbar-thin max-h-80 divide-y divide-line overflow-y-auto rounded-xl border border-line" data-testid={`service-models-${provider.id}`}>
					{!filtered.length && <div className="p-3 text-xs text-mut">{provider.models.length ? "没有匹配的模型" : "尚未载入模型"}</div>}
					{filtered.map((m: RegistryModel) => {
						const st = strengths.byModel.get(`${m.provider}/${m.id}`);
						const showTags = openStrength === m.id;
						return (
							<div key={`${m.type}:${m.id}`} className="px-3 py-2 text-xs" data-testid="service-model" data-model={m.id}>
								<div className="flex flex-wrap items-center gap-2">
									<span className="min-w-0 flex-1 truncate font-mono text-fg" title={m.id}>{m.id}</span>
									<div className="flex flex-wrap items-center gap-1">
										{m.capabilities.map((c) => <Badge key={c} tone="zinc">{CAP_LABEL[c]}</Badge>)}
										{st && labels.length > 0 && (
											<button type="button" onClick={() => setOpenStrength(showTags ? null : m.id)} className="rounded px-1.5 py-0.5 text-[11px] text-mut hover:bg-hover hover:text-fg">
												擅长{st.tags.length ? `(${st.tags.length})` : ""}
											</button>
										)}
									</div>
								</div>
								{showTags && st && (
									<div className="mt-2">
										<StrengthTags labels={labels} model={st} onPut={(tags) => void strengths.put(m.provider, m.id, tags)} />
									</div>
								)}
							</div>
						);
					})}
				</div>
			</div>

			<AsrAdapterSection provider={provider} onReload={onReload} />
		</div>
	);
}
