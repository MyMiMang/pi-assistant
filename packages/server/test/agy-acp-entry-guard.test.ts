import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAntigravityChannel } from "../src/pi-adapter/cli-models/antigravity.ts";
import { classifyAgyFailure, failureCode, needsRelogin } from "../src/cli-agents/agy-acp-errors.ts";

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
