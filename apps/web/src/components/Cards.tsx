import { CheckCircle2, Clock, Loader2, ShieldAlert, Sparkles, XCircle } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { t } from "../i18n";
import type { Message } from "../types";
import Markdown from "./Markdown";
import { taskStatus } from "./Tasks";
import { useStore } from "../store";
import { cx } from "./ui";

type RequestResult = { ok?: boolean; error?: string; message?: string } | null | undefined;
function formatRequestReject(res: RequestResult): string {
	if (!res) return "操作未生效，请刷新后重试。";
	if (res.error === "already_resolved") return "这条请求已经处理过了，无需重复操作。";
	if (res.error === "not_found") return "这条请求已过期或不存在，请刷新查看最新状态。";
	const detail = (typeof res.message === "string" && res.message) || (typeof res.error === "string" && res.error) || "";
	return detail ? `操作未生效：${detail}` : "操作未生效，请稍后重试。";
}
function formatRequestError(e: unknown): string {
	const msg = e instanceof Error ? e.message : String(e ?? "");
	return msg ? `提交失败：${msg}` : "提交失败，请检查网络后重试。";
}

/** 结果卡片：审批 / 选项提问 / 后台任务（样式来自主题的 .pa-card 系列） */
export function ApprovalCard({ m }: { m: Message }) {
	const meta = m.meta;
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const pending = meta.status === "pending";
	const decide = async (approved: boolean, scope?: "task") => {
		if (!pending || busy) return;
		setBusy(true);
		setErr("");
		try {
			const res = await api<RequestResult>(`/api/requests/${meta.requestId}`, { method: "POST", json: { approved, scope } });
			if (res && res.ok === false) setErr(formatRequestReject(res));
		} catch (e) {
			setErr(formatRequestError(e));
		} finally {
			setBusy(false);
		}
	};
	const input = (meta.input ?? {}) as Record<string, unknown>;
	const cmd = (input.command as string) ?? JSON.stringify(input, null, 2);
	const action = String(meta.summary ?? "").split("：")[0] || "执行操作";
	return (
		<div className={cx("pa-card pa-approval w-full max-w-[560px]", meta.status === "approved" && "approved", meta.status === "rejected" && "rejected")} data-testid="approval-card">
			<div className="pa-card-top">
				<ShieldAlert className="pa-ic warn" />
				<b>{t("需要你的批准")}</b>
				<span className="pa-tag">{meta.risk === "high" ? "高风险 · " : ""}{meta.toolName === "native_acp" ? "编程工具" : meta.toolName ?? action}</span>
			</div>
			<div className="pa-kv">
				<span>操作</span>
				<b>{action}</b>
			</div>
			{typeof input.diff === "string" ? <DiffView diff={input.diff} /> : <pre className="pa-pre">{cmd}</pre>}
			{meta.taskId && <div className="mt-2 text-xs text-mut2">来自后台任务</div>}
			{pending ? (
				<div className="pa-actions">
					<button className="pa-btn ghost" disabled={busy} onClick={() => void decide(false)}>
						{t("拒绝")}
					</button>
					{!!meta.allowTask && (
						<button className="pa-btn ghost" disabled={busy} onClick={() => void decide(true, "task")} title="这次任务里同类操作不再逐个询问">
							{t("本任务内都允许")}
						</button>
					)}
					<button className="pa-btn primary" disabled={busy} onClick={() => void decide(true)}>
						{t("批准")}
					</button>
				</div>
			) : (
				<div className="mt-3">
					{meta.status === "approved" ? <span className="pa-res ok">✓ {meta.scope === "task" ? t("已批准（本任务内都允许）") : t("已批准")}</span> : meta.status === "rejected" ? <span className="pa-res no">{t("已拒绝")}</span> : <span className="pa-res no">{t("已过期")}</span>}
				</div>
			)}
			{pending && err && (
				<div className="mt-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="approval-card-error">
					{err}
				</div>
			)}
		</div>
	);
}

export function QuestionCard({ m }: { m: Message }) {
	const meta = m.meta;
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const pending = meta.status === "pending";
	const answer = async (a: string) => {
		if (!pending || busy) return;
		setBusy(true);
		setErr("");
		try {
			const res = await api<RequestResult>(`/api/requests/${meta.requestId}`, { method: "POST", json: { answer: a } });
			if (res && res.ok === false) setErr(formatRequestReject(res));
		} catch (e) {
			setErr(formatRequestError(e));
		} finally {
			setBusy(false);
		}
	};
	const options = (meta.options as string[]) ?? [];
	return (
		<div className="pa-card pa-question w-full max-w-[560px]" data-testid="question-card">
			<div className="pa-card-top">
				<Sparkles className="pa-ic accent" />
				<b className="whitespace-pre-line">{meta.question}</b>
				{!pending && <span className="pa-tag">已回答</span>}
			</div>
			<div className="pa-opts">
				{options.map((o, i) => (
					<button key={o} disabled={busy || (!pending && meta.answer !== o)} onClick={() => pending && void answer(o)} className={cx("pa-opt", meta.answer === o && "picked", !pending && meta.answer !== o && "opacity-50")}>
						<span className="pa-opt-label">{o}</span>
						{pending && i === 0 && meta.recommended === o && <small>推荐</small>}
					</button>
				))}
			</div>
			{pending && meta.allowFreeText && (
				<form className="mt-3 flex gap-2" onSubmit={(e) => (e.preventDefault(), text.trim() && void answer(text.trim()))}>
					<input className="pa-input" disabled={busy} placeholder="或者直接输入回答…" value={text} onChange={(e) => setText(e.target.value)} />
					<button className="pa-btn primary" type="submit" disabled={busy || !text.trim()}>
						{t("发送")}
					</button>
				</form>
			)}
			{pending && err && (
				<div className="mt-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="question-card-error">
					{err}
				</div>
			)}
			{!pending && meta.answer && !options.includes(meta.answer) && <div className="mt-2 text-sm text-mut">你的回答：{meta.answer}</div>}
		</div>
	);
}

export function TaskCard({ m }: { m: Message }) {
	const meta = m.meta;
	const [open, setOpen] = useState(false);
	const icon =
		meta.status === "done" ? <CheckCircle2 className="pa-ic ok" /> : meta.status === "failed" || meta.status === "lost" ? <XCircle className="pa-ic text-red-500" /> : meta.status === "cancelled" ? <XCircle className="pa-ic text-mut2" /> : meta.status === "queued" ? <Clock className="pa-ic text-mut2" /> : <Loader2 className="pa-ic animate-spin text-accent" />;
	const label = taskStatus(String(meta.status)).label;
	return (
		<div className="pa-card pa-question w-full max-w-[560px]">
			<div className="pa-card-top !mb-0">
				{icon}
				<b className="truncate">{meta.helper ? "帮手" : "后台任务"}：{meta.title}</b>
				<span className="pa-tag">{label}</span>
				{/* 后台任务就是一个帮手：点开看它的完整过程（复用帮手执行页 SubagentChat） */}
				<button className="pa-btn sm ghost" data-testid="task-open" onClick={() => useStore.getState().openSubagent({ id: String(meta.taskId), task: String(meta.title ?? ""), agent_id: m.agent_id, conversation_id: m.conversation_id ?? "" })}>
					{t("查看过程")}
				</button>
				{(meta.status === "running" || meta.status === "queued") && (
					<button className="pa-btn sm ghost" onClick={() => api(`/api/subagents/${meta.taskId}/stop`, { method: "POST" }).catch(() => {})}>
						{t("取消")}
					</button>
				)}
				{(meta.status === "lost" || meta.status === "failed" || meta.status === "timeout") && (
					<button className="pa-btn sm ghost" data-testid="task-resume" title="先核验已做到哪一步，再从断点继续，不重做" onClick={() => api(`/api/subagents/${meta.taskId}/resume`, { method: "POST" }).catch(() => {})}>
						{t("继续")}
					</button>
				)}
			</div>
			{meta.result && (
				<div className="mt-2">
					<button className="text-xs text-accent" onClick={() => setOpen(!open)}>
						{open ? "收起结果" : "查看结果"}
					</button>
					{open && (
						<div className="pa-pre !font-[inherit] !text-[13px]">
							<Markdown text={meta.result} />
						</div>
					)}
				</div>
			)}
			{meta.error && <div className="mt-2 text-xs text-red-600">{meta.error}</div>}
		</div>
	);
}

/** 统一 diff（技能修改审批等）：增删行着色 */
export function DiffView({ diff }: { diff: string }) {
	return (
		<pre className="pa-pre pa-diff" data-testid="diff">
			{diff.split("\n").map((l, i) => (
				<div key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("@@") ? "hunk" : undefined}>
					{l || " "}
				</div>
			))}
		</pre>
	);
}
