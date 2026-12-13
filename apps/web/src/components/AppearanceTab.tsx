import { Check, Download, MessageSquarePlus, Monitor, Moon, Pencil, Plus, Sun, Trash2 } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import { stripReferenceImages, type ThemeDraftRequest, type ThemeDraftResult, type ThemeManifestV1 } from "@pi-assistant/shared";
import { api, upload, type UploadFn } from "../api";
import { setComposerDraft } from "../composerDrafts";
import { getLang, setLang } from "../i18n";
import { replyDraftKey } from "../replies";
import { useShallow } from "zustand/react/shallow";
import { setAppearance, useStore } from "../store";
import { deleteThemeFromServer, exportCustomTheme } from "../themes/custom-store";
import { useThemeLibrary } from "../themes/live-preview";
import { builtinManifestFromComputed, customSkinId, themeDefFromManifest } from "../themes/manifest";
import { DEFAULT_THEME, getTheme, type Mode, type ThemeDef, THEMES } from "../themes/registry";
import { createStarterManifest } from "../themes/studio-helpers";
import { ThemePreview } from "./ThemePreview";
import { Badge, Button, cx, Help, useConfirm } from "./ui";

const ThemeStudio = lazy(() => import("./ThemeStudio").then((m) => ({ default: m.ThemeStudio })));

const H = ({ children, desc }: { children: React.ReactNode; desc?: React.ReactNode }) => (
	<div className="mb-3 flex min-w-0 items-center gap-1.5 font-semibold">
		<span className="min-w-0 truncate">{children}</span>
		{desc && <Help>{desc}</Help>}
	</div>
);

export function AppearanceTab() {
	const { theme, accent, skin, current, room, agents, convs } = useStore(useShallow((s) => ({
		theme: s.theme,
		accent: s.accent,
		skin: s.skin,
		current: s.current,
		room: s.room,
		agents: s.agents,
		convs: s.convs,
	})));
	const customs = useThemeLibrary((s) => s.themes);
	const refreshThemes = useThemeLibrary((s) => s.refresh);
	const def = getTheme(skin);
	const sysDark = matchMedia("(prefers-color-scheme: dark)").matches;
	const mode: Mode = theme === "system" ? (sysDark ? "dark" : "light") : theme;
	const [studio, setStudio] = useState<{ open: boolean; initial: ThemeManifestV1 | null; isExisting: boolean }>({ open: false, initial: null, isExisting: false });
	const [err, setErr] = useState("");
	const agentId = current ?? agents[0]?.id;
	const [confirmNode, confirm] = useConfirm();

	useEffect(() => {
		void refreshThemes();
	}, [refreshThemes]);

	const uploadFn: UploadFn | undefined = agentId ? (f, progress, signal) => upload(agentId, f, progress, signal) : undefined;
	const onThemeDraft = agentId
		? (req: ThemeDraftRequest, opts?: { signal?: AbortSignal }) => api<ThemeDraftResult>("/api/themes/draft", { method: "POST", json: { ...req, agentId }, signal: opts?.signal })
		: undefined;

	const openNewTheme = () => setStudio({ open: true, initial: createStarterManifest("我的新主题"), isExisting: false });
	const openFromDefault = (th: ThemeDef) => {
		const m = builtinManifestFromComputed(th.id, `${th.name}主题副本`) ?? createStarterManifest(`${th.name}主题副本`, th.id);
		setStudio({ open: true, initial: m, isExisting: false });
	};
	const openEditCustom = (m: ThemeManifestV1) => setStudio({ open: true, initial: m, isExisting: true });

	const askAssistantDesign = () => {
		const prompt = "帮我设计一套新主题并实时预览：我想要____风格（可补充喜欢的配色、氛围或参考产品）";
		if (room) {
			setComposerDraft(replyDraftKey.room(room), prompt);
		} else if (agentId) {
			const cid = convs[agentId]?.current ?? agents.find((a) => a.id === agentId)?.conversation_id;
			setComposerDraft(replyDraftKey.agent(agentId, cid), prompt);
			if (!current) useStore.getState().set({ current: agentId });
		}
		useStore.getState().set({ settings: null });
	};

	const removeCustom = async (m: ThemeManifestV1) => {
		if (!(await confirm({ title: `删除「${m.name}」？`, body: "删除后无法恢复；如果正在使用会切回默认主题。", ok: "删除", danger: true }))) return;
		setErr("");
		try {
			const wasActive = skin === customSkinId(m.id);
			await deleteThemeFromServer(m.id);
			if (wasActive) setAppearance({ skin: DEFAULT_THEME, accent: "" });
			await refreshThemes();
		} catch (e) {
			setErr(`删除失败：${e instanceof Error ? e.message : String(e)}`);
		}
	};

	const exportOne = (m: ThemeManifestV1) => {
		const json = exportCustomTheme(stripReferenceImages(m));
		const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = `theme-${m.name}.json`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 30_000);
	};

	const cardCls = (active: boolean) =>
		cx(
			"group min-w-0 w-full whitespace-normal [overflow-wrap:anywhere] rounded-2xl border p-2 text-left transition",
			active ? "border-accent ring-2 ring-accent/30" : "border-line hover:border-zinc-400",
		);
	const actions = "mt-1.5 flex flex-wrap gap-1 px-1";

	return (
		<div className="space-y-6">
			{confirmNode}
			<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
				<section>
					<H>明暗</H>
					<div className="flex flex-wrap gap-2">
						{(
							[
								["light", "浅色（纯白）", Sun],
								["dark", "深色（纯黑）", Moon],
								["system", "跟随系统", Monitor],
							] as const
						).map(([k, label, Icon]) => (
							<Button key={k} variant={theme === k ? "primary" : "outline"} onClick={() => setAppearance({ theme: k })} data-testid={`appearance-mode-${k}`}>
								<Icon size={15} /> {label}
							</Button>
						))}
					</div>
				</section>

				<section>
					<H>强调色</H>
					<div className="flex flex-wrap items-center gap-2">
						<button
							onClick={() => setAppearance({ accent: "" })}
							className={cx("h-8 rounded-full border px-3 text-xs transition", !accent ? "border-accent font-medium text-fg" : "border-line text-mut hover:border-zinc-400")}
							aria-label="主题默认"
						>
							<span className="mr-1.5 inline-block h-3 w-3 rounded-full border border-line-strong align-[-2px]" style={{ background: def.accent[mode] }} />
							主题默认
						</button>
						{def.accents.map((c) => (
							<button
								key={c}
								onClick={() => setAppearance({ accent: c })}
								className={cx("h-8 w-8 rounded-full border-[1.5px] border-black/25 shadow-[inset_0_0_0_1px_rgba(0,0,0,0.08)] ring-offset-2 ring-offset-[var(--bg)] dark:border-white/35 dark:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)]", c === accent && "ring-2 ring-fg")}
								style={{ background: c }}
								aria-label={c}
							/>
						))}
					</div>
					<p className="mt-2 text-xs text-mut2">明暗与强调色按设备独立保存；自定义主题会自动同步到本机主题库。</p>
				</section>
			</div>

			<section>
				<div className="mb-3 flex flex-wrap items-center gap-2">
					<div className="flex min-w-0 items-center gap-1.5 font-semibold">
						<span>外观主题</span>
						<Help>默认提供纯白/纯黑双模式。可在主题工作台可视化调色、让 AI 生成或编辑 JSON，也可直接把 .json 放进本机主题目录热更新。</Help>
					</div>
					<div className="ml-auto flex flex-wrap gap-2">
						<Button size="sm" variant="outline" onClick={askAssistantDesign} data-testid="ask-assistant-theme">
							<MessageSquarePlus size={14} /> 让助理帮我设计
						</Button>
						<Button size="sm" variant="primary" onClick={openNewTheme} data-testid="open-theme-designer">
							<Plus size={14} /> 开发 / 新建主题
						</Button>
					</div>
				</div>
				{err && <p className="mb-2 text-xs text-red-500">{err}</p>}
				<div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" role="radiogroup" aria-label="主题">
					{THEMES.map((th) => (
						<div key={th.id} className="min-w-0">
							<button role="radio" aria-checked={th.id === skin} aria-label={th.name} data-theme-id={th.id} onClick={() => setAppearance({ skin: th.id })} className={cardCls(th.id === skin)}>
								<ThemePreview theme={th} mode={mode} accent={th.id === skin ? accent || undefined : undefined} />
								<div className="flex min-w-0 items-center gap-2 px-1.5 pt-2">
									<span className="min-w-0 font-medium">{th.name}</span>
									<Badge tone="zinc">内置</Badge>
									{th.id === skin && <Check size={15} className="ml-auto shrink-0 text-accent" />}
								</div>
								<div className="px-1.5 pb-1 text-xs text-mut">{th.tagline}</div>
							</button>
							<div className={actions}>
								<Button size="sm" variant="ghost" onClick={() => openFromDefault(th)} data-testid={`copy-${th.id}`}>
									基于默认新建主题
								</Button>
							</div>
						</div>
					))}
					{customs.map((m) => {
						const sid = customSkinId(m.id);
						const td = themeDefFromManifest(m);
						return (
							<div key={m.id} className="min-w-0">
								<button role="radio" aria-checked={sid === skin} aria-label={m.name} data-theme-id={sid} onClick={() => setAppearance({ skin: sid, accent: "" })} className={cardCls(sid === skin)}>
									<ThemePreview theme={td} mode={mode} accent={sid === skin ? accent || undefined : undefined} />
									<div className="flex min-w-0 items-center gap-2 px-1.5 pt-2">
										<span className="min-w-0 font-medium">{m.name}</span>
										<Badge tone="accent">我的</Badge>
										{sid === skin && <Check size={15} className="ml-auto shrink-0 text-accent" />}
									</div>
									<div className="px-1.5 pb-1 text-xs text-mut">{td.tagline}</div>
								</button>
								<div className={actions}>
									<Button size="sm" variant="outline" onClick={() => openEditCustom(m)} data-testid={`edit-${m.id}`}>
										<Pencil size={12} /> 编辑
									</Button>
									<Button size="sm" variant="ghost" onClick={() => exportOne(m)}>
										<Download size={12} /> 导出
									</Button>
									<Button size="sm" variant="ghost" onClick={() => void removeCustom(m)}>
										<Trash2 size={12} /> 删除
									</Button>
								</div>
							</div>
						);
					})}
				</div>
			</section>

			<section>
				<H>语言 / Language</H>
				<div className="flex gap-2">
					<Button variant={getLang() === "zh" ? "primary" : "outline"} onClick={() => setLang("zh")}>
						简体中文
					</Button>
					<Button variant={getLang() === "en" ? "primary" : "outline"} onClick={() => setLang("en")}>
						English
					</Button>
				</div>
			</section>

			{studio.open && (
				<Suspense fallback={null}>
					<ThemeStudio
						open={studio.open}
						initial={studio.initial}
						isExisting={studio.isExisting}
						agentId={agentId}
						onThemeDraft={onThemeDraft}
						onOpenModels={() => useStore.getState().set({ settings: "models" })}
						onClose={() => setStudio({ open: false, initial: null, isExisting: false })}
						uploadFn={uploadFn}
						onSaved={() => void refreshThemes()}
					/>
				</Suspense>
			)}
		</div>
	);
}
