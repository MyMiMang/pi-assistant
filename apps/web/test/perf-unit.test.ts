import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";

const mem = () => {
	const m = new Map<string, string>();
	return {
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => void m.set(k, String(v)),
		removeItem: (k: string) => void m.delete(k),
		clear: () => m.clear(),
	};
};
const ls = mem();
const ss = mem();
const listeners = new Map<string, Set<() => void>>();
const winMock = {
	setTimeout, clearTimeout, setInterval, clearInterval,
	addEventListener: (k: string, fn: () => void) => {
		if (!listeners.has(k)) listeners.set(k, new Set());
		listeners.get(k)!.add(fn);
	},
	removeEventListener: (k: string, fn: () => void) => listeners.get(k)?.delete(fn),
	dispatchEvent: (ev: { type: string }) => void listeners.get(ev.type)?.forEach((f) => f()),
	matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
	localStorage: ls,
};
Object.assign(globalThis, {
	React,
	localStorage: ls,
	sessionStorage: ss,
	location: new URL("http://127.0.0.1:8787/"),
	matchMedia: winMock.matchMedia,
	window: winMock,
	document: {
		visibilityState: "visible",
		documentElement: { dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {}, removeProperty: () => {} } },
		querySelector: () => null,
		getElementById: () => null,
		addEventListener: () => {},
		removeEventListener: () => {},
	},
});

const { splitThinking } = await import("../src/thinking.ts");
const { patchMessageById } = await import("../src/selection.ts");
const { useStore } = await import("../src/store.ts");
const { resetTargetState } = await import("../src/store-reset.ts");
const { computeReactions } = await import("../src/components/ChatMessages.tsx");
import type { Row } from "../src/components/ChatMessages.tsx";
const { registerWorkspace, updateWorkspace, unregisterWorkspace, useWorkspace } = await import("../src/workspace.ts");
const { acquireBlobUrl, clearBlobUrlCache, blobUrlCacheSizeForTest } = await import("../src/hooks/useBlobUrl.ts");
const { workspaceScope } = await import("../src/workspace-state.ts");
const { createSerialSendQueue } = await import("../src/composer.ts");
import type { Message } from "../src/types.ts";

const origFetch = globalThis.fetch;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

afterEach(() => {
	globalThis.fetch = origFetch;
	URL.createObjectURL = origCreateObjectURL;
	URL.revokeObjectURL = origRevokeObjectURL;
	clearBlobUrlCache();
	resetTargetState();
	ls.clear();
	ss.clear();
});

const mkMsg = (id: string, role: Message["role"], extra: Partial<Message> = {}): Message => ({
	id, agent_id: "a1", role, content: id, meta: {}, status: "done", created_at: 1, updated_at: 1, ...extra,
});

function refReactions(rows: readonly Row[], isLiveTail: boolean) {
	const reactions = new Map<string, "eyes" | "done">();
	rows.forEach((r, i) => {
		if (r.kind !== "user") return;
		const next = rows.slice(i + 1).find((x) => x.kind === "user");
		const isLastUser = !next;
		if (isLastUser && isLiveTail) return void reactions.set(r.m.id, "eyes");
		const bot = rows.slice(i + 1, next ? rows.indexOf(next) : undefined).find((x) => x.kind === "bot") as Extract<Row, { kind: "bot" }> | undefined;
		if (!bot) return;
		const steps = bot.parts.flatMap((p) => (p.kind === "steps" ? p.items : []));
		const failed = bot.parts.some((p) => p.kind === "msg" && p.m.status === "error") || steps.some((s) => s.status === "error");
		if (!failed && steps.length > 0 && steps.length <= 3) reactions.set(r.m.id, "done");
	});
	return reactions;
}

test("computeReactions：单遍 O(N) 与原实现在边界场景 100% 等价", () => {
	const rows: Row[] = [
		{ kind: "day", id: "d1", label: "今天" },
		{ kind: "user", m: mkMsg("u1", "user") }, // 无回复
		{ kind: "user", m: mkMsg("u2", "user") }, // 2 步成功 -> done
		{ kind: "system", m: mkMsg("sys", "system") },
		{ kind: "bot", id: "b2", parts: [{ kind: "steps", items: [mkMsg("s1", "tool"), mkMsg("s2", "tool")] }, { kind: "msg", m: mkMsg("a2", "assistant") }] },
		{ kind: "bot", id: "b2b", parts: [{ kind: "steps", items: [mkMsg("sx", "tool", { status: "error" })] }] }, // 同组第二个 bot 应被忽略
		{ kind: "user", m: mkMsg("u3", "user") }, // 4 步过多 -> 无
		{ kind: "bot", id: "b3", parts: [{ kind: "steps", items: [mkMsg("s3", "tool"), mkMsg("s4", "tool"), mkMsg("s5", "tool"), mkMsg("s6", "tool")] }] },
		{ kind: "user", m: mkMsg("u4", "user") }, // 含失败 step -> 无
		{ kind: "bot", id: "b4", parts: [{ kind: "steps", items: [mkMsg("s7", "tool", { status: "error" })] }] },
		{ kind: "user", m: mkMsg("u5", "user") }, // msg error -> 无
		{ kind: "bot", id: "b5", parts: [{ kind: "steps", items: [mkMsg("s8", "tool")] }, { kind: "msg", m: mkMsg("a5", "assistant", { status: "error" }) }] },
		{ kind: "user", m: mkMsg("u6", "user") }, // 最后一条用户消息，1 步完成
		{ kind: "bot", id: "b6", parts: [{ kind: "steps", items: [mkMsg("s9", "tool")] }] },
	];
	for (const live of [false, true]) {
		assert.deepEqual([...computeReactions(rows, live)], [...refReactions(rows, live)]);
	}
	assert.deepEqual([...computeReactions([], true)], []);
});

test("splitThinking：快速路径跳过非思考标签，同时保持思考提取一致", () => {
	assert.deepEqual(splitThinking("纯文本 hello"), { text: "纯文本 hello", thinking: "" });
	assert.deepEqual(splitThinking("<div>html</div>\n\n```ts\nconst a = 1 < 2;\n```"), { text: "<div>html</div>\n\n```ts\nconst a = 1 < 2;\n```", thinking: "" });
	assert.deepEqual(splitThinking("<think>abc</think>\n\n答复"), { text: "答复", thinking: "abc" });
	assert.deepEqual(splitThinking("半截</thinking>正文"), { text: "正文", thinking: "半截" });
	assert.deepEqual(splitThinking("先说话<reasoning>想中"), { text: "先说话", thinking: "想中" });
});

test("store message.delta 精准更新所属容器且不污染无关容器引用，subagent 事件推高版本", () => {
	const m1 = mkMsg("m1", "assistant", { content: "hi", status: "streaming" });
	const mOther = mkMsg("m2", "assistant", { agent_id: "a2", content: "keep" });
	const rm1 = mkMsg("rm1", "assistant", { room_id: "r1", content: "room", status: "streaming" });
	const rmOther = mkMsg("rm2", "assistant", { room_id: "r2", content: "other" });
	useStore.setState({
		messages: { a1: [m1], a2: [mOther] },
		roomMsgs: { r1: [rm1], r2: [rmOther] },
	});
	const a2Before = useStore.getState().messages.a2;
	const r1Before = useStore.getState().roomMsgs.r1;
	const r2Before = useStore.getState().roomMsgs.r2;
	const roomMsgsBefore = useStore.getState().roomMsgs;

	useStore.getState().handle({ type: "message.delta", id: "m1", agentId: "a1", delta: "!" });
	assert.equal(useStore.getState().messages.a1[0].content, "hi!");
	assert.equal(useStore.getState().messages.a2, a2Before);
	assert.equal(useStore.getState().roomMsgs, roomMsgsBefore);
	assert.equal(useStore.getState().roomMsgs.r1, r1Before);

	const a1After = useStore.getState().messages.a1;
	useStore.getState().handle({ type: "message.delta", id: "rm1", agentId: "a1", delta: "?" });
	assert.equal(useStore.getState().messages.a1, a1After);
	assert.equal(useStore.getState().roomMsgs.r1[0].content, "room?");
	assert.equal(useStore.getState().roomMsgs.r2, r2Before);

	assert.equal(patchMessageById(a2Before, "missing", (m) => ({ ...m, content: "x" })), a2Before);

	const v0 = useStore.getState().subagentsVersion;
	useStore.getState().handle({ type: "subagent.updated", subagent: { id: "s1", agent_id: "a1", status: "done", kind: "heartbeat" } });
	assert.equal(useStore.getState().subagentsVersion, v0 + 1);
	useStore.getState().handle({ type: "message.created", message: mkMsg("card1", "card", { meta: { kind: "subagent" } }) });
	assert.equal(useStore.getState().subagentsVersion, v0 + 2);
});

test("updateWorkspace：字段未变时不产生新的 entries 引用，避免工作区二次重渲染", () => {
	useStore.setState({ current: "a1" });
	const scope = workspaceScope(useStore.getState());
	const owner = Symbol("panel");
	const content = React.createElement("div", null, "hello");
	const onClose = () => {};
	assert.equal(registerWorkspace({ key: "k1", title: "面板", kind: "tasks", content, onClose, owner }, scope), true);

	let updates = 0;
	const unsub = useWorkspace.subscribe((s, p) => { if (s.entries !== p.entries) updates++; });
	const entriesBefore = useWorkspace.getState().entries;
	updateWorkspace({ key: "k1", title: "面板", kind: "tasks", content, onClose, owner }, scope);
	assert.equal(updates, 0);
	assert.equal(useWorkspace.getState().entries, entriesBefore);

	updateWorkspace({ key: "k1", title: "面板改名", kind: "tasks", content, onClose, owner }, scope);
	assert.equal(updates, 1);
	unsub();
	unregisterWorkspace("k1", owner, scope);
});

test("useBlobUrl：缓存命中去重请求、卸载中止未完成拉取、有界淘汰与安全回收", async () => {
	let seq = 0;
	const revoked: string[] = [];
	const signals: AbortSignal[] = [];
	let fetchCalls = 0;
	URL.createObjectURL = () => `blob:test/${++seq}`;
	URL.revokeObjectURL = (u: string) => void revoked.push(u);

	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		fetchCalls++;
		if (init?.signal) signals.push(init.signal);
		return new Response(new Blob(["img"]));
	}) as typeof fetch;

	const h1 = acquireBlobUrl("/api/files/1");
	const u1 = await h1.promise;
	assert.equal(u1, "blob:test/1");
	assert.equal(fetchCalls, 1);
	h1.release();

	// 再次获取同一路径：直接命中缓存，不再请求且 URL 不被提前回收
	const h2 = acquireBlobUrl("/api/files/1");
	assert.equal(h2.cached, "blob:test/1");
	assert.equal(fetchCalls, 1);
	assert.deepEqual(revoked, []);

	// 在途请求若全部消费者提前卸载：触发 AbortController
	let releasePending!: (res: Response) => void;
	globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
		fetchCalls++;
		if (init?.signal) signals.push(init.signal);
		return new Promise<Response>((r) => { releasePending = r; });
	}) as typeof fetch;
	const hAbort = acquireBlobUrl("/api/files/pending");
	const sig = signals[signals.length - 1];
	assert.equal(sig.aborted, false);
	hAbort.release();
	assert.equal(sig.aborted, true);
	releasePending(new Response(new Blob(["late"])));
	await assert.rejects(hAbort.promise);
	// 迟到释放已产生的 URL 会立即回收，不泄漏
	assert.ok(!revoked.includes("blob:test/1"), "挂载中的缓存项不应被误回收");

	// 灌入超过 64 个活跃项后释放：无需等下次 acquire，release() 立即按上限淘汰闲置条目
	globalThis.fetch = (async () => new Response(new Blob(["x"]))) as typeof fetch;
	const activeHandles: ReturnType<typeof acquireBlobUrl>[] = [];
	for (let i = 0; i < 66; i++) {
		const x = acquireBlobUrl(`/api/files/lru-${i}`);
		await x.promise;
		activeHandles.push(x);
	}
	assert.equal(blobUrlCacheSizeForTest(), 67);
	for (let i = 0; i < 4; i++) activeHandles[i].release();
	assert.equal(blobUrlCacheSizeForTest(), 64, "release() 降到 0 后应立即调用 evictOverflow 收敛到上限 64");
	for (let i = 4; i < activeHandles.length; i++) activeHandles[i].release();
	assert.ok(!revoked.includes("blob:test/1"), "仍有 refs > 0 时禁止 revoke");

	clearBlobUrlCache();
	assert.ok(!revoked.includes("blob:test/1"), "target reset 时若 refs > 0 须延迟到卸载再 revoke");
	h2.release();
	assert.ok(revoked.includes("blob:test/1"));
});

test("loadSystem：默认零探测请求 /api/system，显式传 true 才请求 /api/system?probe=1", async () => {
	const urls: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		const u = String(input);
		urls.push(u);
		const dockerAvailable = u.includes("probe=1");
		return new Response(JSON.stringify({ serverId: "s1", deviceId: "d1", sandbox: { mode: "workspace", preference: "workspace", dockerAvailable } }), {
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;

	await useStore.getState().loadSystem();
	assert.equal(urls[0], "/api/system");
	assert.equal(useStore.getState().system?.sandbox.dockerAvailable, false);

	await useStore.getState().loadSystem(true);
	assert.equal(urls[1], "/api/system?probe=1");
	assert.equal(useStore.getState().system?.sandbox.dockerAvailable, true);
});

test("createSerialSendQueue：空闲同步启动、在途严格 FIFO 排队、失败隔离且尾指针回收", async () => {
	const q = createSerialSendQueue();
	const events: string[] = [];
	let settle1!: { resolve: () => void; reject: (e: Error) => void };
	let resolve2!: () => void;

	const p1 = q.enqueue(
		() =>
			new Promise<void>((resolve, reject) => {
				events.push("start:1");
				settle1 = { resolve, reject };
			}),
	);
	assert.deepEqual(events, ["start:1"], "空闲时首条任务应同步启动");

	const p2 = q.enqueue(
		() =>
			new Promise<void>((resolve) => {
				events.push("start:2");
				resolve2 = resolve;
			}),
	);
	const p3 = q.enqueue(async () => {
		events.push("start:3");
	});
	await Promise.resolve();
	assert.deepEqual(events, ["start:1"], "首条在途期间后续任务不得抢跑");

	settle1.reject(new Error("boom-1"));
	await assert.rejects(p1, /boom-1/);
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(events, ["start:1", "start:2"], "前一条失败后应按 FIFO 启动第二条，且第三条仍排队");

	resolve2();
	await Promise.all([p2, p3]);
	assert.deepEqual(events, ["start:1", "start:2", "start:3"]);

	// 队列清空后再次入队仍同步启动
	const p4 = q.enqueue(async () => {
		events.push("start:4");
	});
	assert.deepEqual(events, ["start:1", "start:2", "start:3", "start:4"], "尾指针清空后再次发送应同步启动");
	await p4;
});
