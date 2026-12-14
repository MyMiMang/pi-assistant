import { AlertCircle, CheckCircle2, PauseCircle, Sparkles } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { assistantErrorKind } from "../message-body";
import { useStore } from "../store";
import type { Message } from "../types";
import { Button, cx } from "./ui";

const UNSUPPORTED_SUMMARY_RE = /不支持(?:仅生成摘要|纯摘要|单次总结|原生渠道)|supportsSummary|无工具的单次总结|当前编程工具尚不支持/i;
const QUOTA_EXTRA_RE = /RESOURCE_EXHAUSTED|额度(?:用完|已用尽|耗尽|不足)|配额(?:用完|已用尽|耗尽|不足)/i;

/** 整理失败且原因为额度耗尽或当前工具不支持纯摘要时，提示切换模型。 */
export function shouldSuggestModelSwitch(status: string, reason: string): boolean {
	if (status !== "error" || !reason) return false;
	return assistantErrorKind(reason) === "quota" || QUOTA_EXTRA_RE.test(reason) || UNSUPPORTED_SUMMARY_RE.test(reason);
}

/** Chat and manual dialog render the same durable progress message. */
export function CompactionProgress({ m, showCancel = true, superseded = false, onSwitchModel }: { m: Message; showCancel?: boolean; superseded?: boolean; onSwitchModel?: () => void }) {
	const [cancelling, setCancelling] = useState(false);
	const [resuming, setResuming] = useState(false);
	const [error, setError] = useState("");
	const completed = Number(m.meta.completed) || 0;
	const total = Number(m.meta.total) || 0;
	const resumed = Number(m.meta.resumed) || 0;
	const running = m.status === "streaming";
	const done = m.status === "done";
	const errored = m.status === "error";
	const needsReduction = !!m.meta.needsReduction;
	const trigger = typeof m.meta.trigger === "string" ? m.meta.trigger : undefined;
	const autoTrigger = trigger === "preflight" || trigger === "overflow";
	const errorReason = typeof m.meta.errorReason === "string" ? m.meta.errorReason.trim() : "";
	const summary = typeof m.meta.summary === "string" ? m.meta.summary.trim() : "";
	const tokensBefore = Number(m.meta.tokensBefore) || 0;
	const focus = typeof m.meta.focus === "string" ? m.meta.focus.trim() : "";
	const canTarget = showCancel && !!m.conversation_id && !m.task_id && !m.subagent_id;
	const canPause = canTarget && running;
	const canResume = canTarget && !running && !done && !superseded && m.meta.canResume !== false;
	const suggestSwitch = shouldSuggestModelSwitch(m.status, errorReason);
	const title = done
		? "上下文已整理"
		: running
			? needsReduction
				? "正在收短已存摘要"
				: "正在整理上下文"
			: errored && completed === 0
				? "整理未完成"
				: "整理已暂停";
	const description = needsReduction
		? "生成结果已保存，收短时只处理这份摘要，不重复读取已处理历史。"
		: running
			? autoTrigger
				? "对话较长，正在自动整理前文以继续回复，原始对话保留。"
				: completed
					? "已完成的进度已保存，下次整理会先核对并接着处理。"
					: "正在处理第一段，原始对话保留。"
			: completed
				? "已完成的进度已保存，下次整理会先核对并接着处理。"
				: "尚无完成的段落，可稍后重新整理。原始对话保留。";
	const modelLabel = String(m.meta.model ?? "当前模型");
	const resumedText = resumed ? `本次接续 ${resumed} 段已存进度` : "";
	const doneMeta = [tokensBefore > 0 ? `约 ${Math.round(tokensBefore / 1000)}k → 摘要` : "摘要已保存", modelLabel, resumedText].filter(Boolean).join(" · ");
	const cancel = async () => {
		setCancelling(true);
		setError("");
		try {
			await api(`/api/conversations/${m.conversation_id}/compact/cancel`, { method: "POST" });
		} catch (e) {
			setError(`暂停失败：${e instanceof Error ? e.message : String(e)}`);
		} finally {
			setCancelling(false);
		}
	};
	const resume = async () => {
		if (!m.conversation_id || resuming) return;
		setResuming(true);
		setError("");
		try {
			await api(`/api/conversations/${m.conversation_id}/compact`, {
				method: "POST",
				json: focus ? { instructions: focus } : {},
			});
		} catch (e) {
			setError(`继续整理失败：${e instanceof Error ? e.message : String(e)}`);
		} finally {
			setResuming(false);
		}
	};
	const openModels = () => {
		if (onSwitchModel) onSwitchModel();
		else useStore.getState().set({ settings: "models" });
	};
	const hasActions = canPause || canResume || suggestSwitch;
	return (
		<div
			className={cx("pa-card w-full max-w-[560px] min-w-0 overflow-hidden", done ? "px-3 py-2.5" : "p-3")}
			data-testid="compaction-progress"
			data-status={m.status}
			role="status"
			aria-live="polite"
		>
			<div className={cx("pa-card-top flex-wrap", done ? "!mb-1" : "!mb-2")}>
				{running ? (
					<Sparkles className="pa-ic shrink-0 text-accent" />
				) : done ? (
					<CheckCircle2 className="pa-ic ok shrink-0" />
				) : errored && completed === 0 ? (
					<AlertCircle className="pa-ic shrink-0 text-amber-600 dark:text-amber-400" />
				) : (
					<PauseCircle className="pa-ic shrink-0 text-mut" />
				)}
				<b className="min-w-0 [overflow-wrap:anywhere]">{title}</b>
				<span className="pa-tag">
					{needsReduction ? "已生成 " : ""}
					{completed} / {total} 段
				</span>
			</div>
			{done ? (
				<>
					<p className="text-xs text-mut2 [overflow-wrap:anywhere]">{doneMeta}</p>
					{summary && (
						<details className="mt-2 text-xs" data-testid="compaction-summary">
							<summary className="cursor-pointer text-accent">查看摘要</summary>
							<div className="mt-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap rounded-lg bg-hover p-2.5 text-[11.5px] leading-relaxed text-mut [overflow-wrap:anywhere]">{summary}</div>
						</details>
					)}
				</>
			) : (
				<>
					<p className="text-sm text-mut [overflow-wrap:anywhere]">{description}</p>
					{errorReason && (
						<p className="mt-1.5 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-xs leading-relaxed text-amber-800 [overflow-wrap:anywhere] dark:text-amber-300" data-testid="compaction-error-reason">
							{errorReason}
						</p>
					)}
					<p className="mt-2 text-xs text-mut2 [overflow-wrap:anywhere]">
						{modelLabel}
						{resumedText ? ` · ${resumedText}` : ""}
					</p>
				</>
			)}
			{hasActions && (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					{canPause && (
						<Button variant="ghost" size="sm" disabled={cancelling} onClick={() => void cancel()}>
							暂停整理
						</Button>
					)}
					{canResume && (
						<Button variant="outline" size="sm" disabled={resuming} onClick={() => void resume()} data-testid="compaction-resume">
							{resuming ? "正在继续…" : "继续整理"}
						</Button>
					)}
					{suggestSwitch && (
						<Button variant="ghost" size="sm" onClick={openModels} data-testid="compaction-switch-model">
							切换模型
						</Button>
					)}
				</div>
			)}
			{error && <p className="mt-2 text-sm text-red-500 [overflow-wrap:anywhere]">{error}</p>}
		</div>
	);
}
