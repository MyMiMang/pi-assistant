import { create } from "zustand";
import { getConn, localApi, onPeerAuthError, setActivePeer } from "./api";
import { resetTargetState } from "./store-reset";

export interface RemotePeer {
	id: string; name: string; serverId: string; baseUrl: string; hasEntry: boolean;
	owner: boolean; createdAt: number; lastUsedAt: number | null;
}
export type PeerError = { kind: "unauthorized" | "offline"; message: string };
export type PairResult = { status: "active"; peer: RemotePeer } | { status: "pending"; pendingId: string; peerName: string; baseUrl: string };
export type PairPoll = { status: "pending" | "rejected" | "expired" } | { status: "active"; peer: RemotePeer };
export const peerPath = (id: string) => `/api/remote-peers/${encodeURIComponent(id)}`;
const localMode = () => { const c = getConn(); return !c?.token && (!c?.base || c.base === location.origin); };
const remember = (id: string | null) => { try { if (id) sessionStorage.setItem("pia.activePeer", id); else sessionStorage.removeItem("pia.activePeer"); } catch { /* 浏览器禁用存储时仍可使用 */ } };
let initialized = false;
let listRequest = 0;
interface State {
	available: boolean; peers: RemotePeer[]; activePeerId: string | null; peerError: PeerError | null;
	connectModalOpen: boolean; prefillPeerId: string | null; connectionVersion: number;
	loadPeers: () => Promise<void>;
	switchToPeer: (id: string | null) => void;
	retry: () => void;
	renamePeer: (id: string, name: string) => Promise<void>;
	removePeer: (id: string) => Promise<void>;
	openConnectModal: (id?: string) => void;
	closeConnectModal: () => void;
}
export const useRemotePeers = create<State>((set, get) => ({
	available: false, peers: [], activePeerId: null, peerError: null, connectModalOpen: false, prefillPeerId: null, connectionVersion: 0,
	async loadPeers() {
		if (!localMode()) { set({ available: false }); return; }
		const request = ++listRequest;
		try {
			const data = await localApi<{ peers?: RemotePeer[] }>("/api/remote-peers");
			if (!Array.isArray(data?.peers)) throw new Error("invalid remote-peers payload");
			const { peers } = data;
			if (request !== listRequest) return;
			set({ peers, available: true });
			let desired = get().activePeerId;
			if (!initialized) {
				initialized = true;
				try { desired = sessionStorage.getItem("pia.activePeer"); } catch { /* 可选的刷新恢复 */ }
			}
			if (desired && !peers.some(p => p.id === desired)) desired = null;
			if (desired !== get().activePeerId) get().switchToPeer(desired);
			remember(desired);
		} catch {
			// 老版本服务不支持这个接口时不暴露入口；已在控制远端时仍保留返回本机的路径。
			if (request === listRequest && !get().activePeerId) set({ available: false, peers: Array.isArray(get().peers) ? get().peers : [] });
		}
	},
	switchToPeer(id) {
		if (id && (!get().available || !localMode() || !get().peers.some(p => p.id === id))) return;
		if (id === get().activePeerId) return;
		setActivePeer(id);
		resetTargetState();
		remember(id);
		set({ activePeerId: id, peerError: null, connectionVersion: get().connectionVersion + 1 });
	},
	retry() { resetTargetState(); set({ peerError: null, connectionVersion: get().connectionVersion + 1 }); },
	async renamePeer(id, name) {
		await localApi(peerPath(id), { method: "PATCH", json: { name: name.trim() } });
		await get().loadPeers();
	},
	async removePeer(id) {
		await localApi(peerPath(id), { method: "DELETE" });
		if (get().activePeerId === id) get().switchToPeer(null);
		await get().loadPeers();
	},
	openConnectModal(id) { set({ connectModalOpen: true, prefillPeerId: id ?? null }); },
	closeConnectModal() { set({ connectModalOpen: false, prefillPeerId: null }); },
}));
onPeerAuthError(() => {
	if (useRemotePeers.getState().activePeerId) useRemotePeers.setState({ peerError: { kind: "unauthorized", message: "授权已被对方撤销，请重新配对。" } });
});
