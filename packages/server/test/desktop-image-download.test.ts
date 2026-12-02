/** 助理电脑镜像接入统一下载管理：关闭时不显示；开启后出现在“助理电脑”组；关着时不能手动下载 */
import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesktopStartupUpgradeDeps } from "../src/desktop/image-download.ts";
const { DESKTOP_IMAGE_ID, startImageDownload, autoUpgradeDesktopOnStartup } = await import("../src/desktop/image-download.ts");
const { listDownloads, downloadInfo } = await import("../src/downloads.ts");
const { updateDesktopSettings } = await import("../src/desktop/settings.ts");

test("助理电脑镜像：未开启时隐藏、开启后显示在“助理电脑”组，大小来自固定版本", async () => {
	assert.ok(!listDownloads().some((d) => d.id === DESKTOP_IMAGE_ID));
	await assert.rejects(startImageDownload(), /先在 设置 › 助理电脑 里开启/);
	updateDesktopSettings({ enabled: true });
	const d = downloadInfo(DESKTOP_IMAGE_ID)!;
	assert.equal(d.group, "助理电脑");
	assert.ok(d.size! > 1e8);
	assert.ok(listDownloads().some((x) => x.id === DESKTOP_IMAGE_ID));
	updateDesktopSettings({ enabled: false });
});

/** 新增启动升级测试全部注入内存依赖，不调用真实设置、下载、引擎或活动查询。 */
function startupFixture(options: {
	enabled?: boolean; custom?: boolean; image?: boolean; runtimeState?: string;
	running?: boolean; active?: boolean; available?: boolean; docker?: boolean;
	failAt?: string; warnFails?: boolean;
} = {}) {
	const events: string[] = [];
	const hit = (event: string) => {
		events.push(event);
		if (options.failAt === event) throw new Error(`${event} failed`);
	};
	const deps: DesktopStartupUpgradeDeps = {
		settings: () => { hit("settings"); return { enabled: options.enabled ?? true }; },
		isCustomImage: () => { hit("custom"); return options.custom ?? false; },
		backend: () => {
			hit("backend");
			return {
				downloadId: options.docker ? undefined : "fake-runtime",
				fixedPorts: !options.docker,
				detect: async () => { hit("detect"); return { ok: options.available ?? true }; },
				engineRunning: async () => { hit("running"); return options.running ?? false; },
				stopEngine: async () => { hit("stop"); },
			};
		},
		runtimeDownloadState: (id) => { assert.equal(id, "fake-runtime"); hit("runtime"); return options.runtimeState ?? "ready"; },
		checkImagePresent: async () => { hit("image"); return options.image ?? false; },
		runInstall: async () => { hit("install"); },
		refreshPresent: async () => { hit("refresh"); },
		isDesktopActive: async () => { hit("active"); return options.active ?? false; },
		onChanged: async () => { hit("changed"); },
		warn: async () => { hit("warn"); if (options.warnFails) throw new Error("logger failed"); },
	};
	return { deps, events };
}
const beforeInstall = ["settings", "custom", "backend", "runtime", "image", "detect", "running"];

test("启动升级：关闭和自定义镜像直接跳过，不探测或触碰引擎", async () => {
	const disabled = startupFixture({ enabled: false });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(disabled.deps), { status: "skipped", reason: "disabled" });
	assert.deepEqual(disabled.events, ["settings"]);
	const custom = startupFixture({ custom: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(custom.deps), { status: "skipped", reason: "custom_image" });
	assert.deepEqual(custom.events, ["settings", "custom"]);
});

test("启动升级：组件和镜像齐全时不探测、不查询运行状态、不唤醒", async () => {
	const { deps, events } = startupFixture({ image: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "up_to_date" });
	assert.deepEqual(events, ["settings", "custom", "backend", "runtime", "image"]);
});

test("启动升级：缺镜像、原关机且无人使用，刷新后通知，再恰好休眠一次并通知", async () => {
	const { deps, events } = startupFixture();
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "upgraded", sleptVm: true });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active", "stop", "changed"]);
});

test("启动升级：安装期间开始使用电脑，结束时不得休眠", async () => {
	const { deps, events } = startupFixture();
	let active = false;
	deps.runInstall = async () => { events.push("install"); active = true; };
	deps.isDesktopActive = async () => { events.push("active"); return active; };
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "upgraded", sleptVm: false });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active"]);
});

test("启动升级：原本运行的虚拟机保留运行状态", async () => {
	const { deps, events } = startupFixture({ running: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "upgraded", sleptVm: false });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed"]);
});

test("启动升级：仅运行时落后也安装，完成后恢复休眠", async () => {
	for (const runtimeState of ["missing", "idle", "downloading", "error"]) {
		const { deps, events } = startupFixture({ image: true, runtimeState });
		assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "upgraded", sleptVm: true });
		assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active", "stop", "changed"]);
	}
	const unknown = startupFixture({ image: true });
	unknown.deps.runtimeDownloadState = () => { unknown.events.push("runtime"); return undefined; };
	assert.deepEqual(await autoUpgradeDesktopOnStartup(unknown.deps), { status: "upgraded", sleptVm: true });
	assert.deepEqual(unknown.events, [...beforeInstall, "install", "refresh", "changed", "active", "stop", "changed"]);
});

test("启动升级：安装失败仍安全休眠，返回 failed 而非拒绝", async () => {
	const { deps, events } = startupFixture({ failAt: "install" });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "install failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "active", "stop", "changed", "warn"]);
});

test("启动升级：安装失败但电脑正在使用时不休眠", async () => {
	const { deps, events } = startupFixture({ failAt: "install", active: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "install failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "active", "warn"]);
});

test("启动升级：后端不可用时不安装、不查询运行状态", async () => {
	const { deps, events } = startupFixture({ available: false });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "skipped", reason: "backend_unavailable" });
	assert.deepEqual(events, beforeInstall.slice(0, -1));
});

test("启动升级：普通 Docker 不查询运行时组件，也不停止引擎", async () => {
	const { deps, events } = startupFixture({ docker: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "upgraded", sleptVm: false });
	assert.deepEqual(events, [...beforeInstall.filter((event) => event !== "runtime"), "install", "refresh", "changed"]);
});

test("启动升级：活动查询失败时保守保留 VM，返回 failed", async () => {
	const { deps, events } = startupFixture({ failAt: "active" });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "active failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active", "warn"]);
});

test("启动升级：停止失败不重复停止，日志失败也不会产生拒绝", async () => {
	const { deps, events } = startupFixture({ failAt: "stop", warnFails: true });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "stop failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active", "stop", "warn"]);
});

test("启动升级：检测或查询失败只记录警告，不安装或停止", async () => {
	for (const failAt of beforeInstall) {
		const { deps, events } = startupFixture({ failAt });
		assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: `${failAt} failed` });
		assert.deepEqual(events, [...beforeInstall.slice(0, beforeInstall.indexOf(failAt) + 1), "warn"]);
	}
});

test("启动升级：刷新失败仍恢复休眠，再返回 failed", async () => {
	const { deps, events } = startupFixture({ failAt: "refresh" });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "refresh failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "active", "stop", "changed", "warn"]);
});

test("启动升级：通知失败也安全休眠，不重复停止或抛出拒绝", async () => {
	const { deps, events } = startupFixture({ failAt: "changed" });
	assert.deepEqual(await autoUpgradeDesktopOnStartup(deps), { status: "failed", error: "changed failed" });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed", "active", "stop", "changed", "warn"]);
});

test("启动升级：未提供活动检查时默认保留 VM", async () => {
	const { deps, events } = startupFixture();
	const { isDesktopActive: _unused, ...withoutActivity } = deps;
	assert.deepEqual(await autoUpgradeDesktopOnStartup(withoutActivity), { status: "upgraded", sleptVm: false });
	assert.deepEqual(events, [...beforeInstall, "install", "refresh", "changed"]);
});
