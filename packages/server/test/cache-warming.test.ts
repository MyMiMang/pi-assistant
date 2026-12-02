/** Pi 1.7 保活回归：真实会话配置、公开事件归一化及 SQLite 账本；不等待 SDK 保活定时器。 */
import { isTempDataDir, TEST_DATA_DIR } from "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, test, type TestContext } from "node:test";
import type { AgentEvent, AgentSession, AgentSessionEvent } from "../src/pi-adapter/index.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

// 必须先设环境再加载业务模块，不能依赖静态 import 前面的赋值顺序。
process.env.PIA_MOCK = "1";
process.env.PIA_SANDBOX = "workspace";
const { config } = await import("../src/config.ts");
const { AgentSession: SdkAgentSession } = await import("@earendil-works/pi-coding-agent");
const { createPiSession, disposeSession, subscribeSession } = await import("../src/pi-adapter/index.ts");
const { createAgentSession } = await import("../src/agent-runtime/agent-session.ts");
const { bindSession } = await import("../src/agent-runtime/bind-session.ts");
const { runtime, runtimes } = await import("../src/agent-runtime/agent-runtime.ts");
const { DEFAULT_IDLE_SESSION_MS, reapIdleRuntimes } = await import("../src/agent-runtime/idle-reaper.ts");
const { getAgent } = await import("../src/agent-runtime/rows.ts");
const { createConversation } = await import("../src/conversations.ts");
const { db, setSetting } = await import("../src/db.ts");
const { bus } = await import("../src/bus.ts");
const modelStore = await import("../src/models.ts");
const { MOCK_PROVIDER, MOCK_MODEL, mockStats, resetMockStats } = await import("../src/pi-adapter/mock-provider.ts");
const { usageSummary } = await import("../src/usage/index.ts");

const MODEL = { provider: MOCK_PROVIDER, id: MOCK_MODEL };
// 与当前 Mock 会话的 provider/model 都不同，证明归属取自 usage entry，不从 session.model 猜。
const WARM_MODEL = { provider: "warm-fixture", id: "historical-model" };
const PRICE = { input: 2, output: 8, cacheRead: 0.25, cacheWrite: 3 };
const NEXT_PRICE = { input: 4, output: 16, cacheRead: 0.5, cacheWrite: 6 };
type Usage = Parameters<AgentSession["sessionManager"]["appendUsage"]>[3];
const USAGE: Usage = {
	input: 1000, output: 200, cacheRead: 3000, cacheWrite: 400, reasoning: 75, totalTokens: 4600,
	// SDK cost 故意不同于价格快照计算值：账本仍走现有 recordUsage 定价。
	cost: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
};
const NORMALIZED = { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 400, reasoning: 75, cost: 100 };
const setPrice = (price = PRICE) => setSetting("usagePrices", { [`${WARM_MODEL.provider}/${WARM_MODEL.id}`]: { mode: "price", currency: "USD", ...price } });

before(async () => {
	assert.equal(config.dataDir, TEST_DATA_DIR);
	assert.ok(isTempDataDir(dirname(config.dbPath)));
	assert.ok(isTempDataDir(config.workspaceRoot));
	assert.equal(config.allowModelNetwork, false);
	assert.equal(config.mock, true);
	setSetting("sandbox", "workspace");
	await modelStore.initModels(memoryCredentialStore());
	assert.ok(modelStore.models.getModel(MODEL.provider, MODEL.id));
});

function scope(name: string, group = false) {
	const agentId = `cache-warm-${name}`;
	db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?,?,?,?,?)")
		.run(agentId, name, "A", "#123", 100, MODEL.provider, MODEL.id);
	const conversationId = createConversation(agentId, name).id;
	const roomId = group ? `room-${agentId}` : null;
	if (roomId) {
		db.prepare("INSERT INTO rooms(id,name,created_at,updated_at) VALUES(?,?,100,100)").run(roomId, name);
		db.prepare("INSERT INTO room_members(room_id,agent_id,conversation_id,name,avatar,color,joined_at) VALUES(?,?,?,?,?,?,100)")
			.run(roomId, agentId, conversationId, name, "A", "#123");
		db.prepare("UPDATE conversations SET hidden = 1 WHERE id = ?").run(conversationId);
	}
	db.prepare("UPDATE conversations SET updated_at = 100 WHERE id = ?").run(conversationId);
	return { agentId, conversationId, roomId, agent: getAgent(agentId)! };
}

async function lowLevelSession(t: TestContext, name: string, cacheWarming?: "off" | "streaming" | "idle") {
	const cwd = join(config.workspaceRoot, `cache-warm-${name}`);
	mkdirSync(cwd, { recursive: true });
	const session = await createPiSession({
		models: modelStore.models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), model: MODEL,
		systemPromptAppend: [], extensions: [], tools: [], minimalExtensions: true, inMemorySession: true,
		...(cacheWarming === undefined ? {} : { cacheWarming }),
	});
	t.after(() => disposeSession(session));
	return session;
}

/**
 * 只截获公开 subscribe，并继续注册真实订阅。重放 SDK 合法的 entry_appended，不碰 _emit/cacheWarmer。
 * SessionManager.appendUsage 本身不会发事件；生产事件由 SDK cacheWarmer.onWarmed 发出。
 * 因而这验证公开事件之后的完整链路，不冒充定时器、上游请求或真实缓存命中测试。
 */
function publicEventReplay(t: TestContext) {
	type Listener = Parameters<AgentSession["subscribe"]>[0];
	const subscribers = new Map<AgentSession, Set<Listener>>();
	const original = SdkAgentSession.prototype.subscribe;
	t.mock.method(SdkAgentSession.prototype, "subscribe", function (this: AgentSession, listener: Listener) {
		let callbacks = subscribers.get(this);
		if (!callbacks) subscribers.set(this, callbacks = new Set());
		callbacks.add(listener);
		const off = original.call(this, listener);
		return () => { callbacks.delete(listener); off(); };
	});
	return (session: AgentSession, event: AgentSessionEvent) => {
		const callbacks = subscribers.get(session);
		assert.ok(callbacks?.size, "必须通过真实公开 subscribe 注册监听器");
		for (const callback of [...callbacks]) callback(event);
	};
}

function usageEvent(session: AgentSession, opts: { kind?: string; provider?: string; model?: string; usage?: Usage } = {}): AgentSessionEvent {
	return {
		type: "entry_appended",
		entry: session.sessionManager.appendUsage(opts.kind ?? "cache_warm", opts.provider ?? WARM_MODEL.provider, opts.model ?? WARM_MODEL.id, opts.usage ?? USAGE),
	};
}

interface UsageRow {
	id: string; agent_id: string; room_id: string | null; conversation_id: string | null; subagent_id: string | null;
	message_id: string | null; provider: string; model: string;
	input: number; output: number; cache_read: number; cache_write: number; reasoning: number;
	cost: number; saved: number; price: string; price_source: string;
}
const usageRows = (agentId: string) => db.prepare("SELECT * FROM usage_calls WHERE agent_id = ? ORDER BY rowid").all(agentId) as unknown as UsageRow[];
const chatState = () => ({
	messages: db.prepare("SELECT * FROM messages ORDER BY rowid").all(),
	conversations: db.prepare("SELECT * FROM conversations ORDER BY rowid").all(),
	agents: db.prepare("SELECT * FROM agents ORDER BY rowid").all(),
	rooms: db.prepare("SELECT * FROM rooms ORDER BY rowid").all(),
});
const closeTo = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

for (const mode of [undefined, "off", "streaming", "idle"] as const) {
	test(`createPiSession：${mode ?? "未指定"} 经公开 settingsManager getter 得到 ${mode ?? "streaming"}`, async t => {
		resetMockStats();
		const session = await lowLevelSession(t, `low-${mode ?? "default"}`, mode);
		assert.equal(session.settingsManager.getCacheWarmingMode(), mode ?? "streaming");
		assert.equal(mockStats.steps, 0, "创建会话不能发出模型请求");
	});
}

type AgentOptions = Parameters<typeof createAgentSession>[1];
const modeCases: { name: string; mode: "idle" | "streaming"; ext: AgentOptions["ext"]; task?: boolean; noConversation?: boolean; group?: boolean }[] = [
	{ name: "main", mode: "idle", ext: { allowSpawn: true, actor: "main" } },
	{ name: "group", mode: "idle", ext: { allowSpawn: true, actor: "group" }, group: true },
	{ name: "implicit-main", mode: "idle", ext: { allowSpawn: true } },
	{ name: "helper", mode: "streaming", ext: { allowSpawn: false, actor: "subagent", subagentId: "helper" } },
	// 单独钉住 task/subagentId 的排除条件，不依赖 background actor 顺带排除。
	{ name: "helper-main-actor", mode: "streaming", ext: { allowSpawn: false, actor: "main", subagentId: "helper-main" } },
	{ name: "task", mode: "streaming", ext: { allowSpawn: false, actor: "main" }, task: true },
	{ name: "background", mode: "streaming", ext: { allowSpawn: false, actor: "background" } },
	{ name: "no-conversation", mode: "streaming", ext: { allowSpawn: false, actor: "main" }, noConversation: true },
	{ name: "no-conversation-group", mode: "streaming", ext: { allowSpawn: false, actor: "group" }, noConversation: true },
];
for (const c of modeCases) {
	test(`真实 createAgentSession：${c.name} 使用 ${c.mode}`, async t => {
		const f = scope(`mode-${c.name}`, c.group);
		resetMockStats();
		const session = await createAgentSession(f.agent, {
			sessionDir: "sessions", model: MODEL, conversationId: c.noConversation ? null : f.conversationId,
			taskId: c.task ? "fixture-task" : null, ext: c.ext,
		});
		t.after(() => disposeSession(session));
		assert.equal(session.settingsManager.getCacheWarmingMode(), c.mode);
		assert.equal(mockStats.steps, 0);
	});
}

for (const kind of ["main", "group", "group-helper", "detached-helper"] as const) {
	test(`cache_warm → subscribeSession → bindSession：${kind} 独立记账、价格快照且聊天无副作用`, async t => {
		const replay = publicEventReplay(t);
		const f = scope(`ledger-${kind}`, kind.startsWith("group"));
		const conversationId = kind === "detached-helper" ? null : f.conversationId;
		const subagentId = kind.endsWith("helper") ? `helper-${f.agentId}` : undefined;
		const session = await lowLevelSession(t, `ledger-${kind}`);
		const normalized: AgentEvent[] = [], broadcasts: string[] = [];
		let settled = 0;
		t.after(subscribeSession(session, e => normalized.push(e)));
		t.after(bindSession(session, f.agentId, conversationId, null, () => { settled++; }, subagentId));
		t.after(bus.on(e => broadcasts.push(e.type)));
		const beforeChat = chatState();
		setPrice();
		resetMockStats();
		const first = usageEvent(session);
		assert.deepEqual(normalized, [], "appendUsage 不是 AgentSession 事件发射器");
		assert.equal(usageRows(f.agentId).length, 0);
		replay(session, first);
		const firstSnapshot = { ...usageRows(f.agentId)[0] };
		replay(session, usageEvent(session)); // 相同 token 的另一笔调用不能按值去重。
		setPrice(NEXT_PRICE);
		replay(session, usageEvent(session));
		const rows = usageRows(f.agentId);
		assert.equal(rows.length, 3);
		assert.equal(new Set(rows.map(r => r.id)).size, 3);
		assert.deepEqual({ ...rows[0] }, firstSnapshot, "改价不回算旧调用");
		assert.deepEqual(normalized, Array.from({ length: 3 }, () => ({ type: "cache_warmed", provider: WARM_MODEL.provider, model: WARM_MODEL.id, usage: NORMALIZED })));
		for (const [i, row] of rows.entries()) {
			assert.deepEqual([row.agent_id, row.conversation_id, row.subagent_id, row.room_id, row.message_id],
				[f.agentId, conversationId, subagentId ?? null, f.roomId, null]);
			assert.deepEqual([row.provider, row.model], [WARM_MODEL.provider, WARM_MODEL.id]);
			assert.deepEqual([row.input, row.output, row.cache_read, row.cache_write, row.reasoning], [1000, 200, 3000, 400, 75]);
			assert.equal(row.price_source, "custom");
			assert.deepEqual(JSON.parse(row.price), i < 2 ? PRICE : NEXT_PRICE);
			closeTo(row.cost, i < 2 ? 0.00555 : 0.0111);
			closeTo(row.saved, i < 2 ? 0.00525 : 0.0105);
			assert.notEqual(row.cost, USAGE.cost.total, "不能绕过快照系统直接采用 SDK cost");
		}
		const { totals } = usageSummary({ range: "all", agentId: f.agentId });
		assert.deepEqual([totals.calls, totals.input, totals.output, totals.cacheRead, totals.cacheWrite, totals.reasoning], [3, 3000, 600, 9000, 1200, 225]);
		closeTo(totals.cost, 0.0222);
		assert.equal(totals.unknownCalls, 0);
		assert.deepEqual(chatState(), beforeChat, "不插消息、不改对话/群时间和未读");
		assert.deepEqual(broadcasts, []);
		assert.equal(settled, 0);
		assert.equal(session.sessionManager.getBranch().filter(e => e.type === "message").length, 0);
		assert.equal(mockStats.steps, 0, "重放通知不请求模型");
	});
}

test("归一化仅接受 cache_warm usage；非 usage、其他 kind、空 provider/model 不记账", async t => {
	const replay = publicEventReplay(t), f = scope("ignored");
	const session = await lowLevelSession(t, "ignored");
	const normalized: AgentEvent[] = [], broadcasts: string[] = [];
	let settled = 0;
	t.after(subscribeSession(session, e => normalized.push(e)));
	t.after(bindSession(session, f.agentId, f.conversationId, null, () => { settled++; }));
	t.after(bus.on(e => broadcasts.push(e.type)));
	const beforeChat = chatState();
	const customId = session.sessionManager.appendCustomEntry("cache_warm", { usage: USAGE });
	replay(session, { type: "entry_appended", entry: session.sessionManager.getEntry(customId)! });
	for (const kind of ["compaction", "other", ""]) replay(session, usageEvent(session, { kind }));
	assert.deepEqual(normalized, [], "不能仅靠 entry_appended 或带 usage 字段就记成保活");
	for (const attribution of [{ provider: "" }, { model: "" }, { provider: "", model: "" }]) replay(session, usageEvent(session, attribution));
	assert.equal(usageRows(f.agentId).length, 0, "缺少 provider/model 归属不得落账");
	assert.deepEqual(chatState(), beforeChat);
	assert.deepEqual(broadcasts, []);
	assert.equal(settled, 0);
	// reasoning 是公开可选字段；缺失时归一化和落账都为 0。
	setPrice();
	const { reasoning: _reasoning, ...withoutReasoning } = USAGE;
	replay(session, usageEvent(session, { usage: withoutReasoning }));
	assert.equal(usageRows(f.agentId)[0].reasoning, 0);
	assert.deepEqual(normalized.at(-1), { type: "cache_warmed", provider: WARM_MODEL.provider, model: WARM_MODEL.id, usage: { ...NORMALIZED, reasoning: 0 } });
});

test("保活记账异常只记录日志、不向公开订阅传播；后续调用仍可入账", async t => {
	const replay = publicEventReplay(t), f = scope("failure");
	const session = await lowLevelSession(t, "failure");
	let settled = 0;
	const broadcasts: string[] = [];
	t.after(bindSession(session, f.agentId, f.conversationId, null, () => { settled++; }));
	t.after(bus.on(e => broadcasts.push(e.type)));
	const beforeChat = chatState();
	setPrice();
	const logged = t.mock.method(console, "error", () => {});
	// 在临时 SQLite 中制造真实 INSERT 失败，不替换 recordUsage 或 SDK 私有实现。
	db.exec(`CREATE TEMP TRIGGER fail_cache_warm_usage BEFORE INSERT ON usage_calls
		WHEN NEW.agent_id = '${f.agentId}' BEGIN SELECT RAISE(FAIL, 'fixture usage write failure'); END`);
	t.after(() => db.exec("DROP TRIGGER IF EXISTS fail_cache_warm_usage"));
	assert.doesNotThrow(() => replay(session, usageEvent(session)));
	assert.equal(logged.mock.callCount(), 1);
	assert.match(String(logged.mock.calls[0].arguments[0]), /记录保活用量失败/);
	assert.match(String(logged.mock.calls[0].arguments[1]), /fixture usage write failure/);
	assert.equal(usageRows(f.agentId).length, 0);
	db.exec("DROP TRIGGER fail_cache_warm_usage");
	assert.doesNotThrow(() => replay(session, usageEvent(session)));
	assert.equal(usageRows(f.agentId).length, 1);
	assert.equal(logged.mock.callCount(), 1);
	assert.equal(settled, 0);
	assert.deepEqual(chatState(), beforeChat);
	assert.deepEqual(broadcasts, []);
});

test("真实运行时收到保活后不 touch、不 settled，30 分钟边界仍能空闲驱逐", { timeout: 15000 }, async t => {
	const replay = publicEventReplay(t), f = scope("idle-runtime");
	const rt = runtime(f.agentId, f.conversationId);
	const session = await rt.ensure();
	assert.ok(session);
	assert.equal(session.settingsManager.getCacheWarmingMode(), "idle");
	let disposed = false, finishDispose!: () => void;
	const disposal = new Promise<void>(resolve => { finishDispose = resolve; });
	const originalDispose = session.dispose.bind(session);
	t.mock.method(session, "dispose", () => { originalDispose(); disposed = true; finishDispose(); });
	t.after(async () => {
		if (!disposed) await disposeSession(session);
		runtimes.delete(f.conversationId);
	});
	const normalized: AgentEvent[] = [], broadcasts: string[] = [];
	t.after(subscribeSession(session, e => normalized.push(e)));
	t.after(bus.on(e => broadcasts.push(e.type)));
	rt.lastActiveAt = 100;
	const beforeChat = chatState();
	setPrice();
	replay(session, usageEvent(session));
	assert.equal(usageRows(f.agentId).length, 1, "使用 runtime.ensure 内真实 bindSession，不重复绑定");
	assert.equal(rt.lastActiveAt, 100);
	assert.equal(rt.busy, false);
	assert.deepEqual(normalized.map(e => e.type), ["cache_warmed"]);
	assert.deepEqual(chatState(), beforeChat);
	assert.deepEqual(broadcasts, []);
	assert.ok(!reapIdleRuntimes({ now: 100 + DEFAULT_IDLE_SESSION_MS - 1, idleMs: DEFAULT_IDLE_SESSION_MS }).includes(f.conversationId));
	assert.ok(reapIdleRuntimes({ now: 100 + DEFAULT_IDLE_SESSION_MS, idleMs: DEFAULT_IDLE_SESSION_MS }).includes(f.conversationId));
	await disposal; // 真正等公开 dispose 完成，不能把后台释放的启动当完成。
	assert.equal(rt.session, null);
	assert.equal(runtimes.has(f.conversationId), false);
	assert.equal(usageRows(f.agentId).length, 1);
	assert.deepEqual(chatState(), beforeChat, "驱逐只释放内存，不删持久账本或聊天");
});
