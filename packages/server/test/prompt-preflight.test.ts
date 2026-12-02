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
import { disposeSession, isSessionBusy, promptSession, recallQueuedSteer, subscribeSession, triggerHidden, type AgentSession } from "../src/pi-adapter/index.ts";
import { hasActiveContextRun } from "../src/pi-adapter/context-ownership.ts";
import { BG_CUSTOM_TYPE, sendBgResult } from "../src/pi-adapter/bg-shell.ts";
import { MOCK_MODEL, MOCK_PROVIDER, registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

await initModels(memoryCredentialStore());
await registerMockProvider(models);
let serial = 0;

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
	t.after(() => disposeSession(session));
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
	assert.equal(steer.mock.callCount(), 1, "SDK 未 streaming 时走公开 steer，不再发新 prompt");
	assert.equal(session.isStreaming, false);
	assert.equal(getMessage(second.id)!.meta.piEntryId, undefined, "插话尚未送达");
	assert.equal(getMessage(second.id)!.meta.delivery, "queued");
	await triggerHidden(session, "preflight-hidden", "隐藏跟进");
	await sendBgResult(session, "shell-result");
	assert.equal(custom.mock.callCount(), 0, "preflight 中 custom 消息不能抢起新轮次");
	await promptSession(session, "待撤回插话");
	assert.equal(recallQueuedSteer(session, "待撤回插话"), true);
	assert.equal(recallQueuedSteer(session, "待撤回插话"), false, "只撤回一次");
	assert.equal(session.isStreaming, false);
	assert.equal(isSessionBusy(session), true);

	gate.release();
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
