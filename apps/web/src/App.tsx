import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ApiError, connectWs, getConn, refreshFromRendezvous, saveConn } from "./api";
import Chat from "./components/Chat";
import RoomChat from "./components/RoomChat";
import DeviceApproval from "./components/DeviceApproval";
import { isStandalone, PairCodeForm } from "./components/PairPage";
import Sidebar from "./components/Sidebar";
import { Button } from "./components/ui";
import { useStore } from "./store";
import { isRoomLoading } from "./room-history";
import { clampSide, resolveLayout, SIDE, useWindowWidth } from "./layout";
import { hasOpenModalLayer } from "./modal-stack";
import { Resizer } from "./components/Resizer";
import { BRAND } from "@pi-assistant/shared";
import { SubagentChat } from "./components/Subagents";
import { SidePanelDock, useSidePanelShown } from "./components/SidePanel";
import { AppContextMenuHost } from "./components/ContextMenu";
import { ImageViewerHost } from "./components/ImageViewer";
import { ThemePreviewBanner } from "./components/ThemePreviewBanner";
import { useThemeLibrary } from "./themes/live-preview";
import { useWorkspace } from "./workspace";
import { useRemotePeers } from "./remote-peers";
import { RemotePeerBanner } from "./components/RemotePeerBanner";
import { RemotePeerConnectModal } from "./components/RemotePeerConnectModal";

const Settings = lazy(() => import("./components/Settings"));
const Onboarding = lazy(() => import("./components/Onboarding"));
const OneAgentLiveApp = lazy(() => import("./one-agent-live/OneAgentLiveApp"));

export default function App() {
	const { activePeerId, connectionVersion, loadPeers } = useRemotePeers();
	const [ready, setReady] = useState(false);
	useEffect(() => { let live = true; void loadPeers().finally(() => { if (live) setReady(true); }); return () => { live = false; }; }, []);
	useEffect(() => { document.documentElement.classList.toggle("pa-peer-control", !!activePeerId); return () => document.documentElement.classList.remove("pa-peer-control"); }, [activePeerId]);
	return <div className="pa-target-shell">
		<RemotePeerBanner />
		<div className="pa-target-content">{ready ? <TargetApp key={`${activePeerId ?? "local"}:${connectionVersion}`} /> : <div className="p-8 text-sm text-mut">正在连接…</div>}</div>
		<RemotePeerConnectModal />
	</div>;
}
function TargetApp() {
	const { activePeerId, peerError, retry, openConnectModal, switchToPeer } = useRemotePeers();
	const { sysReady, sysOnboarded, sysModelReady, oneAgentEnabled, current, drawer, settings, layout, room, subagent, subagentTabs, currentConv } = useStore(useShallow((s) => ({
		sysReady: !!s.system,
		sysOnboarded: s.system?.onboarded,
		sysModelReady: s.system?.modelReady,
		oneAgentEnabled: s.oneAgentEnabled,
		current: s.current,
		drawer: s.drawer,
		settings: s.settings,
		layout: s.layout,
		room: s.room,
		subagent: s.subagent,
		subagentTabs: s.subagentTabs,
		currentConv: s.current ? s.convs[s.current]?.current : undefined,
	})));
	const width = useWindowWidth();
	const dockShown = useSidePanelShown();
	const L = resolveLayout(width, layout, dockShown);
	const workspaceExpanded = useWorkspace((s) => s.expanded);
	const workspaceCoversChat = dockShown && (!L.previewDocked || workspaceExpanded);
	// 并排工作区放大为 fixed 全屏时保留原宽位，避免背后被覆盖的 .pa-chat 骤然变宽触发重排与滚动位置被裁切
	const reserveExpandedWorkspace = dockShown && L.previewDocked && workspaceExpanded;
	const settingsOpen = !!settings;
	const drawerOpen = L.sideDrawer && drawer && !workspaceCoversChat;
	const drawerInert = settingsOpen || workspaceCoversChat || (L.sideDrawer && !drawer);
	const chatInert = settingsOpen || workspaceCoversChat || drawerOpen;
	useEffect(() => {
		if (!L.sideDrawer && drawer) useStore.getState().set({ drawer: false });
	}, [L.sideDrawer, drawer]);
	const wasDrawerOpenRef = useRef(false);
	useEffect(() => {
		const was = wasDrawerOpenRef.current;
		wasDrawerOpenRef.current = drawerOpen;
		if (was && !drawerOpen && !settingsOpen && !workspaceCoversChat) {
			const active = document.activeElement;
			const drawerEl = document.querySelector(".pa-drawer");
			if (!active || active === document.body || drawerEl?.contains(active)) {
				document.querySelector<HTMLElement>('[data-testid="side-toggle"]')?.focus();
			}
		}
	}, [drawerOpen, settingsOpen, workspaceCoversChat]);
	useEffect(() => {
		if (!drawerOpen || settingsOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 || hasOpenModalLayer() || document.querySelector('.pa-modal, .pa-settings-page, [data-testid=image-viewer], [role="menu"]')) return;
			e.preventDefault();
			useStore.getState().set({ drawer: false });
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [drawerOpen, settingsOpen]);
	const [fatal, setFatal] = useState<null | "unpaired" | "offline">(null);
	/** 模型配置已存在但此刻读不出（凭据 / 目录暂时失败）：提示可恢复错误，不重走首次向导覆盖配置 */
	const [modelWarnClosed, setModelWarnClosed] = useState(false);
	/** Linux 服务器版：setup = 还没有主人设备（输设置码）；server = 已设置过（找主人设备要配对码） */
	const [setupMode, setSetupMode] = useState<null | "setup" | "server">(null);
	useEffect(() => {
		if (activePeerId || fatal !== "unpaired") return;
		void fetch("/api/system/public")
			.then((r) => (r.ok ? r.json() : null))
			.then((p: { server?: boolean; setup?: boolean } | null) => setSetupMode(p?.setup ? "setup" : p?.server ? "server" : null))
			.catch(() => {});
	}, [fatal, activePeerId]);

	useEffect(() => {
		let stop: (() => void) | undefined;
		let firstOpen = true;
		let alive = true;
		(async () => {
			const c = getConn();
			if (c && c.base && c.base !== location.origin) await refreshFromRendezvous();
			const st = useStore.getState();
			try {
				await st.loadSystem();
				if (!alive) return;
				void useThemeLibrary.getState().refresh().catch(() => {});
				await Promise.all([st.loadAgents(), st.loadRooms().catch(() => {}), st.loadOneAgentConfig()]);
				if (!alive) return;
			} catch (e) {
				if (!alive) return;
				const unauthorized = e instanceof ApiError && e.status === 401;
				setFatal(unauthorized ? "unpaired" : "offline");
				useStore.getState().set({ conn: unauthorized ? "unauthorized" : "closed" });
				if (activePeerId) useRemotePeers.setState({ peerError: { kind: unauthorized ? "unauthorized" : "offline", message: unauthorized ? "授权已被对方撤销，请重新配对。" : "请确认对方电脑已开机、应用正在运行，并且开启了远程访问。" } });
				return;
			}
			stop = connectWs(useStore.getState().handle, (s) => {
				if (!alive) return;
				useStore.getState().set({ conn: s });
				if (activePeerId && s === "closed") useRemotePeers.setState({ peerError: { kind: "offline", message: "连不上对方电脑，请确认对方已开机并开启远程访问。" } });
				if (s === "open") {
					useRemotePeers.setState({ peerError: null });
					setFatal(null);
					// 首次连接：上面初始 loadSystem/loadAgents/loadRooms 已经拉过快照，不再重复拉一遍
					// （否则首屏聊天 JSON 会被拉两次）。断线重连才需要重新同步。
					if (firstOpen) {
						firstOpen = false;
						return;
					}
					// 重连后重新拉取快照，保证所有设备一致
					useStore.setState((st) => ({ delegationsVersion: st.delegationsVersion + 1 }));
					const cur = useStore.getState();
					void cur.loadSystem().catch(() => {});
					void cur.loadAgents().then(() => {
						const now = useStore.getState();
						if (now.room) void now.selectRoom(now.room).catch(() => {});
						else if (now.current) void now.selectAgent(now.current).catch(() => {});
					}).catch(() => {});
					void cur.loadRooms().catch(() => {});
					void cur.loadOneAgentConfig().catch(() => {});
				}
				if (s === "unauthorized") setFatal("unpaired");
			});
		})();
		const onMsg = (e: MessageEvent) => {
			if (e.data?.type === "server-url" && getConn()?.serverId === e.data.serverId) {
				saveConn({ ...getConn()!, base: e.data.url });
				location.reload();
			}
		};
		navigator.serviceWorker?.addEventListener("message", onMsg);
		return () => {
			alive = false;
			stop?.();
			navigator.serviceWorker?.removeEventListener("message", onMsg);
		};
	}, [activePeerId]);

	useEffect(() => {
		if (oneAgentEnabled === true) return;
		const st = useStore.getState();
		// 这里只补首次快照的加载；侧栏 selectAgent 已启动/完成的请求不再重复。
		if (current && !st.room && !st.msgState[current]?.loading && !st.msgState[current]?.loaded) void st.selectAgent(current).catch(() => {});
	}, [current, oneAgentEnabled]);
	useEffect(() => {
		if (oneAgentEnabled === true) return;
		const st = useStore.getState();
		// 这里只补首屏 URL ?room= 的首次快照；侧栏等入口已触发/完成 selectRoom 不再重复请求。
		if (room && !st.roomMsgs[room] && !isRoomLoading(room)) void st.selectRoom(room).catch(() => {});
	}, [room, oneAgentEnabled]);
	const activeSubagent = useMemo(() => {
		if (!subagent) return null;
		const hit = subagentTabs.find((t) => t.id === subagent && (room ? t.roomId === room : !t.roomId && t.agent_id === current && t.conversation_id === currentConv));
		return hit ?? null;
	}, [subagentTabs, subagent, room, current, currentConv]);

	if (activePeerId && (fatal || peerError)) return <main className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center" data-testid="remote-peer-recovery">
		<h1 className="text-lg font-semibold">{fatal === "unpaired" || peerError?.kind === "unauthorized" ? "授权已被对方撤销" : "连不上对方电脑"}</h1>
		<p className="max-w-md text-sm text-mut">{peerError?.message ?? "请确认对方电脑已开机、应用正在运行；授权失效时请重新配对。"}</p>
		<div className="flex flex-wrap justify-center gap-2"><Button onClick={retry}>重试连接</Button><Button onClick={() => openConnectModal(activePeerId)}>重新配对</Button><Button variant="primary" onClick={() => switchToPeer(null)}>切回本机</Button></div>
	</main>;
	if (fatal)
		return (
			<div className="flex min-h-full flex-col items-center justify-center gap-4 overflow-y-auto p-8 text-center" data-testid={fatal === "unpaired" ? "unpaired" : "offline"}>
				<img src="/icon-192.png" className="h-16 w-16 rounded-2xl" alt="" />
				<div className="text-lg font-semibold">{fatal === "unpaired" ? (setupMode === "setup" ? "欢迎使用，先完成首次设置" : "这台设备还没有配对") : "连不上你的电脑"}</div>
				<p className="max-w-sm text-sm text-zinc-500" data-testid={setupMode ? "server-setup" : undefined}>
					{fatal === "unpaired" && setupMode === "setup"
						? "首次设置：输入服务器控制台（或 sudo pi-assistant setup-code）显示的 8 位设置码。第一台登录的设备会成为主人设备，之后可以在网页上批准新设备、修改所有设置。"
						: fatal === "unpaired" && setupMode === "server"
						? "让主人设备在「设置 → 远程访问与设备」生成配对码，把配对码输入下面。"
						: fatal === "unpaired"
						? isStandalone()
							? `主屏 App 和浏览器的登录是分开的，需要在这里再配对一次：在电脑上打开 ${BRAND.name} →「设置 → 远程访问与设备」→ 生成配对二维码，把旁边的配对码输入下面。`
							: `在电脑上打开 ${BRAND.name} →「设置 → 远程访问与设备」，用手机扫描配对二维码，或把配对码输入下面。`
						: `请确认电脑已开机、${BRAND.name} 正在运行，并且开启了远程访问。`}
				</p>
				{fatal === "unpaired" && <PairCodeForm />}
				<div className="flex gap-2">
					<Button variant={fatal === "unpaired" ? "ghost" : "primary"} onClick={() => location.reload()}>
						重试
					</Button>
					{fatal === "unpaired" && getConn() && (
						<Button variant="ghost" onClick={() => (saveConn(null), location.reload())}>
							清除配对信息
						</Button>
					)}
				</div>
			</div>
		);
	if (!sysReady) return <div className="flex h-full items-center justify-center text-sm text-zinc-500">正在连接…</div>;

	const sharedOverlays = (
		<>
			{!!settings && <Suspense fallback={null}><Settings /></Suspense>}
			<ThemePreviewBanner />
			<DeviceApproval />
			<ImageViewerHost />
			<AppContextMenuHost />
			{sysOnboarded && sysModelReady === false && !modelWarnClosed && !fatal && (
				<div className="fixed bottom-4 left-1/2 z-40 flex max-w-[92vw] -translate-x-1/2 items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 shadow-lg dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-testid="model-unavailable">
					<span>模型配置暂时读不出（已保留原设置，未重置）。请检查网络，或到设置里重新登录模型服务。</span>
					<Button size="sm" variant="outline" onClick={() => useStore.getState().set({ settings: "models" })}>
						去设置
					</Button>
					<button className="text-amber-700 underline dark:text-amber-300" onClick={() => setModelWarnClosed(true)}>
						忽略
					</button>
				</div>
			)}
			{!sysOnboarded && <Suspense fallback={null}><Onboarding /></Suspense>}
		</>
	);

	if (oneAgentEnabled === true) {
		return (
			<div className="h-full w-full min-h-0 overflow-hidden" data-testid="one-agent-live-root">
				<div className="h-full w-full min-h-0" inert={settingsOpen}>
					<Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-mut">正在进入主会话…</div>}>
						<OneAgentLiveApp />
					</Suspense>
				</div>
				{sharedOverlays}
			</div>
		);
	}

	return (
		<div
			className={`pa-app ${L.sideDocked ? "side-docked" : "side-hidden"} ${L.sideDrawer ? "side-drawer" : ""}`}
			style={{ ["--side-w" as string]: `${layout.sideW}px`, ...(reserveExpandedWorkspace ? { paddingRight: `${L.previewW}px` } : undefined) }}
		>
			<div className="pa-bg-layer" aria-hidden="true">
				<i className="pa-b1" />
				<i className="pa-b2" />
				<i className="pa-b3" />
			</div>
			{/* 左侧：助理列表（手机/临时折叠为抽屉） */}
			{L.sideDrawer && !workspaceCoversChat && <div className={`fixed inset-0 z-40 bg-black/40 transition-opacity ${drawer ? "opacity-100" : "pointer-events-none opacity-0"}`} onClick={() => useStore.getState().set({ drawer: false })} />}
			{(L.sideDocked || L.sideDrawer) && (
				<div inert={drawerInert} className={`pa-drawer transition-transform ${L.sideDrawer ? (drawer ? "translate-x-0" : "-translate-x-[110%]") : ""}`}>
					<Sidebar />
					{L.sideDocked && <Resizer side="right" value={layout.sideW} onChange={(v) => useStore.getState().setLayout({ sideW: clampSide(v) })} onReset={() => useStore.getState().setLayout({ sideW: SIDE.def })} onCollapse={() => useStore.getState().setLayout({ sideCollapsed: true })} label="调整助理列表宽度" />}
				</div>
			)}
			<main className="pa-chat" inert={chatInert}>
				<div className="pa-chat" style={{ display: activeSubagent ? "none" : undefined }} data-testid="main-conversation">{room ? <RoomChat roomId={room} /> : current ? <Chat agentId={current} /> : null}</div>
				{activeSubagent && <div key={activeSubagent.id} className="pa-chat"><SubagentChat id={activeSubagent.id} visible room={activeSubagent.roomId ?? undefined} /></div>}
			</main>
			<SidePanelDock docked={L.previewDocked} width={L.previewW} inert={settingsOpen || drawerOpen} />
			{sharedOverlays}
		</div>
	);
}
