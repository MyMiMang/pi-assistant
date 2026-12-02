/** Durable results precede validation/notification; repairs only read the saved summary. */
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { requestSize, type summaryPlan } from "./compaction-budget.ts";
import { summaryBytes, summaryLengthInstruction, summaryPrompt, summaryReductionPrompt } from "./compaction-output.ts";
import { blockHash, splitBlockText, type BlockCheckpoint, type BlockPlan } from "./compaction-blocks.ts";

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

export type BlockProgress = { completed: number; total: number; resumed: number; needsReduction: boolean };
/** On-demand map/reduce. Every candidate uses the same durable-before-validation runner. */
export async function runBlockCompaction(plan: BlockPlan, signal: AbortSignal,
 request: Parameters<typeof runSummaryPlan>[2], observe: Parameters<typeof runSummaryPlan>[3],
 saved: (checkpoint: BlockCheckpoint) => void, progress?: (state: BlockProgress) => void) {
 const cache = new Map(plan.cache), original = new Set(cache.keys());
 let completed = 0, total = plan.direct ? 1 : plan.blocks.length + 1, resumed = 0;
 const usage: AssistantMessage["usage"][] = [];
 const notify = (summary = "") => progress?.({completed,total,resumed,needsReduction:summaryBytes(summary)>plan.carry});
 const split = (text: string) => splitBlockText(text, plan.limit, Number.isFinite(plan.charBudget) ? plan.limit : Infinity, true);
 const node = async (text: string, key: string): Promise<string> => {
  signal.throwIfAborted();
  const prior = cache.get(key);
  let counted = false;
  const count = (summary: string) => { if (!counted) { counted = true; completed++; if (original.has(key)) resumed++; } notify(summary); };
  if (prior) count(prior);
  const result = await runSummaryPlan({...plan,parts:[text]}, signal, request, observe,
   prior ? {completed:1,summary:prior} : undefined, (_n, summary) => {
    saved({version:1,sourceHash:plan.sourceHash,blockHash:key,summary});
    cache.set(key,summary); count(summary);
   });
  usage.push(...result.usage);
  return result.summary;
 };
 const merge = async (summaries: string[], parentKey?: string): Promise<string> => {
  let current = summaries;
  // A non-shrinking model must pause instead of spending tokens in an infinite tree.
  for (let level=0; level<32; level++) {
   const text=current.map((s,i)=>`[summary ${i+1}]\n${s}\n`).join("\n");
   const parts=split(text);
   if (parts.length<=1) {
    notify();
    return node(text, parentKey ?? blockHash("reduce\0"+text,plan.focus));
   }
   total+=parts.length; notify();
   const next: string[]=[];
   for (const part of parts) next.push(await node(part,blockHash("reduce\0"+part,plan.focus)));
   if (next.join("").length>=text.length) throw new Error("分层摘要未能收短，已保存结果，请更换可容纳摘要的模型后继续。");
   current=next;
  }
  throw new Error("摘要归约层数过多，已有结果保留。");
 };
 notify();
 if (plan.direct) {
  // Cached oversized direct output is repaired from that output, not the original source.
  const summary=await node(plan.directText,plan.directKey);
  return {summary,usage};
 }
 const summaries: string[] = plan.previous ? [plan.previous] : [];
 for (const block of plan.blocks) {
  if (cache.has(block.hash) || split(block.text).length<=1) summaries.push(await node(block.text,block.hash));
  else {
   // Only this block is subdivided for a small model; its parent hash remains model-independent.
   const parts=split(block.text); total+=parts.length; notify();
   const sub: string[]=[];
   for (const [i,part] of parts.entries()) sub.push(await node(part,blockHash("sub\0"+block.hash+"\0"+i+"\0"+part,plan.focus)));
   // The parent map slot already reserves the final merge; intermediate nodes add slots.
   summaries.push(await merge(sub,block.hash));
  }
 }
 if (!summaries.length) throw new Error("没有可整理的历史。");
 const summary=await merge(summaries);
 return {summary,usage};
}
