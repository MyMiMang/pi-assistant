import { createPortal } from "react-dom";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Monitor, Pencil, Plus, Trash2 } from "lucide-react";
import { useRemotePeers } from "../remote-peers";
import { Button, ErrorBox, Input, useConfirm, useEscLayer } from "./ui";

/** 同一套电脑菜单供侧栏和顶部状态条使用；复用弹层焦点管理以兼容旧版 WebView。 */
export function RemotePeerSwitch({ compact = false }: { compact?: boolean }) {
	const { available, peers, activePeerId, switchToPeer, openConnectModal, renamePeer, removePeer } = useRemotePeers();
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const panelId = useId();
	const [position, setPosition] = useState({ top: 0, left: 0 });
	useLayoutEffect(() => {
		if (!open || !trigger.current) return;
		const place = () => {
			const rect = trigger.current!.getBoundingClientRect();
			setPosition({ top: Math.max(8, Math.min(rect.bottom + 6, innerHeight - Math.min(panel.current?.offsetHeight ?? 400, innerHeight - 16) - 8)), left: Math.max(8, Math.min(rect.left, innerWidth - 352)) });
		};
		place(); window.addEventListener("resize", place);
		panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
		return () => { window.removeEventListener("resize", place); trigger.current?.focus(); };
	}, [open, peers.length]);
	useEffect(() => {
		if (!open) return;
		const close = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node) && !(event.target as Element)?.closest('[role="dialog"]')) setOpen(false); };
		document.addEventListener("pointerdown", close);
		return () => document.removeEventListener("pointerdown", close);
	}, [open]);
	const [confirming, setConfirming] = useState(false);
	useEscLayer(open && !confirming, () => setOpen(false));
	const [editing, setEditing] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [confirm, askConfirm] = useConfirm();
	if (!available) return null;
	const run = async (fn: () => Promise<void>) => {
		setBusy(true); setError("");
		try { await fn(); setEditing(null); } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); }
		finally { setBusy(false); }
	};
	const choose = (id: string | null) => { setOpen(false); switchToPeer(id); };
	return <>
		<button ref={trigger} className="pa-chip" type="button" aria-controls={open ? panelId : undefined} data-testid={compact ? "remote-peer-quick-switch" : "remote-peer-switch"} aria-haspopup="dialog" aria-expanded={open} onClick={() => { setError(""); setOpen(!open); }}>
			<Monitor size={15} /><span>切换电脑</span><ChevronDown size={13} />
		</button>
		{open && createPortal(<div ref={panel} id={panelId} role="dialog" aria-label="切换电脑" data-testid="remote-peer-menu" className="pa-card scrollbar-thin fixed z-50 w-[344px] max-w-[calc(100vw-16px)] max-h-[calc(100dvh-16px)] overflow-y-auto !p-0 shadow-xl" style={{ ...position, maxHeight: `calc(100dvh - ${position.top + 8}px)` }}>
			<div className="space-y-3 p-4">
				<p className="text-xs text-mut">切换后，整个界面将显示所选电脑上的助理、对话与设置。</p>
				<Button className="w-full justify-start" variant={activePeerId === null ? "primary" : "ghost"} onClick={() => choose(null)}><Monitor size={16} />本机{activePeerId === null && <Check size={15} />}</Button>
				<details open={peers.length <= 3}>
					<summary className="cursor-pointer py-2 text-xs text-mut">已连接电脑（{peers.length}）</summary>
					<ul className="scrollbar-thin max-h-64 space-y-1 overflow-y-auto">
						{peers.map(peer => <li key={peer.id} className="rounded-lg border border-line p-2">
							<div className="flex min-w-0 items-center gap-1">
								<Button disabled={busy} className="min-w-0 flex-1 justify-start" variant={activePeerId === peer.id ? "primary" : "ghost"} onClick={() => choose(peer.id)}>
									<span className="truncate">{peer.name}</span>{activePeerId === peer.id && <Check size={15} />}
								</Button>
								<Button size="icon" variant="ghost" disabled={busy} aria-label={`编辑 ${peer.name} 的备注名`} onClick={() => { setEditing(peer.id); setName(peer.name); }}><Pencil size={14} /></Button>
								<Button size="icon" variant="ghost" disabled={busy} aria-label={`移除 ${peer.name}`} onClick={() => void (async () => {
									setConfirming(true);
									const yes = await askConfirm({ title: `移除 ${peer.name}？`, body: "移除后需要重新配对才能连接；不会删除对方电脑上的数据。", ok: "移除", danger: true });
									setConfirming(false); if (yes) await run(() => removePeer(peer.id));
								})()}><Trash2 size={14} /></Button>
							</div>
							{editing === peer.id && <div className="mt-2 flex gap-2"><Input aria-label="电脑备注名" maxLength={80} value={name} onChange={e => setName(e.target.value)} /><Button disabled={busy || !name.trim()} onClick={() => void run(() => renamePeer(peer.id, name))}>保存</Button></div>}
						</li>)}
					</ul>
				</details>
				{error && <ErrorBox text={error} />}
				<Button className="w-full" variant="outline" data-testid="remote-peer-add" onClick={() => { setOpen(false); openConnectModal(); }}><Plus size={15} />连接另一台电脑…</Button>
			</div>
		</div>, document.body)}
		{confirm}
	</>;
}
