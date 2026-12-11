import { InboxButton } from "./Proactive";
import { CheckSquare, Ellipsis, FolderInput, Laptop, Moon, Pencil, Trash2, PanelLeftClose, Plus, Search, Settings as Cog, Smartphone, Square, Sun, WifiOff } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { api } from "../api";
import { t } from "../i18n";
import { setAppearance, useStore } from "../store";
import { openAgentDetails } from "./InfoPane";
import { AgentEditor } from "./AgentEditor";
import { NewRoom, StackedAvatars } from "./RoomChat";
import { Avatar, Button, cx, fmtTime, Modal } from "./ui";
import { BRAND } from "@pi-assistant/shared";
import { MemoryHealthDot } from "./MemoryHealthDot";
import { SidebarPersonalFolders } from "./SidebarPersonalFolders";
import { SidebarRoomSection } from "./SidebarRoomSection";
import { RemotePeerSwitch } from "./RemotePeerSwitch";


export default memo(function Sidebar() {
	const { allAgents, current, conn, tasks, theme, rooms, room, sysLocal, sysTunnelOnline, sysMemoryWarn } = useStore(useShallow((s) => ({
		allAgents: s.agents,
		current: s.current,
		conn: s.conn,
		tasks: s.tasks,
		theme: s.theme,
		rooms: s.rooms,
		room: s.room,
		sysLocal: s.system?.local,
		sysTunnelOnline: s.system?.tunnel.state === "online",
		sysMemoryWarn: !!s.system?.memoryHealth && s.system.memoryHealth.level !== "ok",
	})));
	// 群专属助理不在侧边栏（在群成员里）
	const agents = useMemo(() => allAgents.filter((a) => a.scope !== "room"), [allAgents]);
	const [newRoom, setNewRoom] = useState(false);
	const [q, setQ] = useState("");
	const [creating, setCreating] = useState<{ folderId?: string } | null>(null);
	const [moveId, setMoveId] = useState<string | null>(null);
	const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
	const [del, setDel] = useState<string | null>(null);
	const press = useRef<{ t: number; fired: boolean } | null>(null);
	useEffect(() => {
		if (!menu) return;
		const close = () => setMenu(null);
		const key = (e: KeyboardEvent) => e.key === "Escape" && close();
		window.addEventListener("pointerdown", close);
		window.addEventListener("resize", close);
		window.addEventListener("keydown", key);
		return () => (window.removeEventListener("pointerdown", close), window.removeEventListener("resize", close), window.removeEventListener("keydown", key));
	}, [menu]);
	const openMenu = (id: string, x: number, y: number) => setMenu({ id, x: Math.max(8, Math.min(x, window.innerWidth - 180)), y: Math.max(8, Math.min(y, window.innerHeight - 100)) });
	// 每个助理有几个帮手在干活：侧栏点一下打开它的执行记录（每行都能看过程），不再只是一行看不进去的数字
	const working = useMemo(() => agents.map((a) => ({ a, n: (tasks[a.id] ?? []).filter((x) => x.status === "running" || x.status === "queued").length })).filter((x) => x.n > 0), [agents, tasks]);
	const openDetails = (id: string, tab: "profile" | "tasks") => void useStore.getState().selectAgent(id).then(() => {
		const { current, room } = useStore.getState();
		if (current === id && !room) openAgentDetails(id, tab, tab === "tasks" ? "background" : undefined);
	});
	const openWork = (id: string) => openDetails(id, "tasks");
	const dark = document.documentElement.dataset.mode === "dark";
	return (
		<aside className="pa-sidebar safe-top h-full">
			<div className="pa-brand">
				<img className="pa-logo" src="/icon.svg" alt="" />
				<span className="pa-brand-name">{BRAND.name}</span>
				<button className="pa-icon-btn ghost pa-theme-toggle" title="切换浅色 / 深色" onClick={() => setAppearance({ theme: dark ? "light" : "dark" })} data-mode-now={theme}>
					{dark ? <Moon className="pa-ic" /> : <Sun className="pa-ic" />}
				</button>
				<button className="pa-icon-btn ghost pa-side-collapse" title="收起助理列表" aria-label="收起助理列表" onClick={() => useStore.getState().setLayout({ sideCollapsed: true })}>
					<PanelLeftClose className="pa-ic" />
				</button>
			</div>
			<div className="px-3 pb-2"><RemotePeerSwitch /></div>
			<button className="pa-new-btn" title={t("新建助理")} onClick={() => setCreating({})}>
				<Plus className="pa-ic" />
				<span>{t("新建助理")}</span>
			</button>
			<label className="pa-search">
				<Search className="pa-ic" />
				<input className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-mut2" placeholder={t("搜索")} value={q} onChange={(e) => setQ(e.target.value)} />
			</label>
			<nav className="pa-agents scrollbar-thin min-h-0 flex-1 overflow-y-auto">
				<SidebarPersonalFolders agents={agents} current={room ? null : current} query={q} moveId={moveId} onCloseMove={() => setMoveId(null)} onCreateAgent={(folderId) => setCreating({ folderId })} renderAgent={(a, selection, drag) => (
					<div key={a.id} className="flex min-w-0 items-center">
					<button
						role={selection ? "checkbox" : undefined}
						aria-checked={selection?.checked}
						aria-label={selection ? `选择 ${a.name}` : undefined}
						data-testid="sidebar-agent"
						data-name={a.name}
						onClick={() => {
							if (press.current?.fired) return void (press.current = null);
							if (selection) return selection.toggle();
							void useStore.getState().selectAgent(a.id);
						}}
						onContextMenu={(e) => {
							e.preventDefault();
							if (selection || press.current?.fired) return;
							openMenu(a.id, e.clientX, e.clientY);
						}}
						onPointerDown={(e) => {
							drag?.start(e);
							if (selection || e.pointerType === "mouse") return;
							const { clientX, clientY } = e;
							const st = { t: 0, fired: false };
							st.t = window.setTimeout(() => {
								st.fired = true;
								navigator.vibrate?.(10);
								openMenu(a.id, clientX, clientY);
							}, 500);
							press.current = st;
						}}
						onPointerMove={(e) => e.pointerType !== "mouse" && press.current && !press.current.fired && (clearTimeout(press.current.t), (press.current = null))}
						onPointerUp={() => press.current && !press.current.fired && (clearTimeout(press.current.t), (press.current = null))}
						onPointerCancel={() => press.current && (clearTimeout(press.current.t), (press.current = null))}
						style={{ WebkitTouchCallout: "none", userSelect: "none", touchAction: drag ? "pan-y" : undefined }}
						className={cx("pa-agent min-w-0 flex-1", (selection ? selection.checked : a.id === current && !room) && "active")}
					>
						{selection && (selection.checked ? <CheckSquare size={16} className="shrink-0" /> : <Square size={16} className="shrink-0" />)}
						<Avatar agentId={a.id} text={a.avatar} color={a.color} size={32} running={a.status === "running"} />
						<span className="pa-agent-txt">
							<b className="truncate">{a.name}</b>
							<small>{a.status === "running" ? "正在工作…" : a.description || (a.last?.content.replace(/[#*`>\n]/g, " ").slice(0, 40) ?? "")}</small>
						</span>
						{a.unread > 0 && (a.id !== current || room) ? <span className="pa-badge">{a.unread > 99 ? "99+" : a.unread}</span> : <span className="shrink-0 text-[11px] text-mut2">{a.last ? fmtTime(a.last.created_at) : ""}</span>}
					</button>
						{drag && <button type="button" className="pa-icon-btn ghost shrink-0 pa-folder-drag-handle" data-testid="sidebar-agent-drag-handle" title="拖动或移动到文件夹" aria-label={`拖动 ${a.name} 或移动到文件夹`} onPointerDown={(e) => drag.start(e, true)} onClick={() => setMoveId(a.id)}>
							<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">{[6, 12, 18].map(y => <g key={y}><circle cx="9" cy={y} r="1.5" /><circle cx="15" cy={y} r="1.5" /></g>)}</svg>
						</button>}
						{!selection && <button type="button" className="pa-icon-btn ghost shrink-0 !h-10 !w-10" title={`${a.name}更多操作`} aria-label={`${a.name}更多操作`} aria-haspopup="menu" onClick={(e) => {
							const { right, bottom } = e.currentTarget.getBoundingClientRect();
							openMenu(a.id, right - 170, bottom);
						}}><Ellipsis size={17} /></button>}
					</div>
				)} />
				<SidebarRoomSection onCreate={() => setNewRoom(true)}>
				{rooms.filter((r) => !q || r.name.includes(q)).map((r) => {
					const who = r.last?.role === "user" ? "我" : r.members.find((m) => m.agentId === r.last?.agent_id)?.name;
					return (
						<button key={r.id} data-testid="sidebar-room" className={cx("pa-agent", r.id === room && "active")} onClick={() => void useStore.getState().selectRoom(r.id)}>
							<StackedAvatars room={r} size={20} max={3} />
							<span className="pa-agent-txt">
								<b className="truncate">{r.name}</b>
								<small>{r.state?.running ? "正在讨论…" : r.last ? `${who ? `${who}：` : ""}${r.last.content.replace(/[#*`>\n]/g, " ").slice(0, 40)}` : `${r.members.filter((m) => !m.left).length} 位成员`}</small>
							</span>
							{r.unread > 0 && r.id !== room ? <span className="pa-badge" data-testid="room-unread">{r.unread > 99 ? "99+" : r.unread}</span> : <span className="shrink-0 text-[11px] text-mut2">{r.last ? fmtTime(r.last.created_at) : ""}</span>}
						</button>
					);
				})}
				{!rooms.length && !q && (
					<button className="mx-2.5 mb-1 text-left text-xs text-mut2 hover:text-fg" onClick={() => setNewRoom(true)}>
						把几个助理拉进一个群，一起干活
					</button>
				)}
				</SidebarRoomSection>
				{working.length > 0 && (
					<>
						<div className="pa-sec-label">{t("帮手")}</div>
						{working.map(({ a, n }) => (
							<button key={a.id} className="mx-1 block w-[calc(100%-0.5rem)] truncate rounded-md px-2 py-1 text-left text-xs text-mut hover:bg-hover hover:text-fg" data-testid="side-helpers" onClick={() => openWork(a.id)}>
								{a.name} · {n} 个在干活
							</button>
						))}
					</>
				)}
			</nav>
			<div className="pa-side-foot safe-bottom">
				<span className="pa-me">{sysLocal ? <Laptop size={14} /> : <Smartphone size={14} />}</span>
				<span className="pa-me-txt">
					<b>{sysLocal ? t("本机") : t("远程")}</b>
					<small>{sysTunnelOnline ? "远程访问已开启" : sysLocal ? "这台电脑" : "通过远程入口"}</small>
				</span>
				<span className="pa-conn">
					{conn === "open" ? <i /> : <WifiOff size={12} className="text-amber-500" />}
					{conn === "open" ? "已连接" : "连接中…"}
				</span>
				<InboxButton />
				<button className="pa-icon-btn ghost relative" title={t("设置")} aria-label={t("设置")} onClick={() => useStore.getState().set({ drawer: false, settings: sysMemoryWarn ? "memory" : "models" })}>
					<Cog className="pa-ic" />
					<MemoryHealthDot className="absolute top-1 right-1" />
				</button>
			</div>
			<NewAgent open={!!creating} folderId={creating?.folderId} onClose={() => setCreating(null)} />
			<NewRoom open={newRoom} onClose={() => setNewRoom(false)} />
			{menu && createPortal(
				<div
					role="menu"
					data-testid="agent-menu"
					className="fixed z-50 min-w-40 rounded-lg border border-line bg-panel p-1 text-sm shadow-lg"
					style={{ left: Math.max(8, Math.min(menu.x, innerWidth - 220)), top: Math.max(8, Math.min(menu.y, innerHeight - 160)), maxWidth: "calc(100vw - 16px)" }}
					onPointerDown={(e) => e.stopPropagation()}
				>
					<button role="menuitem" className="flex w-full items-center gap-2 rounded px-3 py-2 text-left hover:bg-hover" onClick={() => {
						openDetails(menu.id, "profile");
						setMenu(null);
					}}>
						<Pencil size={14} /> 编辑
					</button>
					<button role="menuitem" className="flex w-full items-center gap-2 rounded px-3 py-2 text-left hover:bg-hover" onClick={() => (setMoveId(menu.id), setMenu(null))}>
						<FolderInput size={14} /> 移动到文件夹
					</button>
					<button role="menuitem" className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-red-600 hover:bg-hover" onClick={() => (setDel(menu.id), setMenu(null))}>
						<Trash2 size={14} /> 删除助理
					</button>
				</div>,
				document.body,
			)}
			<DeleteAgent id={del} onClose={() => setDel(null)} />
		</aside>
	);
});

function NewAgent({ open, folderId, onClose }: { open: boolean; folderId?: string; onClose: () => void }) {
	return (
		<Modal open={open} onClose={onClose} title={t("新建助理")} ariaLabel={t("新建助理")}>
			<div className="p-5">
				{open && (
					<AgentEditor
						folderId={folderId}
						onCancel={onClose}
						onDone={(a) => {
							void useStore.getState().selectAgent(a.id);
							onClose();
						}}
					/>
				)}
			</div>
		</Modal>
	);
}

function DeleteAgent({ id, onClose }: { id: string | null; onClose: () => void }) {
	const agent = useStore((s) => s.agents.find((a) => a.id === id));
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const go = async () => {
		if (!id) return;
		setBusy(true);
		setErr("");
		try {
			await api(`/api/agents/${id}`, { method: "DELETE" });
			const s = useStore.getState();
			const wasCurrent = s.current === id;
			await s.loadAgents();
			if (wasCurrent) {
				const next = useStore.getState().agents[0];
				if (next) s.selectAgent(next.id);
				else s.set({ current: null });
			}
			onClose();
		} catch (e) {
			setErr((e as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal open={!!id} onClose={onClose} title={`删除助理「${agent?.name ?? ""}」？`} testId="delete-agent-dialog">
			<div className="space-y-4 p-5 text-sm">
				<p>它的对话、定时任务和记忆会一起清掉；它的文件和工作区会先挪进回收站，删错了还能找回来。</p>
				{err && <p className="text-red-600">{err}</p>}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" onClick={onClose}>取消</Button>
					<Button variant="danger" disabled={busy} onClick={go} data-testid="confirm-delete-agent">确认删除</Button>
				</div>
			</div>
		</Modal>
	);
}
