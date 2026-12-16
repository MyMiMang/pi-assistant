/**
 * 实时接入状态轻标：将后端私人事项与旧任务状态映射为自然中文，绝不暴露内部英文状态码。
 */
import { AlertCircle, CheckCircle2, CircleDot, Clock, PauseCircle, XCircle } from "lucide-react";

type StatusTone = "active" | "warn" | "paused" | "done" | "muted" | "danger";

const WORK_STATUS_MAP: Record<string, { label: string; tone: StatusTone }> = {
	active: { label: "进行中", tone: "active" },
	running: { label: "进行中", tone: "active" },
	pending: { label: "排队中", tone: "muted" },
	queued: { label: "排队中", tone: "muted" },
	blocked: { label: "等你点头", tone: "warn" },
	waiting_user: { label: "等你点头", tone: "warn" },
	paused: { label: "已暂停", tone: "paused" },
	done: { label: "已完成", tone: "done" },
	cancelled: { label: "已撤销", tone: "muted" },
	stalled: { label: "暂时停滞", tone: "danger" },
	error: { label: "遇到卡点", tone: "danger" },
};

export function LiveStatusTag({ status }: { status: string }) {
	const meta = WORK_STATUS_MAP[status] ?? { label: "处理中", tone: "muted" as StatusTone };
	return (
		<span className={`oa-status oa-status-${meta.tone}`}>
			{meta.tone === "warn" ? (
				<AlertCircle size={12} aria-hidden="true" />
			) : meta.tone === "done" ? (
				<CheckCircle2 size={12} aria-hidden="true" />
			) : meta.tone === "paused" ? (
				<PauseCircle size={12} aria-hidden="true" />
			) : meta.tone === "danger" ? (
				<XCircle size={12} aria-hidden="true" />
			) : meta.tone === "muted" ? (
				<Clock size={12} aria-hidden="true" />
			) : (
				<CircleDot size={12} aria-hidden="true" />
			)}
			<span>{meta.label}</span>
		</span>
	);
}

export function canPauseLiveStatus(status: string): boolean {
	return status === "active" || status === "pending" || status === "blocked";
}
