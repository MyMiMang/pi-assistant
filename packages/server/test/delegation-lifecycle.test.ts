import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createConversation } from "../src/conversations.ts";
import { db, now, uid } from "../src/db.ts";
import { getMessage, insertMessage } from "../src/messages.ts";
import { requests } from "../src/requests.ts";
import * as projects from "../src/chat-projects/store.ts";
import * as R from "../src/agent-receipts.ts";
import { DEFAULT_STALL_MS, delegationFailureAdvice } from "../src/agent-delegation-fsm.ts";
import { bus } from "../src/bus.ts";
import { bindSession } from "../src/agent-runtime/bind-session.ts";
import { migrateDelegations } from "../src/agent-runtime/delegation-store.ts";

function actor() {
	const agentId = uid("test");
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agentId, agentId, "A", "#000", now());
	return { agentId, conversationId: createConversation(agentId, "测试").id };
}
function fixture(target = actor(), caller = actor()) {
	const source = insertMessage({ ...target, role: "user", content: "做事" });
	const start = R.registerAgentReceipt(caller, target.agentId, target.conversationId, source.id);
	const get = () => R.getAgentReceipt(start.id)!;
	const settle = () => R.onReceiptTargetSettled(target.agentId, target.conversationId, false);
	return { id: start.id, get, settle, target, caller, cid: target.conversationId, source: source.id };
}
const plan = { goal: "做测试", stages: [], deliverables: "报告", doneCriteria: "完成" } as unknown as Parameters<typeof projects.proposeChatPlan>[0]["plan"];
const run = () => {
	const f = fixture();
	R.markReceiptStarted(f.id);
	return f;
};
const originalBusyCheck = R.setReceiptTargetBusyCheck(() => false);
const originalDeliverer = R.setReceiptDeliverer(() => {});
after(() => {
	R.setReceiptDeliverer(originalDeliverer);
	R.setReceiptTargetBusyCheck(originalBusyCheck);
});
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("非法转换、迟到启动、重复结算均零写入；旧库撕裂按 outcome 幂等修复，不重投", async () => {
	const f = fixture();
	const before = f.get();
	assert.equal(R.fireAgentReceipt(f.id, "error", "x", "running"), false);
	assert.deepEqual(f.get(), before);
	R.fireAgentReceipt(f.id, "error", "401");
	await flush();
	const done = f.get();
	R.markReceiptStarted(f.id);
	R.markReceiptStarted(f.id, 1);
	assert.equal(R.fireAgentReceipt(f.id, "done"), false);
	assert.deepEqual(f.get(), done);
	db.prepare("UPDATE agent_receipts SET phase='running' WHERE id=?").run(f.id);
	migrateDelegations();
	const healed = f.get();
	assert.equal(healed.phase, "failed");
	assert.equal(healed.delivery_status, "delivered");
	migrateDelegations();
	assert.deepEqual(f.get(), healed);
	assert.match(delegationFailureAdvice("context_overflow")!, /上下文/);
});

test("旧代启动/失败/投递迟到不能改变新代，通知按轮次去重", async t => {
	const f = run();
	let release!: () => void;
	const prompts: string[] = [];
	const previous = R.setReceiptDeliverer(async (r, p) => {
		prompts.push(p);
		if (r.execution_gen === 1) await new Promise<void>(resolve => { release = resolve; });
	});
	t.after(() => { R.setReceiptDeliverer(previous); });
	R.fireAgentReceipt(f.id, "error", "401");
	const m = insertMessage({ ...f.target, role: "user", content: "已修复" });
	R.reopenDelegation(f.id, "resume", m.id);
	const next = f.get();
	assert.equal(next.phase, "queued");
	assert.equal(next.execution_gen, 2);
	assert.equal(next.delivery_attempts, 0);
	for (const k of ["delivery_status","delivered_at","last_delivery_error","started_at","terminal_message_id","handled_at","next_delivery_at"] as const) assert.equal(next[k], null);
	R.markReceiptStarted(f.id, 1);
	assert.equal(R.fireAgentReceipt(f.id, "error", "旧失败", "failed", 1), false);
	assert.deepEqual(f.get(), next);
	R.touchDelegationActivity(f.cid, now(), m.id);
	assert.equal(f.get().phase, "running");
	const answer = insertMessage({ ...f.target, role: "assistant", content: "新结果" });
	f.settle();
	await flush();
	const final = f.get();
	assert.equal(final.terminal_message_id, answer.id);
	assert.equal(final.delivery_status, "delivered");
	assert.equal(final.delivery_attempts, 1);
	release();
	await flush();
	assert.deepEqual(f.get(), final);
	assert.match(prompts[0], /第 1 轮/);
	assert.match(prompts[1], /第 2 轮/);
});

test("上一轮执行、排队插话、普通进度彼此隔离；tool_update 计心跳，二次卡住可再次提醒", async t => {
	const a = run(), b = fixture(a.target);
	const last = now() - DEFAULT_STALL_MS - 5000;
	const old = () => db.prepare("UPDATE agent_receipts SET last_activity_at=? WHERE id=?").run(last, a.id);
	old();
	const previousBusy = R.setReceiptTargetBusyCheck(() => true);
	const seen: string[] = [];
	const previousDeliver = R.setReceiptDeliverer((r,p) => { if (r.id === a.id) seen.push(p); });
	t.after(() => {
		R.setReceiptDeliverer(previousDeliver);
		R.setReceiptTargetBusyCheck(previousBusy);
	});
	await R.tickAgentReceipts();
	assert.equal(a.get().phase, "stalled");
	let event!: (e: unknown) => void;
	const un = bindSession({ sessionId: "fake", subscribe(fn: typeof event) { event = fn; return () => {}; } } as never,
		a.target.agentId, a.cid, null, () => {});
	event({ type: "tool_execution_update", toolName: "long", toolCallId: "1" });
	un();
	assert.equal(a.get().phase, "running");
	assert.equal(a.get().stalled_notified_at, null);
	old();
	await R.tickAgentReceipts();
	assert.equal(seen.length, 2);
	assert.equal(b.get().phase, "queued");
	insertMessage({ ...a.target, role: "assistant", content: "任务一完成", meta:{turnSource:a.source} });
	a.settle();
	assert.equal(a.get().phase, "completed");
	assert.equal(b.get().phase, "queued");
	R.cancelAgentReceipt(b.id);
});

test("旧任务及旧方案不挡最终错误；重试和整理已取代的错误不覆盖正常结论", () => {
	const target = actor();
	projects.proposeChatPlan({ ...target, title: "旧方案", plan });
	const f = runFor(target);
	db.prepare("INSERT INTO bg_jobs(id,agent_id,conversation_id,command,status,started_at) VALUES(?,?,?,?,'running',?)")
		.run(uid("job"),target.agentId,f.cid,"test",now());
	const err = insertMessage({ ...target, role: "assistant", status: "error", meta: { error: "401 auth" } });
	f.settle();
	assert.equal(f.get().phase,"failed");
	assert.equal(f.get().terminal_message_id,err.id);
	const g = run();
	insertMessage({ ...g.target, role: "assistant", content: "最终回复" });
	for (const extra of [{ retried: true },{ supersededByCompaction: true }])
		insertMessage({ ...g.target, role: "assistant", status: "error", meta: { error: "已恢复", ...extra } });
	g.settle();
	assert.equal(g.get().phase,"completed");
	const h = run();
	insertMessage({ ...h.target, role: "tool", status: "error", meta: { result: "操作失败" } });
	h.settle();
	assert.equal(h.get().phase,"failed");
});

function runFor(target: ReturnType<typeof actor>) {
	const f = fixture(target);
	R.markReceiptStarted(f.id);
	return f;
}

test("审批和问题独立关联卡片；驳回不取消整单，旧回答、无关活动不解锁", async () => {
	const f = run();
	const question = requests.question(f.target.agentId,null,"怎么做",[],true,f.cid);
	const q = f.get();
	assert.equal(q.waiting_kind,"question");
	assert.equal(getMessage(q.waiting_card_message_id!)!.meta.requestId,q.waiting_ref_id);
	const approval = requests.approval(f.target.agentId,null,"bash",{},"test","high",f.cid);
	R.touchDelegationActivity(f.cid);
	assert.equal(f.get().phase,"waiting_user");
	requests.resolve(q.waiting_ref_id!,{answer:"可以"},"local");
	await question;
	assert.equal(f.get().waiting_kind,"approval");
	assert.equal(requests.resolve(q.waiting_ref_id!,{},"local").ok,false);
	const second = f.get();
	assert.equal(getMessage(second.waiting_card_message_id!)!.meta.requestId, second.waiting_ref_id);
	requests.resolve(second.waiting_ref_id!,{ approved:false },"local");
	await approval;
	assert.equal(f.get().phase,"running");
	assert.equal(f.get().waiting_ref_id,null);
	R.cancelAgentReceipt(f.id);
});

test("真实方案跨重启保留；委派不能冒充确认；修订、替换、拒绝和关闭联动", async () => {
	const f = run();
	const propose = (projectId?:string) => projects.proposeChatPlan({ ...f.target, title:"方案", plan, projectId }).project;
	const p = propose();
	assert.equal(f.get().waiting_kind,"chat_project");
	assert.equal(f.get().waiting_card_message_id,p.card_message_id);
	await R.resumeAgentReceipts();
	assert.equal(f.get().phase,"waiting_user");
	insertMessage({ ...f.target, role:"user",content:"同意", meta:{ delegated:true } });
	assert.equal(projects.userRepliedToCard(p),false);
	projects.confirmChatProject(f.cid,p.id);
	assert.equal(f.get().phase,"running");
	propose(p.id);
	const revised = propose(p.id);
	assert.equal(f.get().waiting_card_message_id,revised.card_message_id);
	projects.dismissChatProject(f.cid,p.id);
	assert.equal(f.get().phase,"running");
	projects.stopChatProject(f.cid,p.id);
	assert.equal(f.get().phase,"interrupted");
	const g = run();
	const other = projects.proposeChatPlan({ ...g.target, title:"另一个",plan }).project;
	projects.closeChatProject(g.cid,other.id);
	assert.equal(g.get().phase,"cancelled");
});

test("过期提问变中断，已落地的最终结论在重启恢复时保留；旧失败不被误修成成功", async () => {
	const f = run(), g = run();
	void requests.question(f.target.agentId,null,"需要用户",[],false,f.cid);
	assert.equal(f.get().phase,"waiting_user");
	requests.expireStale();
	insertMessage({ ...g.target, role:"assistant",content:"重启前结论" });
	await R.resumeAgentReceipts();
	assert.equal(f.get().phase,"interrupted");
	assert.equal(g.get().phase,"completed");
	assert.equal(g.get().summary,"重启前结论");
});

test("WS 委派快照全字段、版本严格递增；终态之后无关聊天不污染摘要", async () => {
	const events: any[] = [];
	const off = bus.on(e => { if (e.type === "agent_receipt.updated") events.push(e); });
	const f = run();
	R.fireAgentReceipt(f.id,"error","context length");
	await flush();
	off();
	const own = events.filter(e=>e.delegationId === f.id);
	assert.ok(own.length >= 4);
	for (const [i,e] of own.entries()) {
		assert.ok(e.stateVersion > (own[i-1]?.stateVersion ?? 0));
		assert.equal(e.executionGen,1);
		assert.equal(e.delegation.sourceMessageId,f.source);
		assert.equal(e.delegation.stateVersion,e.receipt.state_version);
		assert.equal(e.delegation.phase,e.phase);
		assert.equal(e.targetConversationId,f.cid);
	}
	assert.match(own.at(-1).delegation.advice,/上下文/);
});


test("上一轮后台作业不能挡住新结果；同一对话两笔执行只等各自的依赖", async () => {
	const { linkWork } = await import("../src/agent-runtime/delegation-evidence.ts");
	const a = run(), b = runFor(a.target);
	const job = (start: number) => {
		const id = uid("job");
		db.prepare("INSERT INTO bg_jobs(id,agent_id,conversation_id,command,status,started_at) VALUES(?,?,?,'test','running',?)")
			.run(id,a.target.agentId,a.cid,start);
		return id;
	};
	job(now() - 20000);
	const active = job(now());
	linkWork(a.cid,active,a.source);
	for (const f of [a,b]) {
		insertMessage({ ...f.target, role:"assistant", content:f.id, meta:{turnSource:f.source} });
		R.onReceiptTargetSettled(f.target.agentId,f.cid,false,f.source);
	}
	assert.equal(a.get().status,"pending");
	assert.equal(b.get().phase,"completed");
	assert.equal(b.get().summary,b.id);
	db.prepare("UPDATE bg_jobs SET status='done' WHERE id=?").run(active);
	a.settle();
	assert.equal(a.get().phase,"completed");
});

test("执行终止、无关用户输入与晚到的旧卡片不能泄漏到下一单的现场", async () => {
	const f = run();
	const other = insertMessage({...f.target,role:"user",content:"无关消息"});
	insertMessage({...f.target,role:"assistant",content:"私人回复",meta:{turnSource:other.id}});
	insertMessage({...f.target,role:"assistant",content:"另一个未关联回复"});
	f.settle();
	assert.equal(f.get().phase,"failed");
	assert.doesNotMatch(f.get().summary!,/私人|无关|未关联/);
});

test("重启只恢复原目标对话，已完工、未启动和失败的执行不重跑", async () => {
	const f = run(), g = fixture(), h = run();
	createConversation(f.target.agentId,"另一个对话");
	insertMessage({...h.target,role:"assistant",status:"error",meta:{error:"401"}});
	const calls:string[] = [];
	await R.resumeAgentReceipts(r => {
		calls.push(r.target_conversation_id);
		return Promise.resolve("none");
	});
	assert.deepEqual(calls,[f.cid]);
	assert.equal(f.get().phase,"interrupted");
	assert.equal(g.get().phase,"interrupted");
	assert.equal(h.get().phase,"failed");
});

test("同轮消费两条委派后报错，两条均失败，阶段性正文不能当作成功", async () => {
	const { TurnInputs } = await import("../src/agent-runtime/turn-inputs.ts");
	const { INTERJECTION_PREFIX } = await import("../src/pi-adapter/index.ts");
	const first = fixture(), inputs = new TurnInputs(first.cid, []);
	inputs.stage(first.source, "一", false);
	inputs.start("一");
	insertMessage({ ...first.target, role: "assistant", content: "第一项的阶段性输出", meta: { turnSource: first.source } });
	const second = fixture(first.target);
	inputs.stage(second.source, "二", true);
	inputs.start(INTERJECTION_PREFIX + "\n二");
	assert.equal(first.get().phase, "running");
	assert.equal(second.get().phase, "running");
	const error = "模型流意外断开";
	inputs.settle(first.target.agentId, false, false, error);
	for (const f of [first, second]) {
		assert.equal(f.get().phase, "failed");
		assert.equal(f.get().error, error);
	}

	const next = fixture(first.target);
	inputs.stage(next.source, "三", false);
	inputs.settle(next.target.agentId, false, false, error);
	assert.equal(next.get().phase, "failed");
	assert.equal(next.get().error, error);
});

test("方案确认后唤醒失败，原卡解除等待且本代明确中断", async t => {
	const { Hono } = await import("hono");
	const { mountChatProjectRoutes } = await import("../src/routes/chat-projects.ts");
	const { runtime } = await import("../src/runtime.ts");
	const f = run();
	const p = projects.proposeChatPlan({ ...f.target,title:"核验唤醒",plan }).project;
	const app = new Hono<import("../src/routes/common.ts").Env>();
	mountChatProjectRoutes(app);
	t.mock.method(runtime(f.target.agentId,f.cid),"nudge",async () => false);
	const res = await app.request("/api/conversations/"+f.cid+"/projects/"+p.id+"/confirm",{method:"POST"});
	assert.equal(res.status,200);
	await flush();
	assert.equal(f.get().phase,"interrupted");
	assert.match(f.get().error!,/没有恢复执行/);
	assert.equal(f.get().waiting_ref_id,null);
});

test("老库未记 waiting_ref_id 的真实过期问题也要解除；旧代提醒不得恢复",async()=>{
	const f=run();
	void requests.question(f.target.agentId,null,"过期问题",[],false,f.cid);
	db.prepare("UPDATE agent_receipts SET waiting_ref_id=NULL,waiting_kind=NULL,waiting_card_message_id=NULL WHERE id=?").run(f.id);
	requests.expireStale();
	await R.resumeAgentReceipts();
	assert.equal(f.get().phase,"interrupted");
});
test("未入队的启动请求无响应不能因目标忙永久挂起；真实排队仍不提前结算",async t=>{
	const previous = R.setReceiptTargetBusyCheck(() => true);
	t.after(() => { R.setReceiptTargetBusyCheck(previous); });
	const a=fixture(), b=fixture(a.target);
	db.prepare("UPDATE messages SET meta=? WHERE id=?").run(JSON.stringify({delivery:"queued"}),b.source);
	await R.tickAgentReceipts(now()+61000);
	assert.equal(a.get().phase,"failed");
	assert.equal(b.get().phase,"queued");
	R.cancelAgentReceipt(b.id);
});

test("上轮 settled 不得清掉尚未 user_start 的委派；后续独立消费后才结算",async()=>{
	const {TurnInputs}=await import("../src/agent-runtime/turn-inputs.ts");
	const {INTERJECTION_PREFIX}=await import("../src/pi-adapter/index.ts");
	const first=fixture(), second=fixture(first.target);
	const queue:string[]=[];
	const inputs=new TurnInputs(first.cid,queue);
	inputs.stage(first.source,"一",false);
	inputs.start("一");
	inputs.stage(second.source,"二",true);
	insertMessage({...first.target,role:"assistant",content:"一的结果",meta:{turnSource:first.source}});
	inputs.settle(first.target.agentId,false);
	assert.equal(first.get().phase,"completed");
	assert.equal(second.get().phase,"queued");
	assert.equal(second.get().started_at,null);
	assert.deepEqual(queue,[second.source]);
	inputs.start(INTERJECTION_PREFIX+"\\n二");
	assert.equal(second.get().phase,"running");
	insertMessage({...second.target,role:"assistant",content:"二的结果",meta:{turnSource:second.source}});
	inputs.settle(second.target.agentId,false);
	assert.equal(second.get().summary,"二的结果");
	assert.equal(first.get().summary,"一的结果");
});

test("用户另起一轮修改并在聊天中确认原方案：换卡仍属原委派，确认接回当前回合，不再发送", async () => {
	const { chatProjectTools } = await import("../src/chat-projects/tools.ts");
	const { TurnInputs } = await import("../src/agent-runtime/turn-inputs.ts");
	const { setTurnSourceReader } = await import("../src/agent-runtime/delegation-store.ts");
	const f = run();
	const first = projects.proposeChatPlan({ ...f.target, title: "原方案", plan }).project;
	const inputs = new TurnInputs(f.cid, []);
	const say = (content: string) => {
		const m = insertMessage({ ...f.target, role: "user", content });
		inputs.stage(m.id, content, false);
		inputs.start(content);
	};
	const previous = setTurnSourceReader(cid => cid === f.cid ? inputs.source : undefined);
	try {
		say("请改一下方案");
		const changed = projects.proposeChatPlan({ ...f.target, title: "修订", plan, projectId: first.id }).project;
		assert.notEqual(changed.card_message_id, first.card_message_id);
		assert.equal(f.get().waiting_card_message_id, changed.card_message_id);
		inputs.settle(f.target.agentId, false);
		say("就这么干");
		type Def = { name: string; execute(id:string, p:{projectId:string}):Promise<unknown> };
		const tools = new Map<string, Def>();
		chatProjectTools(f.target.agentId, f.cid, { continueSource: mid => inputs.continueSource(mid) })({
			registerTool(d) { const tool = d as Def; tools.set(tool.name, tool); },
		});
		await tools.get("chat_project_start")!.execute("confirm", { projectId: first.id });
		assert.equal(inputs.source, f.source);
		assert.equal(f.get().phase, "running");
		insertMessage({ ...f.target, role:"assistant", content:"已按新方案交付", meta:{turnSource:inputs.source} });
		inputs.settle(f.target.agentId, false);
		assert.equal(f.get().phase, "completed");
		assert.equal(f.get().summary, "已按新方案交付");
		assert.equal(f.get().execution_gen, 1);
	} finally { setTurnSourceReader(previous); }
});
