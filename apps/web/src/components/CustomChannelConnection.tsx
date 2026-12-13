/**
 * 自定义渠道「连接与高级」页签（名称 / 协议 / 地址 / API Key + 单层折叠高级设置：请求头、各协议地址、生图、语音、分类器）。
 */
import { Loader2, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { useSettingsDirtyGuard } from "../settings-dirty";
import type { CustomProviderMeta, RegistryProvider, RelayCapabilityScope } from "../types";
import { API_SHORT, buildCustomPutBody, RELAY_APIS } from "./CustomProvider";
import type { ImageModelsData } from "./ImageModels";
import { AsrAdapterSection, ImageAdapterSection } from "./OfficialChannelDetail";
import { RelayCapabilityScopeFields, type ScopeDraft, scopeDraft, scopePayload } from "./RelayCapabilityScope";
import { Button, Fold, Help, Input, Select } from "./ui";

export function ConnectionAndAdvancedTab({
	meta,
	provider,
	apis,
	classifierProtocols,
	images,
	onReload,
}: {
	meta: CustomProviderMeta;
	provider: RegistryProvider;
	apis: { id: string; label: string }[];
	classifierProtocols: string[];
	images: ImageModelsData | null;
	onReload: () => Promise<void> | void;
}) {
	const [name, setName] = useState(meta.name);
	const [apiType, setApiType] = useState(meta.api);
	const [baseUrl, setBaseUrl] = useState(meta.baseUrl);
	const [apiKey, setApiKey] = useState("");
	const [noKey, setNoKey] = useState(meta.noKey);
	const [advOpen, setAdvOpen] = useState(false);
	const [headers, setHeaders] = useState<{ name: string; value: string; saved?: boolean }[]>(() => meta.headerNames.map((n) => ({ name: n, value: "", saved: true })));
	const [urls, setUrls] = useState<Record<string, string>>(() => Object.fromEntries(RELAY_APIS.map((a) => [a, meta.protocolUrls?.[a] ?? ""])));
	const [classifiers, setClassifiers] = useState<{ protocol: string; modelId: string }[]>(() => meta.classifiers?.map((c) => ({ protocol: c.protocol, modelId: c.modelId })) ?? []);
	const [scope, setScope] = useState<ScopeDraft | null>(() => scopeDraft(meta.capabilityScope));
	const [scopeError, setScopeError] = useState("");
	const [saving, setSaving] = useState(false);
	const [savedHint, setSavedHint] = useState(false);
	const [err, setErr] = useState("");

	useEffect(() => {
		setName(meta.name);
		setApiType(meta.api);
		setBaseUrl(meta.baseUrl);
		setApiKey("");
		setNoKey(meta.noKey);
		setHeaders(meta.headerNames.map((n) => ({ name: n, value: "", saved: true })));
		setUrls(Object.fromEntries(RELAY_APIS.map((a) => [a, meta.protocolUrls?.[a] ?? ""])));
		setClassifiers(meta.classifiers?.map((c) => ({ protocol: c.protocol, modelId: c.modelId })) ?? []);
		setScope(scopeDraft(meta.capabilityScope));
		setScopeError("");
		setSavedHint(false);
		setErr("");
	}, [meta.id]);

	const dirty =
		name !== meta.name
		|| apiType !== meta.api
		|| baseUrl !== meta.baseUrl
		|| noKey !== meta.noKey
		|| !!apiKey.trim()
		|| headers.length !== meta.headerNames.length
		|| headers.some((h, i) => h.name !== meta.headerNames[i] || !!h.value)
		|| RELAY_APIS.some((a) => (urls[a] ?? "") !== (meta.protocolUrls?.[a] ?? ""))
		|| JSON.stringify(classifiers) !== JSON.stringify(meta.classifiers?.map((c) => ({ protocol: c.protocol, modelId: c.modelId })) ?? [])
		|| JSON.stringify(scope) !== JSON.stringify(scopeDraft(meta.capabilityScope));
	useSettingsDirtyGuard(`custom-conn-${meta.id}`, "连接与高级设置", dirty);

	const saveAll = async () => {
		setErr("");
		setScopeError("");
		setSavedHint(false);
		let nextScope: RelayCapabilityScope | null | undefined;
		try {
			nextScope = scope ? scopePayload(scope) : meta.capabilityScope ? null : undefined;
		} catch (e) {
			setScopeError(e instanceof Error ? e.message : String(e));
			return;
		}
		setSaving(true);
		try {
			const saved = await api<CustomProviderMeta>(`/api/models/custom/${encodeURIComponent(meta.id)}`, {
				method: "PUT",
				json: buildCustomPutBody(meta, {
					name: name.trim(),
					api: apiType,
					baseUrl: baseUrl.trim(),
					noKey,
					...(apiKey.trim() && !noKey ? { apiKey: apiKey.trim() } : {}),
					headers: headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), value: h.saved && !h.value ? undefined : h.value })),
					protocolUrls: apiType === "auto" ? Object.fromEntries(Object.entries(urls).filter(([, v]) => v.trim())) : {},
					classifiers: classifiers.filter((c) => c.modelId.trim()).map((c) => ({ protocol: c.protocol, modelId: c.modelId.trim() })),
					capabilityScope: nextScope,
				}),
			});
			await onReload();
			setName(saved?.name ?? name.trim());
			setApiType(saved?.api ?? apiType);
			setBaseUrl(saved?.baseUrl ?? baseUrl.trim());
			setNoKey(saved?.noKey ?? noKey);
			setApiKey("");
			setHeaders((saved?.headerNames ?? headers.filter((h) => h.name.trim()).map((h) => h.name.trim())).map((n) => ({ name: n, value: "", saved: true })));
			setUrls(Object.fromEntries(RELAY_APIS.map((a) => [a, saved?.protocolUrls?.[a] ?? (apiType === "auto" ? urls[a] ?? "" : "")])));
			setClassifiers((saved?.classifiers ?? classifiers.filter((c) => c.modelId.trim())).map((c) => ({ protocol: c.protocol, modelId: c.modelId })));
			setScope(scopeDraft(saved && "capabilityScope" in saved ? saved.capabilityScope : (nextScope ?? undefined)));
			setSavedHint(true);
			setTimeout(() => setSavedHint(false), 2000);
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="space-y-4" data-testid="relay-connection">
			<div className="grid gap-3 sm:grid-cols-2">
				<label className="space-y-1">
					<span className="text-xs font-medium text-mut">渠道名称</span>
					<Input value={name} onChange={(e) => setName(e.target.value)} />
				</label>
				<label className="space-y-1">
					<span className="flex items-center gap-1 text-xs font-medium text-mut">
						接口格式 <Help>大多数中转选「OpenAI 兼容」；同一地址同时支持 OpenAI / Anthropic / Gemini 时选「智能自动识别」。</Help>
					</span>
					<Select value={apiType} ariaLabel="接口格式" testId="relay-api" options={apis.map((a) => ({ value: a.id, label: API_SHORT[a.id] ?? a.label }))} onChange={setApiType} className="w-full" />
				</label>
			</div>
			<label className="block space-y-1">
				<span className="text-xs font-medium text-mut">接口地址（Base URL）</span>
				<Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" />
			</label>
			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className="text-xs font-medium text-mut">API Key</span>
					<label className="flex items-center gap-1.5 text-xs text-mut">
						<input type="checkbox" checked={noKey} onChange={(e) => setNoKey(e.target.checked)} /> 无需 Key
					</label>
				</div>
				<Input type="password" autoComplete="off" disabled={noKey} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={meta.noKey ? "sk-…" : "已加密保存，留空不修改"} />
			</div>

			<div className="rounded-xl border border-line p-3">
				<Fold title="高级设置" hint="请求头 · 协议地址 · 生图 / 语音 / 分类器" open={advOpen} onToggle={() => setAdvOpen((v) => !v)} testId="relay-advanced-fold">
					<div className="space-y-4">
						<div className="space-y-2">
							<div className="flex items-center justify-between text-xs font-medium">
								<span>自定义请求头</span>
								<Button size="sm" variant="ghost" onClick={() => setHeaders((l) => [...l, { name: "", value: "" }])}><Plus size={12} /> 添加请求头</Button>
							</div>
							{headers.map((h, i) => (
								<div key={i} className="flex items-center gap-2">
									<Input placeholder="Header 名称" value={h.name} onChange={(e) => setHeaders((l) => l.map((x, idx) => (idx === i ? { ...x, name: e.target.value } : x)))} className="!h-8 !text-xs" />
									<Input type="password" placeholder={h.saved ? "已保存，留空不改" : "Header 值"} value={h.value} onChange={(e) => setHeaders((l) => l.map((x, idx) => (idx === i ? { ...x, value: e.target.value } : x)))} className="!h-8 !text-xs" />
									<Button size="icon" variant="ghost" onClick={() => setHeaders((l) => l.filter((_, idx) => idx !== i))} aria-label="删除请求头"><X size={13} /></Button>
								</div>
							))}
						</div>

						{apiType === "auto" && (
							<div className="space-y-2">
								<div className="text-xs font-medium">各协议独立地址（留空按主地址自动推导）</div>
								{RELAY_APIS.map((a) => (
									<label key={a} className="grid grid-cols-[120px_minmax(0,1fr)] items-center gap-2 text-xs">
										<span className="text-mut">{API_SHORT[a]}</span>
										<Input value={urls[a] ?? ""} placeholder={baseUrl} onChange={(e) => setUrls((u) => ({ ...u, [a]: e.target.value }))} className="!h-8 !text-xs font-mono" />
									</label>
								))}
							</div>
						)}

						<ImageAdapterSection provider={provider} images={images} onReload={onReload} />
						<AsrAdapterSection provider={provider} onReload={onReload} />
						<RelayCapabilityScopeFields
							draft={scope}
							onChange={(next) => {
								setScopeError("");
								setScope(next);
							}}
							meta={meta}
							endpoint={apiType === "auto" ? urls["openai-completions"] : baseUrl}
							error={scopeError}
						/>

						{classifierProtocols.length > 0 && (
							<div className="space-y-2 rounded-xl border border-line p-3">
								<div className="flex items-center justify-between text-xs font-medium">
									<span>分类器声明（可选）</span>
									<Button size="sm" variant="ghost" onClick={() => setClassifiers((l) => [...l, { protocol: classifierProtocols[0], modelId: "" }])}><Plus size={12} /> 添加</Button>
								</div>
								{classifiers.map((c, i) => (
									<div key={i} className="flex flex-wrap items-center gap-2">
										<Select value={c.protocol} ariaLabel="分类器协议" options={classifierProtocols.map((p) => ({ value: p, label: p }))} onChange={(v) => setClassifiers((l) => l.map((x, idx) => (idx === i ? { ...x, protocol: v } : x)))} />
										<Input placeholder="模型 ID" value={c.modelId} onChange={(e) => setClassifiers((l) => l.map((x, idx) => (idx === i ? { ...x, modelId: e.target.value } : x)))} className="!h-8 min-w-[140px] flex-1 !text-xs font-mono" />
										<Button size="icon" variant="ghost" onClick={() => setClassifiers((l) => l.filter((_, idx) => idx !== i))} aria-label="删除分类器"><X size={13} /></Button>
									</div>
								))}
							</div>
						)}
					</div>
				</Fold>
			</div>

			{err && <p className="text-xs text-red-500" role="alert">{err}</p>}
			<div className="flex items-center gap-2">
				<Button variant="primary" disabled={saving} onClick={() => void saveAll()} data-testid="relay-connection-save">
					{saving && <Loader2 size={13} className="animate-spin" />} 保存连接设置
				</Button>
				{savedHint && <span className="text-xs text-emerald-600 dark:text-emerald-400">已保存</span>}
			</div>
		</div>
	);
}
