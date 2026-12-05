import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { readFileSync } from "node:fs";
const memory = () => { const data = new Map<string, string>(); return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) }; };
Object.assign(globalThis, {
	localStorage: memory(), sessionStorage: memory(), location: new URL("http://127.0.0.1:8787/"),
	window: { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
	document: { visibilityState: "hidden", getElementById: () => null },
});
const { api, base, wsUrl, localApi, setActivePeer, getActivePeerId, getTargetEpoch, saveConn, connectWs, fetchBlobLimited } = await import("../src/api.ts");
const { useStore } = await import("../src/store.ts");
const { resetTargetState } = await import("../src/store-reset.ts");
const { useRemotePeers } = await import("../src/remote-peers.ts");
const { replyDraftKey } = await import("../src/replies.ts");
const { getComposerDraft, setComposerDraft } = await import("../src/composerDrafts.ts");
const { getReplyDraft, setReplyDraft } = await import("../src/replyDrafts.ts");
const { approveDevice, setDeviceOwner, startDevicePair, devicePlatformLabel } = await import("../src/device-access.ts");
const response = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const originalFetch = globalThis.fetch;
const peer = { id: "a/b", name: "家里的电脑", serverId: "remote", baseUrl: "https://remote.example", hasEntry: true, owner: false, createdAt: 1, lastUsedAt: null };
afterEach(() => { saveConn(null); setActivePeer(null); globalThis.fetch = originalFetch; useRemotePeers.setState({ activePeerId: null, peerError: null }); });

test("base / wsUrl：本机、编码的 peer 前缀、切回、HTTPS 手机远程模式", () => {
	assert.equal(base(), ""); assert.equal(wsUrl("/ws"), "ws://127.0.0.1:8787/ws");
	setActivePeer("a/b"); assert.equal(base(), "/peer/a%2Fb");
	assert.equal(wsUrl("/desktop/ws?ticket=x"), "ws://127.0.0.1:8787/peer/a%2Fb/desktop/ws?ticket=x");
	assert.equal(wsUrl("/browser/ws"), "ws://127.0.0.1:8787/peer/a%2Fb/browser/ws");
	setActivePeer(null); assert.equal(base(), "");
	saveConn({ serverId: "phone", base: "https://remote.example", token: "fake-phone-token" });
	setActivePeer("ignored"); assert.equal(getActivePeerId(), null); assert.equal(base(), "https://remote.example");
	assert.equal(wsUrl("/ws"), "wss://remote.example/ws");
});
test("localApi 始终直连本机、不带手机凭证；业务 API 和 blob 经过当前 peer", async () => {
	const calls: { path: string; auth: string | null }[] = [];
	globalThis.fetch = async (path, init) => { calls.push({ path: String(path), auth: new Headers(init?.headers).get("authorization") }); return response({ ok: true }); };
	setActivePeer("a/b"); await localApi("/api/remote-peers"); await api("/api/system"); await fetchBlobLimited("/api/file", 100);
	assert.deepEqual(calls, [{ path: "/api/remote-peers", auth: null }, { path: "/peer/a%2Fb/api/system", auth: null }, { path: "/peer/a%2Fb/api/file", auth: null }]);
	saveConn({ serverId: "phone", base: "https://remote.example", token: "fake-token" });
	await localApi("/api/remote-peers"); await api("/api/system");
	assert.equal(calls[3].auth, null); assert.equal(calls[4].auth, "Bearer fake-token");
});
test("草稿：本机 / 两台远端的文字和引用分别保留，三类 key 都隔离", () => {
	const local = replyDraftKey.agent("same", "conv"); assert.equal(local, "a:same:conv");
	setComposerDraft(local, "本机草稿");
	const quote = { messageId: "q", authorId: "a", authorName: "助理", authorRole: "assistant", excerpt: "引用", hasText: true, attachments: [] } as const;
	setReplyDraft(local, quote as never);
	for (const target of ["one", "two"]) {
		setActivePeer(target); const key = replyDraftKey.agent("same", "conv");
		assert.equal(getComposerDraft(key), ""); assert.equal(getReplyDraft(key), null);
		setComposerDraft(key, target); setReplyDraft(key, { ...quote, messageId: target } as never);
		assert.equal(replyDraftKey.room("r"), `peer:${target}:r:r`); assert.equal(replyDraftKey.subagent("s"), `peer:${target}:s:s`);
	}
	setActivePeer("one"); assert.equal(getComposerDraft(replyDraftKey.agent("same", "conv")), "one"); assert.equal(getReplyDraft(replyDraftKey.agent("same", "conv"))?.messageId, "one");
	setActivePeer(null); assert.equal(getComposerDraft(local), "本机草稿"); assert.equal(getReplyDraft(local)?.messageId, "q");
});
test("resetTargetState 清空所有服务端状态、递增代次但保留本机草稿", () => {
	const empty = { system: null, agents: [], agentFolders: null, current: null, subagent: null, subagentTabs: [], rooms: [], room: null, roomMsgs: {}, roomWindow: {}, messages: {}, convs: {}, msgState: {}, selKey: "", downloads: {}, tasks: {}, pendingDevices: [], loginEvents: {}, cloudflareSteps: [], tunnelSteps: [], settings: null, inbox: false, drawer: false };
	useStore.setState({ system: { serverId: "old" }, agents: [{ id: "old" }], messages: { a: [{ id: "old" }] }, settings: "models", inbox: true, drawer: true } as never);
	const epoch = getTargetEpoch(); resetTargetState(); assert.ok(getTargetEpoch() > epoch);
	for (const [key, value] of Object.entries(empty)) assert.deepEqual((useStore.getState() as any)[key], value, key);
});
test("晚到 HTTP 响应和读 JSON 期间的旧响应不能写回新目标", async () => {
	let release!: (res: Response) => void;
	globalThis.fetch = () => new Promise(resolve => { release = resolve; });
	const request = useStore.getState().loadSystem(); setActivePeer("new"); resetTargetState(); release(response({ serverId: "old" }));
	await assert.rejects(request, { name: "AbortError" }); assert.equal(useStore.getState().system, null);
	let read!: (value: unknown) => void;
	globalThis.fetch = async () => ({ ok: true, headers: new Headers({ "content-type": "application/json" }), json: () => new Promise(resolve => { read = resolve; }) }) as Response;
	const delayed = api("/api/system"); await new Promise(resolve => setTimeout(resolve, 0)); setActivePeer(null); read({ serverId: "old" });
	await assert.rejects(delayed, { name: "AbortError" });
});
test("HTTP 401 代理标记只影响当前 peer，手机 401 不串入 peer 错误", async () => {
	setActivePeer(peer.id); useRemotePeers.setState({ activePeerId: peer.id });
	globalThis.fetch = async () => new Response("{}", { status: 401, headers: { "x-pia-peer-auth-error": "1", "content-type": "application/json" } });
	await assert.rejects(api("/api/system")); assert.equal(useRemotePeers.getState().peerError?.kind, "unauthorized");
});
test("连接列表加载、切换、备注、删除当前电脑自动回本机；手机不显示入口", async () => {
	let peers = [peer]; const calls: string[] = [];
	globalThis.fetch = async (path, init) => {
		calls.push(`${init?.method ?? "GET"} ${path}`);
		if (init?.method === "DELETE") peers = [];
		return response({ peers });
	};
	await useRemotePeers.getState().loadPeers(); assert.equal(useRemotePeers.getState().available, true);
	useRemotePeers.getState().switchToPeer(peer.id); assert.equal(base(), "/peer/a%2Fb");
	await useRemotePeers.getState().renamePeer(peer.id, "备注"); await useRemotePeers.getState().removePeer(peer.id);
	assert.equal(base(), ""); assert.equal(useRemotePeers.getState().activePeerId, null);
	assert.ok(calls.includes("PATCH /api/remote-peers/a%2Fb")); assert.ok(calls.includes("DELETE /api/remote-peers/a%2Fb"));
	saveConn({ serverId: "phone", base: "", token: "fake" }); await useRemotePeers.getState().loadPeers(); assert.equal(useRemotePeers.getState().available, false);
});
test("设备审批 / 完全控制 / 免确认：显式 owner 请求且免确认关闭不能授权", async () => {
	const calls: { path: string; body: unknown }[] = [];
	globalThis.fetch = async (path, init) => { calls.push({ path: String(path), body: JSON.parse(String(init?.body)) }); return response({}); };
	await approveDevice("d", false); await approveDevice("d", true); await setDeviceOwner("d", false);
	await startDevicePair(false, true); await startDevicePair(true, true);
	assert.deepEqual(calls.map(c => c.body), [{ owner: false }, { owner: true }, { owner: false }, { preApproved: false, owner: false }, { preApproved: true, owner: true }]);
	assert.equal(calls[2].path, "/api/devices/d/owner"); assert.equal(devicePlatformLabel("MacIntel"), "桌面端"); assert.equal(devicePlatformLabel("iPhone"), "手机端");
});
test("devices.changed 在远程连接中刷新 system 权限", async () => {
	useStore.setState({ system: { deviceId: "remote", local: false, owner: false } } as never);
	globalThis.fetch = async () => response({ serverId: "remote", deviceId: "remote", local: true, owner: true });
	useStore.getState().handle({ type: "devices.changed" }); await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(useStore.getState().system?.owner, true);
});
test("WS peer 模式不发送手机 auth，4401 进入撤权状态，关闭后不再回调", () => {
	const sockets: any[] = [];
	class FakeWs { readyState = 1; sent: unknown[] = []; onopen?: () => void; onclose?: (e: { code: number }) => void; constructor(public url: string) { sockets.push(this); } send(v: unknown) { this.sent.push(v); } close() {} }
	const original = globalThis.WebSocket; Object.assign(globalThis, { WebSocket: FakeWs });
	try {
		setActivePeer("one"); const states: string[] = []; const stop = connectWs(() => {}, s => states.push(s));
		const socket = sockets[0]; socket.onopen(); assert.deepEqual(socket.sent, []); assert.ok(socket.url.endsWith("/peer/one/ws"));
		socket.onclose({ code: 4401 }); assert.equal(states.at(-1), "unauthorized"); stop(); const count = states.length; socket.onclose({ code: 1006 }); assert.equal(states.length, count);
	} finally { Object.assign(globalThis, { WebSocket: original }); }
});
test("界面边界：桌面版允许完全控制，远端 updater 受保护且没有旧纯文本入口", () => {
	const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
	assert.ok(!source("components/Settings.tsx").includes('system.local && system.server'));
	assert.match(source("components/Settings.tsx"), /pre-approved-owner/);
	assert.match(source("components/AppUpdate.tsx"), /remote \? null : tauri\(\)/);
	assert.match(source("components/AppUpdate.tsx"), /更新对方电脑的应用请在对方电脑上操作/);
	assert.ok(!source("main.tsx").includes("desktop-peer-port"));
});
test("Service Worker 不截获 peer 业务、媒体和下载请求，避免误用离线外壳缓存", async () => {
	const { runInNewContext } = await import("node:vm");
	const handlers: Record<string, (e: unknown) => void> = {};
	runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { URL, location: { origin: "http://localhost" }, self: { addEventListener: (type: string, fn: (e: unknown) => void) => { handlers[type] = fn; } } });
	for (const path of ["/peer/one/api/system", "/peer/one/hooks/dl/file", "/peer/one/browser/ws", "/api/system", "/hooks/dl/file"]) {
		let intercepted = false;
		handlers.fetch({ request: { method: "GET", url: `http://localhost${path}` }, respondWith: () => { intercepted = true; } });
		assert.equal(intercepted, false, path);
	}
});
