/** 群聊输入框：@ 成员选择（桌面弹出层 / 手机底部面板）、附件上传、引用条、语音输入与 FIFO 串行发送 */
import { ArrowUp, AtSign, Square, Users } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, uploadRoom } from "../api";
import { COMPOSER_LABEL, isImeComposing, useComposerKeys, useQueuedComposerSend } from "../composer";
import { setComposerDraft, useComposerDrafts } from "../composerDrafts";
import { liveMentions, optimisticMessage, resolveRoomReplyTarget, roomSendBody } from "../replies";
import { clearReplyDraft, useReplyDrafts } from "../replyDrafts";
import { useStore } from "../store";
import type { Message, Room, RoomMember } from "../types";
import { AttachButton, AttachTray, pasteFiles, useAttachUploader } from "./Attachments";
import { HistorySendNotice, ReplyBar } from "./MessageReply";
import { Avatar, Help, cx, useEscLayer } from "./ui";
import { VoiceInput } from "./VoiceInput";

const ALL = { agentId: "__all", name: "所有人" } as const;

export function RoomComposer({
	onSend,
	onSentInHistory,
	historySend,
	onViewLatest,
	onDismissHistorySend,
	room,
	running,
	drag,
	ref,
	replyKey,
	onJump,
	jumpState,
	onRetryJump,
	wrapRef,
}: {
	onSend: () => void;
	onSentInHistory: () => void;
	historySend: null | "sent" | "loading" | "error";
	onViewLatest: () => void;
	onDismissHistorySend: () => void;
	room: Room;
	running: boolean;
	drag: boolean;
	ref: React.Ref<{ addFiles: (f: FileList | File[]) => void; focus: () => void }>;
	replyKey: string;
	onJump: (id: string) => void;
	jumpState: { s: "loading" | "notfound" | "error" } | null;
	onRetryJump: () => void;
	wrapRef?: React.RefObject<HTMLDivElement | null>;
}) {
	// 草稿按群分桶（与 1:1 输入框同一份草稿 store）：切群不丢字、不串群
	const text = useComposerDrafts((s) => s.drafts[replyKey] ?? "");
	const setText = (v: string) => setComposerDraft(replyKey, v);
	const quote = useReplyDrafts((s) => s.drafts[replyKey] ?? null);
	const { files, setFiles, pending, uploading, error: upErr, setError: setUpErr, addFiles, removePending, clear } = useAttachUploader((f, progress, signal) => uploadRoom(room.id, f, progress, signal), replyKey);
	const ta = useRef<HTMLTextAreaElement>(null);
	const isTouch = matchMedia("(pointer: coarse)").matches;
	const focusTa = useCallback(() => {
		if (!isTouch) requestAnimationFrame(() => ta.current?.focus());
	}, [isTouch]);
	if (ref && typeof ref === "object") (ref as React.RefObject<{ addFiles: typeof addFiles; focus: typeof focusTa } | null>).current = { addFiles, focus: focusTa };
	const [picked, setPicked] = useState<string[]>([]);
	const [q, setQ] = useState<{ at: number; query: string } | null>(null);
	const [hi, setHi] = useState(0);
	const [sheet, setSheet] = useState(false);
	const [err, setErr] = useState("");
	const replyKeyRef = useRef(replyKey);
	replyKeyRef.current = replyKey;
	useEffect(() => {
		setPicked([]);
		setQ(null);
		setHi(0);
		setSheet(false);
		setErr("");
	}, [room.id, replyKey]);
	useEscLayer(!!(sheet && q), () => {
		setSheet(false);
		setQ(null);
	});
	const isNarrow = () => typeof window !== "undefined" && window.innerWidth < 640;
	const members = room.members.filter((m) => !m.left && !m.deleted);
	// 引用 + @ 的目标标签（展示用；最终由后端裁定）
	const liveMentionIds = liveMentions(picked, text, (id) => members.find((m) => m.agentId === id)?.name);
	const target = resolveRoomReplyTarget({
		ref: quote,
		mentions: liveMentionIds.map((id) => ({ agentId: id, name: members.find((m) => m.agentId === id)?.name ?? "" })),
		members: room.members.map((m) => ({ agentId: m.agentId, name: m.name, left: m.left, deleted: m.deleted })),
		managerId: room.managerId,
	});
	useLayoutEffect(() => {
		const el = ta.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
	}, [text]);
	const options = useMemo(() => {
		const list: { agentId: string; name: string; m?: RoomMember }[] = [ALL, ...members.map((m) => ({ agentId: m.agentId, name: m.name, m }))];
		const s = (q?.query ?? "").toLowerCase();
		return list.filter((o) => !s || o.name.toLowerCase().includes(s));
	}, [members, q]);
	useEffect(() => {
		setHi((cur) => (cur >= options.length ? 0 : cur));
	}, [options.length]);
	const detect = (value: string, caret: number) => {
		const before = value.slice(0, caret);
		const m = before.match(/(^|[^A-Za-z0-9_])[@＠]([^\s@＠]{0,20})$/);
		if (m) {
			setQ({ at: caret - m[2].length - 1, query: m[2] });
			setHi(0);
			if (isNarrow() || isTouch) setSheet(true);
		} else {
			setQ(null);
			setSheet(false);
		}
	};
	const choose = (o: { agentId: string; name: string }) => {
		const el = ta.current;
		const at = q?.at ?? (el?.selectionStart ?? text.length);
		const end = q ? at + 1 + q.query.length : at;
		const ins = `@${o.name} `;
		const next = text.slice(0, at) + ins + text.slice(end);
		setText(next);
		if (o.agentId !== ALL.agentId) setPicked((p) => (p.includes(o.agentId) ? p : [...p, o.agentId]));
		setQ(null);
		setSheet(false);
		requestAnimationFrame(() => {
			el?.focus();
			const pos = at + ins.length;
			el?.setSelectionRange(pos, pos);
		});
	};
	// 切对话或发后立即清空，严格 FIFO 串行提交以免在途阻塞插话
	const send = useQueuedComposerSend<string[]>({
		draftKey: replyKey,
		replyKey,
		files,
		uploading,
		setFiles,
		clearFiles: clear,
		extra: picked,
		onRestoreExtra: setPicked,
		onClearExtra: () => setPicked([]),
		onError: setErr,
		onSubmit: ({ text: curText, files: curFiles, quote: curQuote, extra: curPicked, clientId }) => {
			// 只保留文字里还在的 @（删掉的不算）
			const mentions = liveMentions(curPicked, curText, (id) => members.find((m) => m.agentId === id)?.name);
			const payload = roomSendBody(curText, mentions, curFiles.map((f) => f.fileId), curQuote?.messageId, clientId);
			onSend();
			focusTa();
			useStore.getState().addOptimisticRoomMessage(room.id, optimisticMessage(clientId, curText, curFiles, curQuote, { agentId: room.managerId ?? "", roomId: room.id }));
			return {
				post: async () => {
					const res = await api<Message>(`/api/rooms/${room.id}/messages`, { method: "POST", json: payload });
					const stNow = useStore.getState();
					stNow.reconcileRoomMessage(room.id, clientId, res);
					if (stNow.roomWindow[room.id]?.hasNewer) onSentInHistory();
				},
				rollbackOptimistic: () => useStore.getState().removeOptimisticRoomMessage(room.id, clientId),
			};
		},
	});
	const keys = useComposerKeys(
		send,
		(e) => {
			// @ 候选列表：上下选、Enter / Tab 确认只选人，不发送（必须排在发送判定之前）
			if (q && !sheet && options.length) {
				if (e.key === "ArrowDown") return (e.preventDefault(), setHi((hi + 1) % options.length), true);
				if (e.key === "ArrowUp") return (e.preventDefault(), setHi((hi - 1 + options.length) % options.length), true);
				if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !isImeComposing(e)) {
					e.preventDefault();
					const chosen = options[hi];
					if (chosen) choose(chosen);
					return true;
				}
			}
			if (e.key === "Escape" && q) return (setQ(null), setSheet(false), true);
			if (e.key === "Escape" && quote) return (e.preventDefault(), clearReplyDraft(replyKey), true);
			return false;
		},
		room.id,
	);
	const list = (
		<div role="listbox" className="pa-mention-list" data-testid="mention-list">
			{options.length === 0 && <div className="px-3 py-2 text-xs text-mut2">没有匹配的成员</div>}
			{options.map((o, i) => (
				<button
					key={o.agentId}
					role="option"
					aria-selected={i === hi}
					className={cx("pa-mention-opt", i === hi && "hi")}
					onMouseEnter={() => setHi(i)}
					onPointerDown={(e) => e.preventDefault()}
					onClick={() => choose(o)}
					data-testid="mention-opt"
				>
					{o.agentId === ALL.agentId ? (
						<span className="pa-mention-all">
							<Users size={14} />
						</span>
					) : (
						<Avatar agentId={o.agentId} text={o.m!.avatar} color={o.m!.color} size={24} />
					)}
					<span className="min-w-0 flex-1 truncate">{o.name}</span>
					{o.agentId === room.managerId && <small className="text-amber-600">管理者</small>}
					{o.agentId === ALL.agentId && <small className="text-mut2">全部成员</small>}
				</button>
			))}
		</div>
	);
	return (
		<div className="pa-composer-wrap" ref={wrapRef}>
			<div className={cx("pa-composer relative @container", drag && "drag")}>
				{q && !sheet && <div className="pa-mention-pop">{list}</div>}
				{drag && <div className="pointer-events-none pb-2 text-center text-sm text-accent">松开即可把文件发到群里</div>}
				{quote && (
					<ReplyBar
						reply={quote}
						quoteLabel={target.quoteLabel}
						mentionLabel={target.mentionLabel}
						unavailable={target.unavailable}
						onCancel={() => {
							clearReplyDraft(replyKey);
							focusTa();
						}}
						onJump={onJump}
						jump={jumpState ? { s: jumpState.s, retry: onRetryJump } : null}
					/>
				)}
				{historySend && <HistorySendNotice state={historySend} onViewLatest={onViewLatest} onDismiss={onDismissHistorySend} />}
				<AttachTray files={files} pending={pending} uploading={uploading} error={upErr} onRemove={(id) => setFiles((x) => x.filter((y) => y.fileId !== id))} onRemovePending={removePending} />
				{err && <div className="pb-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="room-send-error">{err}</div>}
				<textarea
					ref={ta}
					rows={1}
					value={text}
					data-testid="room-input"
					onChange={(e) => (setText(e.target.value), detect(e.target.value, e.target.selectionStart ?? e.target.value.length))}
					onPaste={(e) => {
						const pasteKey = replyKeyRef.current;
						void pasteFiles(e, (fs) => { if (replyKeyRef.current === pasteKey) void addFiles(fs); }, { onError: (msg) => { if (replyKeyRef.current === pasteKey) setUpErr(msg); }, shouldAccept: () => replyKeyRef.current === pasteKey });
					}}
					{...keys.handlers}
					onBlur={() => !sheet && setTimeout(() => setQ(null), 120)}
					placeholder={running ? "可以随时插话，说「停」全群停下" : `发到群里… 输入 @ 指定助理`}
				/>
				<div className="pa-composer-bar">
					<div className="pa-composer-tools">
						<AttachButton onFiles={(f) => void addFiles(f)} />
						<button
							className="pa-icon-btn ghost"
							title="@ 某个助理"
							aria-label="@ 某个助理"
							data-testid="mention-btn"
							onClick={() => {
								const el = ta.current;
								const at = el?.selectionStart ?? text.length;
								setQ({ at, query: "" });
								setHi(0);
								// 按钮打开时没有输入 @：选中后补上
								setText(text.slice(0, at) + "@" + text.slice(at));
								if (isNarrow() || isTouch) setSheet(true);
								requestAnimationFrame(() => (el?.focus(), el?.setSelectionRange(at + 1, at + 1)));
							}}
						>
							<AtSign className="pa-ic" />
						</button>
						<span className="pa-room-hint truncate @max-[660px]:hidden">不 @ 人时由管理者回答</span>
						<Help>不 @ 人：只有管理者回答，需要时它会分配给其他成员。@ 某个助理：只有它回答。@所有人：每个成员依次回答。</Help>
						<span className={cx("shrink-0 text-[11px] text-mut2", COMPOSER_LABEL)}>{keys.hint}</span>
					</div>
					{/* 麦克风固定贴在发送键左侧（同一行、不换行）；提示 / 「去设置」由组件渲染到独立 status 行，不挤右组 */}
					<VoiceInput
						agentId={room.managerId ?? undefined}
						conversationId={room.id}
						textareaRef={ta}
						value={text}
						replyTo={quote?.messageId ?? null}
						onChange={(next, cursor) => (setText(next), requestAnimationFrame(() => ta.current && (ta.current.focus(), ta.current.setSelectionRange(cursor, cursor))))}
					/>
					{running && !text.trim() && !files.length ? (
						<button type="button" className="pa-stop" onClick={() => void api(`/api/rooms/${room.id}/stop`, { method: "POST" }).catch(() => {})} aria-label="停止" title="停止所有助理" data-testid="room-stop">
							<Square size={12} fill="currentColor" />
						</button>
					) : (
						<button type="button" className="pa-send" disabled={(!text.trim() && !files.length) || uploading > 0} onClick={send} aria-label="发送" title={keys.hint} aria-keyshortcuts={keys.keyshortcuts} data-testid="room-send">
							<ArrowUp className="pa-ic" />
						</button>
					)}
				</div>
			</div>
			{sheet && q && (
				<>
					<div className="fixed inset-0 z-40 bg-black/30" onClick={() => (setSheet(false), setQ(null))} />
					<div className="pa-mention-sheet safe-bottom" data-testid="mention-sheet">
						<div className="pa-sheet-grip" />
						<div className="px-4 pb-1 text-sm font-medium">选择要 @ 的助理</div>
						{list}
					</div>
				</>
			)}
		</div>
	);
}
