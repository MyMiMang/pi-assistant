import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { registerNativeSessionContext, releaseNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createAntigravityChannel, disposeAntigravityProcesses } from "../src/pi-adapter/cli-models/antigravity.ts";
import { classifyAgyFailure, failureCode, needsRelogin } from "../src/cli-agents/agy-acp-errors.ts";

test("持久 ACP 渠道连续两次全局停机均回收进程，永久释放后不再登记", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "agy-stop-twice-"));
	const trace = path.join(dir, "trace"), command = path.join(dir, "agy");
	const fake = fileURLToPath(new URL("./fixtures/fake-agy-acp-lifecycle.mjs", import.meta.url));
	writeFileSync(command, "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo ' acp '; exit 0; fi\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(fake) + " --trace " + JSON.stringify(trace) + "\n", { mode: 0o755 });
	const channel = createAntigravityChannel({ dataDir: dir, command: () => command, bridgeBaseUrl: () => "http://127.0.0.1:9",
		acp: { accountScope: () => "a", launchEnv: async () => ({}), retirePerTurn: false } });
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
