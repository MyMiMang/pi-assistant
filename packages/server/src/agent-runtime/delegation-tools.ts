/**
 * 跨助理委派一等公民工具（单聊主会话挂载）：派单、看状态、补充/返工/续跑、取消。
 * 状态机与回执都在 agent-receipts.ts；这里只做参数解析、归属校验和触发目标执行。
 */
import { Type } from "typebox";
import { db } from "../db.ts";
import { insertMessage } from "../messages.ts";
import { currentConversation, getConversation } from "../conversations.ts";
import { assertCanReopenDelegation, cancelAgentReceipt, getAgentReceipt, observeReceiptSend, registerAgentReceipt, reopenDelegation, touchDelegationActivity, type AgentReceipt } from "../agent-receipts.ts";
import { validateReceipt } from "../routes/agent-receipts.ts";
import { runtime } from "./agent-runtime.ts";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Pi = { registerTool: (t: unknown) => void };

function resolveTarget(ref: string) {
	const byId = db.prepare("SELECT id,name FROM agents WHERE id=? AND COALESCE(scope,'user')='user'").get(ref) as { id: string; name: string } | undefined;
	if (byId) return byId;
	const hits = db.prepare("SELECT id,name FROM agents WHERE name=? AND COALESCE(scope,'user')='user'").all(ref) as unknown as { id: string; name: string }[];
	if (hits.length === 1) return hits[0];
	if (hits.length > 1) throw new Error(`有 ${hits.length} 个助理都叫「${ref}」，请改用 ID 指定：${hits.map(h => h.id).join("、")}`);
	throw new Error(`找不到助理「${ref}」`);
}

/** 向目标对话发一条指令并挂上委派回执，返回回执。 */
function dispatch(input: { callerAgentId: string; callerConvId: string; targetAgentId: string; targetConvId: string; task: string; receipt?: { title?: string; doneCriteria?: string; correlationId?: string } }) {
	const message = insertMessage({ agentId: input.targetAgentId, conversationId: input.targetConvId, role: "user", content: input.task });
	const receipt = registerAgentReceipt({ agentId: input.callerAgentId, conversationId: input.callerConvId, correlationId: input.receipt?.correlationId }, input.targetAgentId, input.targetConvId, message.id, input.receipt);
	const r = runtime(input.targetAgentId, input.targetConvId);
	observeReceiptSend(receipt.id, r.send(input.task, [], { messageId: message.id, delegated: true }));
	return receipt;
}

function owned(id: string, conversationId: string) {
	const r = getAgentReceipt(id);
	if (!r) throw new Error("委派不存在");
	if (r.caller_conversation_id !== conversationId) throw new Error("这条委派不是你派出的，不能操作");
	return r;
}

function brief(r: AgentReceipt) {
	const agent = db.prepare("SELECT name FROM agents WHERE id=?").get(r.target_agent_id) as { name: string } | undefined;
	return {
		delegationId: r.id, targetAgentId: r.target_agent_id, targetAgentName: agent?.name ?? null,
		targetConversationId: r.target_conversation_id, phase: r.phase,
		failureClass: r.failure_class, retryCount: r.retry_count, maxRetries: r.max_retries,
		waitingReason: r.waiting_reason, lastActivityAt: r.last_activity_at, title: r.task_title,
		doneCriteria: r.done_criteria, outcome: r.outcome,
	};
}

/** 工具消息正文是空串，用 meta 里的工具名/结果摘要给出可读描述，避免现场全是空白。 */
function readable(m: { role: string; content: string; meta: string | null }) {
	const body = (m.content ?? "").trim();
	if (body) return body.slice(0, 300);
	let meta: Record<string, unknown> = {};
	try { meta = JSON.parse(m.meta ?? "{}") as Record<string, unknown>; } catch { meta = {}; }
	const name = typeof meta.toolName === "string" ? meta.toolName : "";
	const summary = typeof meta.summary === "string" ? meta.summary.trim() : "";
	const status = typeof meta.result === "string" ? meta.result.trim().slice(0, 120) : "";
	const label = name ? `[工具] ${name}` : `[${m.role}]`;
	return [label, summary, status].filter(Boolean).join(" ").slice(0, 300);
}

/** 目标对话自触发消息之后的最近 3 条精简现场。 */
function scene(r: AgentReceipt) {
	return (db.prepare("SELECT role,content,meta FROM messages WHERE conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?) AND task_id IS NULL AND subagent_id IS NULL ORDER BY rowid DESC LIMIT 3")
		.all(r.target_conversation_id, r.source_message_id) as unknown as { role: string; content: string; meta: string | null }[])
		.map(m => ({ role: m.role, text: readable(m) }));
}

export function delegationTools(agentId: string, conversationId: string | null) {
	return (pi: Pi) => {
		if (!conversationId) return;
		pi.registerTool({
			name: "agent_delegate",
			label: "派单给其他助理",
			description: "把一段任务派给另一个助理执行，并自动挂上委派回执：它完成后你会收到系统回执（成功、失败分类与建议、疑似卡住、等待用户确认）。targetAgent 填对方 ID 或名字（重名会提示候选 ID）。默认要求对方直接开工（不弹方案卡），所以任务说明要写清目标、范围、完成标准和限制。派完不要干等，先做自己这边的活；用 agent_delegation_status 看现场，用 agent_delegation_message 补充/返工/续跑，用 agent_delegation_cancel 取消。",
			parameters: Type.Object({
				targetAgent: Type.String({ description: "目标助理的 ID 或名字" }),
				task: Type.String({ description: "完整任务说明：目标、范围、完成标准、限制；对方会直接开工" }),
				title: Type.Optional(Type.String({ description: "一句话任务名，便于状态列表识别" })),
				doneCriteria: Type.Optional(Type.String({ description: "可检查的完成标准" })),
				conversationId: Type.Optional(Type.String({ description: "目标助理的对话 ID；不填用它的当前对话" })),
				correlationId: Type.Optional(Type.String({ description: "你自己的关联标识（≤120 字），回执会带回来" })),
			}),
			async execute(_id: string, p: { targetAgent: string; task: string; title?: string; doneCriteria?: string; conversationId?: string; correlationId?: string }) {
				try {
					if (!p.task?.trim()) throw new Error("任务说明不能为空");
					const target = resolveTarget(p.targetAgent);
					const conv = p.conversationId ?? currentConversation(target.id);
					if (!getConversation(conv) || getConversation(conv)!.agent_id !== target.id) throw new Error("目标对话不属于该助理");
					const check = validateReceipt({ agentId, conversationId, ...(p.correlationId ? { correlationId: p.correlationId } : {}) }, target.id, conv);
					if ("error" in check) throw new Error(`派单被拒（${check.error.code}）${check.error.code === "receipt_cycle_detected" ? "：目标助理正在等你这条链上的回执，先把上一轮跑完再派。" : ""}`);
					const receipt = dispatch({ callerAgentId: agentId, callerConvId: conversationId, targetAgentId: target.id, targetConvId: conv, task: p.task, receipt: { title: p.title, doneCriteria: p.doneCriteria, correlationId: check.value.correlationId } });
					return text(JSON.stringify({ delegationId: receipt.id, targetAgentId: target.id, targetAgentName: target.name, targetConversationId: conv, phase: receipt.phase, reused: false }, null, 2));
				} catch (e) {
					return text(msg(e));
				}
			},
		});
		pi.registerTool({
			name: "agent_delegation_status",
			label: "查看委派状态",
			description: "查看你派出的委派单：状态机阶段、失败分类、续跑次数、等待原因、最近活动时间，以及目标对话最近 3 条精简现场。只读，不影响对方执行。",
			parameters: Type.Object({
				delegationId: Type.Optional(Type.String({ description: "只看这一单" })),
				onlyActive: Type.Optional(Type.Boolean({ description: "只看还没结束的（queued/running/waiting_user/stalled）" })),
				limit: Type.Optional(Type.Number({ description: "最多返回多少条，默认 10，最大 30" })),
			}),
			async execute(_id: string, p: { delegationId?: string; onlyActive?: boolean; limit?: number }) {
				try {
					const limit = Math.min(Math.max(Math.trunc(p.limit ?? 10), 1), 30);
					if (p.delegationId) {
						const r = owned(p.delegationId, conversationId);
						return text(JSON.stringify({ ...brief(r), scene: scene(r) }, null, 2));
					}
					const rows = db.prepare(`SELECT * FROM agent_receipts WHERE caller_conversation_id=? ${p.onlyActive ? "AND phase IN ('queued','running','waiting_user','stalled')" : ""} ORDER BY created_at DESC,id DESC LIMIT ?`).all(conversationId, limit) as unknown as AgentReceipt[];
					return text(JSON.stringify(rows.map(r => ({ ...brief(r), scene: scene(r) })), null, 2));
				} catch (e) {
					return text(msg(e));
				}
			},
		});
		pi.registerTool({
			name: "agent_delegation_message",
			label: "补充/返工/续跑委派",
			description: "给已经派出的委派单追加要求或重新开工：steer（默认）适用于进行中的单，补充要求会插进对方当前任务；rework 只用于已完成的单，打回返工；resume 用于失败、中断或卡住的单，重新挂上回执继续执行（有次数上限）。只能操作自己派出的单。",
			parameters: Type.Object({
				delegationId: Type.String({ description: "委派编号" }),
				text: Type.String({ description: "要补发给对方的内容" }),
				mode: Type.Optional(Type.String({ description: "steer（默认）| rework | resume" })),
			}),
			async execute(_id: string, p: { delegationId: string; text: string; mode?: string }) {
				try {
					if (!p.text?.trim()) throw new Error("内容不能为空");
					const mode = p.mode ?? "steer";
					if (!["steer", "rework", "resume"].includes(mode)) throw new Error("mode 只能是 steer / rework / resume");
					const r = owned(p.delegationId, conversationId);
					if (mode === "steer") {
						if (!["queued", "running", "waiting_user", "stalled"].includes(r.phase)) throw new Error(`当前状态（${r.phase}）不能补充要求；返工用 rework，续跑用 resume`);
						const m = insertMessage({ agentId: r.target_agent_id, conversationId: r.target_conversation_id, role: "user", content: p.text });
						// 补充要求后刷新活动时间：卡住的单回到进行中，不被巡检误判完工。
						runtime(r.target_agent_id, r.target_conversation_id).send(p.text, [], { messageId: m.id, delegated: true }).catch(() => {});
						touchDelegationActivity(r.target_conversation_id);
						return text(`已把补充要求插进对方当前任务（委派 ${r.id}，状态 ${r.phase}）。`);
					}
					// 先校验再插消息：超限或状态不合法时不在目标对话里留下脏消息。
					assertCanReopenDelegation(r, mode === "rework" ? "rework" : "resume");
					const m = insertMessage({ agentId: r.target_agent_id, conversationId: r.target_conversation_id, role: "user", content: p.text });
					reopenDelegation(r.id, mode === "rework" ? "rework" : "resume", m.id);
					observeReceiptSend(r.id, runtime(r.target_agent_id, r.target_conversation_id).send(p.text, [], { messageId: m.id, delegated: true }));
					return text(mode === "rework" ? `已打回返工（委派 ${r.id}），完成后会再收到回执。` : `已续跑（委派 ${r.id}，第 ${r.retry_count + 1} 次），完成后会再收到回执。`);
				} catch (e) {
					return text(msg(e));
				}
			},
		});
		pi.registerTool({
			name: "agent_delegation_cancel",
			label: "取消委派",
			description: "取消自己派出的一单委派，并默认中止目标助理当前这一轮的工作。只能操作自己派出的单。",
			parameters: Type.Object({
				delegationId: Type.String({ description: "委派编号" }),
				reason: Type.Optional(Type.String({ description: "取消原因（会记录在委派上）" })),
				abortTarget: Type.Optional(Type.Boolean({ description: "是否同时中止目标当前这一轮，默认 true" })),
			}),
			async execute(_id: string, p: { delegationId: string; reason?: string; abortTarget?: boolean }) {
				try {
					const r = owned(p.delegationId, conversationId);
					const ok = cancelAgentReceipt(r.id, p.reason?.trim() || "调用方取消委派");
					if (ok && p.abortTarget !== false) await runtime(r.target_agent_id, r.target_conversation_id).abort({ scope: "conversation" }).catch(() => {});
					return text(ok ? `已取消委派 ${r.id}${p.abortTarget === false ? "" : "，并中止了对方当前这一轮"}。` : `委派 ${r.id} 已是终态（${r.phase}），无需取消。`);
				} catch (e) {
					return text(msg(e));
				}
			},
		});
	};
}
