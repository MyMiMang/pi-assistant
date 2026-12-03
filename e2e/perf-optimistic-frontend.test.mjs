import assert from "node:assert/strict";
import { test } from "node:test";
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.location = new URL("http://127.0.0.1/");
globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };
globalThis.document = { visibilityState: "hidden" };
const { useStore } = await import("../apps/web/src/store.ts");
const { mergeMessages, reconcileMessage } = await import("../apps/web/src/selection.ts");
const { optimisticMessage, isQuotable } = await import("../apps/web/src/replies.ts");
const { canFork } = await import("../apps/web/src/fork-api.ts");
const { canRecall } = await import("../apps/web/src/recall-api.ts");
const st = () => useStore.getState();
const base = { loading: false, loaded: true, error: null, conv: "c", hasMore: false, window: null };
const opt = () => optimisticMessage("client", "你好", [], null, { agentId: "a", convId: "c" });
const real = (cid = true) => ({ ...opt(), id: "real", clientId: cid ? "client" : undefined, meta: {}, seq: 3 });
function reset() {
	useStore.setState({ agents: [{ id: "a", conversation_id: "c" }], current: "a", room: null, rooms: [], messages: { a: [] },
		msgState: { a: { ...base } }, convs: { a: { current: "c", items: [{ id: "c" }] } }, roomMsgs: { r: [] }, roomWindow: {} });
}
for (const scope of ["Agent", "Room"]) {
	test(scope + "：WS先到 / HTTP先到 / 旧服务无clientId，全部零重复", () => {
		for (const order of ["ws", "post", "legacy"]) {
			reset();
			const room = scope === "Room", id = room ? "r" : "a", m = { ...real(order !== "legacy"), ...(room ? { room_id: "r" } : {}) };
			const add = () => room ? st().addOptimisticRoomMessage(id, opt()) : st().addOptimisticAgentMessage(id, "c", opt());
			const reconcile = () => st()["reconcile" + scope + "Message"](id, "client", m);
			const ws = () => st().handle({ type: "message.created", message: m });
			const list = () => room ? st().roomMsgs[id] : st().messages[id];
			add();
			assert.equal(list()[0].meta.optimistic, true);
			if (order === "post") { reconcile(); ws(); } else { ws(); reconcile(); }
			reconcile(); ws();
			assert.deepEqual(list().map((x) => x.id), ["real"]);
			assert.equal(list()[0].meta.optimistic, undefined);
		}
	});
	test(scope + "：失败只删占位、空Mock不崩溃、历史窗口不跨gap插入", () => {
		reset();
		const room = scope === "Room", id = room ? "r" : "a";
		const add = () => room ? st().addOptimisticRoomMessage(id, opt()) : st().addOptimisticAgentMessage(id, "c", opt());
		const list = () => room ? st().roomMsgs[id] : st().messages[id];
		add();
		st()["reconcile" + scope + "Message"](id, "client", {});
		assert.equal(list().length, 1);
		st()["removeOptimistic" + scope + "Message"](id, "client");
		assert.equal(list().length, 0);
		add();
		st()["reconcile" + scope + "Message"](id, "client", real());
		st()["removeOptimistic" + scope + "Message"](id, "client");
		assert.equal(list()[0].id, "real", "不能删除已确认消息");
		reset();
		useStore.setState(room ? { roomWindow: { r: { hasNewer: true, newCount: 0 } } } : { msgState: { a: { ...base, window: { hasNewer: true, newCount: 0 } } } });
		add();
		st()["reconcile" + scope + "Message"](id, "client", real());
		assert.equal(list().length, 0);
	});
}
test("刷新合并剔除同clientId占位，但不丢其它正在发送的消息", () => {
	assert.deepEqual(mergeMessages([{ ...real(), created_at: 100 }], [opt(), { ...opt(), id: "opt_other", clientId: "other", created_at: 200 }]).map((m) => m.id), ["real", "opt_other"]);
	assert.equal(reconcileMessage([real()], "client", opt()).length, 1, "重试不重复插入已确认的clientId");
});
test("引用预览/附件保留，未落库消息不可引用/分支/撤回", () => {
	const quote = { messageId: "q", authorId: "a", authorName: "助理", authorRole: "assistant", excerpt: "原话", hasText: true, attachments: [] };
	const files = [{ fileId: "f", name: "文件", mime: "text/plain", size: 2 }];
	const m = optimisticMessage("client", "你好", files, quote, { agentId: "a", convId: "c" });
	assert.equal(m.replyToId, "q"); assert.equal(m.reply.excerpt, "原话"); assert.deepEqual(m.meta.attachments, files);
	assert.equal(isQuotable(m), false); assert.equal(canFork(m), false); assert.equal(canRecall({ ...m, meta: { ...m.meta, delivery: "queued" } }), false);
});
const response = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
test("切助理并行请求，缓存刷新不翻loaded；权威目标变化才二次请求", async () => {
	for (const changed of [false, true]) {
		reset();
		useStore.setState({ messages: { a: [real()] } });
		const calls = [];
		let release;
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			if (String(url).endsWith("/conversations")) return new Promise((r) => { release = () => r(response({ current: changed ? "new" : "c", items: [{ id: "c" }, { id: "new" }] })); });
			if (String(url).includes("/messages")) return response([{ ...real(), conversation_id: String(url).includes("conversation=new") ? "new" : "c" }]);
			return response([]);
		};
		const pending = st().selectAgent("a");
		assert.equal(st().msgState.a.loaded, true);
		assert.ok(calls.some((p) => p.includes("/messages")), "对话列表尚未返回时已请求消息");
		assert.ok(calls.some((p) => p.endsWith("/conversations")));
		release(); await pending;
		assert.equal(calls.filter((p) => p.includes("/messages")).length, changed ? 2 : 1);
		assert.equal(st().msgState.a.conv, changed ? "new" : "c");
	}
});
test("首次无目标顺序兜底；新请求淘汰旧请求；切会话后不插入迟到HTTP消息", async () => {
	reset(); useStore.setState({ agents: [{ id: "a" }], convs: {}, msgState: {}, messages: {} });
	const calls = []; let release;
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		if (String(url).endsWith("/conversations")) return new Promise((r) => { release = () => r(response({ current: "c", items: [{ id: "c" }] })); });
		if (String(url).includes("/messages")) return response([real()]);
		return response([]);
	};
	const pending = st().selectAgent("a");
	assert.ok(!calls.some((p) => p.includes("/messages")));
	release(); await pending;
	assert.equal(st().msgState.a.conv, "c");
	let oldRelease;
	globalThis.fetch = async (url) => String(url).includes("conversation=c") ? new Promise((r) => { oldRelease = () => r(response([real()])); }) : response([]);
	const old = st().loadMessages("a", "c");
	await st().loadMessages("a", "new");
	oldRelease(); await old;
	assert.equal(st().msgState.a.conv, "new");
	st().reconcileAgentMessage("a", "client", real());
	assert.deepEqual(st().messages.a, []);
});
