/**
 * Pi 品牌标识（内联 SVG，零外链）、自然中文状态轻标与按需说明气泡。
 */
import { AlertCircle, CheckCircle2, CircleDot, HelpCircle, Lock, Maximize2, Minimize2, PauseCircle, Sparkles, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { TaskStatus } from "./types";

export function PiMark({ size = 24 }: { size?: number }) {
	const uid = useId().replace(/:/g, "");
	return (
		<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width={size} height={size} aria-hidden="true" className="oa-pi-mark">
			<defs>
				<radialGradient id={`${uid}-bg`} cx="38%" cy="28%" r="85%">
					<stop offset="0" stopColor="#FFFFFF" />
					<stop offset="1" stopColor="#F2F2F5" />
				</radialGradient>
				<radialGradient id={`${uid}-c1`} cx="50%" cy="50%" r="50%">
					<stop offset="0" stopColor="#E66959" />
					<stop offset="1" stopColor="#F08A7C" />
				</radialGradient>
				<radialGradient id={`${uid}-c2`} cx="50%" cy="50%" r="50%">
					<stop offset="0" stopColor="#9C7DE3" />
					<stop offset="1" stopColor="#BDA6F2" />
				</radialGradient>
			</defs>
			<rect x="24" y="24" width="976" height="976" rx="240" fill={`url(#${uid}-bg)`} stroke="#E5E5EA" strokeWidth="26" />
			<circle cx="386" cy="512" r="222" fill={`url(#${uid}-c1)`} fillOpacity=".92" />
			<circle cx="638" cy="512" r="222" fill={`url(#${uid}-c2)`} fillOpacity=".78" />
		</svg>
	);
}

export const STATUS_META: Record<TaskStatus, { label: string; tone: "active" | "warn" | "paused" | "done" | "muted" | "danger" }> = {
	running: { label: "进行中", tone: "active" },
	waiting_decision: { label: "等你点头", tone: "warn" },
	paused: { label: "已暂停", tone: "paused" },
	done: { label: "已完成", tone: "done" },
	unverified: { label: "还没核实", tone: "muted" },
	failed: { label: "遇到卡点", tone: "danger" },
};

export function TaskStatusTag({ status }: { status: TaskStatus }) {
	const meta = STATUS_META[status];
	return (
		<span className={`oa-status oa-status-${meta.tone}`}>
			{status === "waiting_decision" ? (
				<AlertCircle size={12} aria-hidden="true" />
			) : status === "done" ? (
				<CheckCircle2 size={12} aria-hidden="true" />
			) : status === "paused" ? (
				<PauseCircle size={12} aria-hidden="true" />
			) : status === "unverified" ? (
				<Sparkles size={12} aria-hidden="true" />
			) : (
				<CircleDot size={12} aria-hidden="true" />
			)}
			<span>{meta.label}</span>
		</span>
	);
}

export function LockedModelBadge({ model }: { model: string }) {
	return (
		<span className="oa-model-lock-pill" data-testid="oa-model-lock-badge">
			<Lock size={11} aria-hidden="true" />
			<span>只用 {model}（不偷换）</span>
		</span>
	);
}

export function PanelRightActions({
	isFullPage,
	isExpanded,
	onToggleExpand,
	onClose,
	closeLabel = "关闭右侧栏",
}: {
	isFullPage: boolean;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
	onClose?: () => void;
	closeLabel?: string;
}) {
	if (isFullPage) return null;
	return (
		<div className="oa-panel-head-right">
			{onToggleExpand && (
				<button
					type="button"
					className="oa-icon-btn"
					aria-label={isExpanded ? "收起为右侧边栏" : "展开宽屏查看"}
					onClick={onToggleExpand}
					data-testid="oa-panel-expand"
				>
					{isExpanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
				</button>
			)}
			{onClose && (
				<button type="button" className="oa-icon-btn" aria-label={closeLabel} onClick={onClose} data-testid="oa-panel-close">
					<X size={16} aria-hidden="true" />
				</button>
			)}
		</div>
	);
}

export function OaTip({ label = "查看说明", children }: { label?: string; children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLSpanElement>(null);
	const popId = useId();

	useEffect(() => {
		if (!open) return;
		const onDoc = (e: MouseEvent) => {
			if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				setOpen(false);
			}
		};
		document.addEventListener("mousedown", onDoc);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("mousedown", onDoc);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [open]);

	return (
		<span ref={wrapRef} className="oa-tip-wrap">
			<button
				type="button"
				className="oa-tip-btn"
				aria-label={label}
				aria-expanded={open}
				aria-controls={open ? popId : undefined}
				onClick={() => setOpen((v) => !v)}
			>
				<HelpCircle size={14} aria-hidden="true" />
			</button>
			{open && (
				<span id={popId} role="note" className="oa-tip-pop">
					{children}
				</span>
			)}
		</span>
	);
}
