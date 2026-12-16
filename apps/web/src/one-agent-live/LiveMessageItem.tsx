/**
 * 唯一终身主会话单条时间线消息：
 * - 系统翻篇线
 * - 用户消息 + 按需轻纠错出口（优先后端 availableFixes，兼容安全推算）+ 外部副作用如实提示
 * - 助理消息（Markdown 渲染）+ 单次绑定确认卡 + 关联事项快捷跳转 + 成品查看/续改出口
 */
import { ChevronRight, EyeOff, FileText, Paperclip, PenLine } from "lucide-react";
import Markdown from "../components/Markdown";
import { fmtTime } from "../components/ui";
import { computeAvailableFixes, type CorrectFix, type LiveWorkItem, type TimelineMessage } from "./api";
import { LiveStatusTag } from "./LiveStatusTag";

const FIX_LABELS: Record<CorrectFix, string> = {
	separate_task: "这是另一件事",
	merge_prev: "补进上一件事",
	draft_only: "只要稿子",
};

const FIX_DONE_LABELS: Record<string, string> = {
	separate_task: "已拆成独立的一件事",
	merge_prev: "已补进上一件事",
	draft_only: "已改为只出文字稿",
};

interface LiveMessageItemProps {
	msg: TimelineMessage;
	allMessages: readonly TimelineMessage[];
	tasksById: Record<string, LiveWorkItem>;
	busyIds: Record<string, boolean>;
	externalEffects?: string[];
	onCorrect: (commandId: string, fix: CorrectFix) => void;
	onDecide: (workId: string, decisionId: string, optionId: string, expectedRevision: number) => void;
	onOpenScene: (workId: string) => void;
	onOpenDeliverable: (deliverableId: string) => void;
	onReviseDeliverable: (deliverableId: string) => void;
}

export function LiveMessageItem({
	msg,
	allMessages,
	tasksById,
	busyIds,
	externalEffects,
	onCorrect,
	onDecide,
	onOpenScene,
	onOpenDeliverable,
	onReviseDeliverable,
}: LiveMessageItemProps) {
	const text = msg.text ?? msg.content ?? "";
	const ts = msg.createdAt ?? msg.created_at ?? 0;
	const metaKind = typeof msg.meta?.kind === "string" ? msg.meta.kind : "";
	const isEphemeral = !!msg.meta?.ephemeral;

	if (msg.role === "system" || metaKind === "turn_page") {
		return (
			<div className="oa-turn-divider" role="separator" data-testid="oa-live-turn-divider">
				<span>{text || "翻篇 · 后台事项继续"}</span>
			</div>
		);
	}

	if (msg.role === "user") {
		const cmd = msg.command;
		const fixes = computeAvailableFixes(msg, allMessages, tasksById);
		const atts = Array.isArray(msg.meta?.attachments) ? (msg.meta.attachments as string[]) : [];
		const fixBusy = !!(cmd && busyIds[`correct:${cmd.id}`]);
		const liveTask = cmd?.workId ? tasksById[cmd.workId] : undefined;

		return (
			<div className="oa-msg is-user" data-testid={`oa-live-msg-${msg.id}`}>
				<div className="oa-user-col">
					{(isEphemeral || atts.length > 0) && (
						<div className="oa-user-tags">
							{isEphemeral && (
								<span className="oa-target-tag is-ephem">
									<EyeOff size={11} aria-hidden="true" /> 只聊这一次
								</span>
							)}
							{atts.length > 0 && (
								<span className="oa-target-tag">
									<Paperclip size={11} aria-hidden="true" /> {atts.length} 份附件
								</span>
							)}
						</div>
					)}
					<div className="oa-user-bubble">{text || "已发送附件材料"}</div>

					{cmd && (fixes.length > 0 || cmd.fix || (externalEffects && externalEffects.length > 0)) && (
						<div className="oa-fix-bar" data-testid={`oa-live-fixbar-${cmd.id}`}>
							{cmd.fix ? (
								<span className="oa-fix-done">{FIX_DONE_LABELS[cmd.fix] ?? "已调整归类"}</span>
							) : (
								<>
									{fixes.length > 0 && <span className="oa-fix-label">归类不对？</span>}
									{fixes.map((fix) => (
										<button
											key={fix}
											type="button"
											className="oa-fix-btn"
											disabled={fixBusy}
											onClick={() => onCorrect(cmd.id, fix)}
											data-testid={`oa-live-fix-${fix}-${cmd.id}`}
										>
											{FIX_LABELS[fix]}
										</button>
									))}
								</>
							)}
						</div>
					)}

					{externalEffects && externalEffects.length > 0 && (
						<p className="oa-ask-note" role="status" data-testid={`oa-live-effects-${cmd?.id ?? msg.id}`}>
							{externalEffects.join("；")}
						</p>
					)}

					{liveTask && (
						<button
							type="button"
							className="oa-deliv-chip"
							onClick={() => onOpenScene(liveTask.id)}
							data-testid={`oa-live-msg-work-${liveTask.id}`}
						>
							<span className="oa-trunc">{liveTask.title}</span>
							<LiveStatusTag status={liveTask.status} />
							<ChevronRight size={13} aria-hidden="true" />
						</button>
					)}

					{ts > 0 && <span className="oa-msg-time">{fmtTime(ts)}</span>}
				</div>
			</div>
		);
	}

	// 助理消息
	const liveWork = msg.workItem ? tasksById[msg.workItem.id] : undefined;
	const pendingDecision =
		msg.pendingDecision &&
		liveWork?.status === "blocked" &&
		liveWork.pendingDecision?.decisionId === msg.pendingDecision.decisionId
			? msg.pendingDecision
			: null;
	const decideBusy = !!(pendingDecision && busyIds[`decide:${pendingDecision.decisionId}`]);
	const deliverableRef = msg.deliverable ?? (typeof msg.meta?.deliverableId === "string" ? { id: msg.meta.deliverableId, title: msg.workItem?.title ?? "查看成品" } : null);
	const isDeliveryMsg = metaKind === "delivery" && !!deliverableRef;
	const showWorkRow = !!liveWork && !isDeliveryMsg && metaKind !== "decision" && liveWork.status !== "done" && liveWork.status !== "cancelled";

	return (
		<div className="oa-msg" data-testid={`oa-live-msg-${msg.id}`}>
			<div className="oa-pi-col">
				{isEphemeral && (
					<div className="oa-pi-badges">
						<span className="oa-ephem-pill">只聊这一次</span>
					</div>
				)}

				<div className="oa-live-md">
					<Markdown text={text} />
				</div>

				{pendingDecision && (
					<div className="oa-inline-ask" data-testid={`oa-live-decision-${pendingDecision.decisionId}`}>
						<div className="oa-ask-btns">
							{pendingDecision.options.map((opt, idx) => (
								<button
									key={opt.id}
									type="button"
									className={idx === 0 ? "oa-btn-primary oa-btn-sm" : "oa-btn-secondary oa-btn-sm"}
									disabled={decideBusy}
									onClick={() => onDecide(pendingDecision.workId, pendingDecision.decisionId, opt.id, pendingDecision.expectedRevision)}
									data-testid={`oa-live-decide-${opt.id}-${pendingDecision.decisionId}`}
								>
									<span>{opt.label}</span>
								</button>
							))}
						</div>
						<p className="oa-ask-note">这次确认仅对当前事项的这一版有效，绝不跨事沿用。</p>
					</div>
				)}

				{metaKind === "decision" && !pendingDecision && (
					<span className="oa-ask-done">这项确认已处理或已更新，当前不再需要重复操作。</span>
				)}

				{showWorkRow && liveWork && (
					<div className="oa-inline-tasks">
						<button type="button" className="oa-task-row" onClick={() => onOpenScene(liveWork.id)} data-testid={`oa-live-row-${liveWork.id}`}>
							<span
								className={`oa-row-dot ${
									liveWork.status === "blocked" ? "is-warn" : liveWork.status === "paused" ? "is-danger" : liveWork.status === "done" ? "is-ok" : "is-run"
								}`}
								aria-hidden="true"
							/>
							<span className="oa-task-row-body">
								<span className="oa-task-row-title">{liveWork.title}</span>
								{liveWork.progress && (
									<>
										<span className="oa-row-sep">·</span>
										<span className="oa-task-row-change">{liveWork.progress}</span>
									</>
								)}
							</span>
							<LiveStatusTag status={liveWork.status} />
							<ChevronRight size={14} className="oa-chevron" aria-hidden="true" />
						</button>
					</div>
				)}

				{isDeliveryMsg && deliverableRef && (
					<div className="oa-deliv-actions" data-testid={`oa-live-delivery-${deliverableRef.id}`}>
						<button
							type="button"
							className="oa-deliv-chip"
							onClick={() => onOpenDeliverable(deliverableRef.id)}
							data-testid={`oa-live-view-deliv-${deliverableRef.id}`}
						>
							<FileText size={13} aria-hidden="true" />
							<span className="oa-trunc">查看成品：{deliverableRef.title}</span>
							<ChevronRight size={13} aria-hidden="true" />
						</button>
						<button
							type="button"
							className="oa-btn-secondary oa-btn-xs"
							onClick={() => onReviseDeliverable(deliverableRef.id)}
							data-testid={`oa-live-revise-deliv-${deliverableRef.id}`}
						>
							<PenLine size={12} aria-hidden="true" />
							<span>接着改这版</span>
						</button>
					</div>
				)}

				{ts > 0 && <span className="oa-msg-time">{fmtTime(ts)}</span>}
			</div>
		</div>
	);
}
