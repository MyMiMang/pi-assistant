import assert from "node:assert/strict";
import { createAgyAcpCandidate } from "../src/cli-agents/agy-acp-candidate.ts";

test("AGY 无工具单次总结仍过门禁且不注入原生工具提示", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-summary-"));
	let gates = 0, blocked = false;
	const candidate = createAgyAcpCandidate({ id: "summary", label: "summary", envName: "SUMMARY", name: "summary",
		dataDir: dir, command: () => process.execPath,
		commandArgs: () => [fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))],
		args: () => ["acp"], bridgeBaseUrl: () => "http://127.0.0.1:9", accountScope: () => "legacy",
		launchEnv: async () => { gates++; if (blocked) throw Error("proxy blocked"); return {}; },
		models: [], notFound: "missing", freshInputMaxChars: 60000 });
	const run = async (key?: string, tools = false, systemPrompt = "summary-only-marker") => {
		const context = normalizeContext({ systemPrompt, messages: [{ role: "user", content: "summarize", timestamp: 1 }],
			tools: tools ? [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }] : [] });
		const stream = candidate.channel.streamSimple({ id: "test", provider: "summary", api: "summary", input: ["text"] } as never, context, { sessionId: key, ...({ piaContextSummary: true } as object) });
		for await (const _ of stream) {}
		return stream.result();
	};
	try {
		const result = await run();
		assert.notEqual(result.stopReason, "error", JSON.stringify(result));
		const text = result.content.filter(c => c.type === "text").map(c => c.text).join("");
		assert.match(text, /summary-only-marker/);
		assert.doesNotMatch(text, /你在 Pi 助理中为用户工作|原生工具已执行/);
		assert.equal(gates, 1);
		const rejected = await run("unknown", true);
		assert.equal(rejected.stopReason, "error");
		assert.match(rejected.errorMessage ?? "", /缺少原生会话上下文/);
		assert.equal(gates, 1);
		const oversized = await run(undefined, false, "x".repeat(60_000));
		assert.equal(oversized.stopReason, "error");
		assert.match(oversized.errorMessage ?? "", /容量|过长|超出/);
		assert.equal(gates, 1, "ACP 拼入系统提示后超限，未进入启动门禁");
		blocked = true;
		assert.match((await run()).errorMessage ?? "", /proxy blocked/);
		assert.equal(gates, 2);
	} finally { candidate.disposeAll(); rmSync(dir, { recursive: true, force: true }); }
});
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { registerNativeSessionContext, releaseNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import { agySupportsAcpAsync, createAntigravityChannel, disposeAntigravityProcesses } from "../src/pi-adapter/cli-models/antigravity.ts";
import { classifyAgyFailure, failureCode, needsRelogin } from "../src/cli-agents/agy-acp-errors.ts";

test("持久 ACP 渠道连续两次全局停机均回收进程，永久释放后不再登记", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-stop-twice-"));
	const trace = path.join(dir, "trace"), command = path.join(dir, "agy");
	const fake = fileURLToPath(new URL("./fixtures/fake-agy-acp-lifecycle.mjs", import.meta.url));
	writeFileSync(command, "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo ' acp '; exit 0; fi\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(fake) + " --trace " + JSON.stringify(trace) + "\n", { mode: 0o755 });
	assert.equal(await agySupportsAcpAsync(command), true);
	const channel = createAntigravityChannel({ dataDir: dir, command: () => command, bridgeBaseUrl: () => "http://127.0.0.1:9",
		acp: { accountScope: () => "a", launchEnv: async () => ({}), retirePerTurn: false, requireMcpReadyBeforePrompt: false } });
	const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
	try {
		for (let n = 0; n < 2; n++) {
			registerNativeSessionContext("stop-" + n, { workspace: dir, requestPermission: async () => "once", isPaused: () => false, cancelPending: () => {}, onPause: () => () => {} });
			const context = normalizeContext({ messages: [
				{ role: "system", content: "", timestamp: 0, toolsAdded: [{ name: "pia_read", description: "read", parameters: { type: "object", properties: {} } }] },
				{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: n + 1 },
			] as never, systemPrompt: "" });
			const stream = channel.streamSimple({ id: "test", provider: "antigravity", api: "antigravity", input: ["text"] } as never, context, { sessionId: "stop-" + n } as never);
			for await (const _ of stream) {}
			const result = await stream.result();
			assert.notEqual(result.stopReason, "error", JSON.stringify(result));
			const pid = Number(readFileSync(trace, "utf8").trim().split("\n").at(-1)!.split(" ")[0]);
			assert.ok(alive(pid));
			disposeAntigravityProcesses();
			for (let i = 0; i < 100 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 20));
			assert.equal(alive(pid), false, "第 " + (n + 1) + " 次应停掉真实假进程");
		}
		channel.disposeAll();
		disposeAntigravityProcesses();
	} finally { releaseNativeSessionContext("stop-0"); releaseNativeSessionContext("stop-1"); channel.disposeAll(); rmSync(dir, { recursive: true, force: true }); }
});

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy-capability.mjs");

function deps(dir: string, marker: string) {
	return {
		dataDir: dir,
		bridgeBaseUrl: () => "http://127.0.0.1:1",
		command: () => FIXTURE,
		baseEnv: { ...process.env, FAKE_AGY_MARKER: marker },
		acp: {
			accountScope: () => "acct_a",
			launchEnv: async () => ({ HOME: dir }),
		},
	} as const;
}

test("发布版入口：官方 CLI 没有 ACP 能力时明确要求升级，不回落旧 CLI 通道", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-guard-"));
	const marker = path.join(dir, "legacy.log");
	try {
		process.env.FAKE_AGY_MODE = "no-acp";
		assert.throws(() => createAntigravityChannel(deps(dir, marker) as never), /请升级官方 CLI/);
		assert.equal(existsSync(marker), false, "旧 CLI 通道不能被启动");
		assert.equal(existsSync(`${marker}.legacy`), false, "旧 CLI 进程不能被拉起");
	} finally {
		delete process.env.FAKE_AGY_MODE;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("旧实现只能由测试显式注入（不传 acp）；生产代码没有环境变量开关", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-guard-"));
	const marker = path.join(dir, "legacy.log");
	try {
		process.env.FAKE_AGY_MODE = "no-acp";
		// 关键：环境变量不得把生产入口导向旧链路
		process.env.PIA_AGY_FORCE_LEGACY = "1";
		assert.throws(() => createAntigravityChannel(deps(dir, marker) as never), /ACP|升级/);
		// 显式不注入 acp 依赖时才允许旧通道（测试专用）
		const legacy = createAntigravityChannel({ ...deps(dir, marker), acp: undefined } as never);
		assert.equal(typeof legacy, "object");
	} finally {
		delete process.env.FAKE_AGY_MODE;
		delete process.env.PIA_AGY_FORCE_LEGACY;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("失败分类：只有官方明确认证拒绝才需要重新登录", () => {
	assert.equal(classifyAgyFailure("Error: Authentication required"), "auth");
	assert.equal(classifyAgyFailure('{"code":-32000,"message":"Authentication required"}'), "auth");
	assert.equal(failureCode("auth"), "auth_required");
	assert.equal(needsRelogin("auth"), true);

	assert.equal(classifyAgyFailure("User location is not supported for the API use"), "entitlement");
	assert.equal(failureCode("entitlement"), "entitlement_restricted");
	assert.equal(needsRelogin("entitlement"), false);

	assert.equal(classifyAgyFailure("connect ECONNREFUSED 127.0.0.1:3128"), "network");
	assert.equal(failureCode("network"), "network_error");
	assert.equal(needsRelogin("network"), false);

	assert.equal(classifyAgyFailure("固定代理已启用但无法保证反重力的隔离出口"), "proxy");
	assert.equal(needsRelogin("proxy"), false);

	assert.equal(classifyAgyFailure("官方 agy 不支持 ACP，请升级官方 CLI"), "unsupported");
	assert.equal(failureCode("unsupported"), "cli_needs_upgrade");
	assert.equal(classifyAgyFailure(""), "unknown");
	assert.equal(needsRelogin("unknown"), false);
});

test("ACP 整理后的续聊只检查实际增量；不支持 load 时超限不发送", async t => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-resume-budget-"));
	const trace = path.join(dir, "trace"), key = "native-resume-budget";
	let noLoad = false, scenario = "acp-cumulative-with-context";
	const candidate = createAgyAcpCandidate({ id: "resume-budget", label: "resume", envName: "RESUME", name: "resume-budget",
		dataDir: dir, command: () => process.execPath, commandArgs: () => [fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))],
		args: () => ["acp"], bridgeBaseUrl: () => "http://127.0.0.1:9", accountScope: () => "legacy", retirePerTurn: true,
		launchEnv: async () => ({}), extraEnv: () => ({ FAKE_AGY_TRACE: trace, FAKE_AGY_ACP_NO_LOAD: noLoad ? "1" : "0", FAKE_AGY_SCENARIO: scenario }),
		models: [], notFound: "missing", freshInputMaxChars: 60_000 });
	registerNativeSessionContext(key, { workspace: dir, requestPermission: async () => "once", isPaused: () => false, onPause: () => () => {} });
	t.after(() => { candidate.disposeAll(); releaseNativeSessionContext(key); rmSync(dir, { recursive: true, force: true }); });
	const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
	const [summary] = convertToLlm([{ role: "compactionSummary", summary: "已整理的旧记录", tokensBefore: 1000, timestamp: 1 }]);
	const model = { id: "test", provider: "resume-budget", api: "resume-budget", contextWindow: 100_000, maxTokens: 1000, input: ["text"] } as never;
	const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
	const run = async (messages: Parameters<typeof normalizeContext>[0]["messages"], systemPrompt: string) => {
		const context = normalizeContext({ systemPrompt, messages, tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }] });
		const stream = candidate.channel.streamSimple(model, context, { sessionId: key });
		for await (const _ of stream) {}
		return stream.result();
	};
	const largeSystem = "系统".repeat(14_000);
	const first = user("a".repeat(20_000), 2);
	const firstResult = await run([summary, first], largeSystem);
	assert.notEqual(firstResult.stopReason, "error", firstResult.errorMessage ?? "first prompt failed");
	assert.equal(firstResult.usage.input, 123);
	assert.equal(firstResult.usage.output, 0);
	const second = user("短增量", 3);
	scenario = "acp-cumulative-without-context";
	const secondResult = await run([summary, first, firstResult, second], largeSystem);
	assert.notEqual(secondResult.stopReason, "error", secondResult.errorMessage ?? "resume failed");
	assert.equal(secondResult.usage.input, 0, "无占用通知时不采信超窗累计");
	const turns = () => readFileSync(trace, "utf8").trim().split("\n").map(s => JSON.parse(s)).filter(e => e.event === "turn");
	assert.match(turns()[1].text, /短增量/);
	assert.doesNotMatch(turns()[1].text, /a{100}|系统系统/);
	noLoad = true;
	const blocked = await run([summary, first, firstResult, second, secondResult, user("又一条短增量", 4)], largeSystem);
	assert.equal(blocked.stopReason, "error");
	assert.match(blocked.errorMessage ?? "", /超出模型容量/);
	assert.equal(turns().length, 2);
});
