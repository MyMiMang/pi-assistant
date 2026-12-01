import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager, SettingsManager, findCutPoint, estimateTokens, convertToLlm, type AgentSession, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { boundedCompaction, compactSession } from "../src/pi-adapter/compaction-fallback.ts";
import { admitTurn } from "../src/pi-adapter/preflight-admission.ts";
import { estimateContextTokens } from "../src/pi-adapter/budget-meter.ts";
import { channelCapacity } from "../src/pi-adapter/channel-capabilities.ts";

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
function fixture(mode: "success" | "failure" | "cancel" = "success", initial = { compaction: { keepRecentTokens: 20_000, reserveTokens: 1000 } }) {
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
