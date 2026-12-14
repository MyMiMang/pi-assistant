import "./setup.ts";
import { runSummaryPlan } from "../src/pi-adapter/compaction-runner.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { boundedCompaction, explicitContextOverflow, type CompactionProgress } from "../src/pi-adapter/compaction-fallback.ts";
import { requestSize, summaryPlan } from "../src/pi-adapter/compaction-budget.ts";

const model = (provider: string, api = "openai-completions", contextWindow = 32_000) => ({ provider, id: "summary", api, contextWindow, maxTokens: 1000, baseUrl: `mock://${provider}` }) as Model<string>;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const reply = (text: string, error?: string) => ({ stopReason: error ? "error" : "stop", errorMessage: error, content: [{ type: "text", text }], usage: { totalTokens: 10 } }) as AssistantMessage;
const getHook = (factory: ExtensionFactory, manager?: SessionManager) => {
	let hook!: (event: unknown, ctx: unknown) => Promise<unknown>;
	factory({ appendEntry: (type: string, data: unknown) => manager?.appendCustomEntry(type, data), on: (name: string, handler: typeof hook) => { if (name === "session_before_compact") hook = handler; } } as never);
	return hook;
};

test("只识别明确上下文溢出；不借内容拒绝、认证、网络或限流换渠道", () => {
	for (const text of ["Codex input exceeds context window", "400 prompt too long: 100001 > 100000", "Turn prefix summarization failed: context window exceeded"])
		assert.equal(explicitContextOverflow({ stopReason: "error", errorMessage: text }), true, text);
	for (const text of ["400 内容审计", "429 context window exceeded", "401 Unauthorized", "400 input refused", "fetch failed"])
		assert.equal(explicitContextOverflow({ stopReason: "error", errorMessage: text }), false, text);
});

for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "google-vertex"]) {
	test(`${api} 共用整理层：中途失败后续跑，跨协议复用同内容块进度`, async () => {
		const target = model("ordinary-fixture", api);
		const manager = SessionManager.inMemory();
		const tail = manager.appendMessage(user("保留的近期内容"));
		const history = [user("完整历史" + "中".repeat(30_000))];
		const inputs: string[] = [];
		let requests = 0;
		const confirmations: number[] = [];
		const hook = getHook(boundedCompaction({ progress: p => { if (p.status === "running" && p.completed === p.resumed) confirmations.push(p.resumed); } }), manager);
		const ctx = { model: target, getSystemPrompt: () => "", sessionManager: manager, abort: () => {}, modelRegistry: {
			find: () => target, hasConfiguredAuth: () => true, streamSimple: (_m: unknown, context: unknown) => ({ result: async () => { inputs.push(JSON.stringify(context)); return ++requests === 2 ? reply("", "429 quota exceeded") : reply("成功摘要，保留待办"); } }),
		} };
		const event = { reason: "manual", signal: new AbortController().signal, preparation: { messagesToSummarize: history, turnPrefixMessages: [], firstKeptEntryId: tail, tokensBefore: 1000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() } } };
		assert.deepEqual(await hook(event, ctx), { cancel: true });
		assert.equal(requests, 2);
		assert.ok((await hook(event, ctx) as { compaction?: unknown }).compaction);
		assert.ok(confirmations.includes(1));
		assert.equal(inputs.filter(input => input === inputs[0]).length, 1, "成功块只请求一次");
		const before = requests;
		target.api = "different-route";
		assert.ok((await hook(event, ctx) as { compaction?: unknown }).compaction);
		assert.equal(requests, before, "换协议继续复用同内容块和归约结果");
	});
}

test("第 1 段暂停或失败可继续整理，原生 ACP 和无模型不可继续", async () => {
	for (const state of ["paused", "network", "native", "no-model"] as const) {
		const target = state === "no-model" ? undefined : state === "native"
			? model("native-fixture", "native-fixture-acp-native") : model("primary");
		const manager = SessionManager.inMemory();
		const tail = manager.appendMessage(user("近期消息"));
		const controller = new AbortController();
		const updates: CompactionProgress[] = [];
		const hook = getHook(boundedCompaction({ progress: p => updates.push(p) }), manager);
		let requests = 0;
		assert.deepEqual(await hook({ reason: "manual", signal: controller.signal, preparation: {
			messagesToSummarize: [user("历史消息")], turnPrefixMessages: [], firstKeptEntryId: tail, tokensBefore: 500,
		} }, { model: target, sessionManager: manager, getSystemPrompt: () => "", abort: () => {}, modelRegistry: {
			find: () => target, hasConfiguredAuth: () => true, streamSimple: () => ({ result: async () => {
				requests++;
				if (state === "paused") controller.abort();
				throw new Error("临时网络错误");
			} }),
		} }), { cancel: true }, state);
		const canResume = state === "paused" || state === "network";
		assert.equal(requests, Number(canResume), state);
		assert.equal(updates.at(-1)?.completed, 0, state);
		assert.equal(updates.at(-1)?.status, state === "paused" ? "interrupted" : "error", state);
		assert.equal(updates.at(-1)?.canResume, canResume, state);
	}
});

test("UTF-8 分批保留旧摘要和长消息，图片按模态而非 base64，超过八段仍按历史生成有限计划", () => {
	const text = '中文😀\\"\n'.repeat(5_000);
	const plan = summaryPlan(model("primary"), [user(text)], "停止部署；保留文件 a.ts", "保留待办");
	assert.ok(plan.parts.length > 1);
	assert.ok(plan.parts.join("").includes(text));
	assert.ok(plan.parts.join("").includes("停止部署；保留文件 a.ts"));
	const long = summaryPlan(model("primary"), [user(text.repeat(20))], "", "");
	assert.ok(long.parts.length > 8);
	assert.ok(long.parts.join("").includes(text.repeat(20)), "不能丢掉超八段的旧历史");
	assert.ok(requestSize({ messages: [{ role: "user", timestamp: 1, content: [{ type: "image", mimeType: "image/png", data: "A".repeat(500_000) }] }] }) < 2000);
});

test("长工具输出不被 SDK 摘要截断；AGY 字符约束进入分批", () => {
	const value = "开头" + "a".repeat(40_000) + "MIDDLE" + "b".repeat(30_000) + "TAIL 禁止重试";
	const plan = summaryPlan(model("antigravity", "antigravity-cli", 200_000), [
		{ role: "toolResult", toolName: "read", toolCallId: "pair-19", timestamp: 1, isError: true, content: [{ type: "text", text: value }] },
	], "", "");
	assert.ok(plan.parts.length > 1);
	assert.ok(plan.parts.every(p => p.length < 60_000));
	assert.equal(plan.parts.join(""), `[toolResult read id=pair-19 error]\n${value}\n\n`);
});

test("不同调用 ID 交换后摘要输入不同，巨大调用参数跨批仍带配对和顺序", () => {
	const history = (a: string, b: string): Parameters<typeof summaryPlan>[1] => [
		{ ...reply(""), role: "assistant", timestamp: 1, content: [
			{ type: "toolCall", id: a, name: "write", arguments: { path: "a.ts", content: "x".repeat(120_000) + "末尾" } },
			{ type: "toolCall", id: b, name: "write", arguments: { path: "b.ts" } },
		] },
		{ role: "toolResult", timestamp: 2, toolCallId: "A", toolName: "write", isError: true, content: [{ type: "text", text: "failed" }] },
	];
	const plan = (a: string, b: string) => summaryPlan(model("primary"), history(a, b), "", "").parts.join("");
	const source = plan("A", "B");
	assert.notEqual(source, plan("B", "A"));
	assert.ok(summaryPlan(model("primary"), history("A","B"), "", "").parts.length > 1);
	const first = source.match(/\[toolCall write id=A\]\n([^]*?)\n\n\[toolCall write id=B\]/)?.[1];
	assert.ok(first);
	assert.deepEqual(JSON.parse(first), { path: "a.ts", content: "x".repeat(120_000) + "末尾" });
});

function recordWrite(manager: SessionManager, path: string) {
	manager.appendMessage({ ...reply(""), role: "assistant", timestamp: 1, content: [{type:"toolCall", id:path, name:"write", arguments:{path}}] });
	manager.appendMessage({ role:"toolResult", timestamp:2, toolCallId:path, toolName:"write", isError:false, content:[{type:"text",text:"完成"}] });
}

test("连续整理继承结构化文件追踪，并兼容旧 SDK 与首轮候选记录", async () => {
	const primary = model("primary");
	const h = getHook(boundedCompaction());
	const manager = SessionManager.inMemory();
	const initial = manager.appendMessage(user("旧近期"));
	manager.appendCompaction("旧摘要\n\n文件操作记录（来自已发生的调用）：\n读取：old.ts", initial, 500, { modifiedFiles: ["legacy.ts"] });
	for (const path of ["first.ts", "second.ts"]) {
		recordWrite(manager, path);
		const tail = manager.appendMessage(user("近期"));
		const result = await h({ reason: "overflow", signal: new AbortController().signal,
			preparation: { messagesToSummarize: [user("信息")], turnPrefixMessages: [], firstKeptEntryId: tail, tokensBefore: 500,
				fileOps: { read: new Set(), written: new Set(["never-ran.ts"]), edited: new Set() } } }, {
			model: primary, getSystemPrompt: () => "",
			sessionManager: manager,
			modelRegistry: { find: () => primary, hasConfiguredAuth: () => true, streamSimple: () => ({ result: async () => reply("故意省略了文件名") }) },
		}) as { compaction: { summary: string; details: { writtenFiles: string[]; modifiedFiles: string[]; readFiles: string[] } } };
		assert.match(result.compaction.summary, /old\.ts[\s\S]*first\.ts[\s\S]*legacy\.ts/);
		assert.deepEqual(result.compaction.details.writtenFiles, path === "first.ts" ? ["first.ts"] : ["first.ts", "second.ts"]);
		manager.appendCompaction(result.compaction.summary, tail, 500, result.compaction.details);
	}
});

for (const [provider, api] of [["antigravity", "antigravity-cli"], ["codex", "codex-app-server"], ["openai-codex", "openai-codex-responses"], ["claude-code", "claude-code-cli"], ["opencode-cli", "opencode-acp"], ["ordinary", "anthropic-messages"], ["ordinary", "google-generative-ai"], ["ordinary", "openai-responses"], ["ordinary", "openai-completions"]]) {
	test(`${provider}/${api} 旧摘要含十万字文件清单也只请求一次，完整路径留存`, async () => {
		const primary = model(provider, api, 32_000);
		const manager = SessionManager.inMemory();
		const oldTail = manager.appendMessage(user("历史"));
		const paths = Array.from({ length: 1200 }, (_, i) => `/synthetic/${i}/${"long-path-".repeat(8)}.ts`);
		const previousSummary = "待验收；禁止发布。\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n" + paths.map(p => `读取：${p}`).join("\n");
		manager.appendCompaction(previousSummary, oldTail, 100000, { readFiles: paths });
		const tail = manager.appendMessage(user("继续验收"));
		const before = JSON.stringify(manager.getBranch());
		let requests = 0;
		const h = getHook(boundedCompaction());
		const result = await h({ signal: new AbortController().signal, preparation: {
			messagesToSummarize: [user("历史")], turnPrefixMessages: [], previousSummary, firstKeptEntryId: tail, tokensBefore: 100000,
		} }, { model: primary, getSystemPrompt: () => "", sessionManager: manager, abort: () => {}, modelRegistry: {
			find: () => primary, hasConfiguredAuth: () => true, streamSimple: (_model: unknown, context: unknown) => {
				requests++;
				assert.match(JSON.stringify(context), /待验收；禁止发布/);
				assert.doesNotMatch(JSON.stringify(context), /long-path/);
				return { result: async () => reply("待验收；禁止发布。") };
			},
		} }) as { compaction: { summary: string; firstKeptEntryId: string; details: { readFiles: string[] } } };
		assert.equal(requests, 1);
		assert.equal(result.compaction.firstKeptEntryId, tail);
		assert.match(result.compaction.summary, /history_read.*latest-compaction/);
		assert.ok(result.compaction.summary.length < 2048);
		assert.deepEqual(result.compaction.details.readFiles, paths);
		assert.ok(JSON.stringify(manager.getBranch().filter(e => e.type !== "usage")) === before, "规划和摘要只能追加用量，不能改动原始记录");
	});
}

test("当前模型独立整理：API、登录 Codex 和 CLI；失败/不支持均不换渠道", async () => {
	for (const mode of ["api", "codex-login", "codex-cli", "agy", "native", "refusal", "overflow", "length"] as const) {
		const api = ({ "codex-login": "openai-codex-responses", "codex-cli": "codex-app-server", agy: "antigravity-cli", native: "native-fixture-acp-native" } as Record<string, string>)[mode] ?? "openai-completions";
		const primary = model(mode === "native" ? "native-fixture" : mode, api);
		const calls: string[] = [], usage: string[] = [];
		let aborts = 0;
		const h = getHook(boundedCompaction({ usage: m => usage.push(m.provider), progress: () => { throw new Error("合成进度通知失败"); } }));
		const manager = SessionManager.inMemory();
		recordWrite(manager, "src/a.ts");
		const tail = manager.appendMessage(user("近期内容"));
		const result = await h({ reason: "overflow", signal: new AbortController().signal, customInstructions: "不要重放动作", preparation: {
			messagesToSummarize: [user("已执行动作；还需验收")], turnPrefixMessages: [user("停止部署")],
			previousSummary: "旧摘要", firstKeptEntryId: tail, tokensBefore: 500, fileOps: { read: new Set(), written: new Set(["src/a.ts"]), edited: new Set() },
		} }, {
			model: primary, getSystemPrompt: () => "系统规则",
			sessionManager: manager,
			modelRegistry: {
				find: () => primary, hasConfiguredAuth: () => true,
				getAvailable: () => { assert.fail("不能寻找其他模型"); },
				streamSimple: (m: Model<string>, ctx: Parameters<typeof requestSize>[0], options: { piaContextSummary: boolean; onPayload: (p: unknown, m: Model<string>) => unknown }) => {
					assert.equal(ctx.tools, undefined);
					assert.equal(options.piaContextSummary, true);
					options.onPayload({ input: JSON.stringify(ctx.messages) }, m);
					assert.match(JSON.stringify(ctx.messages), /不要重放动作.*旧摘要.*停止部署/);
					calls.push(m.provider);
					const response = mode === "length" ? { ...reply("未完成"), stopReason: "length" } : mode === "refusal" || mode === "overflow" ? reply("", mode === "refusal" ? "400 内容审计" : "context window exceeded") : reply("已执行动作；停止部署；待验收");
					return { result: async () => response };
				},
			}, abort: () => { aborts++; },
		}) as { cancel?: boolean; compaction?: { summary: string } };
		assert.deepEqual(calls, mode === "native" ? [] : [mode], mode);
		assert.deepEqual(usage, calls, mode);
		if (["api", "codex-login", "codex-cli", "agy"].includes(mode)) assert.match(result.compaction?.summary ?? "", /停止部署.*待验收[\s\S]*src\/a\.ts/);
		else { assert.deepEqual(result, { cancel: true }); assert.equal(aborts, 1); }
	}
});

test("每段摘要独立超时；前段用时和等待确认不会消耗后段时间", async (t) => {
	const deadlines: AbortController[] = [];
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 5 * 60_000);
		const controller = new AbortController(); deadlines.push(controller); return controller.signal;
	});
	const plan = summaryPlan(model("timeout"), [user("中".repeat(16_000))], "", "");
	assert.ok(plan.parts.length > 1);
	let calls = 0;
	const result = await runSummaryPlan(plan, new AbortController().signal, async (_ctx, _output, signal) => {
		if (calls++) deadlines[calls - 2].abort();
		assert.equal(signal.aborted, false, "上一段过期不能停止这一段");
		return reply("已有摘要与新增待办");
	});
	assert.equal(calls, plan.parts.length);
	assert.equal(result.summary, "已有摘要与新增待办");
});

test("重建渠道只比较实际线路：请求头次序无关，原地改地址、协议、请求头或失去授权均中止", async () => {
	for (const mode of ["reorder", "address", "api", "header", "auth", "stream", "authHeader"] as const) {
		const target = model("route-fixture"), registered = { ...target };
		const manager = SessionManager.inMemory();
		const tail = manager.appendMessage(user("最近内容"));
		const hook = getHook(boundedCompaction(), manager);
		let changed = false, calls = 0;
		const stream = () => {};
		const registry = {
			find: () => registered, hasConfiguredAuth: () => !(changed && mode === "auth"),
			getProvider: () => ({
				id: target.provider, baseUrl: target.baseUrl, authHeader: changed && mode === "authHeader",
				headers: changed ? { b: "2", a: mode === "header" ? "new" : "1" } : { a: "1", b: "2" },
				streamSimple: changed && mode === "stream" ? () => {} : stream,
			}),
			streamSimple: () => ({ result: async () => {
				calls++;
				changed = true;
				if (mode === "address") registered.baseUrl = "mock://another";
				if (mode === "api") registered.api = "different-api";
				return reply("已保存进度");
			} }),
		};
		const result = await hook({ reason: "manual", signal: new AbortController().signal, preparation: {
			messagesToSummarize: [user("历史")], turnPrefixMessages: [], firstKeptEntryId: tail, tokensBefore: 500,
		} }, { model: target, modelRegistry: registry, sessionManager: manager, getSystemPrompt: () => "", abort() {} });
		assert.equal(calls, 1, mode);
		if (mode === "reorder") assert.ok((result as { compaction?: unknown }).compaction);
		else assert.deepEqual(result, { cancel: true }, mode);
	}
});
