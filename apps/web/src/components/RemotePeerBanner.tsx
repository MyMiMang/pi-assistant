import { useLayoutEffect, useRef } from "react";
import { useRemotePeers } from "../remote-peers";
import { useStore } from "../store";
import { Button, Help } from "./ui";
import { RemotePeerSwitch } from "./RemotePeerSwitch";

export function RemotePeerBanner() {
	const { activePeerId, peers, peerError, switchToPeer } = useRemotePeers();
	const ref = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		if (!ref.current) return;
		const update = () => document.documentElement.style.setProperty("--pa-peer-bar-h", `${ref.current?.getBoundingClientRect().height ?? 0}px`);
		update(); const observer = new ResizeObserver(update); observer.observe(ref.current);
		return () => { observer.disconnect(); document.documentElement.style.removeProperty("--pa-peer-bar-h"); };
	}, [activePeerId]);
	const system = useStore(s => s.system);
	const conn = useStore(s => s.conn);
	if (!activePeerId) return null;
	const peer = peers.find(p => p.id === activePeerId);
	const owner = system ? !!system.owner : peer?.owner;
	return <header ref={ref} className="pa-peer-banner" data-testid="remote-peer-banner">
		<div className="flex min-w-0 flex-1 items-center gap-2">
			<span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${peerError || conn === "closed" || conn === "unauthorized" ? "bg-amber-500" : conn === "open" ? "bg-emerald-500" : "bg-accent"}`} />
			<span className="min-w-0 truncate" title={peer?.name}>正在控制：{peer?.name ?? "另一台电脑"}</span>
			<span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[11px]">{owner ? "完全控制" : "日常权限"}</span>
			{!owner && <Help>可使用助理与对话；修改全部设置需要对方授予完全控制。</Help>}
		</div>
		<div className="flex shrink-0 items-center gap-1"><RemotePeerSwitch compact /><Button size="sm" variant="primary" onClick={() => switchToPeer(null)} data-testid="remote-peer-back-local">切回本机</Button></div>
	</header>;
}
