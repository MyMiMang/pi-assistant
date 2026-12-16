import { create } from "zustand";
import { applyTheme as applyThemeDom, readStoredAppearance, type Theme } from "./theme-apply";
import { bindAppearanceBridge, handleThemeEvent } from "./themes/live-preview";
import { api, getTargetEpoch } from "./api";
import { handleBrowserOpenedEvent } from "./browser-workspace";
import { loadLayout, type LayoutPrefs, saveLayout } from "./layout";
import { cancelScheduledRead, isTargetReadableInStore, scheduleTargetRead } from "./read-visibility";
import { fetchRoomLatest, fetchRoomNewer, invalidateRoomRequests, ROOM_PAGE, runRoomSelect } from "./room-history";
import { loadSelection, mergeMessages, patchMessageById, reconcileMessage, resolveInitialAgent, saveSelection, selectionKey, storedConversation, type Selection } from "./selection";
export { ROOM_PAGE };
import type { Agent, AgentFolder, Conversation, Device, Helper, Message, Room, SystemInfo } from "./types";
import { dispatchOneAgentWsEvent, fetchOneAgentEnabled, type OneAgentWsEvent } from "./one-agent-live/ws-bridge";
const initAppearance = readStoredAppearance();
const backgroundHelper = (r: Helper) => r.kind !== "heartbeat" && !r.parent_subagent_id; // tasks = 用户看得见的帮手（含旧后台任务、定时任务；巡检安静、下一层归上一层），信息面板执行记录和侧栏运行数用（决策 0027）
export interface SubagentTab { id: string; task: string; agent_id: string; conversation_id: string; roomId: string | null }
interface State {
	conn: "connecting" | "open" | "closed" | "unauthorized";
	system: SystemInfo | null;
	agents: Agent[]; agentFolders: AgentFolder[] | null; agentFoldersError: boolean;
	desktopVersion: number;
	cloudflareSteps: { step: string; state: "running" | "ok" | "error"; detail?: string }[];
	tunnelSteps: { step: string; state: "running" | "ok" | "error"; detail?: string }[];
	current: string | null; subagent: string | null; subagentTabs: SubagentTab[];
	openSubagent: (r: Omit<SubagentTab, "roomId">) => void;
	closeSubagent: (id: string) => void;
	rooms: Room[]; room: string | null; roomMsgs: Record<string, Message[]>; roomWindow: Record<string, HistoryWindow | null>;
	loadRooms: () => Promise<void>; selectRoom: (id: string) => Promise<void>;
	openHistoryWindow: (agentId: string, convId: string, r: { messages: Message[]; hasOlder: boolean | null; hasNewer: boolean | null }) => void;
	loadNewerMessages: (agentId: string) => Promise<void>; returnToLatest: (agentId: string) => Promise<boolean>;
	openRoomHistoryWindow: (roomId: string, r: { messages: Message[]; hasOlder: boolean | null; hasNewer: boolean | null }) => void;
	loadNewerRoomMessages: (roomId: string) => Promise<void>; returnRoomToLatest: (roomId: string) => Promise<boolean>;
	messages: Record<string, Message[]>; convs: Record<string, { current: string; items: Conversation[] }>; msgState: Record<string, MsgState>; selKey: string;
	memoryVersion: number; hindsightVersion: number;
	downloads: Record<string, import("./components/Downloads").DownloadInfo>;
	hostVersion: number; actionsVersion: number; channelsVersion: number; proactiveVersion: number;
	inbox: boolean; routinesVersion: number; workVersion: number;
	subagentsVersion: number; skillsVersion: number; extVersion: number; codexAccountsVersion: number; settingsVersion: number; claudeEgressVersion: number; egressVersion: number; delegationsVersion: number;
	lastDelegation: import("./components/delegation-helpers").DelegationItem | null;
	tasks: Record<string, Helper[]>; pendingDevices: Device[]; loginEvents: Record<string, any[]>;
	drawer: boolean; layout: LayoutPrefs; setLayout: (p: Partial<LayoutPrefs>) => void;
	settings: string | null; theme: Theme; skin: string; accent: string; fileVersion: number; oneAgentEnabled: boolean | null;
	set: (p: Partial<State>) => void; loadSystem: (probe?: boolean) => Promise<void>; loadAgents: () => Promise<void>; loadOneAgentConfig: () => Promise<boolean>;
	selectAgent: (id: string) => Promise<void>; loadTasks: (id: string) => Promise<void>;
	loadConversations: (id: string) => Promise<{ current: string; items: Conversation[] }>;
	loadMessages: (agentId: string, convId: string, req?: Request, replace?: boolean) => Promise<boolean>;
	retryMessages: (agentId: string) => Promise<void>; loadMoreMessages: (agentId: string) => Promise<void>;
	switchConversation: (agentId: string, convId: string) => Promise<void>; newConversation: (agentId: string) => Promise<void>;
	addOptimisticAgentMessage: (agentId: string, convId: string | null, msg: Message) => void;
	reconcileAgentMessage: (agentId: string, clientId: string, real: Message) => void;
	removeOptimisticAgentMessage: (agentId: string, clientId: string) => void;
	addOptimisticRoomMessage: (roomId: string, msg: Message) => void;
	reconcileRoomMessage: (roomId: string, clientId: string, real: Message) => void;
	removeOptimisticRoomMessage: (roomId: string, clientId: string) => void;
	handle: (e: any) => void;
}
/** 引用跳远时的历史窗口状态：列表是围绕目标的连续有界窗口，不是实时末尾。 */
export interface HistoryWindow {
	/** 窗口外还有更新的消息：可「加载较新消息」/「回到最新」；false = 窗口已接到实时末尾 */
	hasNewer: boolean;
	/** 窗口外新到的消息数（不跨 gap 合并进列表，只提示） */
	newCount: number;
}
/** 消息加载状态；conv = 当前这批消息属于哪个对话（用于判断能不能和迟到的 history 合并） */
export interface MsgState {
	loading: boolean; error: string | null; loaded: boolean;
	conv: string | null; hasMore: boolean;
	/** 非空 = 当前显示的是引用跳转打开的历史窗口（不贴实时末尾，新消息只计数不合入） */
	window: HistoryWindow | null;
}
const MSG_BASE: MsgState = { loading: false, error: null, loaded: false, conv: null, hasMore: false, window: null };
/** 每页消息数：首屏只拉最近一批（越小首屏越快），向上滚动再按需加载更早。服务端上限 500。 */
export const PAGE = 50;
/** 每个助理的最新请求代号：晚返回的旧请求不能覆盖新目标 */
const reqGen: Record<string, number> = {};
const convReqGen: Record<string, number> = {};
const aborters: Record<string, AbortController | undefined> = {};
interface Request {
	gen: number;
	signal: AbortSignal;
}
/** 开一次新请求：中止同一助理上一个还没回来的请求，并拿到新的代号 */
function newRequest(agentId: string): Request {
	aborters[agentId]?.abort();
	const c = new AbortController();
	aborters[agentId] = c;
	return { gen: (reqGen[agentId] = (reqGen[agentId] ?? 0) + 1), signal: c.signal };
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
function pageParams(limit: number, conv: string, dir: "before" | "after", edge: { created_at: number; seq?: number | null }): string {
	const q = new URLSearchParams({ limit: String(limit), conversation: conv, compact: "1", [dir]: String(edge.created_at) });
	if (typeof edge.seq === "number") q.set(dir === "before" ? "beforeSeq" : "afterSeq", String(edge.seq));
	return q.toString();
}
/** 只写公开 id；不存消息、不存 token / 凭据 */
function persistSelection(key: string, patch: { agentId?: string | null; conv?: { agentId: string; convId: string } }) {
	if (!key) return;
	const cur = loadSelection(key);
	const next: Selection = { agentId: patch.agentId !== undefined ? patch.agentId : cur.agentId, convs: patch.conv ? { ...cur.convs, [patch.conv.agentId]: patch.conv.convId } : cur.convs };
	saveSelection(key, next);
}
const taskInflight = new Map<string, Promise<void>>();
export function invalidateStoreRequests() {
	cancelScheduledRead();
	taskInflight.clear();
	invalidateRoomRequests();
	for (const id of Object.keys(reqGen)) { aborters[id]?.abort(); delete aborters[id]; reqGen[id]++; }
	for (const id of Object.keys(convReqGen)) convReqGen[id]++;
}
export const useStore = create<State>((set, get) => ({
	conn: "connecting", system: null,
	agents: [], agentFolders: null, agentFoldersError: false,
	current: null, subagent: null, subagentTabs: [],
	openSubagent: (r) => set((s) => {
		const next = [...s.subagentTabs.filter((t) => t.id !== r.id), { id: r.id, task: r.task, agent_id: r.agent_id, conversation_id: r.conversation_id, roomId: s.room }];
		return { subagent: r.id, subagentTabs: next.length > 12 ? next.slice(-12) : next, drawer: false };
	}),
	closeSubagent: (id) => set((s) => ({ subagentTabs: s.subagentTabs.filter((t) => t.id !== id), subagent: s.subagent === id ? null : s.subagent })),
	rooms: [],
	room: new URLSearchParams(typeof location !== "undefined" ? location.search : "").get("room"),
	roomMsgs: {}, roomWindow: {},
	messages: {}, convs: {}, msgState: {}, selKey: "",
	memoryVersion: 0, hindsightVersion: 0, downloads: {},
	hostVersion: 0, actionsVersion: 0, channelsVersion: 0, proactiveVersion: 0,
	inbox: false, routinesVersion: 0, workVersion: 0, subagentsVersion: 0, skillsVersion: 0, extVersion: 0, codexAccountsVersion: 0, settingsVersion: 0, claudeEgressVersion: 0, egressVersion: 0, delegationsVersion: 0, lastDelegation: null,
	tasks: {}, pendingDevices: [], loginEvents: {},
	cloudflareSteps: [], tunnelSteps: [], desktopVersion: 0,
	drawer: false,
	layout: loadLayout(),
	settings: new URLSearchParams(typeof location !== "undefined" ? location.search : "").get("settings"),
	theme: initAppearance.theme,
	skin: initAppearance.skin,
	accent: initAppearance.accent,
	fileVersion: 0, oneAgentEnabled: null,
	set: (p) => set(p),
	setLayout: (p) => {
		const layout = { ...get().layout, ...p };
		set({ layout });
		saveLayout(layout);
	},
	async loadSystem(probe?: boolean) {
		const system = await api<SystemInfo>(probe ? "/api/system?probe=1" : "/api/system");
		// 选择按账号隔离：服务器 id + 设备 id 决定存储 key，换账号读不到对方的 id
		set({ system, selKey: selectionKey(system.serverId, system.deviceId) });
	},
	loadOneAgentConfig: () => fetchOneAgentEnabled(() => get().oneAgentEnabled, (oneAgentEnabled) => set({ oneAgentEnabled })),
	async loadAgents() {
		const epoch = getTargetEpoch();
		const [agents, folders] = await Promise.all([
			api<Agent[]>("/api/agents"),
			api<AgentFolder[]>("/api/agent-folders").then((v) => (Array.isArray(v) ? v : null), () => null),
		]);
		if (epoch !== getTargetEpoch()) return;
		const st = get();
		const stored = loadSelection(st.selKey).agentId;
		const requested = new URLSearchParams(location.search).get("agent");
		const r = resolveInitialAgent({ agents, current: st.current, requested, stored });
		set({ agents, agentFolders: folders ?? st.agentFolders, agentFoldersError: folders === null, current: r.agentId });
		// 首次打开 / 上次的助理已删除 → 只回退一次并记下；有效选择不覆盖
		if (r.persist) persistSelection(st.selKey, { agentId: r.agentId });
	},
	async loadRooms() {
		const rooms = await api<Room[]>("/api/rooms");
		set({ rooms, room: get().room && !rooms.some((r) => r.id === get().room) ? null : get().room });
	},
	selectRoom(id) {
		return runRoomSelect(
			id,
			() => set((s) => ({ room: id, drawer: false, ...(s.room !== id ? { subagent: null } : {}) })),
			(msgs) => {
				const readable = isTargetReadableInStore(get(), { kind: "room", id }, false);
				set((s) => ({
					roomMsgs: { ...s.roomMsgs, [id]: s.roomWindow[id] ? msgs : mergeMessages(msgs, s.roomMsgs[id]) },
					roomWindow: s.roomWindow[id] ? { ...s.roomWindow, [id]: null } : s.roomWindow,
					rooms: readable ? s.rooms.map((r) => (r.id === id ? { ...r, unread: 0 } : r)) : s.rooms,
				}));
				if (readable) void api(`/api/rooms/${id}/read`, { method: "POST" }).catch(() => {});
			},
		);
	},
	async selectAgent(id) {
		const epoch = getTargetEpoch();
		set((s) => ({ current: id, drawer: false, room: null, ...(s.current !== id || s.room ? { subagent: null } : {}) }));
		persistSelection(get().selKey, { agentId: id });
		let activeReq = newRequest(id);
		const knownConv = get().convs[id]?.current ?? get().agents.find((a) => a.id === id)?.conversation_id ?? storedConversation(loadSelection(get().selKey), id);
		const hasCached = (get().messages[id]?.length ?? 0) > 0 && get().msgState[id]?.conv === knownConv && !get().msgState[id]?.window;
		set((s) => ({ msgState: { ...s.msgState, [id]: { ...MSG_BASE, ...(s.msgState[id] ?? {}), loading: true, error: null, loaded: hasCached } } }));
		const messages = knownConv ? get().loadMessages(id, knownConv, activeReq) : null;
		try {
			const c = await get().loadConversations(id);
			if (reqGen[id] !== activeReq.gen || epoch !== getTargetEpoch()) return; // 期间又切走了：丢弃这次结果
			// 服务端 current 是权威；只有它不在列表里才退回本地记录（仍须属于这个助理）
			const stored = storedConversation(loadSelection(get().selKey), id);
			const target = c.items.some((x) => x.id === c.current) ? c.current : stored && c.items.some((x) => x.id === stored) ? stored : c.current;
			if (target !== c.current) {
				set((s) => ({ convs: { ...s.convs, [id]: { ...c, current: target } } }));
				void api(`/api/agents/${id}/conversations/${target}/select`, { method: "POST" }).catch(() => {});
			}
			if (target && target !== knownConv) {
				if (knownConv) activeReq = newRequest(id);
				await get().loadMessages(id, target, activeReq);
			} else await messages;
		} catch (e) {
			if (reqGen[id] !== activeReq.gen || epoch !== getTargetEpoch()) return;
			set((s) => ({ msgState: { ...s.msgState, [id]: { ...MSG_BASE, ...(s.msgState[id] ?? {}), loading: false, error: errText(e), loaded: s.msgState[id]?.loaded ?? false } } }));
		}
		if (reqGen[id] !== activeReq.gen || epoch !== getTargetEpoch()) return;
		void get().loadTasks(id).catch(() => {});
		if (isTargetReadableInStore(get(), { kind: "agent", id })) {
			set((s) => ({ agents: s.agents.map((a) => (a.id === id ? { ...a, unread: 0 } : a)) }));
			void api(`/api/agents/${id}/read`, { method: "POST" }).catch(() => {});
		}
	},
	async loadConversations(id) {
		const epoch = getTargetEpoch();
		const gen = (convReqGen[id] = (convReqGen[id] ?? 0) + 1);
		const c = await api<{ current: string; items: Conversation[] }>(`/api/agents/${id}/conversations`);
		if (epoch !== getTargetEpoch() || convReqGen[id] !== gen) return get().convs[id] ?? c;
		set((s) => ({ convs: { ...s.convs, [id]: c } }));
		return c;
	},
	async loadMessages(agentId, convId, req, replace) {
		const r = req ?? newRequest(agentId);
		const cached = !replace && get().msgState[agentId]?.conv === convId && !get().msgState[agentId]?.window && !!get().messages[agentId]?.length;
		const keepLoaded = replace ? (get().msgState[agentId]?.loaded ?? false) : cached;
		set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...MSG_BASE, ...(s.msgState[agentId] ?? {}), loading: true, error: null, loaded: keepLoaded } } }));
		try {
			const msgs = await api<Message[]>(`/api/agents/${agentId}/messages?limit=${PAGE}&conversation=${convId}&compact=1`, { signal: r.signal });
			if (reqGen[agentId] !== r.gen) return false; // 晚返回的旧请求不覆盖新目标
			set((s) => {
				// 同一对话：并进本地还没落库的乐观 / 流式消息；换了对话 / 从历史窗口回到最新（replace）：直接替换，不混
				const prev = s.msgState[agentId];
				const sameConv = !replace && prev?.conv === convId && !prev?.window;
				const list = sameConv ? mergeMessages(msgs, s.messages[agentId]) : msgs;
				return { messages: { ...s.messages, [agentId]: list }, msgState: { ...s.msgState, [agentId]: { loading: false, error: null, loaded: true, conv: convId, hasMore: msgs.length >= PAGE, window: null } } };
			});
			return true;
		} catch (e) {
			if (reqGen[agentId] !== r.gen) return false;
			set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...MSG_BASE, ...(s.msgState[agentId] ?? {}), loading: false, error: errText(e), loaded: keepLoaded } } }));
			return false;
		}
	},
	async retryMessages(agentId) {
		const conv = get().convs[agentId]?.current;
		if (!conv) return get().selectAgent(agentId);
		await get().loadMessages(agentId, conv);
	},
	async loadMoreMessages(agentId) {
		const st = get().msgState[agentId];
		const list = get().messages[agentId] ?? [];
		if (!st || st.loading || !st.hasMore || !st.conv || !list.length) return;
		const gen = reqGen[agentId] ?? 0;
		const conv = st.conv;
		set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...(s.msgState[agentId] ?? MSG_BASE), loading: true, error: null } } }));
		try {
			const older = await api<Message[]>(`/api/agents/${agentId}/messages?${pageParams(PAGE, conv, "before", list[0])}`);
			if ((reqGen[agentId] ?? 0) !== gen) return;
			set((s) => ({ messages: { ...s.messages, [agentId]: mergeMessages(older, s.messages[agentId]) }, msgState: { ...s.msgState, [agentId]: { ...(s.msgState[agentId] ?? MSG_BASE), loading: false, error: null, loaded: true, conv, hasMore: older.length >= PAGE } } }));
		} catch (e) {
			if ((reqGen[agentId] ?? 0) !== gen) return;
			set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...(s.msgState[agentId] ?? MSG_BASE), loading: false, error: errText(e) } } }));
		}
	},
	openHistoryWindow(agentId, convId, r) {
		// 用服务端有界上下文窗口替换当前列表：目标一定在窗口里、窗口内连续无洞；窗口外不预加载。
		// 旧服务端（bounds 未实现，仍回数组）→ hasOlder/hasNewer 为 null：退回旧的「并进列表」行为，不进窗口模式。
		set((s) => {
			const legacy = r.hasOlder === null && r.hasNewer === null;
			return {
				messages: { ...s.messages, [agentId]: legacy ? mergeMessages(r.messages, s.messages[agentId]) : r.messages },
				msgState: { ...s.msgState, [agentId]: { loading: false, error: null, loaded: true, conv: convId, hasMore: legacy ? true : (r.hasOlder ?? r.messages.length > 0), window: legacy ? null : { hasNewer: r.hasNewer ?? true, newCount: 0 } } },
			};
		});
	},
	async loadNewerMessages(agentId) {
		const st = get().msgState[agentId];
		const list = get().messages[agentId] ?? [];
		const w = st?.window;
		if (!st || !w || st.loading || !w.hasNewer || !st.conv || !list.length) return;
		const gen = reqGen[agentId] ?? 0;
		const conv = st.conv;
		const newest = list[list.length - 1];
		set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...(s.msgState[agentId] ?? MSG_BASE), loading: true, error: null } } }));
		try {
			const newer = await api<Message[]>(`/api/agents/${agentId}/messages?${pageParams(PAGE, conv, "after", newest)}`);
			if ((reqGen[agentId] ?? 0) !== gen) return;
			set((s) => {
				const cur = s.msgState[agentId] ?? MSG_BASE;
				return {
					messages: { ...s.messages, [agentId]: mergeMessages(newer, s.messages[agentId] ?? []) },
					msgState: { ...s.msgState, [agentId]: { ...cur, loading: false, error: null, loaded: true, conv, window: cur.window ? { ...cur.window, hasNewer: newer.length >= PAGE } : null } },
				};
			});
		} catch (e) {
			if ((reqGen[agentId] ?? 0) !== gen) return;
			set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...(s.msgState[agentId] ?? MSG_BASE), loading: false, error: errText(e) } } }));
		}
	},
	async returnToLatest(agentId) {
		const conv = get().convs[agentId]?.current ?? get().msgState[agentId]?.conv;
		if (!conv) return false;
		// replace=true：不把窗口里的消息和最近一页合并（否则会跨 gap 拼出中段不可达的列表）
		return get().loadMessages(agentId, conv, undefined, true);
	},
	openRoomHistoryWindow(roomId, r) {
		// 旧服务端（bounds 未实现）→ 退回旧的「并进群列表」行为，不进窗口模式。
		set((s) => {
			const legacy = r.hasOlder === null && r.hasNewer === null;
			return {
				roomMsgs: { ...s.roomMsgs, [roomId]: legacy ? mergeMessages(r.messages, s.roomMsgs[roomId]) : r.messages },
				roomWindow: legacy ? { ...s.roomWindow, [roomId]: null } : { ...s.roomWindow, [roomId]: { hasNewer: r.hasNewer ?? true, newCount: 0 } },
			};
		});
	},
	async loadNewerRoomMessages(roomId) {
		const w = get().roomWindow[roomId];
		const list = get().roomMsgs[roomId] ?? [];
		const newest = list[list.length - 1];
		if (!w || !w.hasNewer || !newest?.seq) return;
		try {
			const newer = await fetchRoomNewer(roomId, newest.seq);
			if (!newer) return;
			set((s) => ({
				roomMsgs: { ...s.roomMsgs, [roomId]: mergeMessages(newer, s.roomMsgs[roomId] ?? []) },
				roomWindow: { ...s.roomWindow, [roomId]: { ...(s.roomWindow[roomId] ?? { newCount: 0 }), hasNewer: newer.length >= ROOM_PAGE } },
			}));
		} catch {
			/* 保留窗口与按钮，用户可再点重试 */
		}
	},
	async returnRoomToLatest(roomId) {
		try {
			const msgs = await fetchRoomLatest(roomId);
			if (!msgs) return false;
			set((s) => ({ roomMsgs: { ...s.roomMsgs, [roomId]: msgs }, roomWindow: { ...s.roomWindow, [roomId]: null } }));
			return true;
		} catch {
			return false;
		}
	},
	async switchConversation(agentId, convId) {
		set({ subagent: null });
		persistSelection(get().selKey, { conv: { agentId, convId } });
		const req = newRequest(agentId);
		// 立即切到目标并进入 loading：不显示旧对话内容（避免旧 chat flash）
		set((s) => ({
			convs: { ...s.convs, [agentId]: { ...(s.convs[agentId] ?? { items: [] }), current: convId } },
			messages: { ...s.messages, [agentId]: [] },
			msgState: { ...s.msgState, [agentId]: { ...MSG_BASE, conv: convId, loading: true } },
		}));
		try {
			await api(`/api/agents/${agentId}/conversations/${convId}/select`, { method: "POST" });
			await get().loadMessages(agentId, convId, req);
		} catch (e) {
			if (reqGen[agentId] !== req.gen) return;
			set((s) => ({ msgState: { ...s.msgState, [agentId]: { ...MSG_BASE, conv: convId, loading: false, error: errText(e) } } }));
		}
	},
	async newConversation(agentId) {
		const c = await api<Conversation>(`/api/agents/${agentId}/conversations`, { method: "POST", json: {} });
		await get().switchConversation(agentId, c.id);
		void get().loadConversations(agentId).catch(() => {});
	},
	loadTasks(id) {
		const key = `${getTargetEpoch()}:${id}`;
		let p = taskInflight.get(key);
		if (!p) {
			p = api<Helper[]>(`/api/subagents?agent=${encodeURIComponent(id)}`)
				.then((rows) => { if (key.startsWith(`${getTargetEpoch()}:`)) set((s) => ({ tasks: { ...s.tasks, [id]: rows.filter(backgroundHelper) } })); })
				.finally(() => { if (taskInflight.get(key) === p) taskInflight.delete(key); });
			taskInflight.set(key, p);
		}
		return p;
	},
	addOptimisticAgentMessage(id, convId, msg) {
		set((s) => {
			const st = s.msgState[id] ?? MSG_BASE;
			if (st.window?.hasNewer || (st.conv && st.conv !== convId)) return {};
			return { messages: { ...s.messages, [id]: reconcileMessage(s.messages[id] ?? [], msg.clientId, msg) },
				msgState: { ...s.msgState, [id]: { ...st, conv: convId, loaded: true } } };
		});
	},
	reconcileAgentMessage(id, clientId, real) {
		set((s) => {
			const st = s.msgState[id], list = s.messages[id] ?? [];
			if (st?.window?.hasNewer || (real?.conversation_id && st?.conv && real.conversation_id !== st.conv)) return {};
			// 切会话后的旧响应不能插入新会话；无 clientId 的旧服务仅在占位或真实 id 仍在时确认。
			if (!list.some((m) => m.clientId === clientId || m.id === real?.id)) return {};
			return { messages: { ...s.messages, [id]: reconcileMessage(list, clientId, real) } };
		});
	},
	removeOptimisticAgentMessage: (id, clientId) => set((s) => {
		const list = s.messages[id];
		if (!list?.some((m) => m.meta?.optimistic && m.clientId === clientId)) return {};
		return { messages: { ...s.messages, [id]: list.filter((m) => !(m.meta?.optimistic && m.clientId === clientId)) } };
	}),
	addOptimisticRoomMessage: (id, msg) => set((s) => s.roomWindow[id]?.hasNewer ? {} : { roomMsgs: { ...s.roomMsgs, [id]: reconcileMessage(s.roomMsgs[id] ?? [], msg.clientId, msg) } }),
	reconcileRoomMessage: (id, clientId, real) => set((s) => s.roomWindow[id]?.hasNewer ? {} : { roomMsgs: { ...s.roomMsgs, [id]: reconcileMessage(s.roomMsgs[id] ?? [], clientId, real) } }),
	removeOptimisticRoomMessage: (id, clientId) => set((s) => {
		const list = s.roomMsgs[id];
		if (!list?.some((m) => m.meta?.optimistic && m.clientId === clientId)) return {};
		return { roomMsgs: { ...s.roomMsgs, [id]: list.filter((m) => !(m.meta?.optimistic && m.clientId === clientId)) } };
	}),
	handle(e) {
		const s = get();
		const patchMsgs = (agentId: string, fn: (l: Message[]) => Message[]) => {
			const list = get().messages[agentId];
			if (!list) return;
			const next = fn(list);
			if (next !== list) set({ messages: { ...get().messages, [agentId]: next } });
		};
		const patchRooms = (fn: (l: Message[]) => Message[], only?: string | null) => {
			const all = get().roomMsgs;
			const next: Record<string, Message[]> = {};
			let hit = false;
			for (const [k, l] of Object.entries(all)) {
				if (only && k !== only) continue;
				const n = fn(l);
				if (n !== l) (next[k] = n), (hit = true);
			}
			if (hit) set({ roomMsgs: { ...all, ...next } });
		};
		switch (e.type) {
			case "message.created": {
				const m = e.message as Message;
				if (m.role === "card" && m.meta?.kind === "subagent") set({ subagentsVersion: get().subagentsVersion + 1 });
				if (m.subagent_id) break;
				if (m.room_id) {
					const rid = m.room_id;
					if (get().roomMsgs[rid]) {
						// 历史窗口且窗口外还有更新的消息：不跨 gap 追加（会让中段历史不可达），只计数提示
						const w = get().roomWindow[rid];
						if (w?.hasNewer) set((s) => ({ roomWindow: { ...s.roomWindow, [rid]: { ...w, newCount: w.newCount + 1 } } }));
						else patchRooms((l) => reconcileMessage(l, m.clientId, m), rid);
					}
					const viewing = isTargetReadableInStore(get(), { kind: "room", id: rid });
					set({ rooms: get().rooms.map((r) => (r.id === rid ? { ...r, unread: viewing ? 0 : r.unread + (m.role === "assistant" || m.role === "card" ? 1 : 0), last: (m.role === "user" || m.role === "assistant") && m.content ? { content: m.content, role: m.role, agent_id: m.agent_id, created_at: m.created_at } : r.last, updated_at: m.created_at } : r)) });
					if (viewing) scheduleTargetRead({ kind: "room", id: rid }, get);
					break;
				}
				if (m.task_id) break;
				const cur = get().convs[m.agent_id]?.current;
				const sameConv = !cur || !m.conversation_id || m.conversation_id === cur;
				if (sameConv) {
					// 历史窗口且窗口外还有更新的消息：不跨 gap 追加（会让中段历史不可达），只计数提示
					const w = get().msgState[m.agent_id]?.window;
					if (w?.hasNewer) set((s) => ({ msgState: { ...s.msgState, [m.agent_id]: { ...(s.msgState[m.agent_id] ?? MSG_BASE), window: { ...w, newCount: w.newCount + 1 } } } }));
					else patchMsgs(m.agent_id, (l) => reconcileMessage(l, m.clientId, m));
				}
				const viewing = sameConv && isTargetReadableInStore(get(), { kind: "agent", id: m.agent_id });
				set({
					agents: get().agents.map((a) =>
						a.id === m.agent_id
							? { ...a, last: m.role === "user" || m.role === "assistant" ? { content: m.content, role: m.role, created_at: m.created_at } : a.last, unread: viewing ? 0 : a.unread + (m.role === "assistant" || m.role === "card" ? 1 : 0) }
							: a,
					),
				});
				if (viewing) scheduleTargetRead({ kind: "agent", id: m.agent_id }, get);
				break;
			}
			case "message.delta":
				if (e.taskId || e.subagentId) break;
				{
					// 原生思考增量进 meta.thinking（折叠显示），正文增量进 content；先匹配单聊桶，不无谓遍历群桶
					const add = (m: Message) => (e.thinking ? { ...m, meta: { ...m.meta, thinking: String(m.meta?.thinking ?? "") + e.delta } } : { ...m, content: m.content + e.delta });
					let hit = false;
					if (!e.roomId) patchMsgs(e.agentId, (l) => { const n = patchMessageById(l, e.id, add); hit = n !== l; return n; });
					if (e.roomId || !hit) patchRooms((l) => patchMessageById(l, e.id, add), e.roomId);
				}
				break;
			case "message.updated": {
				const m = e.message as Message;
				if (m.subagent_id) break;
				if (m.room_id) { patchRooms((l) => patchMessageById(l, m.id, (x) => ({ ...m, seq: x.seq })), m.room_id); break; }
				if (m.task_id) break;
				patchMsgs(m.agent_id, (l) => patchMessageById(l, m.id, () => m));
				if (m.role === "assistant" && m.status === "done")
					set({ agents: get().agents.map((a) => (a.id === m.agent_id ? { ...a, last: { content: m.content, role: m.role, created_at: m.created_at } } : a)) });
				break;
			}
			case "message.deleted":
				patchRooms((l) => (l.some((m) => m.id === e.id) ? l.filter((m) => m.id !== e.id) : l));
				if (!e.taskId) patchMsgs(e.agentId, (l) => (l.some((m) => m.id === e.id) ? l.filter((m) => m.id !== e.id) : l));
				break;
			case "rooms.changed": void get().loadRooms().catch(() => {}); break;
			case "work.items": set({ workVersion: get().workVersion + 1 }); break;
			case "room.state":
				set({ rooms: get().rooms.map((r) => (r.id === e.roomId ? { ...r, state: e.state } : r)) });
				break;
			case "room.read":
				set({ rooms: get().rooms.map((r) => (r.id === e.roomId ? { ...r, unread: 0 } : r)) });
				break;
			case "agent.status":
				set({ agents: get().agents.map((a) => (a.id === e.agentId ? { ...a, status: e.status } : a)) });
				break;
			case "agent.read":
				set({ agents: get().agents.map((a) => (a.id === e.agentId ? { ...a, unread: 0 } : a)) });
				break;
			case "agents.changed": void get().loadAgents().catch(() => {}); break;
			case "models.changed": set({ settingsVersion: get().settingsVersion + 1 }); void get().loadSystem().catch(() => {}); break; // 本机命令行渠道后台注册完：重拉系统信息，模型选择（useConfiguredModels 依赖 system）跟着重新拉列表
			case "subagent.updated": {
				const t = e.subagent as Helper, list = get().tasks[t.agent_id] ?? [];
				set({ subagentsVersion: get().subagentsVersion + 1, ...(backgroundHelper(t) ? { tasks: { ...get().tasks, [t.agent_id]: list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [t, ...list] } } : {}) });
				break;
			}
			case "file.created": set({ fileVersion: get().fileVersion + 1 }); break;
			case "devices.changed": if (get().system?.deviceId) void get().loadSystem().catch(() => {}); break;
			case "device.pending": if (get().system?.local) set({ pendingDevices: [...get().pendingDevices, e.device] }); break;
			case "login.event": set({ loginEvents: { ...get().loginEvents, [e.flowId]: [...(get().loginEvents[e.flowId] ?? []), e.event] } }); break;
			case "tunnel.status": if (get().system) set({ system: { ...get().system!, tunnel: e.status } }); break;
			case "desktop.changed": set({ desktopVersion: get().desktopVersion + 1 }); break;
			case "cloudflare.progress": set({ cloudflareSteps: [...get().cloudflareSteps.filter((x) => x.step !== e.step), { step: e.step, state: e.state, detail: e.detail }] }); break;
			case "tunnel.setup": set({ tunnelSteps: [...get().tunnelSteps.filter((x) => x.step !== e.step), { step: e.step, state: e.state, detail: e.detail }] }); break;
			case "settings.changed": set({ settingsVersion: get().settingsVersion + 1 }); void get().loadSystem().catch(() => {}); break;
			case "codex-accounts.changed": set({ codexAccountsVersion: get().codexAccountsVersion + 1 }); break;
			case "egress.changed": set({ egressVersion: get().egressVersion + 1, claudeEgressVersion: get().claudeEgressVersion + 1 }); break;
			case "claude-egress.changed": set({ claudeEgressVersion: get().claudeEgressVersion + 1, egressVersion: get().egressVersion + 1 }); break;
			case "browser.opened": handleBrowserOpenedEvent(e); break;
			case "conversations.changed": {
				const prev = get().convs[e.agentId]?.current;
				if (!get().convs[e.agentId] && e.agentId !== get().current) break;
				// 其他设备切换/新建了对话：跟着切过去
				void get().loadConversations(e.agentId).then((c) => c.current !== prev && e.agentId === get().current && void get().switchConversation(e.agentId, c.current));
				break;
			}
			case "memory.changed": set({ memoryVersion: get().memoryVersion + 1 }); break;
			case "proactive.changed": set({ proactiveVersion: get().proactiveVersion + 1 }); break;
			case "channels.changed": case "email.changed": set({ channelsVersion: get().channelsVersion + 1 }); break;
			case "host.changed": set({ hostVersion: get().hostVersion + 1 }); break;
			case "action.logged": set({ actionsVersion: get().actionsVersion + 1 }); break;
			case "downloads.changed": {
				const it = (e as unknown as { item: { id: string } | null }).item;
				if (it) set({ downloads: { ...get().downloads, [it.id]: it as never } });
				break;
			}
			case "memory.hindsight": case "memory.sync": {
				const h = (e as unknown as { health?: { level: "ok" | "slow" | "failing"; summary: string } }).health;
				const sys = get().system;
				set({ hindsightVersion: get().hindsightVersion + 1, ...(h && sys ? { system: { ...sys, memoryHealth: { level: h.level, summary: h.summary } } } : {}) });
				break;
			}
			case "routines.changed": set({ routinesVersion: get().routinesVersion + 1 }); break;
			case "skills.changed": set({ skillsVersion: get().skillsVersion + 1 }); break;
			case "mcp.changed": case "packages.changed": set({ extVersion: get().extVersion + 1 }); break;
			case "agent_receipt.updated": {
				const d = e.delegation && typeof e.delegation === "object" && typeof e.delegation.delegationId === "string" ? e.delegation : null;
				set({ delegationsVersion: get().delegationsVersion + 1, ...(d ? { lastDelegation: d } : {}) });
				break;
			}
			case "themes.changed": case "themes.preview": case "themes.apply": handleThemeEvent(e); break;
			case "one_agent.event": dispatchOneAgentWsEvent(e as OneAgentWsEvent, (oneAgentEnabled) => set({ oneAgentEnabled })); break;
		}
	},
}));
/** 应用主题到 <html>：未传 skin 时默认沿用 store 当前皮肤，核心 DOM 操作见 theme-apply.ts。 */
export function applyTheme(theme: Theme, accent: string, skin = useStore.getState().skin) {
	applyThemeDom(theme, accent, skin);
}
export function setAppearance(p: { theme?: Theme; skin?: string; accent?: string }) {
	const s = useStore.getState();
	const next = { theme: p.theme ?? s.theme, skin: p.skin ?? s.skin, accent: p.accent ?? (p.skin && p.skin !== s.skin ? "" : s.accent) };
	localStorage.setItem("pia.theme", next.theme);
	localStorage.setItem("pia.skin", next.skin);
	localStorage.setItem("pia.accent", next.accent);
	s.set(next);
	applyTheme(next.theme, next.accent, next.skin);
}
bindAppearanceBridge({
	getSnapshot: () => { const s = useStore.getState(); return { theme: s.theme, skin: s.skin, accent: s.accent }; },
	applyTransient: (snap) => (useStore.setState(snap), applyTheme(snap.theme, snap.accent, snap.skin)),
	applyPersistent: setAppearance,
});
