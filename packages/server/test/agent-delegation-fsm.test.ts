import "./setup.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import type { Env } from "../src/routes/common.ts";
import { mountAgentRoutes } from "../src/routes/agents.ts";
import { mountAgentReceiptRoutes } from "../src/routes/agent-receipts.ts";
import { db, now, setSetting } from "../src/db.ts";
import { createConversation } from "../src/conversations.ts";
import { insertMessage } from "../src/messages.ts";
import { initModels, models } from "../src/models.ts";
import { MOCK_MODEL, MOCK_PROVIDER, registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { disposeConversationRuntime, runtime } from "../src/runtime.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { runtimes } from "../src/agent-runtime/agent-runtime.ts";
import * as R from "../src/agent-receipts.ts";
import * as F from "../src/agent-delegation-fsm.ts";
import { delegationTools } from "../src/agent-runtime/delegation-tools.ts";

await initModels(memoryCredentialStore());
await registerMockProvider(models);
setSetting("defaultModel", { provider: MOCK_PROVIDER, id: MOCK_MODEL });
const app = new Hono<Env>();
app.use("*", (c, next) => { c.set("caller", { local: true, deviceId: null, ip: "fixture" }); return next(); });
mountAgentRoutes(app); mountAgentReceiptRoutes(app);
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
await once(server, "listening");
const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const sent: { id: string; prompt: string }[] = [];
R.setReceiptDeliverer((r, prompt) => { sent.push({ id: r.id, prompt }); });
R.setReceiptTargetBusyCheck(() => true);
after(async () => {
	R.setReceiptDeliverer(null); R.setReceiptTargetBusyCheck(() => true);
	for (const cid of [...runtimes.keys()]) await disposeConversationRuntime(cid);
	if ("closeAllConnections" in server) server.closeAllConnections(); server.close();
});
let seq = 0;
function agent(name?: string) {
	const id = "dlg-agent-" + (++seq), n = name ?? id;
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?,?,?,?,?)").run(id, n, "D", "#111", now(), MOCK_PROVIDER, MOCK_MODEL);
	return { id, cid: createConversation(id, "fixture").id };
}
function pending(a: ReturnType<typeof agent>, b: ReturnType<typeof agent>) {
	const m = insertMessage({ agentId: b.id, conversationId: b.cid, role: "user", content: "派单" });
	return R.registerAgentReceipt({ agentId: a.id, conversationId: a.cid }, b.id, b.cid, m.id, { title: "示例任务", doneCriteria: "结果可核验" });
}
const phase = (id: string) => R.getAgentReceipt(id)?.phase;

test("状态机：8 态流转、终态与活跃判定", () => {
	assert.ok(F.canTransitionDelegation("queued", "running"));
	assert.ok(F.canTransitionDelegation("running", "stalled"));
	assert.ok(F.canTransitionDelegation("completed", "running"));
	assert.ok(F.canTransitionDelegation("failed", "running"));
	assert.equal(F.canTransitionDelegation("cancelled", "running"), false);
	assert.equal(F.canTransitionDelegation("queued", "stalled"), false);
	assert.equal(F.isTerminalDelegationPhase("completed"), true);
	assert.equal(F.isTerminalDelegationPhase("running"), false);
	assert.equal(F.isActiveDelegationPhase("waiting_user"), true);
	assert.equal(F.isActiveDelegationPhase("failed"), false);
	assert.equal(F.phaseFromLegacy("fired", "error"), "failed");
	assert.equal(F.phaseFromLegacy("cancelled"), "cancelled");
});

test("失败分类：五类与是否可重试", () => {
	assert.deepEqual(F.classifyDelegationError("429 rate limit").failureClass, "rate_limit");
	assert.equal(F.classifyDelegationError("429").retryable, true);
	assert.equal(F.classifyDelegationError("fetch failed").failureClass, "network");
	assert.equal(F.classifyDelegationError("ECONNRESET").retryable, true);
	assert.equal(F.classifyDelegationError("401 unauthorized").failureClass, "auth");
	assert.equal(F.classifyDelegationError("401").retryable, false);
	assert.equal(F.classifyDelegationError("context length exceeded").failureClass, "context_overflow");
	assert.equal(F.classifyDelegationError("奇怪的问题").failureClass, "tool_or_runtime");
	assert.equal(F.classifyDelegationError(undefined).retryable, false);
});

test("回执状态机：排队→进行中→等待用户提醒→恢复活动", async () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	assert.equal(r.phase, "queued");
	R.markReceiptStarted(r.id);
	assert.equal(phase(r.id), "running");
	sent.length = 0;
	R.markDelegationWaitingUser(b.cid, "等待用户确认方案卡");
	await new Promise(r => setTimeout(r, 20));
	const waiting = R.getAgentReceipt(r.id)!;
	assert.equal(waiting.phase, "waiting_user");
	assert.equal(waiting.waiting_reason, "等待用户确认方案卡");
	assert.equal(waiting.status, "pending");
	assert.ok(sent.some(s => s.prompt.includes("等待用户")));
	sent.length = 0;
	R.markDelegationWaitingUser(b.cid, "等待用户确认方案卡");
	assert.equal(sent.length, 0, "同一原因不重复轰炸");
	R.touchDelegationActivity(b.cid);
	const back = R.getAgentReceipt(r.id)!;
	assert.equal(back.phase, "running");
	assert.equal(back.waiting_reason, null);
});

test("结算：有方案卡待确认不得误判完成；报错落失败分类", async () => {
	const a = agent(), b = agent();
	db.exec("CREATE TABLE IF NOT EXISTS chat_projects (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, plan TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	db.prepare("INSERT INTO chat_projects(id,conversation_id,agent_id,title,status,plan,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("cp_x", b.cid, b.id, "计划", "proposed", "{}", now(), now());
	R.onReceiptTargetSettled(b.id, b.cid, false);
	assert.equal(phase(r.id), "waiting_user");
	assert.equal(R.getAgentReceipt(r.id)!.status, "pending");
	db.prepare("DELETE FROM chat_projects WHERE id='cp_x'").run();

	const a2 = agent(), b2 = agent();
	const r2 = pending(a2, b2);
	R.markReceiptStarted(r2.id);
	R.onReceiptTargetError(b2.id, b2.cid, new Error("401 unauthorized"));
	const failed = R.getAgentReceipt(r2.id)!;
	assert.equal(failed.phase, "failed");
	assert.equal(failed.failure_class, "auth");
	assert.equal(failed.status, "fired");
	assert.equal(failed.outcome, "error");
	assert.ok(R.receiptPrompt(failed).includes("失败分类：auth"));
	assert.match(R.receiptPrompt(failed), /重新登录/);
});

test("卡住预警：一次提醒、恢复活动回到进行中；重启标记中断", async () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	db.prepare("UPDATE agent_receipts SET started_at=?,last_activity_at=? WHERE id=?").run(now() - F.DEFAULT_STALL_MS - 1000, now() - F.DEFAULT_STALL_MS - 1000, r.id);
	sent.length = 0;
	await R.tickAgentReceipts(now());
	assert.equal(phase(r.id), "stalled");
	assert.equal(sent.filter(s => s.prompt.includes("疑似卡住")).length, 1);
	sent.length = 0;
	await R.tickAgentReceipts(now());
	assert.equal(sent.filter(s => s.prompt.includes("疑似卡住")).length, 0, "只提醒一次");
	R.touchDelegationActivity(b.cid);
	assert.equal(phase(r.id), "running");

	const a2 = agent(), b2 = agent();
	const r2 = pending(a2, b2);
	R.setReceiptTargetBusyCheck(() => false);
	await R.resumeAgentReceipts();
	assert.equal(phase(r2.id), "interrupted");
	assert.equal(R.getAgentReceipt(r2.id)!.failure_class, "tool_or_runtime");
	R.setReceiptTargetBusyCheck(() => true);
});

test("续跑/返工：次数上限与非法状态拦截", async () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	R.onReceiptTargetError(b.id, b.cid, new Error("network timeout"));
	const msg = insertMessage({ agentId: b.id, conversationId: b.cid, role: "user", content: "再来一次" });
	R.reopenDelegation(r.id, "resume", msg.id);
	let cur = R.getAgentReceipt(r.id)!;
	assert.equal(cur.phase, "queued");
	assert.equal(cur.execution_gen, 2);
	R.markReceiptStarted(cur.id, 2);
	assert.equal(phase(cur.id), "running");
	assert.equal(cur.retry_count, 1);
	db.prepare("UPDATE agent_receipts SET retry_count=max_retries WHERE id=?").run(r.id);
	db.prepare("UPDATE agent_receipts SET phase='failed' WHERE id=?").run(r.id);
	assert.throws(() => R.reopenDelegation(r.id, "resume", msg.id), /上限/);
	const done = pending(a, b);
	R.markReceiptStarted(done.id);
	R.fireAgentReceipt(done.id, "done", undefined, "completed");
	assert.equal(phase(done.id), "completed");
	const again = insertMessage({ agentId: b.id, conversationId: b.cid, role: "user", content: "返工" });
	R.reopenDelegation(done.id, "rework", again.id);
	assert.equal(phase(done.id), "queued");
	R.markReceiptStarted(done.id, 2);
	assert.equal(phase(done.id), "running");
	assert.equal(R.getAgentReceipt(done.id)!.retry_count, 0);
});

function fakePi(caller: ReturnType<typeof agent>) {
	const tools = new Map<string, { execute: (id: string, args: unknown) => Promise<{ content: { text?: string }[] }> }>();
	delegationTools(caller.id, caller.cid)({ registerTool: (t: { name: string }) => tools.set(t.name, t as never) } as never);
	return tools;
}

test("内置工具：派单解析、状态、补充与取消（含越权拦截）", async () => {
	const caller = agent();
	const target = agent("开发助理");
	const tools = fakePi(caller);
	const delegate = tools.get("agent_delegate")!;
	const bad = await delegate.execute("t1", { targetAgent: "不存在的助理", task: "做事" }).then(r => JSON.stringify(r), e => String(e));
	assert.match(bad, /找不到助理/);
	const out = await delegate.execute("t2", { targetAgent: "开发助理", task: "请写一份小结", title: "小结", doneCriteria: "有结论" });
	const parsed = JSON.parse(out.content[0]?.text ?? "{}");
	assert.ok(parsed.delegationId);
	assert.equal(parsed.targetAgentId, target.id);
	assert.equal(phase(parsed.delegationId), "queued");

	const status = await tools.get("agent_delegation_status")!.execute("t3", { delegationId: parsed.delegationId });
	assert.ok(String(status.content[0]?.text).includes("queued"));
	const steer = await tools.get("agent_delegation_message")!.execute("t4", { delegationId: parsed.delegationId, text: "再补一句" });
	assert.ok(String(steer.content[0]?.text).includes("已"));
	const denied = await tools.get("agent_delegation_cancel")!.execute("t5", { delegationId: parsed.delegationId, abortTarget: false }).then(() => null, e => e as Error);
	assert.equal(denied, null, "同一调用方可以取消");
	assert.equal(phase(parsed.delegationId), "cancelled");
});

test("HTTP：委派列表、取消与续跑", async () => {
	const caller = agent(), target = agent("目标助理");
	const m = insertMessage({ agentId: target.id, conversationId: target.cid, role: "user", content: "派单" });
	const r = R.registerAgentReceipt({ agentId: caller.id, conversationId: caller.cid }, target.id, target.cid, m.id);
	R.markReceiptStarted(r.id);
	const list = await fetch(`${base}/api/agents/${caller.id}/delegations?conversationId=${caller.cid}&scope=caller`).then(x => x.json()) as { delegations: { id: string; phase: string; targetAgentName: string }[] };
	assert.equal(list.delegations.length, 1);
	assert.equal(list.delegations[0].targetAgentName, "目标助理");
	const cancel = await fetch(`${base}/api/delegations/${r.id}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	assert.equal(cancel.status, 200);
	assert.equal(phase(r.id), "cancelled");
	const resume = await fetch(`${base}/api/delegations/${r.id}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: "继续" }) });
	assert.equal(resume.status, 400, "已取消不可续跑");

	const r2 = pending(caller, target);
	R.markReceiptStarted(r2.id);
	R.onReceiptTargetError(target.id, target.cid, new Error("fetch failed"));
	const ok = await fetch(`${base}/api/delegations/${r2.id}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: "重试" }) });
	assert.equal(ok.status, 200);
	assert.equal((await ok.json() as any).delegation.phase, "queued");
	for (let i = 0; phase(r2.id) === "queued" && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 10));
	assert.ok(R.getAgentReceipt(r2.id)?.started_at);
	assert.ok(["running", "completed"].includes(phase(r2.id)!));
});

test("等待用户：tick 巡检与重启恢复都不得误结算", async () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	R.markDelegationWaitingUser(b.cid, "等待用户确认方案卡");
	assert.equal(phase(r.id), "waiting_user");
	R.setReceiptTargetBusyCheck(() => false);
	db.prepare("UPDATE agent_receipts SET started_at=?,last_activity_at=? WHERE id=?").run(now() - 120000, now() - 120000, r.id);
	await R.tickAgentReceipts(now());
	const afterTick = R.getAgentReceipt(r.id)!;
	assert.equal(afterTick.phase, "waiting_user", "巡检不得把等用户确认误判完成");
	assert.equal(afterTick.status, "pending");
	await R.resumeAgentReceipts();
	const afterResume = R.getAgentReceipt(r.id)!;
	assert.equal(afterResume.phase, "waiting_user", "重启恢复不得把等用户确认误判中断");
	assert.equal(afterResume.status, "pending");
	assert.equal(afterResume.outcome, null);
	R.setReceiptTargetBusyCheck(() => true);
});

test("失败收口：fireAgentReceipt 没给失败分类时自动补齐", () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	R.fireAgentReceipt(r.id, "error", "429 rate limit");
	const cur = R.getAgentReceipt(r.id)!;
	assert.equal(cur.phase, "failed");
	assert.equal(cur.status, "fired");
	assert.equal(cur.failure_class, "rate_limit");
	assert.match(cur.error ?? "", /429/);
	assert.ok(R.receiptPrompt(cur).includes("失败分类：rate_limit"));
});

test("内置工具：超限或非法状态时不往目标对话插脏消息", async () => {
	const caller = agent(), target = agent("目标助理B");
	const tools = fakePi(caller);
	const m = insertMessage({ agentId: target.id, conversationId: target.cid, role: "user", content: "派单" });
	const r = R.registerAgentReceipt({ agentId: caller.id, conversationId: caller.cid }, target.id, target.cid, m.id);
	R.markReceiptStarted(r.id);
	R.onReceiptTargetError(target.id, target.cid, new Error("network timeout"));
	const count = () => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?").get(target.cid) as { n: number }).n;
	const before = count();
	db.prepare("UPDATE agent_receipts SET phase='failed',retry_count=max_retries WHERE id=?").run(r.id);
	const overLimit = await tools.get("agent_delegation_message")!.execute("t1", { delegationId: r.id, text: "再来一次", mode: "resume" });
	assert.match(String(overLimit.content[0]?.text), /上限/);
	assert.equal(count(), before, "超限续跑零脏消息");
	assert.equal(phase(r.id), "failed");
	db.prepare("UPDATE agent_receipts SET phase='cancelled',retry_count=0 WHERE id=?").run(r.id);
	const illegal = await tools.get("agent_delegation_message")!.execute("t2", { delegationId: r.id, text: "打回返工", mode: "rework" });
	assert.match(String(illegal.content[0]?.text), /不能/);
	assert.equal(count(), before, "非法状态返工零脏消息");
	const resumeIllegal = await tools.get("agent_delegation_message")!.execute("t3", { delegationId: r.id, text: "续跑", mode: "resume" });
	assert.match(String(resumeIllegal.content[0]?.text), /不能/);
	assert.equal(count(), before, "已取消不可续跑且零脏消息");
});

test("回执摘要：跳过前置归档记录，保留末尾真正结论", () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	const noise = ["[Archived tool records: read(...)]", "调用参数原文：#0123456789", "调用参数原文：#abcdef0123", "- bash(...) -> ok (15000字)", "y".repeat(6000)].join("\n");
	insertMessage({ agentId: b.id, conversationId: b.cid, role: "assistant", status: "done", content: `${noise}\n最终结论：全量测试 37 项全过，无回归，可以合并。` });
	R.fireAgentReceipt(r.id, "done");
	const summary = R.getAgentReceipt(r.id)!.summary ?? "";
	assert.ok(summary.includes("最终结论"), "摘要必须保留末尾结论");
	assert.ok(!summary.includes("[Archived tool records"), "摘要不得包含归档记录行");
	assert.ok(!summary.includes("调用参数原文"), "摘要不得包含调用参数索引行");
	assert.ok(summary.length <= 2000);
});

test("活动心跳：5 秒内只写一次库，stalled 即使刚刷新过也立刻回进行中", () => {
	const a = agent(), b = agent();
	const r = pending(a, b);
	R.markReceiptStarted(r.id);
	R.resetDelegationTouchThrottle();
	const t0 = now();
	R.touchDelegationActivity(b.cid, t0);
	assert.equal(R.getAgentReceipt(r.id)!.last_activity_at, t0);
	R.touchDelegationActivity(b.cid, t0 + 2_000);
	assert.equal(R.getAgentReceipt(r.id)!.last_activity_at, t0, "5 秒内不重复写库");
	R.touchDelegationActivity(b.cid, t0 + 6_000);
	assert.equal(R.getAgentReceipt(r.id)!.last_activity_at, t0 + 6_000, "超过 5 秒正常刷新");

	// 被判 stalled 后，即使距离上次刷新不到 5 秒，也要立即恢复进行中
	db.prepare("UPDATE agent_receipts SET phase='stalled' WHERE id=?").run(r.id);
	R.touchDelegationActivity(b.cid, t0 + 7_000);
	assert.equal(phase(r.id), "running");
	assert.equal(R.getAgentReceipt(r.id)!.last_activity_at, t0 + 7_000);

	// waiting_user 同理：不是「进行中」，不参与节流
	R.markDelegationWaitingUser(b.cid, "等待确认");
	assert.equal(phase(r.id), "waiting_user");
	R.touchDelegationActivity(b.cid, t0 + 7_500);
	assert.equal(phase(r.id), "running");
	R.resetDelegationTouchThrottle();
});

test("现场摘要：工具消息正文为空时用 meta 给出可读描述", async () => {
	const caller = agent(), target = agent("目标助理");
	const tools = fakePi(caller);
	const r = pending(caller, target);
	insertMessage({ agentId: target.id, conversationId: target.cid, role: "assistant", content: "我先跑测试" });
	insertMessage({ agentId: target.id, conversationId: target.cid, role: "tool", content: "", meta: { toolName: "bash", summary: "跑定向测试", result: "全部通过" } });
	const out = await tools.get("agent_delegation_status")!.execute("s1", { delegationId: r.id });
	const text = String(out.content[0]?.text ?? "");
	assert.ok(text.includes("[工具] bash"), "工具消息不能是空白");
	assert.ok(text.includes("跑定向测试") && text.includes("全部通过"), "带出工具名与结果摘要");
	const parsed = JSON.parse(text) as { scene: { role: string; text: string }[] };
	assert.equal(parsed.scene.length, 2);
	assert.ok(parsed.scene.some(s => s.text === "我先跑测试"), "普通正文原样保留");
});

test("同链替代仅限原调用与目标，现场封口到本轮错误；工具保留失败建议和投递信息",async()=>{
	const a=agent(), b=agent(), c=agent();
	const make=(who:typeof a)=>{
		const origin=insertMessage({agentId:b.id,conversationId:b.cid,role:"user",content:"初次"});
		const r=R.registerAgentReceipt({agentId:who.id,conversationId:who.cid,correlationId:"chain"},b.id,b.cid,origin.id);
		insertMessage({agentId:b.id,conversationId:b.cid,role:"assistant",status:"error",meta:{error:"401 登录过期"}});
		R.fireAgentReceipt(r.id);
		return r;
	};
	const other=make(c), old=make(a);
	insertMessage({agentId:b.id,conversationId:b.cid,role:"user",content:"私人闲聊不应出现"});
	const tools=fakePi(a);
	const status=await tools.get("agent_delegation_status")!.execute("check",{ delegationId:old.id });
	const body=JSON.parse(status.content[0].text!);
	assert.equal(body.executionGen,1);
	assert.match(body.advice,/登录/);
	assert.match(body.error,/401/);
	assert.match(JSON.stringify(body.scene),/401/);
	assert.doesNotMatch(JSON.stringify(body.scene),/私人闲聊/);
	const count=()=>db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id=?").get(b.cid)?.n;
	const prev=count();
	const send=(extra:Record<string,unknown>)=>tools.get("agent_delegate")!.execute("go",{targetAgent:b.id,task:"继续做",...extra});
	await send({supersedesDelegationId:other.id});
	assert.equal(count(),prev);
	const next=JSON.parse((await send({correlationId:"chain"})).content[0].text!);
	assert.ok(next.delegationId);
	assert.equal(R.getAgentReceipt(old.id)?.superseded_by,next.delegationId);
	assert.equal(R.getAgentReceipt(old.id)?.phase,"failed");
	assert.equal(R.getAgentReceipt(other.id)?.superseded_by,null);
});
