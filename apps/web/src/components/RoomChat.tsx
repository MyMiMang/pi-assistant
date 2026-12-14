import { Loader2, Settings2 } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { memberOf, pendingCardOf } from "../member-status";
import { recallActions } from "../recall-api";
import { buildReplyRef, replyDraftKey } from "../replies";
import { locateRoomMessage, type LocateResult } from "../replies-api";
import { setReplyDraft, useReplyDrafts } from "../replyDrafts";
import { groupRoom, isOffscreenMsgRow, type RRow } from "../room-group";
import { useRoomOlderLoader } from "../room-history";
import { mergeMessages } from "../selection";
import { ROOM_PAGE, useStore } from "../store";
import type { Agent, Message, Room } from "../types";
import { Activity, BotPart, SideToggle, SystemMsg, UserMsg } from "./Chat";
import { useWindowDragReset } from "./Attachments";
import { ChatHistorySearch } from "./ChatHistorySearch";
import { sameParts } from "./ChatMessages";
import { HostControlBar } from "./HostControl";
import { openAgentDetails } from "./InfoPane";
import { JumpToLatest } from "./JumpToLatest";
import { RoomMembers } from "./MemberStatus";
import { JumpHint, useChatScrollStick, useHistorySendFeedback, useMessageJump, useReplyContext } from "./MessageReply";
import { RoomComposer } from "./RoomComposer";
import { RoomSettings } from "./RoomModals";
import { PeerWrap, peerAskDisplay } from "./RoomPeer";
import { ProjectTagged, ensureRoomMessageVisible, useProjectRows } from "./RoomProjectFilter";
import { RoomWorkButtons, useRoomJumpEvent } from "./RoomWork";
import { SubagentTasks } from "./Subagents";
import { Avatar, cx } from "./ui";
import { RoomCost } from "./Usage";
import { WorkspaceButton } from "./WorkspaceStart";

export { memberOf } from "../member-status";
export { NewRoom } from "./RoomModals";

export function StackedAvatars({ room, size = 22, max = 3 }: { room: Room; size?: number; max?: number }) {
	const ms = room.members.filter((m) => !m.left);
	return (
		<span className="pa-stack" style={{ ["--s" as string]: `${size}px` }}>
			{ms.slice(0, max).map((m) => (
				<span key={m.agentId} className="pa-stack-i">
					<Avatar agentId={m.deleted ? undefined : m.agentId} text={m.avatar} color={m.color} size={size} />
				</span>
			))}
			{ms.length > max && (
				<span className="pa-stack-more" style={{ width: size, height: size }}>
					+{ms.length - max}
				</span>
			)}
		</span>
	);
}

const STATUS = (reason: string) => (reason === "followup" ? "总结中" : "思考中");
const EMPTY_MESSAGES: Message[] = [];
const PENDING_ROW = { kind: "bot", id: "pending", parts: [] } as const;

export default function RoomChat({ roomId }: { roomId: string }) {
	const room = useStore((s) => s.rooms.find((r) => r.id === roomId));
	const agents = useStore((s) => s.agents);
	const list = useStore((s) => s.roomMsgs[roomId] ?? EMPTY_MESSAGES);
	const win = useStore((s) => s.roomWindow[roomId]);
	const rows = useProjectRows(roomId, list, useCallback((l: Message[]) => groupRoom(l, room?.state.current?.agentId ?? null), [room?.state.current?.agentId]));
	const scroller = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const [settings, setSettings] = useState(false);
	const [drag, setDrag] = useState(false);
	useWindowDragReset(drag, () => setDrag(false));
	const { older, resetOlder, loadOlder } = useRoomOlderLoader(
		roomId,
		scroller,
		stick,
		(rid) => useStore.getState().roomMsgs[rid]?.[0],
		(rid, more) => useStore.setState((s) => ({ roomMsgs: { ...s.roomMsgs, [rid]: mergeMessages(more, s.roomMsgs[rid]) } })),
	);
	const composer = useRef<{ addFiles: (f: FileList | File[]) => void; focus: () => void }>(null);
	const composerWrap = useRef<HTMLDivElement>(null);
	// ---- 引用回复（draft 按群分桶；右键 / 长按只是辅助入口）
	const rKey = replyDraftKey.room(roomId);
	const quote = useReplyDrafts((s) => s.drafts[rKey] ?? null);
	const cbRef = useRef({ rKey, roomId, room, agents });
	cbRef.current = { rKey, roomId, room, agents };
	const onQuote = useCallback((m: Message) => {
		const { rKey: k, room: rm, agents: ag } = cbRef.current;
		setReplyDraft(k, buildReplyRef(m, m.role === "user" ? { id: "user", name: "我" } : { id: m.agent_id, name: memberOf(rm, ag, m.agent_id).name }));
		composer.current?.focus();
	}, []);
	const ensureLoaded = useCallback(
		(r: LocateResult) => {
			// 用服务端有界上下文窗口替换当前群列表：目标一定在窗口里、窗口内连续无洞；窗口外不预加载。
			stick.current = false; // 跳进历史窗口后不自动贴底，滚动交给 flash 定位目标
			useStore.getState().openRoomHistoryWindow(cbRef.current.roomId, { messages: r.context, hasOlder: r.hasOlder, hasNewer: r.hasNewer });
			resetOlder(r.hasOlder === false ? "end" : "idle");
		},
		[resetOlder],
	);
	const locateMsg = useCallback((mid: string) => locateRoomMessage(cbRef.current.roomId, mid), []);
	const ensureVisible = useCallback((mid: string, located?: Message) => ensureRoomMessageVisible(cbRef.current.roomId, mid, located), []);
	const { jump, retry: retryJump, jumpState, searchJump, clear, latest, readingHistory } = useMessageJump(scroller, locateMsg, ensureLoaded, rKey, stick, ensureVisible);
	useRoomJumpEvent(roomId, jump);
	const returnLatest = useCallback(async () => {
		const ok = await useStore.getState().returnRoomToLatest(cbRef.current.roomId);
		if (ok) {
			resetOlder("idle");
			latest();
		}
		return ok;
	}, [latest, resetOlder]);
	const historySend = useHistorySendFeedback(!!win?.hasNewer, roomId, returnLatest);
	const onRecall = useCallback((m: Message) => recallActions(cbRef.current.rKey).onRecall(m), []);
	const onReedit = useCallback((text: string) => recallActions(cbRef.current.rKey).onReedit(text), []);
	const replyCtx = useReplyContext(onQuote, undefined, undefined, onRecall, rKey);
	const { handleScroll, pinToBottom } = useChatScrollStick(scroller, stick, readingHistory, room ? roomId : "");
	const scrollRaf = useRef(0);
	useLayoutEffect(() => {
		if (!stick.current || !scroller.current || scrollRaf.current) return;
		scrollRaf.current = requestAnimationFrame(() => {
			scrollRaf.current = 0;
			pinToBottom();
		});
	}, [roomId, list, room?.state.running, room?.state.current?.agentId, pinToBottom]);
	useEffect(
		() => () => {
			if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current);
		},
		[],
	);
	useEffect(() => {
		stick.current = true;
		setSettings(false);
		setDrag(false);
		const open = (e: Event) => (e as CustomEvent).detail === roomId && setSettings(true);
		window.addEventListener("pia:room-settings", open);
		return () => window.removeEventListener("pia:room-settings", open);
	}, [roomId]);
	if (!room) return <div className="flex h-full items-center justify-center text-sm text-mut">群聊不存在或已删除</div>;
	const st = room.state;
	const pendingCard = (agentId: string) => {
		const k = pendingCardOf(list, agentId);
		return k && { approval: "等待审批", question: "等你回答" }[k];
	};
	const active = room.members.filter((m) => !m.left);
	const manager = active.find((m) => m.agentId === room.managerId);
	const lastRow = rows[rows.length - 1];
	const speaking = st.current?.agentId;
	const lastPause = room.paused && !st.running ? [...list].reverse().find((m) => m.meta.action === "room-continue")?.id : undefined;
	return (
		<div
			className="relative flex h-full min-h-0 flex-col"
			data-testid="room-chat"
			onDragOver={(e) => {
				if (e.dataTransfer.types.includes("Files")) (e.preventDefault(), setDrag(true));
			}}
			onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDrag(false)}
			onDrop={(e) => {
				e.preventDefault();
				setDrag(false);
				if (e.dataTransfer.files.length) composer.current?.addFiles(e.dataTransfer.files);
			}}
		>
			<header className="pa-chat-head safe-top relative z-30">
				<SideToggle />
				<StackedAvatars room={room} size={26} />
				<div className="pa-head-txt min-w-0">
					<b className="truncate" data-testid="room-title">
						{room.name}
					</b>
					<small className="truncate">
						{st.running && <i className="pa-pulse" />}
						{active.length} 位成员{manager ? ` · 管理者 ${manager.name}` : ""}
						<RoomCost roomId={room.id} />
					</small>
				</div>
				<div className="pa-head-actions">
					<ChatHistorySearch scope={{ roomId }} inHistoryWindow={!!win} onJump={searchJump} onLatest={() => void returnLatest()} onCancel={clear} />
					<RoomWorkButtons key={room.id} room={room} />
					<SubagentTasks room={room.id} />
					<button className="pa-chip" onClick={() => setSettings(true)} data-testid="room-settings-btn" title="群设置">
						<Settings2 className="pa-ic" />
						<span className="max-sm:hidden">群设置</span>
					</button>
				</div>
				<WorkspaceButton />
			</header>
			<HostControlBar />
			<RoomMembers room={room} list={list} onOpen={openAgentDetails} onJump={jump} />
			<div ref={scroller} className="pa-scroll" onScroll={(e) => handleScroll(e.currentTarget)}>
				<div className="pa-thread-body">
					{list.length >= ROOM_PAGE && older !== "end" && (
						<div className="flex justify-center">
							<button className="pa-chip sm" onClick={loadOlder} disabled={older === "loading"} data-testid="room-load-older">
								{older === "loading" ? <Loader2 className="pa-ic animate-spin" /> : null} {older === "error" ? "加载失败，重试" : "更早的消息"}
							</button>
						</div>
					)}
					{rows.map((r, i) => {
						const live = r.kind === "bot" && speaking === r.agentId && r === lastRow;
						const offscreen = isOffscreenMsgRow(i, rows.length, r, live);
						return r.kind === "day" ? (
							<div key={r.id} className="pa-day">
								{r.label}
							</div>
						) : r.kind === "user" ? (
							<UserMsg key={r.m.id} m={r.m} offscreen={offscreen} onQuote={onQuote} onJump={jump} onRecall={onRecall} interaction={replyCtx.interactionOf(r.m)} />
						) : r.kind === "system" ? (
							<ProjectTagged key={r.m.id} m={r.m} room={room} center>
								<SystemMsg m={r.m} canContinue={r.m.id === lastPause} offscreen={offscreen} onReedit={onReedit} />
							</ProjectTagged>
						) : (
							<RoomBotTurn key={r.id} row={r} room={room} agents={agents} list={list} live={live} offscreen={offscreen} onAvatar={openAgentDetails} onQuote={onQuote} onJump={jump} interaction={replyCtx.interactionOf} />
						);
					})}
					{speaking && (lastRow?.kind !== "bot" || lastRow.agentId !== speaking) && <RoomBotTurn row={{ ...PENDING_ROW, agentId: speaking, parts: [] }} room={room} agents={agents} list={list} live onAvatar={openAgentDetails} />}
					{win && (
						<div className="pa-history-window" data-testid="history-window">
							<span className="pa-history-note">{win.newCount > 0 ? `有 ${win.newCount} 条新消息` : "正在查看历史消息"}</span>
							<div className="pa-history-actions">
								{win.hasNewer && (
									<button className="pa-chip sm" onClick={() => void useStore.getState().loadNewerRoomMessages(roomId)} data-testid="history-load-newer">
										加载较新消息
									</button>
								)}
								<button className="pa-chip sm" onClick={() => void returnLatest()} data-testid="history-return-latest">
									回到最新
								</button>
							</div>
						</div>
					)}
				</div>
			</div>
			{st.running && (
				<div className="pa-room-status" data-testid="room-status">
					{st.current && (
						<span className="pa-room-st">
							<span className="pa-spinner" />
							{memberOf(room, agents, st.current.agentId).name} {pendingCard(st.current.agentId) ?? STATUS(st.current.reason)}
						</span>
					)}
					{st.queue.map((id, i) => (
						<span key={`${id}${i}`} className="pa-room-st muted">
							{memberOf(room, agents, id).name} 排队中
						</span>
					))}
				</div>
			)}
			<RoomComposer
				onSend={() => {
					if (!win?.hasNewer) latest();
				}}
				onSentInHistory={historySend.markSent}
				historySend={historySend.state}
				onViewLatest={() => void historySend.viewLatest()}
				onDismissHistorySend={historySend.dismiss}
				room={room}
				running={st.running}
				drag={drag}
				ref={composer}
				replyKey={rKey}
				onJump={jump}
				jumpState={jumpState}
				onRetryJump={retryJump}
				wrapRef={composerWrap}
			/>
			<RoomSettings room={room} open={settings} onClose={() => setSettings(false)} />
			{replyCtx.menuEl}
			{jumpState && !quote && <JumpHint s={jumpState.s} onRetry={retryJump} />}
			<JumpToLatest scroller={scroller} wrap={composerWrap} messages={list} scopeKey={rKey} extraCount={win?.newCount ?? 0} onLatest={win ? () => void returnLatest() : undefined} />
		</div>
	);
}

function sameRoomBot(
	prev: { row: Extract<RRow, { kind: "bot" }>; room: Room; agents: Agent[]; list: Message[]; live: boolean; offscreen?: boolean; onAvatar: (id: string) => void; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => any },
	next: { row: Extract<RRow, { kind: "bot" }>; room: Room; agents: Agent[]; list: Message[]; live: boolean; offscreen?: boolean; onAvatar: (id: string) => void; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => any },
) {
	if (prev.row.id !== next.row.id || !sameParts(prev.row.parts, next.row.parts)) return false;
	if (prev.room.managerId !== next.room.managerId || prev.room.members !== next.room.members || prev.room.projects !== next.room.projects) return false;
	if (prev.agents !== next.agents || prev.live !== next.live || !!prev.offscreen !== !!next.offscreen) return false;
	if (prev.onAvatar !== next.onAvatar || prev.onQuote !== next.onQuote || prev.onJump !== next.onJump || prev.interaction !== next.interaction) return false;
	// 仅当该轮次含成员回答（需要从 list 回溯提问）时才对 list 变化敏感
	const hasAnswer = prev.row.parts.some((p) => p.kind === "msg" && p.m.meta.kind === "peer-answer");
	return !hasAnswer || prev.list === next.list;
}

const RoomBotTurn = memo(function RoomBotTurn({
	row,
	room,
	agents,
	list,
	live,
	offscreen,
	onAvatar,
	onQuote,
	onJump,
	interaction,
}: {
	row: Extract<RRow, { kind: "bot" }>;
	room: Room;
	agents: Agent[];
	list: Message[];
	live: boolean;
	offscreen?: boolean;
	onAvatar: (id: string) => void;
	onQuote?: (m: Message) => void;
	onJump?: (id: string) => void;
	interaction?: (m: Message) => any;
}) {
	const who = memberOf(room, agents, row.agentId);
	const parts = row.parts.filter((p) => !(p.kind === "msg" && p.m.role === "card" && p.m.meta.kind === "subagent")); // 群里不展开帮手执行卡，免得只剩一行名字
	const last = parts[parts.length - 1];
	const runningTool = parts.flatMap((p) => (p.kind === "steps" ? p.items : [])).find((m) => m.status === "running");
	const streaming = last?.kind === "msg" && last.m.status === "streaming",
		waitingCard = last?.kind === "msg" && last.m.role === "card" && last.m.meta.status === "pending";
	if (!parts.length && !live) return null;
	return (
		<div className={cx("pa-msg bot", offscreen && !live && !streaming && "pa-msg-offscreen")} data-testid="room-bot" data-agent={who.name}>
			<button className="pa-av-col shrink-0 self-start" onClick={() => onAvatar(row.agentId)} aria-label={who.name}>
				<Avatar agentId={who.deleted ? undefined : who.id} text={who.avatar} color={who.color} size={26} />
			</button>
			<div className="pa-bot-body">
				<div className="pa-room-name" style={{ color: who.color }}>
					{/* 手机上左侧头像列收起，头像放到名字前面（点开同样看成员详情） */}
					<button className="pa-room-inline-av" onClick={() => onAvatar(row.agentId)} aria-label={who.name}>
						<Avatar agentId={who.deleted ? undefined : who.id} text={who.avatar} color={who.color} size={18} />
					</button>
					{who.name}
					{row.agentId === room.managerId && <span className="pa-room-badge">管理者</span>}
					{who.deleted && <span className="pa-room-badge muted">已删除</span>}
				</div>
				{parts.map((p, i) => (
					<PeerWrap key={p.kind === "msg" ? p.m.id : p.items[0].id} p={p} room={room} agents={agents} list={list} onJump={onJump}>
						<BotPart p={peerAskDisplay(p)} live={live && i === parts.length - 1 && p.kind === "steps"} onQuote={onQuote} onJump={onJump} interaction={interaction} />
					</PeerWrap>
				))}
				{live && !streaming && !waitingCard && <Activity tool={runningTool} />}
			</div>
		</div>
	);
}, sameRoomBot);
