/** Durable results precede validation/notification; repairs only read the saved summary. */
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { requestSize, type summaryPlan } from "./compaction-budget.ts";
import { summaryBytes, summaryLengthInstruction, summaryPrompt, summaryReductionPrompt } from "./compaction-output.ts";

export async function runSummaryPlan(plan: ReturnType<typeof summaryPlan>, signal: AbortSignal,
	request: (context: Context, output: number, signal: AbortSignal) => Promise<AssistantMessage>,
	observe?: (response: AssistantMessage) => void,
	resume = { completed: 0, summary: "" }, saved?: (completed: number, summary: string) => void) {
	let { summary, completed } = resume;
	const usage: AssistantMessage["usage"][] = [];
	const needsReduction = () => summaryBytes(summary) > plan.carry;
	const attempt = async (body: string, next: number, reducing = false) => {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
		deadline.throwIfAborted();
		const text = summaryLengthInstruction(plan.output, plan.carry) + body;
		const context: Context = { messages: [{ role: "user", content: text, timestamp: Date.now() }] };
		if (requestSize(context) > plan.budget || JSON.stringify(text).length > plan.charBudget)
			throw new Error(reducing ? "已生成摘要已保留，但收短请求超过当前渠道容量，未重新发送历史。" : "摘要输入超出估算预算，未发送。");
		const response = await request(context, plan.output, deadline);
		const candidate = response.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
		const complete = response.stopReason === "stop" && !response.content.some(b => b.type === "toolCall");
		try {
			// A complete late reply is still useful on an explicit retry. Never commit it
			// after cancellation, but save it before checking cancellation or output size.
			if (complete && candidate.trim() && (!reducing || summaryBytes(candidate) < summaryBytes(summary))) {
				saved?.(next, candidate);
				summary = candidate; completed = next;
			}
		} finally { observe?.(response); }
		usage.push(response.usage);
		deadline.throwIfAborted();
		if (response.stopReason === "error") throw new Error(response.errorMessage ?? "摘要渠道未返回有效结果");
		if (!complete) throw new Error("摘要没有完整结束；已有进度保留，未提交历史摘要。");
		if (!candidate.trim()) throw new Error("模型返回空摘要；已有进度保留，未提交历史摘要。");
		if (reducing && needsReduction()) throw new Error("摘要仍超出长度预算，已保留生成结果。再次整理只收短该摘要，不重复读取已处理历史。");
	};
	const reduce = () => attempt(summaryReductionPrompt(summary, plan.focus), completed, true);
	signal.throwIfAborted();
	// At most one repair per generated segment in this invocation; a failure pauses.
	if (needsReduction()) await reduce();
	for (let i = completed; i < plan.parts.length; i++) {
		await attempt(summaryPrompt(plan.parts[i], summary, plan.focus), i + 1);
		if (needsReduction()) await reduce();
	}
	if (!summary) throw new Error("没有可整理的历史。");
	return { summary, usage };
}
