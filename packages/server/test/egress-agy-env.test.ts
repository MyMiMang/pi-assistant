/** 反重力出网环境与隔离 HOME：宿主环境里的代理变量与真实 HOME 绝不能穿透到隔离 stage 子进程。 */
import "./setup.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { egressEnv } from "../src/egress/runtime.ts";
import { buildAgyEnv } from "../src/cli-agents/agy-launch.ts";

const BRIDGE = "http://127.0.0.1:41234";

test("出网环境清掉宿主各种大小写代理变量，只留本地桥", () => {
	const env = egressEnv(BRIDGE, {
		HOME: "/host/home",
		HTTP_PROXY: "http://host-proxy:1",
		https_proxy: "http://host-proxy:1",
		ALL_PROXY: "socks5://host-proxy:1",
		No_Proxy: "*",
		PATH: "/usr/bin",
	});
	assert.equal(env.HTTP_PROXY, BRIDGE);
	assert.equal(env.https_proxy, BRIDGE);
	assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
	assert.equal(env.no_proxy, "127.0.0.1,localhost,::1");
	for (const [key, value] of Object.entries(env)) assert.notEqual(value, "http://host-proxy:1", `${key} 不该保留宿主代理`);
	for (const [key, value] of Object.entries(env)) assert.notEqual(value, "socks5://host-proxy:1", `${key} 不该保留宿主代理`);
});

test("隔离 stage 子进程 HOME 保持 stage，代理指向本地桥", () => {
	const dir = mkdtempSync(join(tmpdir(), "egress-agy-env-"));
	const stage = join(dir, "stage");
	try {
		const base = egressEnv(BRIDGE, { HOME: "/host/home", HTTPS_PROXY: "http://host-proxy:1", LANG: "zh_CN.UTF-8" }, "America/New_York");
		const env = buildAgyEnv({ dataDir: dir, homeOverride: stage, baseEnv: base });
		assert.equal(env.HOME, stage);
		assert.notEqual(env.HOME, "/host/home");
		assert.equal(env.HTTPS_PROXY, BRIDGE);
		assert.equal(env.https_proxy, BRIDGE);
		assert.equal(env.TZ, "America/New_York");
		assert.equal(env.LANG, "en_US.UTF-8");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
