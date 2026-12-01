import { Check, Loader2, Moon, Palette, Sun, X } from "lucide-react";
import { useState } from "react";
import { useStore } from "../store";
import { clearGlobalThemePreview, commitGlobalThemePreview, toggleGlobalPreviewMode, useThemeLibrary } from "../themes/live-preview";
import { Button } from "./ui";

/** 全局实时预览浮动条：助理在对话中推送主题预览，或在工作台开启全屏实时预览时出现。 */
export function ThemePreviewBanner() {
	const preview = useThemeLibrary((s) => s.preview);
	const theme = useStore((s) => s.theme);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	if (!preview) return null;
	const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
	const sourceLabel = preview.source === "agent" || preview.source === "assistant" ? "助理" : preview.source === "user" ? "本地预览" : preview.source || "预览";
	const save = async () => {
		setBusy(true);
		setErr("");
		const r = await commitGlobalThemePreview();
		setBusy(false);
		if (!r.ok) setErr(r.error);
	};
	return (
		<div
			className="fixed bottom-4 left-1/2 z-[60] flex w-max max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-2xl border border-line bg-card/95 px-3.5 py-2 text-xs shadow-lg backdrop-blur-md"
			role="status"
			data-testid="theme-preview-banner"
		>
			<span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
				<Palette size={14} className="shrink-0 text-accent" />
				<span className="truncate">正在预览主题「{preview.manifest.name}」（来自{sourceLabel}）</span>
			</span>
			<div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
				<Button size="sm" variant="ghost" onClick={toggleGlobalPreviewMode} title="切换浅色 / 深色预览" data-testid="theme-preview-toggle-mode">
					{dark ? <Sun size={13} /> : <Moon size={13} />}
					{dark ? "浅色" : "深色"}
				</Button>
				<Button size="sm" variant="primary" disabled={busy} onClick={() => void save()} data-testid="theme-preview-save">
					{busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
					保存并应用
				</Button>
				<Button size="sm" variant="outline" disabled={busy} onClick={() => clearGlobalThemePreview(true, { syncServer: true })} data-testid="theme-preview-cancel">
					<X size={13} />
					取消恢复
				</Button>
			</div>
			{err && <div className="w-full text-[11px] text-red-500">{err}</div>}
		</div>
	);
}
