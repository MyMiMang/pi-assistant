/**
 * 设置 › 模型与渠道（Master-Detail 左右分栏工作台）：
 *  - 顶部精简一行卡片：新助理默认模型 + 默认生图模型；
 *  - 左栏（我的渠道）：已配置渠道 + 本机编程工具（已安装/已登录置顶，未安装折叠）+ 底部「+ 添加渠道」；
 *  - 右栏（选中渠道工作台）：自定义渠道 2 页签 / 官方渠道 / 本机编程工具（含 Antigravity 额度）/ 友好引导空态。
 */
import { ArrowLeft, Plus, RefreshCw, Search, Server, Sparkles, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { CustomProviderMeta, CustomProviderPreset, Provider, RegistryProvider } from "../types";
import { AddChannelModal } from "./ChannelAddWizard";
import { CLI_KINDS, CliAgentCard, cliTitle, type CliKind, useCliStatuses } from "./CliAgentCard";
import { CustomChannelDetail } from "./CustomChannelDetail";
import { deleteImpact, useChannelPresets, useCustomProviders } from "./CustomProvider";
import { useImageModels } from "./ImageModels";
import { DefaultModelPicker, useProviders } from "./Models";
import { useModelStrengths } from "./ModelStrengths";
import { OfficialChannelDetail, ServiceIcon } from "./OfficialChannelDetail";
import { Button, cx, Fold, Input, Select, useConfirm } from "./ui";

type Selection = { kind: "provider"; id: string } | { kind: "cli"; id: CliKind };

interface PanelSnapshot {
	serverId: string | null;
	registry: RegistryProvider[];
	official?: Provider[];
	custom?: CustomProviderMeta[];
}
let panelSnapshot: PanelSnapshot | null = null;
export function clearModelServicesSnapshot(): void {
	panelSnapshot = null;
}

export function ModelServicesPanel() {
	const serverId = useStore((s) => s.system?.serverId ?? null);
	const cachedSnapshot = panelSnapshot && panelSnapshot.serverId === serverId ? panelSnapshot : null;
	const [registry, setRegistry] = useState<RegistryProvider[]>(() => cachedSnapshot?.registry ?? []);
	const [phase, setPhase] = useState<"loading" | "ready" | "error">(() => (cachedSnapshot ? "ready" : "loading"));
	const [registrySynced, setRegistrySynced] = useState(false);
	const [err, setErr] = useState("");
	const hasSnapshotRef = useRef(Boolean(cachedSnapshot));
	const prevServerIdRef = useRef(serverId);
	const [q, setQ] = useState("");
	const [selected, setSelected] = useState<Selection | null>(null);
	const pendingSelectRef = useRef<string | null>(null);
	const [mobileDetail, setMobileDetail] = useState(false);
	const [moreCliOpen, setMoreCliOpen] = useState(false);
	const [addModal, setAddModal] = useState<{ open: boolean; preset: CustomProviderPreset | null }>({ open: false, preset: null });

	const { providers: officialRaw, loaded: officialLoaded, reload: reloadOfficial } = useProviders();
	const custom = useCustomProviders();
	const { data: images, reload: reloadImages } = useImageModels();
	const strengths = useModelStrengths();
	const presets = useChannelPresets();
	const { statuses: cliStatuses, reportStatus } = useCliStatuses(phase === "ready" && registrySynced, serverId);
	const [confirmUi, askConfirm] = useConfirm();

	const customLoaded = custom.apis.length > 0 || custom.classifierProtocols.length > 0;
	const official = officialLoaded ? officialRaw : (cachedSnapshot?.official ?? officialRaw);
	const customProviders = customLoaded ? custom.providers : (cachedSnapshot?.custom ?? custom.providers);

	useEffect(() => {
		if (prevServerIdRef.current === serverId) return;
		const prev = prevServerIdRef.current;
		prevServerIdRef.current = serverId;
		if (prev !== null) {
			const nextCached = panelSnapshot && panelSnapshot.serverId === serverId ? panelSnapshot : null;
			hasSnapshotRef.current = Boolean(nextCached);
			setRegistry(nextCached?.registry ?? []);
			setPhase(nextCached ? "ready" : "loading");
			setRegistrySynced(false);
			setErr("");
		}
	}, [serverId]);

	const loadRegistry = useCallback(async () => {
		setErr("");
		try {
			const r = await api<{ providers: RegistryProvider[] }>("/api/models/registry");
			const nextProviders = Array.isArray(r?.providers) ? r.providers : [];
			hasSnapshotRef.current = true;
			setRegistry(nextProviders);
			setPhase("ready");
			setRegistrySynced(true);
			panelSnapshot = {
				...(panelSnapshot?.serverId === serverId ? panelSnapshot : { serverId, registry: nextProviders }),
				serverId,
				registry: nextProviders,
			};
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
			if (!hasSnapshotRef.current) setPhase("error");
		}
	}, [serverId]);

	useEffect(() => {
		void loadRegistry();
	}, [loadRegistry]);

	useEffect(() => {
		if (!hasSnapshotRef.current) return;
		panelSnapshot = {
			serverId,
			registry,
			official: officialLoaded ? officialRaw : panelSnapshot?.official,
			custom: customLoaded ? custom.providers : panelSnapshot?.custom,
		};
	}, [serverId, registry, officialLoaded, officialRaw, customLoaded, custom.providers]);

	const reloadAll = useCallback(async () => {
		await Promise.allSettled([
			loadRegistry(),
			reloadOfficial(),
			custom.reload(),
			reloadImages(),
			strengths.reload(),
			useStore.getState().loadSystem(),
		]);
	}, [loadRegistry, reloadOfficial, custom, reloadImages, strengths]);

	const codexAccountsVersion = useStore((s) => s.codexAccountsVersion);
	const initialCodexVerRef = useRef(codexAccountsVersion);
	useEffect(() => {
		if (codexAccountsVersion === initialCodexVerRef.current) return;
		initialCodexVerRef.current = codexAccountsVersion;
		void reloadAll();
	}, [codexAccountsVersion, reloadAll]);

	// 排除本地语音和本机编程工具（本机编程工具单独放左栏第 2 组）
	const configuredChannels = useMemo(() => {
		const kw = q.trim().toLowerCase();
		return registry
			.filter((s) => s.id !== "local-sensevoice" && !CLI_KINDS.includes(s.id as CliKind))
			.filter((s) => s.kind === "custom" || s.kind === "imagegen" || s.configured)
			.filter((s) => !kw || `${s.name} ${s.id}`.toLowerCase().includes(kw))
			.sort((a, b) => Number(b.kind === "custom") - Number(a.kind === "custom") || Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
	}, [registry, q]);

	const { activeClis, inactiveClis } = useMemo(() => {
		const kw = q.trim().toLowerCase();
		const match = (k: CliKind) => !kw || `${cliTitle(k)} ${k}`.toLowerCase().includes(kw);
		const active: CliKind[] = [];
		const inactive: CliKind[] = [];
		for (const k of CLI_KINDS) {
			if (!match(k)) continue;
			const st = cliStatuses[k];
			if (st?.installed || st?.loggedIn || st?.registered) active.push(k);
			else inactive.push(k);
		}
		return { activeClis: active, inactiveClis: inactive };
	}, [cliStatuses, q]);

	// 首次加载完自动选中第一个已配置渠道；新建渠道时优先等待并切到新渠道
	useEffect(() => {
		if (phase !== "ready") return;
		const pending = pendingSelectRef.current;
		if (pending) {
			if (configuredChannels.some((c) => c.id === pending)) {
				pendingSelectRef.current = null;
				setSelected({ kind: "provider", id: pending });
				setMobileDetail(true);
			}
			return;
		}
		if (selected?.kind === "provider" && configuredChannels.some((c) => c.id === selected.id)) return;
		if (selected?.kind === "cli") return;
		if (configuredChannels.length) setSelected({ kind: "provider", id: configuredChannels[0].id });
		else if (activeClis.length) setSelected({ kind: "cli", id: activeClis[0] });
		else setSelected(null);
	}, [phase, configuredChannels, activeClis, selected]);

	const pick = (next: Selection) => {
		setSelected(next);
		setMobileDetail(true);
	};

	const deleteCustom = async (p: RegistryProvider) => {
		const current = await api<{ providers: CustomProviderMeta[] }>("/api/models/custom").catch(() => ({ providers: customProviders }));
		const ok = await askConfirm({
			title: `删除「${p.name}」？`,
			body: <div className="whitespace-pre-wrap">{`删除后不能恢复。${deleteImpact(current.providers.find((c) => c.id === p.id)?.references)}`}</div>,
			ok: "删除",
			danger: true,
		});
		if (!ok) return;
		await api(`/api/models/custom/${p.id}`, { method: "DELETE" });
		setSelected(null);
		setMobileDetail(false);
		void reloadAll();
	};

	const selectedProvider = selected?.kind === "provider" ? configuredChannels.find((c) => c.id === selected.id) : undefined;
	const selectedCustomMeta = selectedProvider?.kind === "custom" ? customProviders.find((c) => c.id === selectedProvider.id) : undefined;
	const imageKey = (m: { provider: string; model?: string; id?: string }) => `${m.provider}::${m.model ?? m.id}`;
	const curImageKey = images?.default ? imageKey(images.default) : "";

	if (phase === "loading") {
		return <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-mut" data-testid="model-services-loading">正在载入模型与渠道…</div>;
	}
	if (phase === "error") {
		return (
			<div className="space-y-2 rounded-xl border border-line p-6 text-center text-xs" data-testid="model-services-error">
				<div className="text-red-500">模型与渠道载入失败：{err}</div>
				<Button size="sm" variant="outline" onClick={() => { setPhase("loading"); void loadRegistry(); }} data-testid="model-services-retry">
					<RefreshCw size={13} /> 重试
				</Button>
			</div>
		);
	}

	return (
		<div className="@container space-y-4" data-testid="model-services">
			{confirmUi}
			{err && (
				<div className="flex flex-wrap items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="model-services-refresh-error">
					<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">刷新渠道列表失败：{err}</span>
					<Button size="sm" variant="outline" onClick={() => void loadRegistry()}>
						<RefreshCw size={12} /> 重试
					</Button>
				</div>
			)}

			{/* 1. 顶部精简默认模型条 */}
			<div className="grid gap-3 rounded-xl border border-line bg-side/55 px-4 py-2.5 @[640px]:grid-cols-2" data-testid="model-defaults-bar">
				<div className="min-w-0 space-y-1.5">
					<div className="text-xs font-medium text-mut">新助理默认模型</div>
					<DefaultModelPicker compact />
				</div>
				<div className="min-w-0 space-y-1.5" data-testid="default-image-model">
					<div className="text-xs font-medium text-mut">默认生图模型</div>
					{images && images.models.length > 0 ? (
						<Select
							value={curImageKey}
							ariaLabel="默认生图模型"
							testId="default-image-model-select"
							className="w-full"
							options={images.models.map((m) => ({ value: imageKey(m), label: `${m.providerName} / ${m.id}` }))}
							onChange={(v) => {
								const m = images.models.find((x) => imageKey(x) === v);
								if (m) void api("/api/image-models/default", { method: "PUT", json: { provider: m.provider, model: m.id } }).then(reloadAll);
							}}
						/>
					) : (
						<div className="flex h-9 items-center rounded-lg border border-dashed border-line px-3 text-xs text-mut2">尚未配置生图模型</div>
					)}
				</div>
			</div>

			{/* 2. Master-Detail 统一双栏工作台（按实际内容容器宽度自适应，消除孤立双盒与左栏下方空洞） */}
			<div className="grid grid-cols-1 overflow-clip rounded-2xl border border-line bg-card @[680px]:grid-cols-[260px_minmax(0,1fr)] @[1200px]:grid-cols-[280px_minmax(0,1fr)]" data-testid="model-services-panel">
				{/* 左栏：我的渠道 */}
				<aside className={cx("flex min-w-0 flex-col bg-side/45 @[680px]:border-r @[680px]:border-line", mobileDetail && "hidden @[680px]:flex")} data-testid="channel-sidebar">
					<div className="flex flex-1 flex-col p-3 @[680px]:sticky @[680px]:top-0 @[680px]:max-h-[calc(var(--pa-vvh)-7rem)]">
						{(configuredChannels.length + activeClis.length > 4 || q) && (
							<div className="relative mb-2.5">
								<Search size={13} className="absolute top-2.5 left-2.5 text-mut2" />
								<Input placeholder="过滤渠道…" value={q} onChange={(e) => setQ(e.target.value)} className="!h-8 !pl-7 !text-xs" data-testid="service-search" />
							</div>
						)}

						<div className="scrollbar-thin min-h-0 flex-1 space-y-4 @[680px]:overflow-y-auto">
							{/* 分组 1：已配置渠道 */}
							<div className="space-y-1">
								<div className="px-2 text-[11px] font-medium text-mut2">已配置渠道（{configuredChannels.length}）</div>
								{!configuredChannels.length ? (
									<div className="rounded-xl border border-dashed border-line px-3 py-3 text-center text-xs text-mut2">还没有配置模型渠道</div>
								) : (
									configuredChannels.map((c) => {
										const active = selected?.kind === "provider" && selected.id === c.id;
										return (
											<button
												key={c.id}
												type="button"
												onClick={() => pick({ kind: "provider", id: c.id })}
												data-testid={`service-toggle-${c.id}`}
												aria-current={active ? "true" : undefined}
												className={cx("flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition", active ? "bg-active text-fg" : "text-mut hover:bg-hover hover:text-fg")}
											>
												<ServiceIcon provider={c} size="sm" />
												<span className="min-w-0 flex-1">
													<span className="flex items-center gap-1.5">
														<span className="truncate text-xs font-medium text-fg">{c.name}</span>
														<span className={cx("size-1.5 shrink-0 rounded-full", c.configured ? "bg-emerald-500" : "bg-zinc-400")} />
													</span>
													<span className="block truncate text-[11px] text-mut2">{c.models.length} 个模型</span>
												</span>
											</button>
										);
									})
								)}
							</div>

							{/* 分组 2：本机编程工具 */}
							<div className="space-y-1" data-testid="cli-agents-list">
								<div className="px-2 text-[11px] font-medium text-mut2">本机编程工具</div>
								{activeClis.map((k) => {
									const st = cliStatuses[k];
									const active = selected?.kind === "cli" && selected.id === k;
									return (
										<button
											key={k}
											type="button"
											onClick={() => pick({ kind: "cli", id: k })}
											data-testid={`cli-nav-${k}`}
											aria-current={active ? "true" : undefined}
											className={cx("flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition", active ? "bg-active text-fg" : "text-mut hover:bg-hover hover:text-fg")}
										>
											<span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-line bg-hover text-mut">
												<Terminal size={14} />
											</span>
											<span className="min-w-0 flex-1">
												<span className="flex items-center gap-1.5">
													<span className="truncate text-xs font-medium text-fg">{cliTitle(k)}</span>
													<span className={cx("size-1.5 shrink-0 rounded-full", st?.registered ? "bg-emerald-500" : "bg-amber-500")} />
												</span>
												<span className="block truncate text-[11px] text-mut2">{st?.registered ? "已可用" : "已安装"}</span>
											</span>
										</button>
									);
								})}
								{inactiveClis.length > 0 && (
									<div className="px-1 pt-1">
										<Fold title="更多本机工具" count={inactiveClis.length} open={moreCliOpen || !!q} onToggle={() => setMoreCliOpen((v) => !v)} testId="more-cli-fold">
											<div className="space-y-0.5">
												{inactiveClis.map((k) => {
													const active = selected?.kind === "cli" && selected.id === k;
													return (
														<button
															key={k}
															type="button"
															onClick={() => pick({ kind: "cli", id: k })}
															data-testid={`cli-nav-${k}`}
															className={cx("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition", active ? "bg-active font-medium text-fg" : "text-mut hover:bg-hover hover:text-fg")}
														>
															<Terminal size={12} className="shrink-0 opacity-70" />
															<span className="truncate">{cliTitle(k)}</span>
														</button>
													);
												})}
											</div>
										</Fold>
									</div>
								)}
							</div>
						</div>

						<div className="mt-auto border-t border-line pt-3">
							<Button variant="primary" className="w-full" onClick={() => setAddModal({ open: true, preset: null })} data-testid="add-service-open">
								<Plus size={15} /> 添加渠道
							</Button>
						</div>
					</div>
				</aside>

				{/* 右栏：选中渠道工作台 */}
				<section className={cx("min-w-0 p-4 sm:p-5 lg:p-6", !mobileDetail && "hidden @[680px]:block")} data-testid="channel-detail-pane">
					<button type="button" onClick={() => setMobileDetail(false)} className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-mut hover:text-fg @[680px]:hidden" data-testid="channel-mobile-back">
						<ArrowLeft size={14} /> 返回渠道列表
					</button>

					{selectedProvider?.kind === "custom" && selectedCustomMeta ? (
						<CustomChannelDetail
							provider={selectedProvider}
							meta={selectedCustomMeta}
							apis={custom.apis}
							classifierProtocols={custom.classifierProtocols}
							images={images}
							onReload={reloadAll}
							onDelete={() => deleteCustom(selectedProvider)}
						/>
					) : selectedProvider ? (
						<OfficialChannelDetail
							provider={selectedProvider}
							official={official.find((o) => o.id === selectedProvider.id)}
							images={images}
							strengths={strengths}
							onReload={reloadAll}
						/>
					) : selected?.kind === "cli" ? (
						<CliAgentCard key={selected.id} kind={selected.id} onChanged={reloadAll} onStatus={reportStatus} />
					) : (
						<div className="space-y-5 py-4 text-center" data-testid="channel-empty-guide">
							<div className="mx-auto flex size-11 items-center justify-center rounded-2xl bg-hover text-fg">
								<Sparkles size={20} />
							</div>
							<div className="space-y-1">
								<h3 className="text-base font-semibold text-fg">接入你的第一个模型渠道</h3>
								<p className="mx-auto max-w-md text-xs text-mut">支持任意中转站（One-API / New-API）、主流大模型服务商与官方账号订阅，密钥仅加密保存在本机。</p>
							</div>
							<div className="flex justify-center">
								<Button variant="primary" onClick={() => setAddModal({ open: true, preset: null })}>
									<Server size={14} /> 添加自定义中转 / 官方渠道
								</Button>
							</div>
							<div className="mx-auto max-w-lg space-y-2 text-left">
								<div className="text-xs font-medium text-mut2">常用服务商快速接入</div>
								<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
									{presets.slice(0, 6).map((p) => (
										<button
											key={p.id}
											type="button"
											onClick={() => setAddModal({ open: true, preset: p })}
											className="rounded-xl border border-line p-2.5 text-left transition hover:border-accent hover:bg-hover/50"
										>
											<div className="truncate text-xs font-semibold text-fg">{p.name}</div>
											<div className="truncate text-[11px] text-mut2">{p.description ?? p.tagline ?? p.baseUrl}</div>
										</button>
									))}
								</div>
							</div>
						</div>
					)}
				</section>
			</div>

			<AddChannelModal
				open={addModal.open}
				initialPreset={addModal.preset}
				onClose={() => setAddModal({ open: false, preset: null })}
				official={official}
				apis={custom.apis}
				images={images}
				onCreated={(newId) => {
					if (newId) pendingSelectRef.current = newId;
					void reloadAll();
				}}
			/>
		</div>
	);
}
