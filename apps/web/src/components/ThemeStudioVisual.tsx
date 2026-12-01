import { Moon, SlidersHorizontal, Sparkles, Sun } from "lucide-react";
import { useState } from "react";
import type { ThemeDecor, ThemeManifestV1, ThemeMotion } from "@pi-assistant/shared";
import type { Mode } from "../themes/registry";
import { COLOR_GROUPS, FONT_FIELDS, SIZE_FIELDS, toPickerHex } from "../themes/studio-helpers";
import { Button, Fold, Input, Select } from "./ui";

const MOTION_DURATIONS = ["80ms", "120ms", "180ms", "260ms", "400ms", "600ms"] as const;
const MOTION_EASES = ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "standard", "emphasized", "spring-soft"] as const;
const MOTION_GLOWS = ["none", "subtle", "normal", "strong"] as const;
const MOTION_STYLES = ["smooth", "steps"] as const;
const MOTION_SCALES = ["0.8", "1", "1.2", "1.5"] as const;

function optList(items: readonly string[], cur?: string) {
	const opts = [{ value: "", label: "默认" }, ...items.map((v) => ({ value: v, label: v }))];
	if (cur && !items.includes(cur)) opts.push({ value: cur, label: cur });
	return opts;
}

export function ThemeStudioVisual({
	draft,
	editMode,
	onEditMode,
	onChange,
}: {
	draft: ThemeManifestV1;
	editMode: Mode;
	onEditMode: (m: Mode) => void;
	onChange: (next: ThemeManifestV1) => void;
}) {
	const [openLayout, setOpenLayout] = useState(false);
	const [openMotion, setOpenMotion] = useState(false);
	const modeTokens = draft.modes[editMode];

	const setToken = (token: string, value: string) => {
		const nextMode = { ...modeTokens };
		if (!value.trim() && !token.startsWith("--bg") && !token.startsWith("--fg") && token !== "--acc") delete nextMode[token];
		else nextMode[token] = value;
		// 同步更新 --z-light / --z-dark 锚点，保持旧组件灰阶和谐
		if (token === "--bg" && editMode === "light") nextMode["--z-light"] = value;
		if (token === "--fg" && editMode === "light") nextMode["--z-dark"] = value;
		if (token === "--fg" && editMode === "dark") nextMode["--z-light"] = value;
		if (token === "--bg" && editMode === "dark") nextMode["--z-dark"] = value;
		onChange({ ...draft, modes: { ...draft.modes, [editMode]: nextMode } });
	};

	const setDecor = (patch: Partial<ThemeDecor>) => {
		onChange({ ...draft, decor: { ...draft.decor, ...patch } });
	};

	const setMotion = (patch: Partial<ThemeMotion>) => {
		const next: ThemeMotion = { ...draft.motion, ...patch };
		for (const k of Object.keys(next) as (keyof ThemeMotion)[]) if (next[k] === undefined || next[k] === "") delete next[k];
		onChange({ ...draft, motion: Object.keys(next).length ? next : undefined });
	};

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-end gap-3">
				<label className="min-w-[180px] flex-1 space-y-1">
					<span className="text-xs font-medium text-mut">主题名称</span>
					<Input value={draft.name} maxLength={24} onChange={(e) => onChange({ ...draft, name: e.target.value })} placeholder="例如 极简黑白 / 午夜蓝" data-testid="theme-studio-name" />
				</label>
				<div className="space-y-1">
					<span className="block text-xs font-medium text-mut">编辑模式</span>
					<div className="flex gap-1">
						<Button size="sm" variant={editMode === "light" ? "primary" : "outline"} onClick={() => onEditMode("light")} data-testid="theme-edit-light">
							<Sun size={13} /> 浅色
						</Button>
						<Button size="sm" variant={editMode === "dark" ? "primary" : "outline"} onClick={() => onEditMode("dark")} data-testid="theme-edit-dark">
							<Moon size={13} /> 深色
						</Button>
					</div>
				</div>
			</div>

			<div className="space-y-3">
				{COLOR_GROUPS.map((g) => (
					<div key={g.id} className="rounded-xl border border-line p-3">
						<div className="mb-2 text-xs font-semibold text-fg">{g.title}</div>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							{g.fields.map((f) => {
								const raw = modeTokens[f.token] ?? "";
								return (
									<div key={f.token} className="flex min-w-0 items-center gap-2 rounded-lg bg-hover/50 px-2 py-1.5">
										<input
											type="color"
											aria-label={`${f.label}取色`}
											value={toPickerHex(raw, editMode === "dark" ? "#111111" : "#ffffff")}
											onChange={(e) => setToken(f.token, e.target.value)}
											className="h-7 w-7 shrink-0 cursor-pointer rounded border border-line bg-transparent p-0.5"
										/>
										<div className="min-w-0 flex-1">
											<div className="truncate text-xs font-medium text-fg" title={f.hint}>{f.label}</div>
											<input
												type="text"
												aria-label={f.label}
												value={raw}
												onChange={(e) => setToken(f.token, e.target.value)}
												className="mt-0.5 w-full bg-transparent font-mono text-[11px] text-mut outline-none focus:text-fg"
												data-testid={`theme-token-${f.token.slice(2)}`}
											/>
										</div>
									</div>
								);
							})}
						</div>
					</div>
				))}
			</div>

			<div className="rounded-xl border border-line p-3">
				<Fold icon={SlidersHorizontal} title="圆角、字体与质感" hint="可选微调" open={openLayout} onToggle={() => setOpenLayout((v) => !v)} testId="theme-studio-layout-fold">
					<div className="space-y-3">
						<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
							{SIZE_FIELDS.map((f) => (
								<label key={f.token} className="space-y-1 text-xs">
									<span className="text-mut">{f.label}</span>
									<Input value={modeTokens[f.token] ?? ""} placeholder={f.placeholder} onChange={(e) => setToken(f.token, e.target.value)} className="!h-8 !text-xs font-mono" />
								</label>
							))}
						</div>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							{FONT_FIELDS.map((f) => (
								<label key={f.token} className="space-y-1 text-xs">
									<span className="text-mut">{f.label}</span>
									<Input value={modeTokens[f.token] ?? ""} placeholder={f.placeholder} onChange={(e) => setToken(f.token, e.target.value)} className="!h-8 !text-xs font-mono" />
								</label>
							))}
						</div>
						<div className="grid grid-cols-2 gap-2">
							<label className="space-y-1 text-xs">
								<span className="text-mut">阴影风格</span>
								<Select value={draft.decor?.shadow ?? "soft"} ariaLabel="阴影风格" options={[{ value: "soft", label: "柔和" }, { value: "elevated", label: "立体" }, { value: "none", label: "扁平无阴影" }]} onChange={(v) => setDecor({ shadow: v as ThemeDecor["shadow"] })} className="w-full" />
							</label>
							<label className="space-y-1 text-xs">
								<span className="text-mut">背景纹理</span>
								<Select value={draft.decor?.texture ?? "none"} ariaLabel="背景纹理" options={[{ value: "none", label: "纯色干净" }, { value: "dots", label: "细点阵" }, { value: "grid", label: "细网格" }]} onChange={(v) => setDecor({ texture: v as ThemeDecor["texture"] })} className="w-full" />
							</label>
							<label className="space-y-1 text-xs">
								<span className="text-mut">边角风格</span>
								<Select value={draft.decor?.corner ?? "round"} ariaLabel="边角风格" options={[{ value: "round", label: "平滑圆角" }, { value: "step2", label: "像素小阶梯" }, { value: "step4", label: "像素大阶梯" }]} onChange={(v) => setDecor({ corner: v as ThemeDecor["corner"] })} className="w-full" />
							</label>
							<label className="space-y-1 text-xs">
								<span className="text-mut">背景氛围</span>
								<Select value={draft.decor?.background ?? "flat"} ariaLabel="背景氛围" options={[{ value: "flat", label: "纯色" }, { value: "glow", label: "柔和光晕" }]} onChange={(v) => setDecor({ background: v as ThemeDecor["background"] })} className="w-full" />
							</label>
						</div>
					</div>
				</Fold>
			</div>

			<div className="rounded-xl border border-line p-3">
				<Fold icon={Sparkles} title="动效微调" hint="时长 / 缓动 / 光晕" open={openMotion} onToggle={() => setOpenMotion((v) => !v)} testId="theme-studio-motion-fold">
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<label className="space-y-1 text-xs"><span className="text-mut">常规时长</span><Select value={draft.motion?.duration ?? ""} ariaLabel="常规时长" testId="theme-motion-duration" options={optList(MOTION_DURATIONS, draft.motion?.duration)} onChange={(v) => setMotion({ duration: v || undefined })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">快速反馈</span><Select value={draft.motion?.durationFast ?? ""} ariaLabel="快速反馈" testId="theme-motion-duration-fast" options={optList(MOTION_DURATIONS, draft.motion?.durationFast)} onChange={(v) => setMotion({ durationFast: v || undefined })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">展开时长</span><Select value={draft.motion?.durationSlow ?? ""} ariaLabel="展开时长" testId="theme-motion-duration-slow" options={optList(MOTION_DURATIONS, draft.motion?.durationSlow)} onChange={(v) => setMotion({ durationSlow: v || undefined })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">时长倍率</span><Select value={draft.motion?.scale != null ? String(draft.motion.scale) : ""} ariaLabel="时长倍率" testId="theme-motion-scale" options={optList(MOTION_SCALES, draft.motion?.scale != null ? String(draft.motion.scale) : "")} onChange={(v) => setMotion({ scale: v ? Number(v) : undefined })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">通用缓动</span><Select value={draft.motion?.easeOut ?? ""} ariaLabel="通用缓动" testId="theme-motion-ease-out" options={optList(MOTION_EASES, draft.motion?.easeOut)} onChange={(v) => setMotion({ easeOut: v || undefined })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">光晕强度</span><Select value={draft.motion?.glow ?? ""} ariaLabel="光晕强度" testId="theme-motion-glow" options={optList(MOTION_GLOWS, draft.motion?.glow)} onChange={(v) => setMotion({ glow: (v || undefined) as ThemeMotion["glow"] })} className="w-full" /></label>
						<label className="space-y-1 text-xs"><span className="text-mut">过渡风格</span><Select value={draft.motion?.style ?? ""} ariaLabel="过渡风格" testId="theme-motion-style" options={optList(MOTION_STYLES, draft.motion?.style)} onChange={(v) => setMotion({ style: (v || undefined) as ThemeMotion["style"] })} className="w-full" /></label>
					</div>
				</Fold>
			</div>
		</div>
	);
}
