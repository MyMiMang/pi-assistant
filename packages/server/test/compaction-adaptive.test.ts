import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager, SettingsManager, findCutPoint, estimateTokens, convertToLlm, type AgentSession, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { boundedCompaction, compactSession } from "../src/pi-adapter/compaction-fallback.ts";
import { admitTurn } from "../src/pi-adapter/preflight-admission.ts";
import { estimateContextTokens } from "../src/pi-adapter/budget-meter.ts";
import { channelCapacity } from "../src/pi-adapter/channel-capabilities.ts";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { config } from "../src/config.ts";
import { createPiSession, disposeSession, PiModels, promptSession, lastAssistantText } from "../src/pi-adapter/index.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { seedArchivedToolHistory, seedCutBoundaryHistory } from "./fixtures/compaction-archived-history.ts";

const model = { provider: "adaptive-fixture", id: "chinese", name: "中文测试", api: "openai-completions", contextWindow: 32_000, maxTokens: 1000, baseUrl: "mock://adaptive" } as Model<string>;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const reply = (text: string) => ({ role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: 2,
	stopReason: "stop", content: [{ type: "text", text }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as AssistantMessage;

function prepareCompaction(entries: SessionEntry[], settings: ReturnType<SettingsManager["getCompactionSettings"]>) {
	const start = entries.findLastIndex(e => e.type === "compaction") + 1;
	const cut = findCutPoint(entries, start, entries.length, settings.keepRecentTokens);
	if (cut.firstKeptEntryIndex <= start) return undefined;
	const messages = entries.slice(start, cut.firstKeptEntryIndex).flatMap(e => e.type === "message" ? [e.message] : []);
	return { firstKeptEntryId: entries[cut.firstKeptEntryIndex].id, messagesToSummarize: messages,
		turnPrefixMessages: [], isSplitTurn: cut.isSplitTurn, tokensBefore: messages.reduce((n, m) => n + estimateTokens(m), 0),
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() }, settings };
}

// Real public managers + public SDK cut-point/commit; only session orchestration and
// provider transport are fixtures, so there is no network or persisted settings.
function fixture(mode: "success" | "failure" | "cancel" = "success", initial = { compaction: { keepRecentTokens: 20_000, reserveTokens: 1000 } }, target = model) {
	const model = target;
	const manager = SessionManager.inMemory();
	const settings = SettingsManager.inMemory(initial);
	const controller = new AbortController();
	let hook!: (event: unknown, ctx: unknown) => Promise<any>;
	let requests = 0;
	const observed: number[] = [];
	boundedCompaction()({ on: (name: string, handler: typeof hook) => { if (name === "session_before_compact") hook = handler; },
		appendEntry: (type: string, data: unknown) => manager.appendCustomEntry(type, data), getActiveTools: () => [], getAllTools: () => [] } as never);
	const session = { model, sessionId: manager.getSessionId(), sessionManager: manager, settingsManager: settings,
		isStreaming: false, isCompacting: false, systemPrompt: "", state: { tools: [] }, getActiveToolNames: () => [],
		compact: async () => {
			const current = settings.getCompactionSettings(model);
			observed.push(current.keepRecentTokens);
			const preparation = prepareCompaction(manager.getBranch(), current);
			if (!preparation) throw new Error("Nothing to compact");
			const result = await hook({ preparation, signal: controller.signal, reason: "manual" }, {
				model, sessionManager: manager, getSystemPrompt: () => "", abort: () => {},
				modelRegistry: { find: () => model, hasConfiguredAuth: () => true, streamSimple: () => ({ result: async () => {
					requests++;
					if (mode === "cancel") { controller.abort(); throw new Error("取消"); }
					if (mode === "failure") throw new Error("合成网络失败");
					return reply("用户要求保留中文历史和待办；尚未部署。");
				} }) },
			});
			if (result.cancel) throw new Error("compaction cancelled");
			const r = result.compaction;
			manager.appendCompaction(r.summary, r.firstKeptEntryId, r.tokensBefore, r.details);
			return r;
		},
	} as unknown as AgentSession;
	return { manager, settings, session, observed, requests: () => requests };
}
function chinese(manager: SessionManager) {
	for (let i = 0; i < 12; i++) {
		manager.appendMessage(user(`第${i}轮需求：` + "中文历史需要保存".repeat(220)));
		manager.appendMessage(reply("收到，等待验收。".repeat(50)));
	}
}

for (const trigger of ["manual", "preflight", "overflow"] as const) {
	test(`中文多轮 SDK 少于二万但统一估算超窗口：${trigger} 自适应整理并恢复设置`, async () => {
		const f = fixture(); chinese(f.manager);
		const before = f.settings.getSettings();
		const messages = f.manager.buildSessionProjection().messages;
		assert.ok(messages.reduce((n, m) => n + estimateTokens(m), 0) < 20_000);
		assert.ok(estimateContextTokens({ messages: convertToLlm(messages) }, model) > channelCapacity(model).tokenBudget);
		assert.equal(prepareCompaction(f.manager.getBranch(), f.settings.getCompactionSettings(model)), undefined);
		if (trigger === "preflight") assert.equal(await admitTurn(f.session, { text: "继续验收" }, () => false), true);
		else await compactSession(f.session, undefined, undefined, { trigger });
		assert.ok(f.requests() > 0);
		assert.ok(f.observed[0] > 0 && f.observed[0] < 20_000);
		assert.ok(f.manager.getBranch().some(e => e.type === "compaction"));
		assert.deepEqual(f.settings.getSettings(), before);
		assert.equal(await admitTurn(f.session, { text: "继续验收" }, () => false), true);
	});
}
for (const mode of ["failure", "cancel"] as const) {
	test(`整理${mode}也精确恢复普通与模型覆盖配置`, async () => {
		const f = fixture(mode, { compaction: { keepRecentTokens: 20_000, reserveTokens: 1000,
			modelOverrides: { [`${model.provider}/${model.id}`]: { keepRecentTokens: 19_000, reserveTokens: 1234 }, "other/model": { keepRecentTokens: 777 } } } } as never);
		chinese(f.manager);
		const before = f.settings.getSettings();
		await assert.rejects(compactSession(f.session, undefined, undefined, { trigger: "overflow" }));
		assert.ok(f.requests() > 0);
		assert.deepEqual(f.settings.getSettings(), before);
		assert.equal(f.manager.getBranch().some(e => e.type === "compaction"), false);
	});
}
test("默认配置在整理后恢复原有效上限，其他模型配置不变", async () => {
	const f = fixture("success", {} as never); chinese(f.manager);
	const before = f.settings.getCompactionSettings(model);
	const otherBefore = f.settings.getCompactionSettings({ provider: "other", id: "model" });
	await compactSession(f.session, undefined, undefined, { trigger: "preflight" });
	assert.ok(f.observed[0] < before.keepRecentTokens);
	assert.deepEqual(f.settings.getCompactionSettings(model), before);
	assert.deepEqual(f.settings.getCompactionSettings({ provider: "other", id: "model" }), otherBefore);
});

test("常规大历史不改阈值；单条超大输入无先前历史不伪造压缩", async () => {
	const large = fixture();
	for (let i = 0; i < 24; i++) { large.manager.appendMessage(user("a".repeat(4000))); large.manager.appendMessage(reply("done")); }
	await compactSession(large.session, undefined, undefined, { trigger: "preflight" });
	assert.equal(large.observed[0], 20_000);
	const single = fixture(); single.manager.appendMessage(user("中".repeat(30_000)));
	await assert.rejects(compactSession(single.session, undefined, undefined, { trigger: "overflow" }), /Nothing to compact/);
	assert.equal(single.observed[0], 20_000);
	assert.equal(single.requests(), 0);
	const empty = fixture();
	await assert.rejects(Promise.resolve(admitTurn(empty.session, { text: "中".repeat(30_000) }, () => false)), /无法继续整理/);
	assert.equal(empty.requests(), 0);
});

test("长工具轮因额度中断后，SDK 默认尾部超过渠道字符容量时自适应缩尾，保留原记录与设置", async () => {
	const target = { ...model, provider: "antigravity", api: "antigravity-cli", contextWindow: 1_048_576, maxTokens: 4096 };
	const f = fixture("success", undefined, target);
	f.manager.appendMessage(user("先前任务"));
	f.manager.appendMessage(reply("older ".repeat(7000)));
	f.manager.appendMessage(user("当前任务：继续开发；保留约束。" + "任务状态 ".repeat(2600)));
	for (let i = 0; i < 20; i++) {
		f.manager.appendMessage({ ...reply(""), stopReason: "toolUse", content: [{ type: "toolCall", id: `t-${i}`, name: "read", arguments: { path: `file-${i}.ts`, note: "x".repeat(1000) } }] });
		f.manager.appendMessage({ role: "toolResult", toolCallId: `t-${i}`, toolName: "read", content: [{ type: "text", text: "r".repeat(1200) }], isError: false, timestamp: i + 3 });
	}
	f.manager.appendMessage({ ...reply(""), content: [], stopReason: "error", errorMessage: "synthetic quota exhausted" });
	f.manager.appendCustomEntry("synthetic-status", {});
	const history = structuredClone(f.manager.getBranch()), settings = f.settings.getSettings();
	assert.ok(f.manager.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0) > 20_000);
	assert.equal(await admitTurn(f.session, { text: "切换账号后继续" }, () => false), true);
	assert.ok(f.observed[0] < 20_000, "过大的保留尾部不能卡在 SDK 默认值");
	assert.ok(f.requests() > 0);
	assert.deepEqual(f.manager.getBranch().slice(0, history.length), history, "不删改原历史");
	assert.deepEqual(f.settings.getSettings(), settings, "只为本次整理临时调整，随后恢复设置");
	const calls = f.requests();
	assert.equal(await admitTurn(f.session, { text: "继续" }, () => false), true);
	assert.equal(f.requests(), calls, "下一条消息复用摘要，不重复整理");
});

for (const seed of [seedArchivedToolHistory, seedCutBoundaryHistory]) for (const trigger of ["manual", "preflight", "overflow"] as const) test(`真实 SDK ${trigger}：${seed.name} 准备与 hook 使用同一工作视图`, async t => {
	const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	let requests = 0;
	models.registerProvider("antigravity", { api: "antigravity-cli", baseUrl: "mock://archived-history", models: [{
		id: "gemini-4-argon", name: "合成反重力", reasoning: false, input: ["text"], contextWindow: 1_048_576, maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}], streamSimple: (_model: Model<string>, context: { messages: unknown[] }, options: { piaContextSummary?: boolean }) => {
		const summary = options.piaContextSummary;
		if (summary) requests++;
		else assert.match(JSON.stringify(context.messages), /继续验收/);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: reply(summary ? "当前目标：继续验收；停止部署；已执行工具不要重跑。" : "继续验收成功。") });
		return stream;
	} });
	await models.setRuntimeApiKey("antigravity", "offline");
	const cwd = join(config.workspaceRoot, `archived-compaction-${trigger}`); mkdirSync(cwd, { recursive: true });
	const s = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"),
		model: { provider: "antigravity", id: "gemini-4-argon" }, systemPromptAppend: [], tools: [], minimalExtensions: true,
		extensions: [{ name: "summary", factory: boundedCompaction() }],
	});
	t.after(() => disposeSession(s));
	seed(s.sessionManager); s.refreshContext();
	const compactionsBefore = s.sessionManager.getBranch().filter(e => e.type === "compaction").length;
	if (seed === seedCutBoundaryHistory) {
		const entries = s.sessionManager.buildSessionProjection().entries;
		const boundary = entries.findLastIndex(e => e.sourceEntry.type === "compaction" && e.messages.length > 0);
		const tail = entries.slice(boundary + 1).flatMap(e => e.messages.map(message => ({ ...e.sourceEntry, type: "message" as const, message })));
		assert.equal(tail.reduce((n, e) => n + estimateTokens(e.message), 0), 20_033);
		assert.equal(findCutPoint(tail, 0, tail.length, 20_000).firstKeptEntryIndex, 0);
	}
	const before = readFileSync(s.sessionFile!), settings = s.settingsManager.getCompactionSettings(s.model);
	if (trigger === "preflight") assert.equal(await admitTurn(s, { text: "继续验收" }, () => false), true);
	else await compactSession(s, undefined, undefined, { trigger });
	assert.ok(requests > 0, "真正发出分段摘要，而不是停在 0/0");
	assert.equal(s.sessionManager.getBranch().filter(e => e.type === "compaction").length, compactionsBefore + 1);
	assert.ok(readFileSync(s.sessionFile!).subarray(0, before.length).equals(before), "原文和归档编辑全部保留");
	assert.deepEqual(s.settingsManager.getCompactionSettings(s.model), settings);
	const completed = requests;
	await promptSession(s, "继续验收");
	assert.equal(lastAssistantText(s), "继续验收成功。");
	assert.equal(requests, completed, "整理后下一轮无需再次整理");
});
