import { SubagentTasks } from "./Subagents";
import { AgentStatusLine } from "./MemberStatus";
import { JumpToLatest } from "./JumpToLatest";
import { HostControlBar, HostTierButton } from "./HostControl";
import { DelegationBar, formatDelegationActionError, useChatDelegationLink, usePendingDelegationJump } from "./DelegationBar";
import { ContinueDelegationBar, IncomingDelegationBar } from "./IncomingDelegationBar";
import type { DelegationItem } from "./delegation-helpers";
import { ModelPicker } from "./ModelPicker";
import { openAgentDetails } from "./InfoPane";
import { WorkspaceButton } from "./WorkspaceStart";
import { ContextRing } from "./ContextRing";
import { ArrowUp, Menu, Square, Users } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, upload } from "../api";
import { t } from "../i18n";
import { useStore } from "../store";
import { resolveLayout, useWindowWidth } from "../layout";
import { useWorkspace } from "../workspace";
import type { Agent, Attachment, Message } from "../types";
import { AttachButton, AttachTray, pasteFiles, useAttachUploader, useWindowDragReset } from "./Attachments";
import { Avatar, Button, cx, fmtSize } from "./ui";
import { ConversationMenu } from "./Conversations";
import { ChatProjectsButton } from "./ChatProjects";
import { ChatHistorySearch } from "./ChatHistorySearch";
import { COMPOSER_LABEL, useComposerKeys, useQueuedComposerSend } from "../composer";
import { VoiceInput } from "./VoiceInput";

import { computeReactions, group, BotTurn as SharedBotTurn, BotPart as SharedBotPart, UserMsg, SystemMsg, type Part, type Row } from "./ChatMessages";
import { isOffscreenMsgRow } from "../room-group";
import { recallActions } from "../recall-api";
import { agentSendBody, buildReplyRef, optimisticMessage, resolveAgentReplyTarget, replyDraftKey, type ReplyRef } from "../replies";
import { useReplyDrafts, setReplyDraft, clearReplyDraft } from "../replyDrafts";
import { canFork, forkErrorMessage, forkFromMessage, newForkClientId } from "../fork-api";
import { setComposerDraft, useComposerDrafts } from "../composerDrafts";
import { locateAgentMessage, type LocateResult } from "../replies-api";
import { ReplyBar, HistorySendNotice, useChatScrollStick, useHistorySendFeedback, useMessageJump, useReplyContext, JumpHint } from "./MessageReply";
export { Activity, activityOf, Thinking, group, UserMsg, SystemMsg, type Part, type Row } from "./ChatMessages";
// 聊天里不再显示子代理指令卡：任务统一从 header 的「子代理」入口 → 任务概览 → 详情查看。
export const BotPart = memo(function BotPart(props: { p: Part; live: boolean; busy?: boolean; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => any }) {
	return <SharedBotPart {...props} />;
});
const BotTurn = memo(function BotTurn(props: { row: Extract<Row, { kind: "bot" }> | null; agent: Agent; live: boolean; offscreen?: boolean; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => any }) {
	return <SharedBotTurn {...props} />;
});

const EMPTY_MESSAGES: Message[] = [];

// ------------------------------------------------------------------ 主体
export default function Chat({ agentId }: { agentId: string }) {
	const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
	const list = useStore((s) => s.messages[agentId] ?? EMPTY_MESSAGES);
	const st = useStore((s) => s.msgState[agentId]);
	const currentConv = useStore((s) => s.convs[agentId]?.current);
	const mainList = list;
	const rows = useMemo(() => group(mainList), [mainList]);
	const scroller = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	/** 上一次「贴顶部自动加载」时的滚动位置：同一次停在顶部只自动加载一页（见 onScroll）。 */
	const lastAutoTop = useRef<number | null>(null);
	const [drag, setDrag] = useState(false);
	useWindowDragReset(drag, () => setDrag(false));
	const composer = useRef<{ addFiles: (f: FileList | File[]) => void; focus: (atEnd?: boolean) => void }>(null);
	const composerWrap = useRef<HTMLDivElement>(null);
	// ---- 引用回复：draft 按「助理 + 对话」分桶；右键 / 长按只是辅助入口
	const convId = currentConv ?? st?.conv ?? agent?.conversation_id ?? null;
	const rKey = replyDraftKey.agent(agentId, convId);
	const quote = useReplyDrafts((s) => s.drafts[rKey] ?? null);
	const cbRef = useRef({ rKey, convId, agentId, agentName: agent?.name });
	cbRef.current = { rKey, convId, agentId, agentName: agent?.name };
	const onQuote = useCallback((m: Message) => {
		const { rKey: k, agentId: aid, agentName } = cbRef.current;
		setReplyDraft(k, buildReplyRef(m, m.role === "user" ? { id: "user", name: "我" } : { id: aid, name: agentName ?? "助理" }));
		composer.current?.focus();
	}, []);
	// 引用/搜索 jump 到未加载的旧消息：用服务端有界上下文窗口替换当前列表（窗口内连续无洞、不把沿途历史全加载），
	// 再滚到目标。窗口外的新消息不跨 gap 合入，只计数提示（见 store.handle）。
	const openWindow = useCallback((r: LocateResult) => {
		const { convId: cid, agentId: aid } = cbRef.current;
		if (!cid) return;
		// 跳进历史窗口后不再自动贴底（新消息不拉到底，滚动交给 flash 定位目标）
		stick.current = false;
		useStore.getState().openHistoryWindow(aid, cid, { messages: r.context, hasOlder: r.hasOlder, hasNewer: r.hasNewer });
	}, []);
	const locateMsg = useCallback((mid: string) => locateAgentMessage(cbRef.current.convId, mid), []);
	const { jump, retry: retryJump, jumpState, searchJump, clear, latest, readingHistory } = useMessageJump(scroller, locateMsg, openWindow, rKey, stick);
	usePendingDelegationJump(agentId, convId, !!st?.loaded, jump);
	const delLink = useChatDelegationLink(rKey, () => composer.current?.focus());
	const returnLatest = useCallback(async () => {
		const ok = await useStore.getState().returnToLatest(cbRef.current.agentId);
		if (ok) latest();
		return ok;
	}, [latest]);
	const historySend = useHistorySendFeedback(!!st?.window?.hasNewer, rKey, returnLatest);
	const [forkNotice, setForkNotice] = useState<{ kind: "ok" | "error"; scope: string; text: string } | null>(null);
	const curScope = `${agentId}:${convId ?? ""}`;
	useEffect(() => {
		setDrag(false);
		setForkNotice((cur) => (cur?.scope === curScope ? cur : null));
	}, [curScope]);
	// 「从这条消息另开新对话」：用 Pi 公开 fork 在服务端建分支对话；切到新对话并把正文放回输入框（不自动发）。
	const onFork = useCallback(async (m: Message) => {
		const { convId: cid, agentId: aid } = cbRef.current;
		if (!cid || !canFork(m)) return;
		setForkNotice(null);
		try {
			const r = await forkFromMessage(cid, m.id, newForkClientId());
			// 先把正文写进新对话的草稿桶再切过去：切对话不丢字、不串到原对话
			setComposerDraft(replyDraftKey.agent(aid, r.conversationId), r.draft ?? "");
			await useStore.getState().loadConversations(aid);
			await useStore.getState().switchConversation(aid, r.conversationId);
			setForkNotice({ kind: "ok", scope: `${aid}:${r.conversationId}`, text: r.draft ? "已从这条消息另开新对话，原文放回输入框了，改完自己发。" : "已从这条消息另开新对话。" });
			composer.current?.focus(true);
		} catch (e) {
			if (cbRef.current.agentId === aid && cbRef.current.convId === cid) {
				setForkNotice({ kind: "error", scope: `${aid}:${cid}`, text: forkErrorMessage(e) });
			}
		}
	}, []);
	const onRecall = useCallback((m: Message) => recallActions(cbRef.current.rKey).onRecall(m), []);
	const onReedit = useCallback((text: string) => recallActions(cbRef.current.rKey).onReedit(text), []);
	const replyCtx = useReplyContext(onQuote, onFork, canFork, onRecall, rKey);
	const { handleScroll, pinToBottom } = useChatScrollStick(scroller, stick, readingHistory, agent ? rKey : "");
	const running = agent?.status === "running";
	const compacting = useMemo(() => list.some((m) => m.role === "card" && m.meta.kind === "compaction-progress" && m.status === "streaming"), [list]);
	const isLiveTail = !!running && !st?.window;
	const lastRow = rows[rows.length - 1];
	const pendingTurn = isLiveTail && lastRow?.kind !== "bot"; // 刚发出、还没有任何输出：先显示“正在思考…”
	const scrollRaf = useRef(0);
	useLayoutEffect(() => {
		stick.current = true;
		lastAutoTop.current = null;
	}, [agentId, convId]);
	useLayoutEffect(() => {
		if (!stick.current || !scroller.current || scrollRaf.current) return;
		scrollRaf.current = requestAnimationFrame(() => {
			scrollRaf.current = 0;
			pinToBottom();
		});
	}, [agentId, convId, list, pendingTurn, pinToBottom]);
	useEffect(() => () => { if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current); }, []);
	// 向上加载更早的消息：优先按可见消息实际位移回填，不依赖屏幕外内容的预估高度；
	// 正在往上翻时不因为加载而被拉到底（先解 stick）。失败保留错误提示，可重试。
	const loadEarlier = async () => {
		const cur = useStore.getState().msgState[agentId];
		if (!cur?.hasMore || cur.loading) return;
		const el = scroller.current;
		const h = el?.scrollHeight ?? 0;
		const bounds = el?.getBoundingClientRect();
		const anchor = el && bounds ? Array.from(el.querySelectorAll<HTMLElement>("[data-mid]")).find((m) => {
			const r = m.getBoundingClientRect();
			return r.bottom > bounds.top && r.top < bounds.bottom;
		}) : undefined;
		const beforeTop = anchor?.getBoundingClientRect().top ?? 0;
		stick.current = false;
		await useStore.getState().loadMoreMessages(agentId);
		requestAnimationFrame(() => {
			if (!el || scroller.current !== el || useStore.getState().msgState[agentId]?.conv !== cur.conv) return;
			if (anchor?.isConnected) el.scrollTop += anchor.getBoundingClientRect().top - beforeTop;
			else el.scrollTop = el.scrollHeight - h;
		});
	};
	const reactions = useMemo(() => computeReactions(rows, isLiveTail), [rows, isLiveTail]);
	const projHydrate = useRef<{ convId: string | null; settled: boolean; lastSig: string; ver: number }>({ convId: null, settled: false, lastSig: "", ver: 0 });
	const rawProjectSig = useMemo(() => {
		let count = 0, lastId = "", lastStatus = "";
		for (const m of list) {
			const k = m.meta?.kind;
			if (k === "room-plan" || k === "chat-project" || k === "project-delivery") {
				count++;
				lastId = m.id;
				lastStatus = String(m.meta?.status ?? "");
			}
		}
		return `${count}:${lastId}:${lastStatus}`;
	}, [list]);
	if (projHydrate.current.convId !== convId) {
		projHydrate.current = { convId, settled: !!st?.loaded, lastSig: rawProjectSig, ver: 0 };
	} else if (!projHydrate.current.settled && st?.loaded) {
		projHydrate.current.settled = true;
		projHydrate.current.lastSig = rawProjectSig;
	} else if (projHydrate.current.lastSig !== rawProjectSig) {
		projHydrate.current.lastSig = rawProjectSig;
		projHydrate.current.ver++;
	}
	const projectVersion = `${convId ?? ""}:${projHydrate.current.ver}`;
	if (!agent) return null;
	const replyLabel = resolveAgentReplyTarget(quote, agent.name).quoteLabel;
	return (
		<div
			className="relative flex h-full min-h-0 flex-col"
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
				<button type="button" className="flex shrink-0 rounded-full" aria-label={`打开${agent.name}的助理详情`} onClick={() => openAgentDetails(agentId)}>
					<Avatar agentId={agent.id} text={agent.avatar} color={agent.color} size={30} running={running} />
				</button>
				<div className="pa-head-txt min-w-0">
					<button type="button" className="pa-chat-agent-name truncate text-left hover:underline" title="打开助理详情" data-testid="agent-detail-open" onClick={() => openAgentDetails(agentId)}><b>{agent.name}</b></button>
					<AgentStatusLine agent={agent} conversation={convId ?? undefined} list={list} onJump={jump} />
				</div>
				<div className="pa-head-actions">
					<ChatHistorySearch scope={{ agentId, conversationId: convId }} inHistoryWindow={!!st?.window} onJump={searchJump} onLatest={() => void returnLatest()} onCancel={clear} />
					{agent.scope === "room" && agent.room_id && (
						<button className="pa-chip" data-testid="back-to-room" onClick={() => void useStore.getState().selectRoom(agent.room_id!)} title="这是群专属助理，返回它所在的群">
							<Users className="pa-ic" />
							<span className="max-sm:hidden">回到群聊</span>
						</button>
					)}
					<ChatProjectsButton conversationId={convId} version={projectVersion} />
					<SubagentTasks agentId={agent.id} conversation={convId ?? undefined} />
					<ConversationMenu agentId={agent.id} />
				</div>
				<WorkspaceButton />
			</header>
			<HostControlBar />
			<DelegationBar agentId={agentId} conversationId={convId} />
			<IncomingDelegationBar agentId={agentId} conversationId={convId} continueId={delLink.continueTarget?.delegationId ?? null} ordinarySent={delLink.ordinarySent} onJumpMessage={jump} onSelectContinue={delLink.selectContinue} onInvalidContinue={delLink.clearContinue} onClearOrdinarySent={delLink.clearOrdinary} />
			<div
				ref={scroller}
				className="pa-scroll"
				onScroll={(e) => {
					const el = e.currentTarget;
					handleScroll(el);
					// 滑到接近顶部自动加载更早。
					// 关键：同一次「停在顶部」只加载一页。内容插入上方后，浏览器滚动锚定会再次派发 scroll（位置几乎没变），
					// 没有位置判断的话，用户停在顶部就会被一页页把整段历史自动拉完（几十万条的会话直接打爆手机内存 / DOM）。
					if (el.scrollTop >= 200) {
						lastAutoTop.current = null; // 离开顶部 = 重新武装；下一次滑到顶才再自动加载一页
						return;
					}
					if (el.scrollHeight > el.clientHeight + 400 && (lastAutoTop.current === null || Math.abs(el.scrollTop - lastAutoTop.current) > 8)) {
						lastAutoTop.current = el.scrollTop;
						void loadEarlier();
					}
				}}
			>
				<div className="pa-thread-body">
					{st?.hasMore && (
						<button className="mx-auto my-2 block rounded-lg border border-line px-3 py-1 text-xs text-mut hover:bg-hover disabled:opacity-60" disabled={st.loading} onClick={() => void loadEarlier()} data-testid="load-more">
							{st.loading ? "加载中…" : "加载更早的消息"}
						</button>
					)}
					{list.length > 0 && st?.error && (
						<div className="mx-auto my-2 flex items-center gap-2 text-xs text-mut" data-testid="thread-more-error">
							<span>加载更早的消息失败：{st.error}</span>
							<button className="rounded-lg border border-line px-2 py-0.5 hover:bg-hover" onClick={() => void loadEarlier()} data-testid="load-more-retry">
								重试
							</button>
						</div>
					)}
					{!list.length && !st?.error && (st?.loading || !st?.loaded) && <ThreadSkeleton />}
					{!list.length && st?.error && (
						<div className="flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-mut" data-testid="thread-error">
							<p>聊天记录加载失败：{st.error}</p>
							<Button size="sm" variant="outline" onClick={() => void useStore.getState().retryMessages(agentId)} data-testid="thread-retry">
								重试
							</Button>
						</div>
					)}
					{!list.length && st?.loaded && !st.error && (
						<div className="px-4 py-10 text-center text-sm text-mut2" data-testid="thread-empty">
							还没有消息，在下面输入开始对话
						</div>
					)}
					{rows.map((r, i) => {
						const live = r.kind === "bot" && isLiveTail && r === lastRow;
						const offscreen = isOffscreenMsgRow(i, rows.length, r, live);
						return r.kind === "day" ? (
							<div key={r.id} className="pa-day">
								{r.label}
							</div>
						) : r.kind === "user" ? (
							<UserMsg key={r.m.id} m={r.m} reaction={reactions.get(r.m.id)} offscreen={offscreen} onQuote={onQuote} onFork={onFork} onJump={jump} onRecall={onRecall} interaction={replyCtx.interactionOf(r.m)} />
						) : r.kind === "system" ? (
							<SystemMsg key={r.m.id} m={r.m} offscreen={offscreen} onReedit={onReedit} />
						) : (
							<BotTurn key={r.id} row={r} agent={agent} live={live} offscreen={offscreen} onQuote={onQuote} onJump={jump} interaction={replyCtx.interactionOf} />
						);
					})}
					{pendingTurn && <BotTurn row={null} agent={agent} live />}
					{st?.window && (
						<div className="pa-history-window" data-testid="history-window">
							<span className="pa-history-note">{st.window.newCount > 0 ? `有 ${st.window.newCount} 条新消息` : "正在查看历史消息"}</span>
							<div className="pa-history-actions">
								{st.window.hasNewer && (
									<button className="pa-chip sm" onClick={() => void useStore.getState().loadNewerMessages(agentId)} disabled={st.loading} data-testid="history-load-newer">
										{st.loading ? "加载中…" : "加载较新消息"}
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
			{replyCtx.menuEl}
			{jumpState && !quote && <JumpHint s={jumpState.s} onRetry={retryJump} />}<JumpToLatest scroller={scroller} wrap={composerWrap} messages={list} scopeKey={rKey} extraCount={st?.window?.newCount ?? 0} onLatest={st?.window ? () => void returnLatest() : undefined} />
			{forkNotice && forkNotice.scope === curScope && (
				<div className={cx("pa-fork-notice", forkNotice.kind === "error" && "error")} role="status" data-testid="fork-notice">
					<span>{forkNotice.text}</span>
					<button type="button" aria-label="关闭提示" onClick={() => setForkNotice(null)}>
						×
					</button>
				</div>
			)}
			<Composer onSend={() => { if (!st?.window?.hasNewer) latest(); }} onBeforeSend={delLink.clearOrdinary} onOrdinarySent={delLink.noteOrdinarySent} onContinueConflict={delLink.refreshOnConflict} continueTarget={delLink.continueTarget} onCancelContinue={delLink.clearContinue} onSentInHistory={historySend.markSent} historySend={historySend.state} onViewLatest={() => void historySend.viewLatest()} onDismissHistorySend={historySend.dismiss} ref={composer} agentId={agentId} convId={convId} compacting={compacting} name={agent.name} model={agent.model?.id} running={running} drag={drag} replyKey={rKey} replyLabel={replyLabel} onJump={jump} jumpState={jumpState} onRetryJump={retryJump} wrapRef={composerWrap} />
		</div>
	);
}

// ------------------------------------------------------------------ 加载骨架：切助理 / 切对话时先给可见反馈，不再是白屏
function ThreadSkeleton() {
	return (
		<div className="flex flex-col gap-3 px-4 py-6" data-testid="thread-loading" aria-busy="true">
			<span className="text-xs text-mut2">正在加载聊天记录…</span>
			{[70, 52, 84, 44].map((w, i) => (
				<div key={i} className="h-4 animate-pulse rounded bg-hover" style={{ width: `${w}%` }} />
			))}
		</div>
	);
}

// ------------------------------------------------------------------ 悬浮输入框：拖拽文件 / 粘贴图片
function Composer({ onSend, onBeforeSend, onOrdinarySent, onContinueConflict, continueTarget, onCancelContinue, onSentInHistory, historySend, onViewLatest, onDismissHistorySend, agentId, convId, compacting, name, model, running, drag, ref, replyKey, replyLabel, onJump, jumpState, onRetryJump, wrapRef }: { onSend: () => void; onBeforeSend: () => void; onOrdinarySent: (m: Message) => void; onContinueConflict: () => void; continueTarget: DelegationItem | null; onCancelContinue: () => void; onSentInHistory: () => void; historySend: null | "sent" | "loading" | "error"; onViewLatest: () => void; onDismissHistorySend: () => void; agentId: string; convId: string | null; compacting: boolean; name: string; model?: string; running: boolean; drag: boolean; ref: React.Ref<{ addFiles: (f: FileList | File[]) => void; focus: (atEnd?: boolean) => void }>; replyKey: string; replyLabel: string | null; onJump: (id: string) => void; jumpState: { s: "loading" | "notfound" | "error" } | null; onRetryJump: () => void; wrapRef?: React.RefObject<HTMLDivElement | null> }) {
	const [sendErr, setSendErr] = useState("");
	const agents = useStore((s) => s.agents);
	// 草稿按「助理 + 对话」分桶（replyKey 复用回复草稿的键）：切对话 / fork 切换不丢字、不串对话
	const draftKey = replyKey;
	const draftKeyRef = useRef(draftKey);
	draftKeyRef.current = draftKey;
	useEffect(() => { setSendErr(""); }, [draftKey]);
	useEffect(() => { if (!compacting) setSendErr((prev) => (prev.includes("正在整理上下文") ? "" : prev)); }, [compacting]);
	const text = useComposerDrafts((s) => s.drafts[draftKey] ?? "");
	const setText = (v: string) => setComposerDraft(draftKey, v);
	const { files, setFiles, pending, uploading, error: upErr, setError: setUpErr, addFiles, removePending, clear } = useAttachUploader((f, progress, signal) => upload(agentId, f, progress, signal), draftKey);
	const quote = useReplyDrafts((s) => s.drafts[replyKey] ?? null);
	const ta = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		const el = ta.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
	}, [text]);
	const cannotSend = uploading > 0 || (!text.trim() && !files.length);
	const focusTa = useCallback((atEnd = false) => {
		if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return;
		requestAnimationFrame(() => {
			const el = ta.current;
			if (!el) return;
			el.focus();
			if (atEnd) el.setSelectionRange(el.value.length, el.value.length);
		});
	}, []);
	const send = useQueuedComposerSend<DelegationItem | null>({
		draftKey,
		replyKey,
		files,
		uploading,
		setFiles,
		clearFiles: clear,
		extra: continueTarget,
		onClearExtra: onCancelContinue,
		onError: setSendErr,
		onSubmit: ({ text: curText, files: curFiles, quote: curQuote, extra: curContinue, clientId }) => {
			const state = useStore.getState();
			const convId = state.convs[agentId]?.current ?? state.msgState[agentId]?.conv ?? state.agents.find((a) => a.id === agentId)?.conversation_id ?? null;
			const activeContinue = curContinue && curContinue.targetAgentId === agentId && (!convId || curContinue.targetConversationId === convId) ? curContinue : null;
			const body = agentSendBody(curText, curFiles.map((f) => f.fileId), convId, curQuote?.messageId, clientId, activeContinue ? { continueDelegationId: activeContinue.delegationId, expectedVersion: activeContinue.stateVersion } : null);
			onSend();
			onBeforeSend();
			focusTa();
			state.addOptimisticAgentMessage(agentId, convId, optimisticMessage(clientId, curText, curFiles, curQuote, { agentId, convId }));
			return {
				post: async () => {
					try {
						const res = await api<Message & { delegation?: DelegationItem }>(`/api/agents/${agentId}/messages`, { method: "POST", json: body });
						const stNow = useStore.getState();
						stNow.reconcileAgentMessage(agentId, clientId, res);
						const inHistory = !!stNow.msgState[agentId]?.window?.hasNewer;
						if (inHistory) onSentInHistory();
						if (!activeContinue && !inHistory && res?.id && (!res.conversation_id || !convId || res.conversation_id === convId)) onOrdinarySent(res);
						else if (res?.delegation) stNow.handle({ type: "agent_receipt.updated", delegation: res.delegation });
					} catch (e) {
						if (activeContinue && e instanceof ApiError && e.status === 409) {
							onContinueConflict();
							throw new ApiError(409, formatDelegationActionError(e, "委派状态已更新，未能续跑，已为你刷新").message, e.data);
						}
						throw e;
					}
				},
				rollbackOptimistic: () => useStore.getState().removeOptimisticAgentMessage(agentId, clientId),
			};
		},
	});
	// 按键统一走 composer.ts 的判定（发送快捷键偏好 + 输入法防误发）；这里只补页面自己的 Esc。
	const keys = useComposerKeys(send, (e) => {
		if (e.key === "Escape" && quote) {
			// 只取消引用，不清空已输入文字（菜单 / 弹窗的 Esc 由它们自己处理顶层）
			e.preventDefault();
			clearReplyDraft(replyKey);
			return true;
		}
		if (e.key === "Escape" && continueTarget) {
			e.preventDefault();
			onCancelContinue();
			return true;
		}
		return false;
	}, replyKey);
	if (ref && typeof ref === "object") (ref as React.RefObject<{ addFiles: typeof addFiles; focus: typeof focusTa } | null>).current = { addFiles, focus: focusTa };
	return (
		<div className="pa-composer-wrap" ref={wrapRef}>
			<div className={cx("pa-composer @container", drag && "drag")}>
				{drag && <div className="pointer-events-none pb-2 text-center text-sm text-accent">松开即可把文件发给 {name}</div>}
				{quote && <ReplyBar reply={quote} quoteLabel={replyLabel} mentionLabel={null} onCancel={() => { clearReplyDraft(replyKey); focusTa(); }} onJump={onJump} jump={jumpState ? { s: jumpState.s, retry: onRetryJump } : null} />}
				{continueTarget && <ContinueDelegationBar item={continueTarget} agents={agents} onCancel={() => { onCancelContinue(); focusTa(); }} />}
				{historySend && <HistorySendNotice state={historySend} onViewLatest={onViewLatest} onDismiss={onDismissHistorySend} />}
				{sendErr && (
					<div className="flex items-start justify-between gap-2 pb-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="send-error">
						<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{sendErr}</span>
						<button type="button" className="shrink-0 leading-none text-current opacity-70 hover:opacity-100" aria-label="关闭发送错误提示" onClick={() => setSendErr("")}>×</button>
					</div>
				)}
				<AttachTray files={files} pending={pending} uploading={uploading} error={upErr} onRemove={(id) => setFiles((x) => x.filter((y) => y.fileId !== id))} onRemovePending={removePending} />
				<textarea
					ref={ta}
					rows={1}
					value={text}
					onChange={(e) => setText(e.target.value)}
					onPaste={(e) => {
						const pasteKey = draftKeyRef.current;
						void pasteFiles(e, (fs) => { if (draftKeyRef.current === pasteKey) void addFiles(fs); }, { onError: (msg) => { if (draftKeyRef.current === pasteKey) setUpErr(msg); }, shouldAccept: () => draftKeyRef.current === pasteKey });
					}}
					{...keys.handlers}
					placeholder={running ? t("可以随时补充或改要求，说「停」就停下") : t("给 {name} 发消息…", { name })}
				/>
				<div className="pa-composer-bar">
					<div className="pa-composer-tools">
					<AttachButton label={t("上传")} onFiles={(f) => void addFiles(f)} />
					<HostTierButton agentId={agentId} labelClass={COMPOSER_LABEL} />
					<span className="flex-1" />
					<ContextRing agentId={agentId} running={!!running} />
					<ModelPicker agentId={agentId} menuHeader={(close) => <button type="button" className="pa-chip" data-testid="composer-model-settings" onClick={() => { close(); openAgentDetails(agentId, "models"); }}>完整设置</button>} />
					</div>
					{/* 麦克风固定贴在发送键左侧（同一行、不换行）；提示 / 「去设置」由组件渲染到独立 status 行，不挤右组 */}
					<VoiceInput
						agentId={agentId}
						conversationId={convId ?? undefined}
						textareaRef={ta}
						value={text}
						replyTo={quote?.messageId ?? null}
						onChange={(next, cursor) => {
							setText(next);
							requestAnimationFrame(() => {
								const el = ta.current;
								if (el) {
									el.focus();
									el.setSelectionRange(cursor, cursor);
								}
							});
						}}
					/>
					{running && !text.trim() && !files.length ? (
						<button type="button" className="pa-stop" onClick={() => void api(`/api/agents/${agentId}/abort?conversation=${useStore.getState().convs[agentId]?.current ?? ""}`, { method: "POST" }).catch(() => {})} aria-label={t("停止")} title={t("停止")} data-testid="chat-stop">
							<Square size={12} fill="currentColor" />
						</button>
					) : (
						<button type="button" className="pa-send" disabled={cannotSend} onClick={send} aria-label={t("发送")} title={keys.hint} aria-keyshortcuts={keys.keyshortcuts}>
							<ArrowUp className="pa-ic" />
						</button>
					)}
				</div>
			</div>
		</div>
	);
}

/** 左栏开关：抽屉态（窄屏或工作区挤出临时折叠）打开抽屉；宽屏手动收起时点击展开 */
export function SideToggle() {
	const width = useWindowWidth();
	const layout = useStore((s) => s.layout);
	const previewOpen = useWorkspace((s) => !!s.active && !s.collapsed);
	const { sideDocked, sideDrawer } = resolveLayout(width, layout, previewOpen);
	if (sideDocked) return null;
	return (
		<button
			className="pa-icon-btn ghost"
			data-testid="side-toggle"
			onClick={() => (sideDrawer ? useStore.getState().set({ drawer: true }) : useStore.getState().setLayout({ sideCollapsed: false }))}
			aria-label={sideDrawer ? "打开助理列表" : "展开助理列表"}
			title={sideDrawer ? "打开助理列表" : "展开助理列表"}
		>
			<Menu className="pa-ic" />
		</button>
	);
}
