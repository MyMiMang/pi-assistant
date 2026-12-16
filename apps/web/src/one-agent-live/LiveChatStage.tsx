/**
 * 唯一终身主会话聊天主舞台：
 * - 自然日聚合 + 顶部游标加载更早记录
 * - 复用 useComposerKeys / isImeComposing 保持与设置页发送快捷键、中文输入法一致
 * - 底栏集成附件上传、「翻篇」、「只聊这一次」与补充/续改目标条
 */
import { ArrowUp, EyeOff, Loader2, Menu, Paperclip, SplitSquareHorizontal, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { fmtSize } from "../components/ui";
import { useComposerKeys } from "../composer";
import { formatDayHeading, uploadOneAgentFile, type CorrectFix, type DeliverableItem, type LiveWorkItem, type TimelineMessage } from "./api";
import { LiveMessageItem } from "./LiveMessageItem";
import { useOneAgentLive } from "./live-store";

const STARTER_PROMPTS = [
	"20 的 15% 是多少？",
	"润色：这个导出现在快多了，大家直接用吧",
	"方案 A：起草一份周五发布会提纲",
	"方案 B：起草一份客户答谢信",
];

interface LiveChatStageProps {
	showMenuBtn: boolean;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	scrollerRef: RefObject<HTMLDivElement | null>;
	onOpenDrawer: () => void;
	onOpenWork: (focusDeliverableId?: string) => void;
	onOpenScene: (workId: string) => void;
	onScrollPosChange: (top: number) => void;
}

export function LiveChatStage({
	showMenuBtn,
	composerRef,
	scrollerRef,
	onOpenDrawer,
	onOpenWork,
	onOpenScene,
	onScrollPosChange,
}: LiveChatStageProps) {
	const config = useOneAgentLive((s) => s.config);
	const messages = useOneAgentLive((s) => s.messages);
	const hasMoreTimeline = useOneAgentLive((s) => s.hasMoreTimeline);
	const loadingOlder = useOneAgentLive((s) => s.loadingOlder);
	const tasks = useOneAgentLive((s) => s.tasks);
	const deliverables = useOneAgentLive((s) => s.deliverables);
	const draft = useOneAgentLive((s) => s.draft);
	const composerAttachments = useOneAgentLive((s) => s.composerAttachments);
	const supplementWorkId = useOneAgentLive((s) => s.supplementWorkId);
	const reviseDeliverableId = useOneAgentLive((s) => s.reviseDeliverableId);
	const sending = useOneAgentLive((s) => s.sending);
	const busyIds = useOneAgentLive((s) => s.busyIds);
	const error = useOneAgentLive((s) => s.error);
	const externalEffectsByCmd = useOneAgentLive((s) => s.externalEffectsByCmd);

	const fileInputRef = useRef<HTMLInputElement>(null);
	const [uploading, setUploading] = useState<{ name: string; pct: number } | null>(null);
	const [uploadErr, setUploadErr] = useState("");
	const [pendingSample, setPendingSample] = useState<string | null>(null);

	const prevMsgCountRef = useRef(messages.length);
	const prevFirstIdRef = useRef<string | null>(messages[0]?.id ?? null);

	const tasksById = useMemo(() => {
		const map: Record<string, LiveWorkItem> = {};
		for (const t of tasks) map[t.id] = t;
		return map;
	}, [tasks]);

	const pendingDecisionCount = useMemo(() => tasks.filter((t) => t.status === "blocked" && !!t.pendingDecision).length, [tasks]);
	const activeCount = useMemo(() => tasks.filter((t) => t.status === "active" || t.status === "pending" || t.status === "blocked").length, [tasks]);

	const supplementTask = supplementWorkId ? tasksById[supplementWorkId] ?? null : null;
	const reviseDeliverable: DeliverableItem | null = reviseDeliverableId ? deliverables.find((d) => d.id === reviseDeliverableId) ?? null : null;

	// 自动滚底（仅新增尾部消息时，顶部翻页加载更早记录绝不抢滚动条）
	useEffect(() => {
		const el = scrollerRef.current;
		if (!el) return;
		const prevCount = prevMsgCountRef.current;
		const prevFirst = prevFirstIdRef.current;
		const curFirst = messages[0]?.id ?? null;
		prevMsgCountRef.current = messages.length;
		prevFirstIdRef.current = curFirst;
		if (messages.length > prevCount && curFirst === prevFirst) {
			el.scrollTop = el.scrollHeight;
		}
	}, [messages, scrollerRef]);

	// 文本域高度随输入自适应
	useEffect(() => {
		const ta = composerRef.current;
		if (!ta) return;
		ta.style.height = "auto";
		ta.style.height = `${Math.min(ta.scrollHeight, 148)}px`;
	}, [draft, composerRef]);

	const handleSend = () => {
		if (uploading || sending) return;
		void useOneAgentLive.getState().sendMessage();
	};

	const keys = useComposerKeys(handleSend, undefined, config?.conversationId ?? "one-agent");

	const handleLoadOlder = async () => {
		const el = scrollerRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		const prevTop = el?.scrollTop ?? 0;
		await useOneAgentLive.getState().loadOlderTimeline();
		requestAnimationFrame(() => {
			if (!el) return;
			el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
		});
	};

	const handleFilePick = async (e: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(e.target.files ?? []);
		e.target.value = "";
		if (!files.length) return;
		const aid = config?.agentId;
		if (!aid) {
			setUploadErr("主会话尚未就绪，暂时无法上传附件。");
			return;
		}
		if (useOneAgentLive.getState().composerAttachments.length + files.length > 20) {
			setUploadErr("单条消息最多附加 20 份文件。");
			return;
		}
		setUploadErr("");
		for (const f of files) {
			setUploading({ name: f.name, pct: 0 });
			try {
				const att = await uploadOneAgentFile(aid, f, (done, total) => {
					setUploading({ name: f.name, pct: total > 0 ? Math.round((done / total) * 100) : 100 });
				});
				useOneAgentLive.getState().addAttachment(att);
			} catch (err) {
				setUploadErr((err as Error).message || `上传 ${f.name} 失败。`);
				break;
			} finally {
				setUploading(null);
			}
		}
	};

	const applySample = (text: string) => {
		if (draft.trim() && draft.trim() !== text) {
			setPendingSample(text);
			return;
		}
		useOneAgentLive.getState().setDraft(text);
		setPendingSample(null);
		composerRef.current?.focus();
	};

	const canSend = !sending && !uploading && (draft.trim().length > 0 || composerAttachments.length > 0);
	const ephemeral = !!config?.ephemeralMode;

	// 按自然日渲染分割线
	const rows = useMemo(() => {
		const out: { dayHeader?: string; msg: TimelineMessage }[] = [];
		let lastDay = "";
		for (const m of messages) {
			const showDay = m.day && m.day !== lastDay;
			if (showDay) lastDay = m.day;
			out.push({ dayHeader: showDay ? formatDayHeading(m.day) : undefined, msg: m });
		}
		return out;
	}, [messages]);

	return (
		<main className="oa-main" aria-label="主会话" data-testid="oa-live-chat">
			<header className="oa-header">
				<div className="oa-header-left">
					{showMenuBtn && (
						<button type="button" className="oa-icon-btn" aria-label="打开导航" onClick={onOpenDrawer} data-testid="oa-live-menu-btn">
							<Menu size={18} aria-hidden="true" />
						</button>
					)}
					<span className="oa-header-topic">Pi</span>
					{ephemeral && (
						<span className="oa-ephem-pill" data-testid="oa-live-ephem-badge">
							只聊这一次
						</span>
					)}
				</div>

				<div className="oa-header-right">
					{(activeCount > 0 || pendingDecisionCount > 0) && (
						<button
							type="button"
							className={`oa-pulse-pill${pendingDecisionCount > 0 ? " is-warn" : ""}`}
							onClick={() => onOpenWork()}
							data-testid="oa-live-pulse-pill"
						>
							<span className={`oa-pulse-dot ${pendingDecisionCount > 0 ? "is-warn" : "is-ok"}`} aria-hidden="true" />
							<span>
								{pendingDecisionCount > 0 ? `${pendingDecisionCount} 件事等你点头` : `${activeCount} 件事进行中`}
							</span>
						</button>
					)}
				</div>
			</header>

			<div
				ref={scrollerRef}
				className="oa-thread-scroll"
				onScroll={(e) => onScrollPosChange(e.currentTarget.scrollTop)}
				data-testid="oa-live-thread"
			>
				<div className="oa-thread-inner">
					{hasMoreTimeline && (
						<div className="oa-live-load-older">
							<button
								type="button"
								className="oa-btn-secondary oa-btn-xs"
								disabled={loadingOlder}
								onClick={() => void handleLoadOlder()}
								data-testid="oa-live-load-older"
							>
								{loadingOlder && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
								<span>{loadingOlder ? "加载中…" : "加载更早记录"}</span>
							</button>
						</div>
					)}

					{messages.length === 0 && (
						<div className="oa-live-empty" data-testid="oa-live-empty">
							<h1 className="oa-live-empty-h">直接说你想做的事</h1>
							<p className="oa-prose-muted">
								简短提问和润色会直接回答；需要整理材料或起草成品的事会自动按事隔离在后台推进，互不串台，成品永久存在「正在做的事 › 最近交付」。
							</p>
							<div className="oa-quick-strip" role="group" aria-label="快捷示例">
								{STARTER_PROMPTS.map((q) => (
									<button key={q} type="button" className="oa-quick-chip" onClick={() => applySample(q)}>
										<span>{q}</span>
									</button>
								))}
							</div>
						</div>
					)}

					{rows.map(({ dayHeader, msg }) => (
						<Fragment key={msg.id}>
							{dayHeader && (
								<div className="oa-date-divider" role="separator">
									<span>{dayHeader}</span>
								</div>
							)}
							<LiveMessageItem
								msg={msg}
								allMessages={messages}
								tasksById={tasksById}
								busyIds={busyIds}
								externalEffects={msg.command ? externalEffectsByCmd[msg.command.id] : undefined}
								onCorrect={(cid, fix: CorrectFix) => void useOneAgentLive.getState().correctCommand(cid, fix)}
								onDecide={(wid, did, oid, rev) => void useOneAgentLive.getState().decideWork(wid, did, oid, rev)}
								onOpenScene={onOpenScene}
								onOpenDeliverable={(did) => onOpenWork(did)}
								onReviseDeliverable={(did) => {
									useOneAgentLive.getState().setReviseDeliverable(did);
									requestAnimationFrame(() => composerRef.current?.focus());
								}}
							/>
						</Fragment>
					))}
				</div>
			</div>

			<div className="oa-composer-dock">
				<div className="oa-composer-inner">
					{(error || uploadErr) && (
						<div className="oa-live-err" role="alert" data-testid="oa-live-error">
							<span>{uploadErr || error}</span>
							<button
								type="button"
								className="oa-inline-clear"
								onClick={() => {
									setUploadErr("");
									useOneAgentLive.getState().clearError();
								}}
							>
								关闭
							</button>
						</div>
					)}

					{ephemeral && (
						<div className="oa-ephemeral-bar" data-testid="oa-live-ephemeral-bar">
							<span className="oa-ephem-bar-copy">
								<EyeOff size={13} aria-hidden="true" />
								<span>正在「只聊这一次」：本段对话不会记入关于我，也不设长期样板</span>
							</span>
							<button
								type="button"
								className="oa-inline-clear"
								onClick={() => void useOneAgentLive.getState().toggleEphemeral()}
								data-testid="oa-live-ephemeral-exit"
							>
								<span>结束临时聊天</span>
							</button>
						</div>
					)}

					{supplementTask && (
						<div className="oa-supplement-bar" data-testid="oa-live-supplement-bar">
							<span className="oa-trunc">正在补充到：{supplementTask.title}</span>
							<button type="button" className="oa-inline-clear" onClick={() => useOneAgentLive.getState().setSupplementWork(null)}>
								<X size={13} aria-hidden="true" />
								<span>取消</span>
							</button>
						</div>
					)}

					{reviseDeliverable && (
						<div className="oa-supplement-bar" data-testid="oa-live-revise-bar">
							<span className="oa-trunc">正在接着改这版：{reviseDeliverable.title}（原成品会保留）</span>
							<button type="button" className="oa-inline-clear" onClick={() => useOneAgentLive.getState().setReviseDeliverable(null)}>
								<X size={13} aria-hidden="true" />
								<span>取消</span>
							</button>
						</div>
					)}

					{pendingSample && (
						<div className="oa-sample-guard" data-testid="oa-live-sample-guard">
							<span>输入框里还有未发出的草稿，要用示例替换吗？</span>
							<div className="oa-sample-guard-btns">
								<button
									type="button"
									className="oa-btn-primary oa-btn-xs"
									onClick={() => {
										useOneAgentLive.getState().setDraft(pendingSample);
										setPendingSample(null);
										composerRef.current?.focus();
									}}
								>
									替换草稿
								</button>
								<button type="button" className="oa-btn-ghost oa-btn-xs" onClick={() => setPendingSample(null)}>
									保留原草稿
								</button>
							</div>
						</div>
					)}

					{(composerAttachments.length > 0 || uploading) && (
						<div className="oa-live-attach-strip" data-testid="oa-live-attachments">
							{composerAttachments.map((att) => (
								<span key={att.fileId} className="oa-live-attach-chip">
									<Paperclip size={12} aria-hidden="true" />
									<span className="oa-trunc">{att.name}</span>
									<span className="oa-msg-time">{fmtSize(att.size)}</span>
									<button
										type="button"
										aria-label={`移除附件 ${att.name}`}
										onClick={() => useOneAgentLive.getState().removeAttachment(att.fileId)}
									>
										<X size={12} aria-hidden="true" />
									</button>
								</span>
							))}
							{uploading && (
								<span className="oa-live-attach-chip">
									<Loader2 size={12} className="animate-spin" aria-hidden="true" />
									<span className="oa-trunc">
										正在上传 {uploading.name} ({uploading.pct}%)
									</span>
								</span>
							)}
						</div>
					)}

					<div className={`oa-composer-box${ephemeral ? " is-ephemeral" : ""}`}>
						<textarea
							ref={composerRef}
							rows={1}
							className="oa-textarea"
							aria-label="输入消息"
							aria-keyshortcuts={keys.keyshortcuts}
							placeholder={
								reviseDeliverable
									? `说说想在「${reviseDeliverable.title}」基础上怎么改…`
									: supplementTask
										? `给「${supplementTask.title}」补一句要求…`
										: "直接说要做什么，或问个问题…"
							}
							value={draft}
							onChange={(e) => useOneAgentLive.getState().setDraft(e.target.value)}
							{...keys.handlers}
							data-testid="oa-live-composer"
						/>
						<div className="oa-composer-foot">
							<div className="oa-composer-tools">
								<input ref={fileInputRef} type="file" multiple className="hidden" onChange={(e) => void handleFilePick(e)} data-testid="oa-live-file-input" />
								<button
									type="button"
									className="oa-tool-pill"
									disabled={!!uploading || !config?.agentId}
									onClick={() => fileInputRef.current?.click()}
									data-testid="oa-live-attach-btn"
								>
									<Paperclip size={13} aria-hidden="true" />
									<span>附件</span>
								</button>
								<button
									type="button"
									className="oa-tool-pill"
									disabled={!!busyIds["turn-page"]}
									onClick={() => void useOneAgentLive.getState().turnPage()}
									data-testid="oa-live-turn-page-btn"
								>
									<SplitSquareHorizontal size={13} aria-hidden="true" />
									<span>翻篇</span>
								</button>
								<button
									type="button"
									className={`oa-tool-pill${ephemeral ? " is-active" : ""}`}
									aria-pressed={ephemeral}
									disabled={!!busyIds.ephemeral}
									onClick={() => void useOneAgentLive.getState().toggleEphemeral()}
									data-testid="oa-live-ephemeral-btn"
								>
									<EyeOff size={13} aria-hidden="true" />
									<span>只聊这一次</span>
								</button>
								<span className="oa-composer-hint">{keys.hint}</span>
							</div>

							<button
								type="button"
								className="oa-send-btn"
								aria-label="发送消息"
								title={keys.hint}
								disabled={!canSend}
								onClick={handleSend}
								data-testid="oa-live-send-btn"
							>
								{sending ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <ArrowUp size={16} aria-hidden="true" />}
							</button>
						</div>
					</div>
				</div>
			</div>
		</main>
	);
}
