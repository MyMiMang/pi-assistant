/**
 * v4 主对话自然内嵌交互块（零套娃大框、零工程黑话）：
 * - 行内「换个改法」：严格区分「只改这一次」（默认，不记进「关于我」）与「以后都这样」（写入「关于我」）
 * - 干净的两枚单次确认按钮：明确写明单次绑定、绝不沿用给下一件事
 * - 便宜的纠错出口：原归类/立项回复旁提供「这是另一件事 / 补进上一件事 / 只要稿子」
 * - 极简暂停澄清选择：手头多件事喊「先停一下」时帮用户确认停哪件
 */
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { canPauseStatus } from "./engine-tasks";
import type {
	ApproachScope,
	PauseClarification,
	QuickChoiceItem,
	RoutingCorrection,
	RoutingFixChoice,
	TaskDecision,
	TaskItem,
} from "./types";

export function InlineApproachRow({
	item,
	ephemeralMode,
	onChangeApproach,
	onOpenAbout,
}: {
	item: QuickChoiceItem;
	ephemeralMode: boolean;
	onChangeApproach: (choiceId: string, scope: ApproachScope, customText?: string) => void;
	onOpenAbout: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [scope, setScope] = useState<ApproachScope>("once");
	const [customText, setCustomText] = useState("");
	const effectiveScope: ApproachScope = ephemeralMode ? "once" : scope;

	return (
		<div className="oa-intro-point" data-testid={`oa-approach-${item.id}`}>
			<div className="oa-intro-line">
				<span className="oa-bullet-dot" aria-hidden="true" />
				<div className="oa-intro-copy">
					<strong>{item.lead}</strong>：
					{item.changed
						? `已按你的意思改成「${item.changed.chosenLabel}」（${item.changed.scope === "always" ? "已记入关于我" : "只改这一次"}）。`
						: item.summary}
					{item.changed ? (
						item.changed.scope === "always" ? (
							<button type="button" className="oa-inline-action" onClick={onOpenAbout} data-testid="oa-goto-about-habit">
								<span>去关于我看看</span>
								<ChevronRight size={13} aria-hidden="true" />
							</button>
						) : null
					) : (
						<button
							type="button"
							className="oa-inline-action"
							aria-expanded={open}
							onClick={() => {
								setOpen((v) => !v);
								setScope("once");
								setCustomText("");
							}}
							data-testid={`oa-change-approach-${item.id}`}
						>
							<span>{open ? "先不换了" : "换个改法"}</span>
						</button>
					)}
				</div>
			</div>

			{open && !item.changed && (
				<div className="oa-change-popover" data-testid={`oa-change-panel-${item.id}`}>
					<div className="oa-change-scope-row">
						{ephemeralMode ? (
							<span className="oa-prose-muted" data-testid="oa-change-ephemeral-note">
								已开启「只聊这一次」，本次改动不会记进「关于我」。
							</span>
						) : (
							<div className="oa-seg" role="radiogroup" aria-label="这次改法的影响范围">
								<button
									type="button"
									role="radio"
									aria-checked={scope === "once"}
									className={`oa-seg-btn${scope === "once" ? " is-active" : ""}`}
									onClick={() => setScope("once")}
									data-testid={`oa-change-scope-once-${item.id}`}
								>
									<span>只改这一次</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={scope === "always"}
									className={`oa-seg-btn${scope === "always" ? " is-active" : ""}`}
									onClick={() => setScope("always")}
									data-testid={`oa-change-scope-always-${item.id}`}
								>
									<span>以后都这样</span>
								</button>
							</div>
						)}
						{!ephemeralMode && (
							<span className="oa-scope-hint">{scope === "always" ? "会记进「关于我」，随时可改或停用" : "只改眼下这一件，不污染你的长期习惯"}</span>
						)}
					</div>

					<div className="oa-change-row">
						<button
							type="button"
							className="oa-btn-primary oa-btn-sm"
							onClick={() => {
								onChangeApproach(item.id, effectiveScope);
								setOpen(false);
							}}
							data-testid={`oa-change-alt-${item.id}`}
						>
							<span>{item.altLabel}</span>
						</button>
					</div>
					<div className="oa-change-custom">
						<input
							type="text"
							className="oa-input-sm"
							placeholder="或者写一句你想怎么改…"
							aria-label="自定义改法"
							value={customText}
							onChange={(e) => setCustomText(e.target.value)}
							data-testid={`oa-change-input-${item.id}`}
						/>
						<button
							type="button"
							className="oa-btn-secondary oa-btn-sm"
							disabled={!customText.trim()}
							onClick={() => {
								if (!customText.trim()) return;
								onChangeApproach(item.id, effectiveScope, customText.trim());
								setOpen(false);
								setCustomText("");
							}}
							data-testid={`oa-change-submit-${item.id}`}
						>
							<span>就这样改</span>
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

export function InlineDecisionBar({
	task,
	decision,
	onResolve,
}: {
	task: TaskItem;
	decision: TaskDecision;
	onResolve: (taskId: string, decisionId: string, optionId: string) => void;
}) {
	return (
		<div className="oa-inline-ask" data-testid={`oa-decision-${decision.id}`}>
			{decision.resolvedOptionId ? (
				<div className="oa-ask-done">
					已于 {decision.resolvedAt} 单次确认：「{decision.resolvedLabel}」（仅本次有效）
				</div>
			) : task.status === "paused" ? (
				<div className="oa-ask-done">这件事已暂停，等你让我继续时再定看不看记录</div>
			) : task.status === "waiting_decision" ? (
				<>
					<div className="oa-ask-btns">
						{decision.options.map((opt) => (
							<button
								key={opt.id}
								type="button"
								className={opt.tone === "primary" ? "oa-btn-primary" : "oa-btn-secondary"}
								onClick={() => onResolve(task.id, decision.id, opt.id)}
								data-testid={`oa-dec-opt-${opt.id}`}
							>
								<span>{opt.label}</span>
							</button>
						))}
					</div>
					<p className="oa-ask-note">
						{decision.singleUseNote} {decision.note}
					</p>
				</>
			) : null}
		</div>
	);
}

export function RoutingCorrectionBar({
	correction,
	tasks,
	onFix,
}: {
	correction: RoutingCorrection;
	tasks: Record<string, TaskItem>;
	onFix: (correctionId: string, fix: RoutingFixChoice) => void;
}) {
	if (correction.resolvedLabel) {
		return (
			<div className="oa-fix-done" data-testid={`oa-fix-done-${correction.id}`}>
				已调整：{correction.resolvedLabel}
			</div>
		);
	}

	const canMergePrev = correction.kind === "created_new" && !!correction.previousTaskId && !!tasks[correction.previousTaskId];
	return (
		<div className="oa-fix-bar" data-testid={`oa-fix-bar-${correction.id}`}>
			<span className="oa-fix-label">归类不对？</span>
			{correction.kind === "merged_into" && (
				<button
					type="button"
					className="oa-fix-btn"
					onClick={() => onFix(correction.id, "separate_task")}
					data-testid={`oa-fix-separate-${correction.id}`}
				>
					<span>这是另一件事</span>
				</button>
			)}
			{canMergePrev && (
				<button
					type="button"
					className="oa-fix-btn"
					onClick={() => onFix(correction.id, "merge_prev")}
					data-testid={`oa-fix-merge-${correction.id}`}
				>
					<span>补进上一件事</span>
				</button>
			)}
			<button
				type="button"
				className="oa-fix-btn"
				onClick={() => onFix(correction.id, "draft_only")}
				data-testid={`oa-fix-draft-${correction.id}`}
			>
				<span>只要稿子</span>
			</button>
		</div>
	);
}

export function PauseClarifyInline({
	clarify,
	tasks,
	onPick,
}: {
	clarify: PauseClarification;
	tasks: Record<string, TaskItem>;
	onPick: (clarifyId: string, choice: "all" | "none" | string) => void;
}) {
	const pausableIds = clarify.taskIds.filter((tid) => {
		const t = tasks[tid];
		return !!t && canPauseStatus(t.status);
	});
	return (
		<div className="oa-inline-ask" data-testid={`oa-clarify-${clarify.id}`}>
			{clarify.resolvedLabel ? (
				<div className="oa-ask-done">已按你的选择处理：{clarify.resolvedLabel}</div>
			) : pausableIds.length === 0 ? (
				<div className="oa-ask-done">刚才那几件事都已经结束或停着了</div>
			) : (
				<div className="oa-ask-btns">
					{pausableIds.map((tid) => {
						const t = tasks[tid];
						return (
							<button
								key={tid}
								type="button"
								className="oa-btn-secondary"
								onClick={() => onPick(clarify.id, tid)}
								data-testid={`oa-clarify-pick-${tid}`}
							>
								<span>只停「{t.shortTitle}」</span>
							</button>
						);
					})}
					{pausableIds.length > 1 && (
						<button type="button" className="oa-btn-secondary" onClick={() => onPick(clarify.id, "all")} data-testid="oa-clarify-all">
							<span>都先停下</span>
						</button>
					)}
					<button type="button" className="oa-btn-ghost" onClick={() => onPick(clarify.id, "none")} data-testid="oa-clarify-none">
						<span>先都不停</span>
					</button>
				</div>
			)}
		</div>
	);
}
