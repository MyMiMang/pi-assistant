import { Suspense, lazy, useEffect, useState } from "react";
import { ApiError, connectWs, getConn, refreshFromRendezvous, saveConn } from "./api";
import Chat from "./components/Chat";
import RoomChat from "./components/RoomChat";
import DeviceApproval from "./components/DeviceApproval";
import { isStandalone, PairCodeForm } from "./components/PairPage";
import Sidebar from "./components/Sidebar";
import { Button } from "./components/ui";
import { useStore } from "./store";
import { clampSide, resolveLayout, SIDE, useWindowWidth } from "./layout";
import { Resizer } from "./components/Resizer";
import { BRAND } from "@pi-assistant/shared";
import { SubagentChat } from "./components/Subagents";
import { SidePanelDock, useSidePanelShown } from "./components/SidePanel";
import { AppContextMenuHost } from "./components/ContextMenu";
import { ImageViewerHost } from "./components/ImageViewer";
import { ThemePreviewBanner } from "./components/ThemePreviewBanner";
import { useThemeLibrary } from "./themes/live-preview";
import { useWorkspace } from "./workspace";
import type { DesktopPeerPort } from "./desktop-peer-port";

const Settings = lazy(() => import("./components/Settings"));
const Onboarding = lazy(() => import("./components/Onboarding"));

export default function App({ desktopPeers }: { desktopPeers?: DesktopPeerPort } = {}) {
	const { system, current, drawer, settings, set, loadSystem, loadAgents, selectAgent, handle, layout, setLayout, room, loadRooms, selectRoom, subagent, subagentTabs, convs } = useStore();
	const width = useWindowWidth();
	const L = resolveLayout(width, layout);
	const dockShown = useSidePanelShown();
	const workspaceExpanded = useWorkspace((s) => s.expanded);
	const workspaceCoversChat = dockShown && (!L.previewDocked || workspaceExpanded);
	const [peerOpen, setPeerOpen] = useState(false);
	const [fatal, setFatal] = useState<null | "unpaired" | "offline">(null);
	/** 模型配置已存在但此刻读不出（凭据 / 目录暂时失败）：提示可恢复错误，不重走首次向导覆盖配置 */
	const [modelWarnClosed, setModelWarnClosed] = useState(false);
	/** Linux 服务器版：setup = 还没有主人设备（输设置码）；server = 已设置过（找主人设备要配对码） */
	const [setupMode, setSetupMode] = useState<null | "setup" | "server">(null);
	useEffect(() => {
		if (fatal !== "unpaired") return;
		void fetch("/api/system/public")
			.then((r) => (r.ok ? r.json() : null))
			.then((p: { server?: boolean; setup?: boolean } | null) => setSetupMode(p?.setup ? "setup" : p?.server ? "server" : null))
			.catch(() => {});
	}, [fatal]);

	useEffect(() => {
		let stop: (() => void) | undefined;
		let firstOpen = true;
		(async () => {
			const c = getConn();
			if (c && c.base && c.base !== location.origin) await refreshFromRendezvous();
			try {
				await loadSystem();
				void useThemeLibrary.getState().refresh();
				await loadAgents();
				await loadRooms().catch(() => {});
			} catch (e) {
				setFatal(e instanceof ApiError && e.status === 401 ? "unpaired" : "offline");
				return;
			}
			stop = connectWs(handle, (s) => {
				set({ conn: s });
				if (s === "open") {
					// 首次连接：上面初始 loadSystem/loadAgents/loadRooms 已经拉过快照，不再重复拉一遍
					// （否则首屏聊天 JSON 会被拉两次）。断线重连才需要重新同步。
					if (firstOpen) {
						firstOpen = false;
						return;
					}
					// 重连后重新拉取快照，保证所有设备一致
					void loadSystem();
					void loadAgents().then(() => {
						const st = useStore.getState();
						if (st.room) void selectRoom(st.room);
						else if (st.current) void selectAgent(st.current);
					});
					void loadRooms().catch(() => {});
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
			stop?.();
			navigator.serviceWorker?.removeEventListener("message", onMsg);
		};
	}, []);

	useEffect(() => {
		const st = useStore.getState();
		// 这里只补首次快照的加载；侧栏 selectAgent 已启动/完成的请求不再重复。
		if (current && !st.room && !st.msgState[current]?.loading && !st.msgState[current]?.loaded) void selectAgent(current);
	}, [current]);
	useEffect(() => {
		if (room) void selectRoom(room);
	}, [room]);
	const tabs = subagentTabs.filter((t) => room ? t.roomId === room : !t.roomId && t.agent_id === current && t.conversation_id === convs[current ?? ""]?.current);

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
	if (!system) return <div className="flex h-full items-center justify-center text-sm text-zinc-500">正在连接…</div>;

	return (
		<div
			className={`pa-app ${L.sideDocked ? "side-docked" : "side-hidden"} ${L.sideDrawer ? "side-drawer" : ""}`}
			style={{ ["--side-w" as string]: `${layout.sideW}px` }}
			inert={peerOpen}
		>
			<div className="pa-bg-layer" aria-hidden="true">
				<i className="pa-b1" />
				<i className="pa-b2" />
				<i className="pa-b3" />
			</div>
			{/* 左侧：助理列表（手机上为抽屉） */}
			{L.sideDrawer && !workspaceCoversChat && <div className={`fixed inset-0 z-40 bg-black/40 transition-opacity ${drawer ? "opacity-100" : "pointer-events-none opacity-0"}`} onClick={() => set({ drawer: false })} />}
			{(L.sideDocked || L.sideDrawer) && (
				<div inert={workspaceCoversChat} className={`pa-drawer transition-transform ${L.sideDrawer ? (drawer ? "translate-x-0" : "-translate-x-[110%]") : ""}`}>
					<Sidebar desktopPeers={desktopPeers} onPeerOpen={setPeerOpen} />
					{L.sideDocked && <Resizer side="right" value={layout.sideW} onChange={(v) => setLayout({ sideW: clampSide(v) })} onReset={() => setLayout({ sideW: SIDE.def })} onCollapse={() => setLayout({ sideCollapsed: true })} label="调整助理列表宽度" />}
				</div>
			)}
			<main className="pa-chat" inert={workspaceCoversChat}>
				<div className="pa-chat" style={{ display: subagent ? "none" : undefined }} data-testid="main-conversation">{room ? <RoomChat roomId={room} /> : current ? <Chat agentId={current} /> : null}</div>
				{tabs.map((tab) => <div key={tab.id} className="pa-chat" style={{ display: subagent === tab.id ? undefined : "none" }}><SubagentChat id={tab.id} visible={subagent === tab.id} room={tab.roomId ?? undefined} /></div>)}
			</main>
			<SidePanelDock docked={L.previewDocked} width={L.previewW} />
			{!!settings && <Suspense fallback={null}><Settings /></Suspense>}
			<ThemePreviewBanner />
			<DeviceApproval />
			<ImageViewerHost />
			<AppContextMenuHost />
			{system.onboarded && system.modelReady === false && !modelWarnClosed && !fatal && (
				<div className="fixed bottom-4 left-1/2 z-40 flex max-w-[92vw] -translate-x-1/2 items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 shadow-lg dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-testid="model-unavailable">
					<span>模型配置暂时读不出（已保留原设置，未重置）。请检查网络，或到设置里重新登录模型服务。</span>
					<Button size="sm" variant="outline" onClick={() => set({ settings: "models" })}>
						去设置
					</Button>
					<button className="text-amber-700 underline dark:text-amber-300" onClick={() => setModelWarnClosed(true)}>
						忽略
					</button>
				</div>
			)}
			{!system.onboarded && <Suspense fallback={null}><Onboarding /></Suspense>}
		</div>
	);
}
