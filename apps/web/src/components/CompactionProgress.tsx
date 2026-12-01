import { CheckCircle2, PauseCircle, Sparkles } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import type { Message } from "../types";
import { Button } from "./ui";

/** Chat and manual dialog render the same durable progress message. */
export function CompactionProgress({ m, showCancel = true }: { m: Message; showCancel?: boolean }) {
	const [cancelling, setCancelling] = useState(false);
	const [error, setError] = useState("");
	const completed = Number(m.meta.completed) || 0;
	const total = Number(m.meta.total) || 0;
	const resumed = Number(m.meta.resumed) || 0;
	const running = m.status === "streaming";
	const done = m.status === "done";
	const needsReduction = !!m.meta.needsReduction;
	const cancel = async () => {
		setCancelling(true); setError("");
		try { await api(`/api/conversations/${m.conversation_id}/compact/cancel`, { method: "POST" }); }
		catch (e) { setError(`暂停失败：${e instanceof Error ? e.message : String(e)}`); }
		finally { setCancelling(false); }
	};
	return <div className="pa-card w-full max-w-[560px] p-3" data-testid="compaction-progress" role="status" aria-live="polite">
		<div className="pa-card-top">
			{running ? <Sparkles className="pa-ic" /> : done ? <CheckCircle2 className="pa-ic ok" /> : <PauseCircle className="pa-ic" />}
			<b>{done ? "上下文已整理" : running ? needsReduction ? "正在收短已存摘要" : "正在整理上下文" : "整理已暂停"}</b>
			<span className="pa-tag">{needsReduction ? "已生成 " : ""}{completed} / {total} 段</span>
		</div>
		<p className="text-sm text-mut">{done ? "摘要已保存，可以继续对话。" : needsReduction ? "生成结果已保存，收短时只处理这份摘要，不重复读取已处理历史。" : completed ? "已完成的进度已保存，下次整理会先核对并接着处理。" : running ? "正在处理第一段，原始对话保留。" : "尚无完成的段落，可稍后重新整理。原始对话保留。"}</p>
		<p className="mt-2 text-xs text-mut2">{String(m.meta.model ?? "当前模型")}{resumed ? ` · 本次接续 ${resumed} 段已存进度` : ""}</p>
		{showCancel && running && m.conversation_id && !m.task_id && !m.subagent_id && <Button variant="ghost" className="mt-2" disabled={cancelling} onClick={() => void cancel()}>暂停整理</Button>}
		{error && <p className="mt-2 text-sm text-red-500">{error}</p>}
	</div>;
}
