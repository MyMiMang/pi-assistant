/**
 * 模型弹层定位 Hook 与多选候选池组件（由 ModelPicker 复用并统一导出，避免大文件膨胀与循环依赖）。
 */
import { Brain, ChevronDown, Cpu, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { frequentModels, groupModelsByProvider, pickKey, searchModels, type MenuPick, type MenuPicks } from "../modelMenu";
import type { Provider } from "../types";
import { cx, useEscLayer } from "./ui";

export type ModelPick = MenuPick;
export type ModelPicks = MenuPicks;

export interface ModelEntry {
	provider: string;
	id: string;
	name: string;
	reasoning?: boolean;
	thinking?: string[];
	effectiveCapability?: unknown;
	providerName?: string;
	input?: string[];
	note?: string;
	badge?: string;
	star?: boolean;
	/** 这个模型的 Fast 能力（服务端按实际协议算；不按模型名猜） */
	fast?: { capability: "supported" | "requestable-unverified" | "unsupported"; reason?: string };
	/** 原生目录给出的模型升级 / 停用提示（仅展示用，不自动替用户换模型） */
	upgrade?: { model: string; copy?: string; retirementAt?: number };
}

/** 格式化模型升级提示（兼容秒 / 毫秒级 retirementAt；无升级信息返回 null）。 */
export function modelUpgradeHint(m: Pick<ModelEntry, "upgrade">): string | null {
	const u = m.upgrade;
	if (!u?.model) return null;
	const copy = u.copy?.trim();
	const base = copy ? (copy.includes(u.model) ? copy : `${copy}（可升级至 ${u.model}）`) : `建议升级至 ${u.model}`;
	if (typeof u.retirementAt === "number" && Number.isFinite(u.retirementAt) && u.retirementAt > 0) {
		const ms = u.retirementAt < 1e12 ? u.retirementAt * 1000 : u.retirementAt;
		const d = new Date(ms);
		if (!Number.isNaN(d.getTime())) {
			const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
			return `${base} · 预计 ${ymd} 停用`;
		}
	}
	return base;
}

const POP_GAP = 8;
const POP_MARGIN = 8;
/** 窄屏底部弹窗的 bottom 偏移（与 app.css 里 .pa-pop 的媒体查询一致：6rem） */
const POP_SHEET_BOTTOM = 96;

/** 按触发器位置算弹层坐标：默认放在 placement 一侧，放不下且另一侧更宽裕就翻转；水平/垂直都收在视口内。 */
function popoverStyle(anchor: HTMLElement, panel: HTMLElement, placement: "up" | "down", naturalHeight: number): CSSProperties {
	const r = anchor.getBoundingClientRect();
	const vw = document.documentElement.clientWidth;
	const vh = document.documentElement.clientHeight;
	const w = panel.offsetWidth || panel.getBoundingClientRect().width || 320;
	const h = naturalHeight || panel.offsetHeight;
	const roomBelow = vh - POP_MARGIN - (r.bottom + POP_GAP);
	const roomAbove = r.top - POP_GAP - POP_MARGIN;
	let below = placement !== "up";
	if (placement === "up" ? h > roomAbove && roomBelow > roomAbove : h > roomBelow && roomAbove > roomBelow) below = !below;
	const left = Math.max(POP_MARGIN, Math.min(r.left, vw - POP_MARGIN - w));
	if (vw <= 640) {
		const top = Math.max(POP_MARGIN, below ? r.bottom + POP_GAP : r.top - POP_GAP - h);
		return { position: "fixed", top, left, zIndex: 70, visibility: "visible", maxHeight: Math.max(200, Math.round(Math.min(vh * 0.72, vh - POP_SHEET_BOTTOM - POP_MARGIN))) };
	}
	const maxHeight = Math.max(48, Math.floor(below ? roomBelow : roomAbove));
	return below
		? { position: "fixed", top: r.bottom + POP_GAP, left, zIndex: 70, visibility: "visible", maxHeight }
		: { position: "fixed", bottom: vh - r.top + POP_GAP, left, zIndex: 70, visibility: "visible", maxHeight };
}

function naturalHeightOf(panel: HTMLElement): number {
	const prev = panel.style.maxHeight;
	panel.style.maxHeight = "none";
	const h = panel.offsetHeight;
	panel.style.maxHeight = prev;
	return h;
}

function samePopStyle(a: CSSProperties, b: CSSProperties) {
	return a.top === b.top && a.bottom === b.bottom && a.left === b.left && a.maxHeight === b.maxHeight && a.visibility === b.visibility;
}

export const MODEL_MENU_WIDTH = "min(var(--pa-model-menu-w, 420px), calc(100vw - 16px))";
export const modelMenuSize: CSSProperties = { width: MODEL_MENU_WIDTH, maxWidth: MODEL_MENU_WIDTH };

/** 按钮 + 弹层的通用状态：open、触发器 ref、弹层 ref、弹层内联定位 style。 */
export function usePopover(placement: "up" | "down" = "down", opts?: { onEscape?: () => void | boolean; layoutKey?: unknown }) {
	const [open, setOpen] = useState(false);
	const layoutKey = opts?.layoutKey;
	const ref = useRef<HTMLDivElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const natural = useRef(0);
	const onEscape = useRef(opts?.onEscape);
	onEscape.current = opts?.onEscape;
	const [style, setStyle] = useState<CSSProperties>({ position: "fixed", top: 0, left: 0, zIndex: 70, visibility: "hidden" });
	useEscLayer(open, () => {
		const keepOpen = onEscape.current?.() === false;
		if (!keepOpen) setOpen(false);
	});
	useEffect(() => {
		if (!open) return;
		const inside = (t: EventTarget | null) => !!ref.current?.contains(t as Node) || !!menuRef.current?.contains(t as Node) || (t instanceof Element && !!t.closest(".pa-help-pop"));
		const h = (e: MouseEvent) => { if (!inside(e.target)) setOpen(false); };
		document.addEventListener("mousedown", h);
		return () => document.removeEventListener("mousedown", h);
	}, [open]);
	useLayoutEffect(() => {
		if (!open) return;
		const anchor = ref.current;
		const panel = menuRef.current;
		if (!anchor || !panel) return;
		natural.current = naturalHeightOf(panel);
		const place = () => {
			const a = ref.current;
			const p = menuRef.current;
			if (!a || !p) return;
			const next = popoverStyle(a, p, placement, natural.current);
			setStyle((prev) => (samePopStyle(prev, next) ? prev : next));
		};
		place();
		const ro = new ResizeObserver(place);
		ro.observe(panel);
		addEventListener("resize", place);
		document.addEventListener("scroll", place, true);
		return () => {
			ro.disconnect();
			removeEventListener("resize", place);
			document.removeEventListener("scroll", place, true);
		};
	}, [open, placement, layoutKey]);
	return { open, setOpen, ref, menuRef, style };
}

function PoolOption({ m, checked, id, onToggle }: { m: ModelEntry; checked: boolean; id: string; onToggle: (m: ModelEntry, checked: boolean) => void }) {
	const upgradeHint = modelUpgradeHint(m);
	return (
		<label className={cx("flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm hover:bg-hover", checked && "bg-hover")} data-testid={`${id}-option`} data-model={pickKey(m)} title={upgradeHint ? `${m.name} · ${upgradeHint}` : m.name}>
			<input type="checkbox" className="mt-1 shrink-0 accent-[var(--acc)]" checked={checked} onChange={(e) => onToggle(m, e.target.checked)} data-testid={`${id}-check`} />
			<span className="min-w-0 flex-1">
				<span className="block truncate">
					{m.star ? "★ " : ""}
					{m.name}
				</span>
				{(m.badge || m.note) && (
					<span className="block truncate text-[11px] text-mut">
						{m.badge ? `${m.badge} · ` : ""}
						{m.note ?? ""}
					</span>
				)}
				{upgradeHint && (
					<span className="block truncate text-[11px] text-amber-600 dark:text-amber-400" data-testid={`${id}-upgrade-hint`}>
						{upgradeHint}
					</span>
				)}
			</span>
			{m.reasoning && <Brain size={12} className="mt-1 shrink-0 text-mut" aria-label="支持推理" />}
		</label>
	);
}

export interface ModelPoolMenuProps {
	id: string;
	models: ModelEntry[];
	providers: Provider[];
	value: { provider: string; id: string }[];
	picks?: ModelPicks;
	onToggle: (m: ModelEntry, checked: boolean) => void;
	panelRef?: RefObject<HTMLDivElement | null>;
	panelStyle?: CSSProperties;
}

/** 候选池多选菜单：搜索 + 常用 + 按服务分组，勾选不关菜单（复用 ModelMenu 的分组/搜索/常用规则）。 */
export function ModelPoolMenu({ id, models, providers, value, picks, onToggle, panelRef, panelStyle }: ModelPoolMenuProps) {
	const [q, setQ] = useState("");
	const [openGroups, setOpenGroups] = useState<string[]>(() => (models[0] ? [models[0].provider] : []));
	const nameOf = (p: string) => providers.find((x) => x.id === p)?.name ?? models.find((m) => m.provider === p)?.providerName ?? p;
	const selKeys = new Set(value.map(pickKey));
	const shown = searchModels(models, q, nameOf);
	const frequent = frequentModels(models, picks, q, 5);
	const groups = groupModelsByProvider(shown, nameOf);
	const isOpen = (p: string) => !!q.trim() || openGroups.includes(p);
	return (
		<div ref={panelRef} style={{ ...panelStyle, ...modelMenuSize }} className="pa-pop flex flex-col rounded-xl border border-line bg-card p-1.5 shadow-lg" data-testid={`${id}-menu`}>
			<label className="mb-1 flex items-center gap-2 rounded-lg bg-hover px-2.5 py-1.5">
				<Search size={14} className="text-mut" />
				<input autoFocus className="min-w-0 flex-1 bg-transparent text-sm outline-none" placeholder="搜索模型或服务…" value={q} onChange={(e) => setQ(e.target.value)} data-testid={`${id}-search`} />
			</label>
			<div className="px-2.5 pb-1 text-[11px] text-mut2">{value.length ? `已选 ${value.length} 个；派活时在池内按任务挑，失败只在池内换` : "一个都不选 = 跟随主会话当前模型"}</div>
			<div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
				{!models.length && <div className="p-3 text-sm text-mut">还没有配置模型服务：在 设置 › 模型 里添加</div>}
				{!!models.length && !shown.length && <div className="p-3 text-sm text-mut">没有匹配的模型</div>}
				{frequent.length > 0 && (
					<div className="py-1" data-testid={`${id}-frequent`}>
						<div className="px-2.5 pb-0.5 text-[11px] font-semibold tracking-wide text-mut uppercase">常用</div>
						{frequent.map((m) => (
							<PoolOption key={pickKey(m)} m={m} checked={selKeys.has(pickKey(m))} id={id} onToggle={onToggle} />
						))}
					</div>
				)}
				{groups.map((g) => (
					<div key={g.provider} className="py-1">
						<button className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1 text-left" onClick={() => setOpenGroups((l) => (l.includes(g.provider) ? l.filter((x) => x !== g.provider) : [...l, g.provider]))} aria-expanded={isOpen(g.provider)} data-testid={`${id}-group-${g.provider}`}>
							<ChevronDown size={12} className={cx("shrink-0 text-mut transition-transform", !isOpen(g.provider) && "-rotate-90")} />
							<span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-wide text-mut uppercase">{g.name}</span>
							<span className="shrink-0 text-[11px] text-mut2">{g.models.filter((m) => selKeys.has(pickKey(m))).length || g.models.length}</span>
						</button>
						{isOpen(g.provider) && g.models.map((m) => <PoolOption key={pickKey(m)} m={m} checked={selKeys.has(pickKey(m))} id={id} onToggle={onToggle} />)}
					</div>
				))}
			</div>
		</div>
	);
}

export interface ModelPoolButtonProps {
	testid: string;
	id?: string;
	models: ModelEntry[];
	providers: Provider[];
	value: { provider: string; id: string }[];
	picks?: ModelPicks;
	onToggle: (m: ModelEntry, checked: boolean) => void;
	text: string;
	title?: string;
	ariaLabel?: string;
	buttonClass?: string;
	placement?: "up" | "down";
	onOpen?: () => void;
}

/** 共用的「候选池按钮 + 多选菜单」：勾选后菜单不关，方便一次选好几个。 */
export function ModelPoolButton({ testid, id = testid, models, providers, value, picks, onToggle, text, title, ariaLabel, buttonClass, placement, onOpen }: ModelPoolButtonProps) {
	const { open, setOpen, ref, menuRef, style } = usePopover(placement ?? "down");
	return (
		<div className="relative min-w-0" ref={ref}>
			<button className={cx("pa-chip sm !shrink min-w-0", buttonClass)} onClick={() => { if (!open) onOpen?.(); setOpen(!open); }} title={title} aria-label={ariaLabel} data-testid={testid}>
				<Cpu className="pa-ic" />
				<span className="truncate">{text}</span>
				<ChevronDown size={12} />
			</button>
			{open && createPortal(<ModelPoolMenu id={id} models={models} providers={providers} value={value} picks={picks} onToggle={onToggle} panelRef={menuRef} panelStyle={style} />, document.body)}
		</div>
	);
}
