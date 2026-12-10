import assert from "node:assert/strict";
process.env.PIA_AGY_FORCE_LEGACY ??= "1"; // 仅测试：旧实现显式注入，生产不回落
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { Env } from "../src/routes/common.ts";

const rtA = "synthetic-refresh-token-account-A-0001";
const rtB = "synthetic-refresh-token-account-B-0002";
const rtC = "synthetic-refresh-token-google-C-0003";
const rtD = "synthetic-refresh-token-google-D-0004";
const profileA = { subject: "google-sub-A", email: "a@fixture.test" };
const profileB = { subject: "google-sub-B", email: "b@fixture.test" };
const profileC = { subject: "google-sub-C", email: "c@fixture.test" };
const profileD = { subject: "google-sub-D", email: "d@fixture.test" };
const path = "/api/agy-rt-import";

async function worker(dir: string, phase: string) {
	assert.equal(process.env.PIA_DATA_DIR, dir);
	const { getSetting } = await import("../src/db.ts");
	const { EncryptedCredentialStore } = await import("../src/secrets.ts");
	const { agyAccountGate } = await import("../src/cli-agents/agy-account-gate.ts");
	const { createAgyAccountVault } = await import("../src/cli-agents/agy-account-vault.ts");
	const { setAgyLoginLaunchForTests } = await import("../src/cli-agents/agy-login-hook.ts");
	// 安全红线：测试一律无头启动登录脚本，绝不拉起真实 macOS Terminal。
	setAgyLoginLaunchForTests((script) => ({ command: "/bin/sh", args: [script] }));
	const { activeAgyRtAccount } = await import("../src/cli-agents/agy-account-journal.ts");
	const { officialProfileDirs } = await import("../src/cli-agents/agy-official-profile.ts");
	const { buildAgyEnv } = await import("../src/cli-agents/agy-launch.ts");
	const { agyTokenFilePath, readAgyTokenFile, writeAgySeedTokenFile, writeAgyTokenFileAtomic } = await import("../src/cli-agents/agy-oauth-identity.ts");
	const { mountAgyRtImport } = await import("../src/routes/agy-rt-import.ts");

	const storage = new EncryptedCredentialStore();
	let refreshedCount = 0;
	let backgroundRefresh = 0;
	let failB = false;
	let loginMode: "cancel" | "C" | "D" | "empty" = "C";
	let loginStarted: (() => void) | null = null;
	let loginRelease: Promise<void> | null = null;

	const loginCli = async (stageHome: string, signal: AbortSignal) => {
		loginStarted?.();
		if (loginMode === "cancel") {
			await new Promise<void>((_, reject) => {
				if (signal.aborted) return reject(new Error("aborted"));
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		}
		if (loginRelease) await loginRelease;
		signal.throwIfAborted();
		if (loginMode === "empty") return; // 官方没写任何状态 → 探测必须失败
		// 官方程序自己的状态目录（Pi 不读、不复制）
		mkdirSync(join(stageHome, ".official-state"), { recursive: true });
		writeFileSync(join(stageHome, ".official-state", "state.json"), "{}");
	};

	// 官方登录是否成功只由 ACP 探测决定；测试替身不涉及令牌
	const probeCli = async () => {
		if (loginMode === "empty") throw new Error("Authentication required");
	};

	let userinfoCalls = 0;
	const transport: typeof fetch = async () => {
		userinfoCalls++;
		throw new Error("Pi 不得调用 userinfo 或刷新接口");
	};

	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: true, deviceId: null, ip: "127.0.0.1" }); return next(); });
	mountAgyRtImport(app, undefined, createAgyAccountVault({
		storage: () => storage,
		dataDir: () => dir,
		command: () => "/usr/bin/true",
		onAccountChanged: async () => { refreshedCount++; },
		refreshInBackground: () => { backgroundRefresh++; },
		transport,
		probeCli,
		loginCli,
	}));
	const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const origin = `http://127.0.0.1:${addr.port}`;
	const status = async () => (await fetch(origin + path)).json();
	const post = (suffix: string, body: object) => fetch(origin + path + suffix, {
		method: "POST",
		headers: { origin, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

	const waitForGoogleLogin = async () => {
		for (let i = 0; i < 60; i++) {
			const s = await status();
			if (s.googleLogin && s.googleLogin.state !== "running") return s;
			await new Promise(r => setTimeout(r, 25));
		}
		throw new Error("google login timed out");
	};

	try {
		if (phase === "add-and-switch") {
			// 1) 旧 RT 写入已废止：410，且不会产生新记录
			assert.equal((await post("", { refreshToken: rtA })).status, 410, "旧 RT 写入应废止");
			let s = await status();
			assert.equal(s.accounts.filter((x: { source: string }) => x.source === "rt").length, 0);

			// 2) 官方登录两次：无令牌复制、无 userinfo、邮箱用可辨识标签
			let loginStartedCount = 0;
			loginStarted = () => { loginStartedCount++; };
			let firstActive: string | null = null;
			for (const mode of ["C", "D"] as const) {
				loginMode = mode;
				assert.equal((await post("/google-login/start", {})).status, 200);
				const after = await waitForGoogleLogin();
				assert.equal(after.googleLogin?.state, "succeeded");
				assert.match(String(after.googleLogin?.email), /^账号 \d+ · \d+月\d+日$/);
				// 首登必须自动激活（否则卡片会一直停在未登录）；第二次登录不得抢走当前号。
				const nowActive = (await status()).current?.subject ?? null;
				if (firstActive === null) {
					assert.ok(nowActive, "首次官方登录应自动激活该档案");
					firstActive = nowActive;
				} else {
					assert.equal(nowActive, firstActive, "添加第二个官方账号不得切走当前号");
				}
			}
			s = await status();
			const officials = s.accounts.filter((x: { source: string }) => x.source === "google");
			assert.equal(officials.length, 2);
			assert.ok(officials.every((x: { enabled: boolean; subject: string }) => x.enabled === true && /^p_[A-Za-z0-9_-]+$/.test(x.subject)));
			assert.equal(loginStartedCount, 2, "两次登录都真正启动过");
			assert.equal(userinfoCalls, 0, "Pi 不得调用 userinfo");
			for (const row of officials) {
				assert.equal(existsSync(agyTokenFilePath(officialProfileDirs(dir, row.subject).home)), false, "Pi 不复制官方凭据");
			}
			assert.equal((await status()).current?.subject, firstActive, "首登自动激活，二登保持当前号不变");

			// 3) 官方切换 / 移除真正操作新元数据
			const [c, d] = officials;
			assert.equal((await post("/switch-google", { subject: c.subject })).status, 200);
			assert.equal((await status()).current?.subject, c.subject);
			assert.equal((await post("/switch-google", { subject: d.subject })).status, 200);
			assert.equal((await post("/remove", { subject: d.subject })).status, 409, "当前账号不可移除");
			assert.equal((await post("/switch-google", { subject: c.subject })).status, 200);
			assert.equal((await post("/remove", { subject: d.subject })).status, 200);
			assert.equal((await status()).accounts.filter((x: { source: string }) => x.source === "google").length, 1);

			// 4) 未知/旧 RT 档案切换被拒，但不影响官方账号切换
			const legacySwitch = await post("/switch", { subject: "google-sub-A" });
			assert.equal(legacySwitch.status, 410, "旧 /switch 一律 410，不接受其它状态");
			assert.equal((await status()).current?.subject, c.subject);

			// 5) 官方档案元数据不含凭据明文
			const meta = getSetting<string>("agyOfficialProfilesV1", "");
			assert.ok(!meta || (!meta.includes("refresh_token") && !meta.includes("access_token")));
		} else {
			const s1 = await status();
			assert.equal(s1.accounts.filter((x: { source: string }) => x.source === "google").length, 1);
			assert.equal(s1.current?.source, "google");
		}
	} finally {
		await new Promise<void>(r => server.close(() => r()));
	}
}


type FastMode = "fast" | "fast-invalid" | "sync-fail" | "proxy-cut" | "skip-userinfo" | "switch-google" | "chain" | "busy";
type FastResult = Record<string, unknown>;

async function fastWorker(dir: string, mode: FastMode) {
	assert.equal(process.env.PIA_DATA_DIR, dir);
	const { bus } = await import("../src/bus.ts");
	const { EncryptedCredentialStore } = await import("../src/secrets.ts");
	const { createAgyAccountVault } = await import("../src/cli-agents/agy-account-vault.ts");
	const { activeAgyRtAccount } = await import("../src/cli-agents/agy-account-journal.ts");
	const { listOfficialProfiles, officialProfileDirs } = await import("../src/cli-agents/agy-official-profile.ts");

	const storage = new EncryptedCredentialStore();
	const counts = { probe: 0, stopOld: 0, refresh: 0, changed: 0, egressSwitch: 0, egressLogin: 0, settingsChanged: 0, proxyBound: 0 };
	const probeHomes: string[] = [];
	let probeFails = false;
	let holdProbe = false;
	let rejectEgress = false;
	const gates: Array<() => void> = [];
	const waiters: Array<{ target: number; resolve: () => void }> = [];
	const notify = () => { for (const w of [...waiters]) if (counts.probe >= w.target) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); } };
	const waitProbe = (target: number) => counts.probe >= target ? Promise.resolve() : new Promise<void>(r => waiters.push({ target, resolve: r }));
	const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

	// 官方登录与后台校验都只走 ACP 探测；替身不产生、也不读取任何令牌文件。
	const probeCli = async (home: string, signal: AbortSignal) => {
		counts.probe++;
		probeHomes.push(home);
		if (holdProbe) await new Promise<void>(resolve => {
			gates.push(resolve);
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		notify();
		if (probeFails) throw new Error("Authentication required");
	};
	const loginCli = async () => {};
	const subscribe = (event: { type?: string }) => { if (event.type === "settings.changed") counts.settingsChanged++; };
	const unsubscribe = bus.on(subscribe);
	const vault = createAgyAccountVault({
		storage: () => storage,
		dataDir: () => dir,
		command: () => "/usr/bin/true",
		onAccountChanged: async () => { counts.changed++; },
		refreshInBackground: () => { counts.refresh++; },
		onActiveAccountChanged: async () => { counts.stopOld++; },
		egress: async (opts?: { purpose?: string }) => {
			if (opts?.purpose === "login") counts.egressLogin++; else counts.egressSwitch++;
			if (rejectEgress) { const err = new Error("proxy unreachable") as Error & { code: string }; err.code = "proxy_unreachable"; throw err; }
			return { enabled: false };
		},
		loginCli,
		probeCli,
		onProxyBound: () => { counts.proxyBound++; },
	});
	const signal = new AbortController().signal;
	const snapshot = () => ({ ...counts });
	const login = async () => {
		const before = new Set(listOfficialProfiles(dir).map(p => p.profileId));
		assert.deepEqual(await vault.startGoogleLogin(), { state: "running" });
		for (let i = 0; i < 300; i++) {
			const st = (await vault.status()).googleLogin;
			if (st && st.state !== "running") { assert.equal(st.state, "succeeded"); break; }
			await delay(10);
		}
		const created = listOfficialProfiles(dir).map(p => p.profileId).filter(id => !before.has(id));
		assert.equal(created.length, 1, "每次官方登录只新增一个档案");
		return created[0]!;
	};
	const sw = (subject: string) => vault.mutate("switch-google", { subject }, signal);
	const active = () => activeAgyRtAccount()?.subject ?? null;
	const homeOf = (id: string) => officialProfileDirs(dir, id).home;
	const stateOf = (id: string) => listOfficialProfiles(dir).find(p => p.profileId === id)?.state ?? null;

	let out: Record<string, unknown> = {};
	try {
		if (mode === "busy") {
			// 登录进行中：状态只读、报告忙态，不触发探测；取消后迟到结果不得写元数据或绑定代理。
			holdProbe = true;
			const beforeIds = new Set(listOfficialProfiles(dir).map(p => p.profileId));
			assert.deepEqual(await vault.startGoogleLogin({ proxyId: "proxy-1" }), { state: "running" });
			const s1 = await vault.status();
			const s1b = await vault.status();
			const probeBase = counts.probe;
			const s1c = await vault.status();
			out.operation = s1.operation;
			out.pending = s1.statusPending;
			out.busy = s1.busy;
			// 忙态读状态不得新增探测：以后续读取的增量为准（登录自身的探测不在此列）。
			out.probeDuringStatus = counts.probe - probeBase;
			out.secondReadSame = s1b.operation === s1.operation && s1c.operation === s1.operation;
			vault.cancelGoogleLogin();
			for (const g of gates.splice(0)) g();
			await delay(60);
			const s2 = await vault.status();
			out.state = s2.googleLogin?.state ?? null;
			out.newProfiles = listOfficialProfiles(dir).filter(p => !beforeIds.has(p.profileId)).length;
			out.proxyBound = counts.proxyBound;
			out.operationAfter = s2.operation;
			holdProbe = false;
			writeFileSync(join(dir, "fast-result.json"), JSON.stringify(out));
			return;
		}

		const a = await login();
		const b = await login();
		const loginHomes = [...probeHomes];
		const base = snapshot();
		if (mode === "fast") {
			const res = await sw(a);
			await waitProbe(base.probe + 1);
			const resB = await sw(b);
			await waitProbe(base.probe + 2);
			const resA2 = await sw(a);
			await waitProbe(base.probe + 3);
			const after = snapshot();
			out = {
				res, resB, resA2, active: active(),
				dirMatches: active() === a && homeOf(a) === homeOf(a) && homeOf(a).startsWith(dir),
				probeHomeMatchesA: probeHomes.slice(loginHomes.length).every(h => h === homeOf(a) || h === homeOf(b)),
				loginHomeMatches: loginHomes.length === 2 && loginHomes[0] === homeOf(a) && loginHomes[1] === homeOf(b),
				stopDelta: after.stopOld - base.stopOld,
				egressSwitchDelta: after.egressSwitch - base.egressSwitch,
				egressLoginDelta: base.egressLogin,
				probeDelta: after.probe - base.probe,
				stateA: stateOf(a), stateB: stateOf(b),
			};
		} else if (mode === "fast-invalid") {
			await sw(b);
			await waitProbe(base.probe + 1);
			probeFails = true;
			const beforeCut = snapshot();
			const res = await sw(a);
			for (let i = 0; i < 300 && stateOf(a) !== "invalid"; i++) await delay(10);
			const after = snapshot();
			out = { res, invalid: stateOf(a) === "invalid", active: active(), stateB: stateOf(b),
				backgroundProbeDelta: after.probe - beforeCut.probe, settingsChanged: after.settingsChanged - beforeCut.settingsChanged };
		} else if (mode === "proxy-cut") {
			await sw(b);
			await waitProbe(base.probe + 1);
			rejectEgress = true;
			const beforeCut = snapshot();
			const currentBefore = active();
			let code = "";
			try { await sw(a); } catch (err) { code = (err as { code?: string }).code ?? "unknown"; }
			const after = snapshot();
			out = { code, currentBefore, active: active(),
				stopDelta: after.stopOld - beforeCut.stopOld,
				egressSwitchDelta: after.egressSwitch - beforeCut.egressSwitch,
				probeDelta: after.probe - beforeCut.probe,
				stateA: stateOf(a), stateB: stateOf(b) };
		} else {
			// chain：连切 A→B→A，故意在最后释放旧校验，验证旧结果不污染新号
			holdProbe = true;
			const beforeChain = snapshot();
			await sw(a);
			await sw(b);
			await sw(a);
			holdProbe = false;
			for (const open of gates.splice(0)) open();
			// 等后台校验真正落地（计数在进入探测前递增，必须等到至少一次），再取快照。
			for (let i = 0; i < 300 && counts.probe === beforeChain.probe; i++) await delay(10);
			await delay(50);
			for (let i = 0; i < 300 && stateOf(a) !== "ready"; i++) await delay(10);
			const after = snapshot();
			out = { active: active(), dirMatches: active() === a && homeOf(a).startsWith(dir),
				probeDelta: after.probe - beforeChain.probe, stateA: stateOf(a), stateB: stateOf(b),
				settingsChanged: after.settingsChanged - beforeChain.settingsChanged };
		}
	} finally {
		unsubscribe();
	}
	await writeFile(join(dir, "fast-result.json"), JSON.stringify(out), "utf8");
	process.exit(0);
}

if (process.argv[2] === "--vault-worker") {
	await worker(process.argv[3], process.argv[4]);
} else if (process.argv[2] === "--fast-worker") {
	await fastWorker(process.argv[3], process.argv[4] as FastMode);
} else {
	test("production vault: 官方档案登录/切换/移除（旧 RT 废止）", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pia-vault-fixture-"));
		try {
			for (const phase of ["add-and-switch", "restart"]) {
				const res = await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "--vault-worker", dir, phase], {
					env: { PATH: process.env.PATH, HOME: dir, PIA_DATA_DIR: dir, PIA_SECRETS: "file", PIA_OFFLINE: "1" },
					timeout: 30_000,
				});
				const out = res.stdout + res.stderr;
				assert.ok(!out.includes(rtA) && !out.includes(rtB) && !out.includes(rtC) && !out.includes(rtD));
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("官方档案：/switch-google A→B→A 目录一致、代理失败保持原号、认证失效通知、旧校验不污染新号", async () => {
		const run = async (mode: FastMode) => {
			const dir = await mkdtemp(join(tmpdir(), `pia-fast-${mode}-`));
			try {
				await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "--fast-worker", dir, mode], {
					env: { PATH: process.env.PATH, HOME: dir, PIA_DATA_DIR: dir, PIA_SECRETS: "file", PIA_OFFLINE: "1" },
					timeout: 30_000,
				});
				const raw = await readFile(join(dir, "fast-result.json"), "utf8");
				assert.ok(!raw.includes("refresh_token") && !raw.includes("access_token"), "结果不得含任何令牌");
				return JSON.parse(raw) as Record<string, unknown>;
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		};

		const fast = await run("fast");
		assert.equal((fast.res as Record<string, unknown>).refreshing, true);
		assert.equal((fast.resB as Record<string, unknown>).refreshing, true);
		assert.equal((fast.resA2 as Record<string, unknown>).refreshing, true);
		assert.equal(fast.active, (fast.resA2 as Record<string, unknown>).subject, "最后一跳回到 A");
		assert.equal(fast.dirMatches, true, "current 与官方档案目录一致");
		assert.equal(fast.loginHomeMatches, true, "登录目录就是该档案的稳定目录");
		assert.equal(fast.probeHomeMatchesA, true, "后台校验用的是同一档案目录");
		assert.equal(fast.stopDelta, 3, "每次切号都同步停旧进程");
		assert.equal(fast.egressSwitchDelta, 6, "三次切号及其后台校验各自通过固定代理门禁");
		assert.equal(fast.egressLoginDelta, 2, "登录各自过一次门禁");
		assert.equal(fast.probeDelta, 3, "每轮切号后台校验一次");
		assert.equal(fast.stateA, "ready");
		assert.equal(fast.stateB, "ready");

		const invalid = await run("fast-invalid");
		assert.equal(invalid.invalid, true, "后台明确认证失效才标 invalid");
		assert.equal(invalid.active, (invalid.res as Record<string, unknown>).subject);
		assert.ok((invalid.settingsChanged as number) >= 1, "认证失效要通知设置页");
		assert.equal(invalid.stateB, "ready", "只影响失效的那个档案");


		const busy = await run("busy");
		assert.equal(busy.operation, "login", "登录进行中状态报告 operation=login");
		assert.equal(busy.pending, true, "登录进行中 statusPending=true");
		assert.equal(busy.busy, true, "登录进行中 busy=true");
		assert.equal(busy.probeDuringStatus, 0, "忙态读状态不得触发探测");
		assert.equal(busy.secondReadSame, true, "连续两次读取仍是同一忙态");
		assert.equal(busy.state, "cancelled", "取消后进入 cancelled，不留 running");
		assert.equal(busy.newProfiles, 0, "取消后的迟到探测结果不得写元数据");
		assert.equal(busy.proxyBound, 0, "取消后不得绑定代理");
		assert.equal(busy.operationAfter, null, "结束后忙态清空");
		const cut = await run("proxy-cut");
		assert.equal(cut.code, "proxy_unreachable", "代理不可用要带明确错误码");
		assert.equal(cut.currentBefore, cut.active, "代理失败后当前账号不变");
		assert.equal(cut.stopDelta, 0, "门禁失败不得先停旧进程");
		assert.equal(cut.probeDelta, 0, "门禁失败不得进入后台校验");
		assert.equal(cut.stateA, "ready", "未切换成功，A 不得被标 invalid");

		const chain = await run("chain");
		assert.equal(chain.dirMatches, true);
		assert.equal(chain.stateA, "ready", "被取消的旧校验不得把账号标 invalid");
		assert.equal(chain.stateB, "ready");
		assert.ok((chain.probeDelta as number) >= 1);
	});
}
