/** Pi 1.7 异步 prompt preflight：真实会话/运行时 + 离线 Mock，仅暂停公开鉴权检查。 */
import "./setup.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createConversation } from "../src/conversations.ts";
import { db, now } from "../src/db.ts";
import { ForkError, forkConversation } from "../src/fork.ts";
import { getMessage, insertMessage } from "../src/messages.ts";
import { initModels, models } from "../src/models.ts";
import { runtime } from "../src/runtime.ts";
import { isSessionBusy, promptSession, recallQueuedSteer, subscribeSession, triggerHidden, type AgentSession } from "../src/pi-adapter/index.ts";
import { hasActiveContextRun } from "../src/pi-adapter/context-ownership.ts";
import { BG_CUSTOM_TYPE, sendBgResult } from "../src/pi-adapter/bg-shell.ts";
import { MOCK_MODEL, MOCK_PROVIDER, registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

await initModels(memoryCredentialStore());
await registerMockProvider(models);
let serial = 0;

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>(r => { resolve = r; });
	return { promise, resolve };
}

async function waitForIdle(r: { busy: boolean }) {
	const deadline = Date.now() + 10_000;
	while (r.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
	assert.equal(r.busy, false, "轮次应在离线 Mock 下正常结束");
}

async function fixture(t: TestContext) {
	const agentId = `preflight-${++serial}`;
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?,?,?,?,?)")
		.run(agentId, "preflight 测试", "A", "#000", now(), MOCK_PROVIDER, MOCK_MODEL);
	const conversationId = createConversation(agentId, "preflight").id;
	const r = runtime(agentId, conversationId);
	const session = await r.ensure();
	assert.ok(session);
	t.after(() => r.detachSession());
	const user = (content: string) => insertMessage({ agentId, conversationId, role: "user", content });
	return { r, session, user, conversationId };
}

/** 强制 SDK 的公开 checkAuth 挂起，让测试不依赖机器速度或几毫秒的偶然窗口。 */
function holdPreflight(t: TestContext, session: AgentSession, fail = false) {
	let release!: () => void, enter!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const entered = new Promise<void>(resolve => { enter = resolve; });
	const checkAuth = session.modelRuntime.checkAuth.bind(session.modelRuntime);
	const configured = t.mock.method(session.modelRuntime, "hasConfiguredAuth", () => false);
	const auth = t.mock.method(session.modelRuntime, "checkAuth", async (...args: Parameters<typeof checkAuth>) => {
		enter();
		await gate;
		if (fail) throw new Error("synthetic preflight failure");
		return checkAuth(...args);
	});
	t.after(release);
	return { entered, release, restore: () => { configured.mock.restore(); auth.mock.restore(); } };
}

test("send started 即忙；preflight 连发走 steer、FIFO 独立映射，撤回保留隐藏/后台队列", { timeout: 20_000 }, async t => {
	const { r, session, user, conversationId } = await fixture(t);
	// 先建一个真实落盘锚点，用于验证 preflight 窗口的 fork 忙状态保护。
	const anchor = user("历史锚点");
	assert.equal(await r.send(anchor.content, undefined, { messageId: anchor.id }), "started");
	await waitForIdle(r);
	assert.equal(typeof getMessage(anchor.id)!.meta.piEntryId, "string");

	const gate = holdPreflight(t, session);
	const settledBusy: boolean[] = [];
	const errors: string[] = [];
	t.after(subscribeSession(session, event => {
		if (event.type === "settled") settledBusy.push(r.busy || isSessionBusy(session) || hasActiveContextRun(session));
		if (event.type === "assistant_end" && event.error) errors.push(event.error);
	}));
	const steer = t.mock.method(session, "steer");
	const custom = t.mock.method(session, "sendCustomMessage");
	const first = user("同文连发");
	assert.equal(await r.send(first.content, undefined, { messageId: first.id }), "started");
	// 这里不等待 streaming，也不先等待 gate：send 返回后的同步观察即为 true。
	assert.equal(r.busy, true);
	assert.equal(isSessionBusy(session), true);
	assert.equal(hasActiveContextRun(session), true);
	assert.equal(session.isStreaming, false);
	await gate.entered;
	assert.equal(r.releaseIfIdle(Infinity), false, "preflight 不能被当作空闲驱逐");
	assert.throws(() => forkConversation({ conversationId, messageId: anchor.id }), e => e instanceof ForkError && e.code === "fork_busy");
	await assert.rejects(r.compact(), /助理正在工作/);

	const second = user("同文连发");
	assert.equal(await r.send(second.content, undefined, { messageId: second.id }), "steered");
	assert.equal(steer.mock.callCount(), 0, "尚未通过预检，不向未运行的 SDK 塞消息");
	assert.equal(session.isStreaming, false);
	assert.equal(getMessage(second.id)!.meta.piEntryId, undefined, "插话尚未送达");
	assert.equal(getMessage(second.id)!.meta.delivery, "queued");
	const hidden = triggerHidden(session, "preflight-hidden", "隐藏跟进");
	const bg = sendBgResult(session, "shell-result");
	assert.equal(custom.mock.callCount(), 0, "preflight 中 custom 消息不能抢起新轮次");
	const recalled = promptSession(session, "待撤回插话");
	assert.equal(recallQueuedSteer(session, "待撤回插话"), true);
	assert.equal(recallQueuedSteer(session, "待撤回插话"), false, "只撤回一次");
	assert.equal(session.isStreaming, false);
	assert.equal(isSessionBusy(session), true);

	gate.release();
	await Promise.all([hidden, bg, recalled]);
	assert.equal(steer.mock.callCount(), 1, "真正开始后只转交未撤回的插话，不再发新 prompt");
	assert.equal(custom.mock.callCount(), 2);
	await waitForIdle(r);
	assert.equal(session.isStreaming, false);
	assert.equal(isSessionBusy(session), false);
	assert.equal(hasActiveContextRun(session), false);
	assert.deepEqual(settledBusy, [false], "只在删除 active run 后发出最终 settled");
	assert.deepEqual(errors, []);
	const entries = session.sessionManager.getEntries();
	const firstId = getMessage(first.id)!.meta.piEntryId;
	const secondId = getMessage(second.id)!.meta.piEntryId;
	assert.equal(typeof firstId, "string");
	assert.equal(typeof secondId, "string");
	assert.notEqual(firstId, secondId);
	const firstIndex = entries.findIndex(e => e.id === firstId);
	const secondIndex = entries.findIndex(e => e.id === secondId);
	assert.ok(firstIndex >= 0 && secondIndex > firstIndex, "同文本按发送顺序各自映射，不共用 entry");
	assert.equal(getMessage(second.id)!.meta.delivery, "delivered");
	assert.doesNotMatch(JSON.stringify(session.messages), /待撤回插话/);
	assert.equal(session.messages.some(m => m.role === "assistant" && m.content.some(c => c.type === "toolCall")), false, "纯队列样本不应触发 Mock 工具场景");
	for (const customType of ["preflight-hidden", BG_CUSTOM_TYPE]) {
		assert.equal(session.messages.filter(m => m.role === "custom" && m.customType === customType).length, 1, "撤回用户插话不丢后台/隐藏消息");
	}
	assert.deepEqual(db.prepare("SELECT content FROM messages WHERE conversation_id = ? AND status = 'error'").all(conversationId), [], "没有 Agent is already processing 或其他异步发送错误");
});

test("prompt 同步占位；preflight 失败也释放 busy，随后可正常发送", { timeout: 20_000 }, async t => {
	const { session } = await fixture(t);
	const gate = holdPreflight(t, session, true);
	const pending = promptSession(session, "预检失败样本");
	assert.equal(isSessionBusy(session), true, "入口任何 await 前已注册 active run");
	assert.equal(session.isStreaming, false);
	const rejected = assert.rejects(pending, /synthetic preflight failure/);
	await gate.entered;
	gate.release();
	await rejected;
	assert.equal(isSessionBusy(session), false);
	assert.equal(hasActiveContextRun(session), false);
	gate.restore();
	await promptSession(session, "失败后的正常请求");
	assert.equal(isSessionBusy(session), false);
	assert.ok(session.messages.some(m => m.role === "assistant" && m.stopReason === "stop"));
});

test("委派预检失败与忙时插话拒绝各自失败，不能先报成功或误伤另一单", {timeout:20000},async t=>{
	const {r,session,conversationId,user}=await fixture(t);
	const R=await import("../src/agent-receipts.ts");
	const caller={agentId:"fake-caller",conversationId:"fake-conversation"};
	const send=async(text:string)=>{
		const m=user(text);
		const row=R.registerAgentReceipt(caller,r.id,conversationId,m.id);
		const p=r.send(text,[],{messageId:m.id,delegated:true});
		R.observeReceiptSend(row.id,p);
		await p;
		return ()=>R.getAgentReceipt(row.id)!;
	};
	const gate=holdPreflight(t,session,true);
	const first=await send("预检会报错");
	await gate.entered;
	const queued=await send("不能在预检失败后悄悄排进下一轮");
	assert.equal(queued().status,"pending");
	gate.release();
	await waitForIdle(r);
	assert.equal(first().phase,"failed");
	assert.match(first().error!,/synthetic preflight failure/);
	assert.equal(queued().phase,"failed");
	gate.restore();

	const next=holdPreflight(t,session);
	const active=await send("应正常完成的委派");
	await next.entered;
	const attempted=barrier();
	const steer=t.mock.method(session,"steer",async()=>{attempted.resolve();throw new DOMException("steer rejected", "AbortError");});
	const second=await send("插话报错");
	next.release();
	await attempted.promise;
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(second().phase,"failed");
	assert.match(second().error!,/steer rejected/);
	assert.equal(active().status,"pending");
	steer.mock.restore();
	await waitForIdle(r);
	next.restore();
	assert.equal(active().phase,"completed");
	assert.doesNotMatch(JSON.stringify(session.messages),/不能在预检失败后/);
});

test("回执排队不是送达，用户停止后返回未送达，不能残留到下一轮", {timeout:20000}, async t => {
	const {r,session,user}=await fixture(t);
	const gate=holdPreflight(t,session);
	const m=user("第一条");
	await r.send(m.content,[],{messageId:m.id});
	await gate.entered;
	let done = false;
	const queued = user("排队待停止");
	assert.equal(await r.send(queued.content, [], { messageId: queued.id }), "steered");
	const delivery = r.nudge("尚未进入上下文的回执",{ confirmDelivery:true }).then(ok => { done=true; return ok; });
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(done,false);
	const stop = r.abort({scope:"conversation"});
	gate.release();
	await stop;
	assert.equal(await delivery,false);
	gate.restore();
	await waitForIdle(r);
	assert.equal(getMessage(queued.id)!.meta.delivery, "stopped");
	assert.doesNotMatch(JSON.stringify(session.messages),/尚未进入上下文的回执|排队待停止/);
});

test("目标对话正等自由文本：派单文字不能作为用户答案", {timeout:20000},async t=>{
	const {r,session,user,conversationId}=await fixture(t);
	const {requests}=await import("../src/requests.ts");
	const gate=holdPreflight(t,session);
	const first=user("开始");
	await r.send(first.content,[],{messageId:first.id});
	await gate.entered;
	const q=requests.question(r.id,null,"请输入",[],true,conversationId);
	const id=requests.pendingQuestionId(conversationId,"请输入")!;
	const m=user("我的派单");
	await r.send(m.content,[],{messageId:m.id,delegated:true});
	assert.equal(requests.pendingQuestionId(conversationId,"请输入"),id);
	assert.equal(requests.resolve(id,{answer:"真实用户"},"local").ok,true);
	assert.equal((await q).answer,"真实用户");
	gate.release();
	await waitForIdle(r);
});

test("HTTP：整理已占位但 SDK 尚未置忙时，拒绝抢发并能真正取消", { timeout: 15000 }, async t => {
	const { Hono } = await import("hono");
	const { mountCompactionRoutes } = await import("../src/routes/compaction.ts");
	const { mountAgentMessageRoutes } = await import("../src/routes/agent-messages.ts");
	const app = new Hono<import("../src/routes/common.ts").Env>();
	mountCompactionRoutes(app);
	mountAgentMessageRoutes(app);
	const { session, r, conversationId } = await fixture(t);
	for (let i = 0; i < 4; i++) session.sessionManager.appendMessage({ role: "user", content: "历史".repeat(12000), timestamp: now() });
	session.refreshContext();
	const entered = barrier(), gate = barrier();
	const compact = session.compact.bind(session);
	t.mock.method(session, "compact", async (...args: Parameters<typeof compact>) => {
		entered.resolve();
		await gate.promise;
		return compact(...args);
	});
	const url = `/api/conversations/${conversationId}/compact`;
	const request = app.request(url, { method: "POST", body: "{}" });
	await entered.promise;
	try {
		assert.equal(session.isCompacting, false);
		assert.equal(isSessionBusy(session), true);
		const send = await app.request(`/api/agents/${r.id}/messages`, { method: "POST", body: JSON.stringify({ text: "不能入库", conversationId }) });
		assert.equal(send.status, 409);
		assert.match(await send.text(), /正在整理/);
		assert.equal(db.prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user'").get(conversationId), undefined);
		assert.equal((await app.request(url + "/cancel", { method: "POST" })).status, 200);
	} finally { gate.resolve(); }
	const response = await request;
	assert.equal(response.status, 400);
	assert.match(await response.text(), /整理已取消/);
	assert.equal(isSessionBusy(session), false);
	assert.equal(session.sessionManager.getBranch().some(e => e.type === "compaction"), false);
});

async function notifyHelper(id: string, cid: string, eventId: string) {
	const { subagentDriver } = await import("../src/agent-runtime/subagent-driver.ts");
	return subagentDriver.notify({
		id: "fixture-helper", agent_id: id, conversation_id: cid, task: "测试通知", result_summary: "已校验",
	} as import("../src/subagents.ts").Subagent, {
		id: eventId, subagent_id: "fixture-helper", kind: "done", reason: "", created_at: now(), delivered_at: null, generation: 1,
	});
}

test("预检失败：普通唤醒、确认回执、后台结果和帮手事件均不得误报成功或漏到下轮", { timeout: 15000 }, async t => {
	const { r, session, conversationId, user } = await fixture(t);
	const gate = holdPreflight(t, session, true);
	const m = user("模拟鉴权拒绝");
	await r.send(m.content, [], { messageId: m.id });
	await gate.entered;
	const custom = t.mock.method(session, "sendCustomMessage"), steer = t.mock.method(session, "steer");
	const wake = r.nudge("持久等待通知");
	const receipt = r.nudge("委派回执通知", { confirmDelivery: true });
	const bg = r.deliverBgResult("后台结果通知");
	const helper = assert.rejects(notifyHelper(r.id, conversationId, "cannot-deliver"), /preflight failure|未送达/);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(custom.mock.callCount() + steer.mock.callCount(), 0);
	gate.release();
	assert.equal(await wake, false);
	assert.equal(await receipt, false);
	await Promise.all([bg, helper]);
	await waitForIdle(r);
	gate.restore();
	assert.equal(custom.mock.callCount() + steer.mock.callCount(), 0);
	assert.equal(db.prepare("SELECT status FROM agents WHERE id=?").get(r.id)?.status, "idle");
	assert.ok(db.prepare("SELECT id FROM messages WHERE conversation_id=? AND status='error'").get(conversationId));
	await promptSession(session, "正常对话");
	assert.doesNotMatch(JSON.stringify(session.messages), /持久等待通知|委派回执通知|后台结果通知|cannot-deliver/);
});

test("准入整理只出错误卡、没提交输入时不算唤醒；可重试，后台结果有明确错误", { timeout: 15000 }, async t => {
	const { r, session, conversationId } = await fixture(t);
	const { CompactionCardError } = await import("../src/pi-adapter/compaction-fallback.ts");
	const original = session.model!.contextWindow;
	session.model!.contextWindow = 1024;
	const compact = t.mock.method(session, "compact", async () => { throw new CompactionCardError("整理失败"); });
	const custom = t.mock.method(session, "sendCustomMessage");
	try {
		assert.equal(await r.nudge("等".repeat(6000)), false);
		assert.equal(await r.nudge("回".repeat(6000), { confirmDelivery: true }), false);
		await r.deliverBgResult("后".repeat(6000));
		assert.equal(compact.mock.callCount(), 3);
		assert.equal(custom.mock.callCount(), 0);
		assert.ok(db.prepare("SELECT id FROM messages WHERE conversation_id=? AND status='error' AND content LIKE '%未送达%'").get(conversationId));
	} finally {
		session.model!.contextWindow = original;
		compact.mock.restore();
	}
	assert.equal(await r.nudge("本次应该送达"), true);
	assert.equal(custom.mock.callCount(), 1);
});

test("SDK 在结算回调先返回、随后 custom_start：回执和后台来源都等待真实送达", { timeout: 15000 }, async t => {
	const { r, session, conversationId } = await fixture(t);
	const actual = session.sendCustomMessage.bind(session);
	const sent: Promise<void>[] = [];
	t.mock.method(session, "sendCustomMessage", async (...args: Parameters<typeof actual>) => {
		sent.push(new Promise<void>((resolve, reject) => setImmediate(() => actual(...args).then(resolve, reject))));
	});
	for (const text of ["延迟回执", "延迟后台结果"]) {
		if (text === "延迟回执") assert.equal(await r.nudge(text, { confirmDelivery: true }), true);
		else await r.deliverBgResult(text, "origin");
		await Promise.all(sent);
		assert.equal(session.messages.filter(m => m.role === "custom" && m.content === text).length, 1);
	}
	assert.equal(db.prepare("SELECT id FROM messages WHERE conversation_id=? AND status='error'").get(conversationId), undefined);
});

test("帮手通知：主会话未消费就释放时必须撤订并让出投递，失败后恢复空闲", { timeout: 15000 }, async t => {
	const { r, session, conversationId } = await fixture(t);
	const gate = holdPreflight(t, session, true);
	const subscribe = session.subscribe.bind(session);
	let listeners = 0;
	t.mock.method(session, "subscribe", (...args: Parameters<typeof subscribe>) => {
		const off = subscribe(...args);
		listeners++;
		return () => { listeners--; off(); };
	});
	const notified = assert.rejects(notifyHelper(r.id, conversationId, "disposing"), /已停止/);
	await gate.entered;
	await r.detachSession();
	await notified;
	gate.release();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(listeners, 0);
	assert.equal(db.prepare("SELECT status FROM agents WHERE id=?").get(r.id)?.status, "idle");
});

test("帮手通知：轮次未消费标记且没有 settled 时及时失败，重试仅在 user_start 确认", { timeout: 15000 }, async t => {
	const { r, session, conversationId } = await fixture(t);
	const ignored = t.mock.method(session, "prompt", async () => {});
	await assert.rejects(notifyHelper(r.id, conversationId, "evt-retry"), /已停止|未送达/);
	assert.equal(db.prepare("SELECT status FROM agents WHERE id=?").get(r.id)?.status, "idle");
	ignored.mock.restore();
	let seen = 0;
	t.after(subscribeSession(session, e => { if (e.type === "user_start" && e.text.includes("evt-retry")) seen++; }));
	await notifyHelper(r.id, conversationId, "evt-retry");
	assert.equal(seen, 1);
	await waitForIdle(r);
});

test("真实 agent_settled 回调中的隐藏触发与后台结果只提交一次，不遗留在空队列", { timeout: 15000 }, async t => {
	const { session, r } = await fixture(t);
	let delivered: Promise<unknown> | undefined;
	t.after(session.subscribe(event => {
		if (event.type !== "agent_settled" || delivered) return;
		assert.equal(session.isStreaming, false);
		assert.equal(hasActiveContextRun(session), true);
		delivered = Promise.all([
			triggerHidden(session, "after-settle", "结算中的跟进"),
			sendBgResult(session, "结算中的后台结果"),
			promptSession(session, "结算中的帮手报告"),
		]);
	}));
	await promptSession(session, "开始第一轮");
	assert.ok(delivered);
	await delivered;
	await waitForIdle(r);
	for (const label of ["结算中的跟进", "结算中的后台结果", "结算中的帮手报告"]) {
		const received = session.messages.filter(m => (m.role === "custom" || m.role === "user") && JSON.stringify(m.content).includes(label));
		assert.equal(received.length, 1, label);
	}
});

test("释放会话即时解除尚在等待手动整理的通知，迟到返回不重放", { timeout: 15000 }, async t => {
	const { r, session, conversationId } = await fixture(t);
	const entered = barrier(), release = barrier();
	t.mock.method(session, "compact", async () => {
		entered.resolve();
		await release.promise;
		throw new Error("模拟整理稍后返回");
	});
	const compact = assert.rejects(r.compact(), /模拟整理稍后返回/);
	await entered.promise;
	const delivery = assert.rejects(notifyHelper(r.id, conversationId, "pending-manual"), /已停止/);
	const hidden = r.nudge("取消等待手动整理的通知", { confirmDelivery: true });
	await new Promise(resolve => setImmediate(resolve));
	try {
		await r.detachSession();
		await delivery;
		assert.equal(await hidden, false);
	} finally { release.resolve(); }
	await compact;
	assert.doesNotMatch(JSON.stringify(session.messages), /pending-manual|取消等待手动整理/);
});

test("已结算但 prompt 尚未返回时的插话，跨轮送达并清空原消息排队标记", { timeout: 15000 }, async t => {
	const { r, session, user } = await fixture(t);
	const original = session.prompt.bind(session);
	const late = user("结算窗口内的插话");
	let sent = false;
	t.mock.method(session, "prompt", async (...args: Parameters<typeof original>) => {
		await original(...args);
		if (sent) return;
		sent = true;
		assert.equal(session.isStreaming, false);
		assert.equal(hasActiveContextRun(session), true);
		assert.equal(await r.send(late.content, [], { messageId: late.id }), "steered");
		assert.equal(getMessage(late.id)!.meta.delivery, "queued");
	});
	await promptSession(session, "第一轮");
	await waitForIdle(r);
	assert.equal(sent, true);
	assert.equal(getMessage(late.id)!.meta.delivery, "delivered");
	assert.equal(typeof getMessage(late.id)!.meta.piEntryId, "string");
	assert.equal(session.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(late.content)).length, 1);
});
