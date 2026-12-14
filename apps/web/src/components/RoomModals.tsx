/** 群聊相关弹窗：新建群聊、群设置、删除群聊与成员勾选列表 */
import { Crown, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Agent, Room } from "../types";
import { Avatar, Button, Help, Modal, cx } from "./ui";

function AgentChecklist({
	agents,
	selected,
	manager,
	onToggle,
	onManager,
}: {
	agents: { id: string; name: string; avatar: string; color: string; scope?: string }[];
	selected: string[];
	manager: string | null;
	onToggle: (id: string) => void;
	onManager: (id: string) => void;
}) {
	return (
		<div className="pa-room-pick scrollbar-thin" data-testid="room-pick">
			{agents.map((a) => {
				const on = selected.includes(a.id);
				return (
					<div key={a.id} className={cx("pa-room-pick-row", on && "on")} data-name={a.name}>
						<label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
							<input type="checkbox" checked={on} onChange={() => onToggle(a.id)} data-testid="room-pick-agent" />
							<Avatar agentId={a.id} text={a.avatar} color={a.color} size={24} />
							<span className="min-w-0 truncate text-sm">{a.name}</span>
							{a.scope === "room" && <small className="shrink-0 text-mut2">群专属</small>}
						</label>
						{on && (
							<button className={cx("pa-chip sm shrink-0", manager === a.id ? "!border-amber-400 !text-amber-600" : "")} onClick={() => onManager(a.id)} data-testid="room-pick-manager" title="设为管理者">
								<Crown className="pa-ic" />
								<span className="max-[420px]:hidden">{manager === a.id ? "管理者" : "设为管理者"}</span>
							</button>
						)}
					</div>
				);
			})}
		</div>
	);
}

function nextSelection(sel: string[], mgr: string | null, id: string) {
	const next = sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
	return { next, mgr: next.includes(mgr ?? "") ? mgr : (next[0] ?? null) };
}

export function NewRoom({ open, onClose }: { open: boolean; onClose: () => void }) {
	const agents = useStore((s) => s.agents).filter((a) => a.scope !== "room");
	const [name, setName] = useState(""),
		[purpose, setPurpose] = useState(""),
		[sel, setSel] = useState<string[]>([]),
		[mgr, setMgr] = useState<string | null>(null);
	const [busy, setBusy] = useState(false),
		[err, setErr] = useState("");
	useEffect(() => {
		if (open) (setName(""), setPurpose(""), setSel([]), setMgr(null), setErr(""));
	}, [open]);
	const toggle = (id: string) => {
		const r = nextSelection(sel, mgr, id);
		setSel(r.next);
		setMgr(r.mgr);
	};
	const builtin = async () => {
		setBusy(true);
		try {
			const a = await api<Agent>("/api/rooms/builtin-manager", { method: "POST", json: {} });
			await useStore.getState().loadAgents();
			setSel((s) => [a.id, ...s]);
			setMgr(a.id);
		} finally {
			setBusy(false);
		}
	};
	const create = async () => {
		setBusy(true);
		setErr("");
		try {
			const r = await api<Room>("/api/rooms", { method: "POST", json: { name, purpose, memberIds: sel, managerId: mgr } });
			await useStore.getState().loadRooms();
			void useStore.getState().selectRoom(r.id);
			onClose();
		} catch (e) {
			setErr((e as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal open={open} onClose={onClose} title="新建群聊" testId="new-room">
			<div className="space-y-3 p-5">
				<input className="pa-input" placeholder="群名（可不填）" value={name} onChange={(e) => setName(e.target.value)} data-testid="room-name" />
				<div className="flex items-center gap-1 text-sm font-medium">
					选择助理 <Help>管理者：你不 @ 人时由它回答并分配任务。其他助理只有被你或管理者 @ 时才说话，省 token。</Help>
				</div>
				<AgentChecklist agents={agents} selected={sel} manager={mgr} onToggle={toggle} onManager={setMgr} />
				<button className="pa-chip sm" onClick={builtin} disabled={busy} data-testid="builtin-manager">
					<Plus className="pa-ic" /> 添加内置管理者「管家」
				</button>
				<textarea className="pa-input !h-20 resize-y !p-2 text-sm" placeholder="群说明（可不填）：这个群做什么、有什么规矩，所有成员都会看到" value={purpose} onChange={(e) => setPurpose(e.target.value)} />
				{err && <p className="text-sm text-red-600">{err}</p>}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" onClick={onClose}>
						取消
					</Button>
					<Button variant="primary" disabled={busy || !sel.length} onClick={create} data-testid="room-create">
						创建
					</Button>
				</div>
			</div>
		</Modal>
	);
}

export function RoomSettings({ room, open, onClose }: { room: Room; open: boolean; onClose: () => void }) {
	const allAgents = useStore((s) => s.agents);
	const candidates = allAgents.filter((a) => a.scope !== "room" || a.room_id === room.id);
	const [name, setName] = useState(room.name),
		[purpose, setPurpose] = useState(room.purpose),
		[sel, setSel] = useState<string[]>([]),
		[mgr, setMgr] = useState<string | null>(room.managerId),
		[caps, setCaps] = useState(room.caps);
	const [busy, setBusy] = useState(false),
		[err, setErr] = useState(""),
		[del, setDel] = useState(false);
	useEffect(() => {
		if (!open) return;
		setName(room.name);
		setPurpose(room.purpose);
		setMgr(room.managerId);
		setCaps(room.caps);
		setErr("");
		setSel(room.members.filter((m) => !m.left && !m.deleted).map((m) => m.agentId));
	}, [open]);
	const toggle = (id: string) => {
		const r = nextSelection(sel, mgr, id);
		setSel(r.next);
		setMgr(r.mgr);
	};
	const save = async () => {
		setBusy(true);
		setErr("");
		try {
			await api(`/api/rooms/${room.id}`, { method: "PATCH", json: { name, purpose, memberIds: sel, managerId: mgr, caps } });
			onClose();
		} catch (e) {
			setErr((e as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const builtin = async () => {
		setBusy(true);
		try {
			const a = await api<Agent>("/api/rooms/builtin-manager", { method: "POST", json: { roomId: room.id } });
			await useStore.getState().loadAgents();
			setSel((s) => [...s, a.id]);
			setMgr(a.id);
		} finally {
			setBusy(false);
		}
	};
	const num = (k: "maxTurns" | "perAgent" | "maxDepth", label: string, help: string) => (
		<label className="flex items-center justify-between gap-2 text-sm">
			<span className="flex min-w-0 items-center gap-1">
				{label}
				<Help>{help}</Help>
			</span>
			<input type="number" min={k === "maxDepth" ? 0 : 1} max={30} className="pa-input !h-8 !w-20 !px-2" value={caps[k]} onChange={(e) => setCaps({ ...caps, [k]: Number(e.target.value) })} data-testid={`cap-${k}`} />
		</label>
	);
	return (
		<Modal open={open} onClose={onClose} title="群设置" testId="room-settings">
			<div className="space-y-3 p-5">
				<input className="pa-input" value={name} onChange={(e) => setName(e.target.value)} aria-label="群名" data-testid="room-settings-name" />
				<textarea className="pa-input !h-20 resize-y !p-2 text-sm" placeholder="群说明：所有成员每次发言前都会看到" value={purpose} onChange={(e) => setPurpose(e.target.value)} aria-label="群说明" />
				<div className="text-sm font-medium">成员与管理者</div>
				<AgentChecklist agents={candidates} selected={sel} manager={mgr} onToggle={toggle} onManager={setMgr} />
				{!candidates.some((a) => a.name === "管家") && (
					<button className="pa-chip sm" onClick={builtin} disabled={busy}>
						<Plus className="pa-ic" /> 添加内置管理者「管家」
					</button>
				)}
				<details className="rounded-xl border border-line p-3">
					<summary className="cursor-pointer text-sm font-medium">发言上限</summary>
					<div className="mt-3 space-y-2">
						<label className="flex items-center justify-between gap-2 text-sm">
							<span className="flex items-center gap-1">
								成员做完后管理者总结<Help>派出去的成员都回复后，管理者再说一次，汇总结果或继续分配。</Help>
							</span>
							<input type="checkbox" checked={caps.followup} onChange={(e) => setCaps({ ...caps, followup: e.target.checked })} data-testid="cap-followup" />
						</label>
						{num("maxTurns", "每轮最多发言", "你发一条消息后，所有助理加起来最多说几次。到上限会暂停，回复“继续”或点继续。")}
						{num("perAgent", "每人每轮最多", "同一个助理一轮里最多说几次。")}
						{num("maxDepth", "管理者最多派活几次", "管理者分配 → 成员做完 → 管理者再分配，最多几层。")}
					</div>
				</details>
				{err && <p className="text-sm text-red-600">{err}</p>}
				<div className="flex items-center justify-between gap-2">
					<Button variant="ghost" className="!text-red-600" onClick={() => setDel(true)} data-testid="room-delete">
						<Trash2 size={14} /> 删除群聊
					</Button>
					<div className="flex gap-2">
						<Button variant="ghost" onClick={onClose}>
							取消
						</Button>
						<Button variant="primary" disabled={busy || !sel.length} onClick={save} data-testid="room-save">
							保存
						</Button>
					</div>
				</div>
			</div>
			<DeleteRoom room={room} open={del} onClose={() => setDel(false)} onDone={onClose} />
		</Modal>
	);
}

function DeleteRoom({ room, open, onClose, onDone }: { room: Room; open: boolean; onClose: () => void; onDone: () => void }) {
	const agents = useStore((s) => s.agents);
	const scoped = agents.filter((a) => a.scope === "room" && a.room_id === room.id);
	const [keep, setKeep] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const go = async () => {
		setBusy(true);
		try {
			await api(`/api/rooms/${room.id}`, { method: "DELETE", json: { keepAgents: keep } });
			const s = useStore.getState();
			await Promise.all([s.loadRooms(), s.loadAgents()]);
			s.set({ room: null });
			const first = useStore.getState().agents.find((a) => a.scope !== "room");
			if (first) void s.selectAgent(first.id);
			onClose();
			onDone();
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal open={open} onClose={onClose} title={`删除群聊「${room.name}」？`} testId="delete-room-dialog">
			<div className="space-y-3 p-5 text-sm">
				<p>群消息会一起删掉。成员里的「我的助理」不受影响。</p>
				{scoped.length > 0 && (
					<div className="space-y-2">
						<div className="font-medium">这些群专属助理会被删除：</div>
						{scoped.map((a) => (
							<label key={a.id} className="flex items-center gap-2">
								<Avatar agentId={a.id} text={a.avatar} color={a.color} size={22} />
								<span className="min-w-0 flex-1 truncate">{a.name}</span>
								<input type="checkbox" checked={keep.includes(a.id)} onChange={(e) => setKeep(e.target.checked ? [...keep, a.id] : keep.filter((x) => x !== a.id))} data-testid="keep-agent" />
								<span className="shrink-0 text-xs text-mut">保留为我的助理</span>
							</label>
						))}
					</div>
				)}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" onClick={onClose}>
						取消
					</Button>
					<Button variant="danger" disabled={busy} onClick={go} data-testid="confirm-delete-room">
						确认删除
					</Button>
				</div>
			</div>
		</Modal>
	);
}
