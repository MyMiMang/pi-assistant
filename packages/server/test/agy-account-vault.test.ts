import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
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
	const { activeAgyRtAccount, agyRtHomeDir } = await import("../src/cli-agents/agy-account-journal.ts");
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
		if (loginMode === "empty") return;
		const rt = loginMode === "C" ? rtC : rtD;
		const access = loginMode === "C" ? "fresh-access-C" : "fresh-access-D";
		writeAgyTokenFileAtomic(agyTokenFilePath(stageHome), JSON.stringify({
			token: { access_token: access, token_type: "Bearer", refresh_token: rt, expiry: "2099-01-01T00:00:00.000000Z" },
			auth_method: "consumer",
		}));
	};

	const probeCli = async (stageHome: string) => {
		const tokenData = readAgyTokenFile(stageHome);
		assert.ok(tokenData, "staging token file must exist");
		const rt = tokenData.parsed.refreshToken;
		const map: Record<string, string> = {
			[rtA]: "fresh-access-A",
			...(failB ? {} : { [rtB]: "fresh-access-B" }),
			[rtC]: "fresh-access-C",
			[rtD]: "fresh-access-D",
		};
		const access = rt ? map[rt] : undefined;
		if (access) {
			await writeFile(agyTokenFilePath(stageHome), JSON.stringify({
				token: { access_token: access, token_type: "Bearer", refresh_token: rt, expiry: "2099-01-01T00:00:00.000000Z" },
				auth_method: "consumer",
			}));
			return;
		}
		throw new Error("Please sign in to view available models.");
	};

	const transport: typeof fetch = async (url, init) => {
		assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo");
		const auth = new Headers(init?.headers).get("authorization");
		if (auth === "Bearer fresh-access-A") return Response.json({ sub: profileA.subject, email: profileA.email, email_verified: true });
		if (auth === "Bearer fresh-access-B") return Response.json({ sub: profileB.subject, email: profileB.email, email_verified: true });
		if (auth === "Bearer fresh-access-C") return Response.json({ sub: profileC.subject, email: profileC.email, email_verified: true });
		if (auth === "Bearer fresh-access-D") return Response.json({ sub: profileD.subject, email: profileD.email, email_verified: true });
		return Response.json({ error: "unauthorized" }, { status: 401 });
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
			const trace = (m: string) => { if (process.env.PIA_TRACE) console.error(`[trace] `); };
			trace("start");
			const s0 = await status();
			assert.equal(s0.available, true);
			assert.equal(s0.canAdd, true);
			assert.equal(s0.canSwitch, true);
			assert.equal(s0.canGoogleLogin, true);
			assert.equal(s0.current, null);

			// Add A twice (dedup) and B once — adding never auto-switches
			for (let i = 0; i < 2; i++) {
				const addA = await post("", { refreshToken: rtA });
				assert.equal(addA.status, 200);
				assert.equal(addA.headers.get("cache-control"), "no-store");
				assert.deepEqual(await addA.json(), { email: profileA.email, subject: profileA.subject });
			}
			trace("addA done");
			const addB = await post("", { refreshToken: rtB });
			assert.equal(addB.status, 200);
			assert.deepEqual(await addB.json(), { email: profileB.email, subject: profileB.subject });
			assert.equal((await post("", { refreshToken: "invalid-synthetic-token-value" })).status, 400);
			assert.equal((await status()).current, null);
			assert.equal((await status()).accounts.length, 2);

			// Switch to A -> verified and isolated HOME without macOS Keychain symlink
			trace("addB done");
			const swA = await post("/switch", { subject: profileA.subject });
			assert.equal(swA.status, 200);
			assert.deepEqual((await status()).current, profileA);
			// 秒切：不再同步跑 agy models，模型刷新走后台。
			assert.equal(refreshedCount, 0);
			// 后台校验跑完才回退到模型刷新，等它落地。
			for (let i = 0; i < 40 && backgroundRefresh === 0; i++) await new Promise(r => setTimeout(r, 25));
			assert.equal(backgroundRefresh, 1);

			// Google login add: cancel preserves active A and does not hold agyAccountGate
			const activeCliLease = agyAccountGate.start();
			assert.ok(activeCliLease, "CLI lease should be available");
			try {
				loginMode = "cancel";
				const started = new Promise<void>(r => { loginStarted = r; });
				assert.equal((await post("/google-login/start", {})).status, 200);
				await started;
				assert.equal((await status()).googleLogin?.state, "running");
				assert.equal((await post("/google-login/start", {})).status, 409);
				assert.equal((await post("/google-login/cancel", {})).status, 200);
				const afterCancel = await waitForGoogleLogin();
				assert.equal(afterCancel.googleLogin?.state, "cancelled");
				assert.deepEqual(afterCancel.current, profileA);

				// Failed Google login (no token written) fails closed and preserves A
				loginMode = "empty";
				loginStarted = null;
				assert.equal((await post("/google-login/start", {})).status, 200);
				const afterEmpty = await waitForGoogleLogin();
				assert.deepEqual(afterEmpty.googleLogin, { state: "failed", code: "cli_unverified" });
				assert.deepEqual(afterEmpty.current, profileA);

				// Add multiple Google accounts (C and D) while CLI lease is held; active stays A
				for (const [mode, prof] of [["C", profileC], ["D", profileD]] as const) {
					loginMode = mode;
					assert.equal((await post("/google-login/start", {})).status, 200);
					const afterAdd = await waitForGoogleLogin();
					assert.deepEqual(afterAdd.googleLogin, { state: "succeeded", email: prof.email });
					assert.deepEqual(afterAdd.current, profileA);
					const row = afterAdd.accounts.find((x: { subject: string }) => x.subject === prof.subject);
					assert.equal(row?.source, "google");
					assert.equal(row?.state, "ready");
					assert.equal(existsSync(agyTokenFilePath(agyRtHomeDir(dir, prof.subject))), true);
					assert.equal(existsSync(join(agyRtHomeDir(dir, prof.subject), "Library", "Keychains")), false);
				}
			} finally {
				activeCliLease();
			}

			// Switch between Google accounts C -> D -> back to A
			assert.equal((await post("/switch", { subject: profileC.subject })).status, 200);
			assert.deepEqual((await status()).current, profileC);
			assert.equal(buildAgyEnv({ dataDir: dir }).HOME, agyRtHomeDir(dir, profileC.subject));
			assert.equal((await post("/switch", { subject: profileD.subject })).status, 200);
			assert.deepEqual((await status()).current, profileD);
			assert.equal((await post("/switch", { subject: profileA.subject })).status, 200);
			assert.deepEqual((await status()).current, profileA);

			const homeA = agyRtHomeDir(dir, profileA.subject);
			const envA = buildAgyEnv({ dataDir: dir });
			assert.equal(envA.HOME, homeA);
			assert.equal(existsSync(join(homeA, "Library", "Keychains")), false, "RT home must not symlink host Keychains");
			assert.equal(existsSync(agyTokenFilePath(homeA)), true);

			// 让 B 的本地 token 过期，逼回同步校验路径
			writeAgySeedTokenFile(agyRtHomeDir(dir, profileB.subject), rtB);

			// Failed switch to B preserves active account A and marks B invalid
			failB = true;
			const swFail = await post("/switch", { subject: profileB.subject });
			assert.equal(swFail.status, 400);
			assert.deepEqual(activeAgyRtAccount(), profileA);
			assert.equal((await status()).accounts.find((x: { subject: string }) => x.subject === profileB.subject)?.state, "invalid");
			failB = false;

			// Switch to B succeeds
			const swB = await post("/switch", { subject: profileB.subject });
			assert.equal(swB.status, 200);
			assert.equal(refreshedCount, 1, "同步校验成功后应就地刷新模型");
			assert.deepEqual((await status()).current, profileB);
			assert.equal(buildAgyEnv({ dataDir: dir }).HOME, agyRtHomeDir(dir, profileB.subject));

			// Active account B cannot be removed
			assert.equal((await post("/remove", { subject: profileB.subject })).status, 409);

			// Vault setting is encrypted
			const ciphertext = getSetting<string>("agyPrivateAccountsV1", "");
			assert.ok(ciphertext && !ciphertext.includes(rtA) && !ciphertext.includes(rtB) && !ciphertext.includes(rtC) && !ciphertext.includes(rtD) && !ciphertext.includes(profileA.email) && !ciphertext.includes(profileC.email));
		} else {
			// Restart phase: active account B persists across process restart, and all 4 accounts (RT + Google) remain
			const s1 = await status();
			assert.deepEqual(s1.current, profileB);
			assert.equal(s1.accounts.length, 4);
			assert.equal(s1.accounts.find((x: { subject: string }) => x.subject === profileC.subject)?.source, "google");
			assert.equal(buildAgyEnv({ dataDir: dir }).HOME, agyRtHomeDir(dir, profileB.subject));

			// Switch back to original Google login
			const swGoogle = await post("/switch-google", {});
			assert.equal(swGoogle.status, 200);
			assert.equal((await status()).current, null);
			assert.equal(buildAgyEnv({ dataDir: dir }).HOME, join(dir, "cli-agents", "antigravity", "home"));

			// Now all accounts can be removed and their homes deleted
			for (const prof of [profileA, profileB, profileC, profileD]) {
				assert.equal((await post("/remove", { subject: prof.subject })).status, 200);
				assert.equal(existsSync(agyRtHomeDir(dir, prof.subject)), false);
			}
			assert.deepEqual((await status()).accounts, []);
		}
	} finally {
		await new Promise<void>(r => server.close(() => r()));
	}
}

if (process.argv[2] === "--vault-worker") {
	await worker(process.argv[3], process.argv[4]);
} else {
	test("production vault: multi-account RT + Google login add, cancel, isolated switch, failure preserves old, restart, switch-google, remove", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pia-vault-fixture-"));
		try {
			for (const phase of ["add-and-switch", "restart"]) {
				const res = await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "--vault-worker", dir, phase], {
					env: { PATH: process.env.PATH, HOME: dir, PIA_DATA_DIR: dir, PIA_SECRETS: "file", PIA_OFFLINE: "1" },
					timeout: 20_000,
				});
				const out = res.stdout + res.stderr;
				assert.ok(!out.includes(rtA) && !out.includes(rtB) && !out.includes(rtC) && !out.includes(rtD));
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}

type FastMode = "fast" | "fast-invalid" | "sync-fail" | "proxy-cut" | "skip-userinfo" | "switch-google" | "chain";
type FastResult = Record<string, unknown>;

async function fastWorker(dir: string, mode: FastMode) {
	assert.equal(process.env.PIA_DATA_DIR, dir);
	const { getSetting } = await import("../src/db.ts");
	const { bus } = await import("../src/bus.ts");
	const { EncryptedCredentialStore } = await import("../src/secrets.ts");
	const { createAgyAccountVault } = await import("../src/cli-agents/agy-account-vault.ts");
	const { activeAgyRtAccount, agyRtHomeDir } = await import("../src/cli-agents/agy-account-journal.ts");
	const { agyTokenFilePath, readAgyTokenFile, writeAgySeedTokenFile, writeAgyTokenFileAtomic } = await import("../src/cli-agents/agy-oauth-identity.ts");

	const storage = new EncryptedCredentialStore();
	type Row = { account: { subject: string; email: string }; state?: string };
	const counts = { probe: 0, userinfo: 0, stopOld: 0, refresh: 0, changed: 0, egress: 0, settingsChanged: 0 };
	let probeFails = false;
	let holdProbe = false;
	let probeFamilies: Array<{ id: string; name: string; variants: Record<string, string> }> | undefined;
	let lastFamilies: string[] | null = null;
	const probeGate: { open?: () => void } = {};
	let rejectEgress = false;
	const accesses: Record<string, string> = { [rtA]: "fresh-access-A", [rtB]: "fresh-access-B" };
	const identities: Record<string, { subject: string; email: string }> = { "fresh-access-A": profileA, "fresh-access-B": profileB };
	const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

	const probeCli = async (stageHome: string, signal: AbortSignal) => {
		counts.probe++;
		if (holdProbe) await new Promise<void>((resolve, reject) => {
			probeGate.open = resolve;
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
		const tokenData = readAgyTokenFile(stageHome);
		assert.ok(tokenData, "staging token file must exist");
		const rt = tokenData.parsed.refreshToken;
		const access = rt ? accesses[rt] : undefined;
		if (access && !probeFails) {
			writeAgyTokenFileAtomic(agyTokenFilePath(stageHome), JSON.stringify({
				token: { access_token: access, token_type: "Bearer", refresh_token: rt, expiry: "2099-01-01T00:00:00.000000Z" },
				auth_method: "consumer",
			}));
			return probeFamilies;
		}
		throw new Error("Please sign in to view available models.");
	};

	const transport: typeof fetch = async (url, init) => {
		assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo");
		counts.userinfo++;
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		const identity = identities[auth.replace("Bearer ", "")];
		if (identity) return Response.json({ sub: identity.subject, email: identity.email, email_verified: true });
		return Response.json({ error: "unauthorized" }, { status: 401 });
	};

	const subscribe = (event: { type?: string }) => { if (event.type === "settings.changed") counts.settingsChanged++; };
	const unsubscribe = bus.on(subscribe);
	const vault = createAgyAccountVault({
		storage: () => storage,
		dataDir: () => dir,
		command: () => "/usr/bin/true",
		onAccountChanged: async (families?: Array<{ id: string }>) => { counts.changed++; lastFamilies = families?.map(f => f.id) ?? null; },
		refreshInBackground: () => { counts.refresh++; },
		onActiveAccountChanged: async () => { counts.stopOld++; },
		egress: async () => { counts.egress++; if (rejectEgress) throw new Error("egress region mismatch"); return { enabled: false }; },
		transport,
		probeCli,
	});
	const controller = new AbortController();
	const signal = controller.signal;
	const rows = () => {
		const sealed = getSetting<string | null>("agyPrivateAccountsV1", null);
		return sealed ? storage.openPrivateJson<Row[]>(sealed) : [];
	};
	const add = (rt: string) => vault.mutate("add", { refreshToken: rt }, signal);
	const sw = (subject: string) => vault.mutate("switch", { subject }, signal);
	const snapshot = () => ({ ...counts });
	const waitState = async (subject: string, state: string) => {
		for (let i = 0; i < 80; i++) {
			if (rows().find(x => x.account.subject === subject)?.state === state) return true;
			await delay(25);
		}
		return false;
	};

	let out: FastResult;
	try {
		await add(rtA);
		await add(rtB);
		if (mode === "fast") {
			const before = snapshot();
			holdProbe = true; // 若切号仍在等 agy models，这里会挂住直到超时
			const started = Date.now();
			const res = await sw(profileA.subject) as FastResult;
			out = {
				res, ms: Date.now() - started, active: activeAgyRtAccount()?.subject ?? null,
				probeDelta: counts.probe - before.probe, stopDelta: counts.stopOld - before.stopOld,
				changedDelta: counts.changed - before.changed,
				egressDelta: counts.egress - before.egress,
			};
			holdProbe = false;
			probeGate.open?.();
			probeGate.open = undefined;
			await delay(120);
			out.backgroundProbeDelta = counts.probe - before.probe;
			// 后台校验没有 families（夹具只写 token）时才回退到模型刷新。
			out.refreshDelta = counts.refresh - before.refresh;
		} else if (mode === "fast-invalid") {
			probeFails = true; // 快速路径不同步探测；后台校验拿到明确登录失效
			const before = snapshot();
			const res = await sw(profileA.subject) as FastResult;
			const invalid = await waitState(profileA.subject, "invalid");
			out = { res, invalid, active: activeAgyRtAccount()?.subject ?? null, backgroundProbeDelta: counts.probe - before.probe, settingsChanged: counts.settingsChanged };
		} else if (mode === "sync-fail") {
			await sw(profileB.subject);
			await delay(80);
			writeAgySeedTokenFile(agyRtHomeDir(dir, profileA.subject), rtA);
			probeFails = true;
			const before = snapshot();
			let code = "";
			try { await sw(profileA.subject); } catch (err) { code = (err as { code?: string }).code ?? "unknown"; }
			out = { code, active: activeAgyRtAccount()?.subject ?? null, probeDelta: counts.probe - before.probe, stateA: rows().find(x => x.account.subject === profileA.subject)?.state ?? null };
		} else if (mode === "proxy-cut") {
			await sw(profileB.subject);
			await delay(80);
			rejectEgress = true;
			const before = snapshot();
			let code = "";
			try { await sw(profileA.subject); } catch (err) { code = (err as { code?: string }).code ?? "unknown"; }
			out = { code, active: activeAgyRtAccount()?.subject ?? null, probeDelta: counts.probe - before.probe, egressDelta: counts.egress - before.egress };
		} else if (mode === "skip-userinfo") {
			await sw(profileB.subject);
			await delay(80);
			writeAgySeedTokenFile(agyRtHomeDir(dir, profileA.subject), rtA);
			const before = snapshot();
			const res = await sw(profileA.subject) as FastResult;
			out = { res, userinfoDelta: counts.userinfo - before.userinfo, probeDelta: counts.probe - before.probe, changedDelta: counts.changed - before.changed, active: activeAgyRtAccount()?.subject ?? null };
		} else if (mode === "chain") {
			// 秒切后台校验能拿回目录时：连切 A → B 不得吞掉 B 的校验，也不得重复跑第二次 agy models。
			probeFamilies = [{ id: "gemini-3-pro", name: "Gemini 3 Pro", variants: { high: "gemini-3-pro-high" } }];
			counts.changed = 0;
			counts.refresh = 0;
			holdProbe = true;
			const before = snapshot();
			const resA = await sw(profileA.subject) as FastResult;
			const resB = await sw(profileB.subject) as FastResult;
			holdProbe = false;
			probeGate.open?.();
			probeGate.open = undefined;
			await delay(250);
			out = {
				resA, resB, active: activeAgyRtAccount()?.subject ?? null,
				probeDelta: counts.probe - before.probe, changedDelta: counts.changed - before.changed,
				refreshDelta: counts.refresh - before.refresh, families: lastFamilies,
				stateA: rows().find(x => x.account.subject === profileA.subject)?.state ?? null,
				stateB: rows().find(x => x.account.subject === profileB.subject)?.state ?? null,
			};
		} else {
			await sw(profileB.subject);
			await delay(80);
			const before = snapshot();
			const res = await vault.mutate("switch-google", {}, signal) as FastResult;
			out = { res, active: activeAgyRtAccount()?.subject ?? null, probeDelta: counts.probe - before.probe, stopDelta: counts.stopOld - before.stopOld, refreshDelta: counts.refresh - before.refresh };
		}
	} finally {
		unsubscribe?.();
	}
	await writeFile(join(dir, "fast-result.json"), JSON.stringify(out), "utf8");
	process.exit(0);
}

if (process.argv[2] === "--fast-worker") {
	await fastWorker(process.argv[3], process.argv[4] as FastMode);
} else if (process.argv[2] !== "--vault-worker") {
	test("fast switch: 秒切不等 probe、停旧进程、后台兜底补 invalid、同步校验单次、代理熔断、跳过 userinfo、switch-google 非阻塞", async () => {
		const cases: Array<{ mode: FastMode; check: (r: FastResult) => void }> = [
			{ mode: "fast", check: r => {
				assert.deepEqual(r.res, { email: profileA.email, subject: profileA.subject, refreshing: true });
				assert.equal(r.active, profileA.subject);
				assert.equal(r.probeDelta, 0, "秒切不得等 agy models");
				assert.equal(r.stopDelta, 1, "必须同步停掉旧常驻进程");
				assert.equal(r.refreshDelta, 1);
				assert.equal(r.changedDelta, 0);
				assert.equal(r.egressDelta, 1, "秒切也要过代理门禁");
				assert.equal(r.backgroundProbeDelta, 1, "后台仍需一次轻量校验");
				assert.ok((r.ms as number) < 2000);
			} },
			{ mode: "fast-invalid", check: r => {
				assert.deepEqual(r.res, { email: profileA.email, subject: profileA.subject, refreshing: true });
				assert.equal(r.invalid, true, "后台认证失效要标 invalid");
				assert.equal(r.backgroundProbeDelta, 1);
				assert.ok((r.settingsChanged as number) >= 1, "要通知设置页刷新");
			} },
			{ mode: "sync-fail", check: r => {
				assert.equal(r.code, "invalid_account");
				assert.equal(r.active, profileB.subject, "失败必须保留原账号");
				assert.equal(r.probeDelta, 1);
				assert.equal(r.stateA, "invalid");
			} },
			{ mode: "proxy-cut", check: r => {
				assert.equal(r.active, profileB.subject, "代理熔断不得切号");
				assert.equal(r.egressDelta, 1);
				assert.equal(r.probeDelta, 0, "门禁失败不得到本机网络探测");
			} },
			{ mode: "skip-userinfo", check: r => {
				assert.deepEqual(r.res, { email: profileA.email, subject: profileA.subject, refreshing: false });
				assert.equal(r.userinfoDelta, 0, "已识别账号同步校验不重复查 userinfo");
				assert.equal(r.probeDelta, 1);
				assert.equal(r.changedDelta, 1, "同步校验成功后就地刷新模型");
				assert.equal(r.active, profileA.subject);
			} },
			{ mode: "switch-google", check: r => {
				assert.deepEqual(r.res, { ok: true, refreshing: true });
				assert.equal(r.active, null);
				assert.equal(r.stopDelta, 1);
				assert.equal(r.refreshDelta, 1);
				assert.equal(r.probeDelta, 0);
			} },
			{ mode: "chain", check: r => {
				assert.equal((r.resA as FastResult).refreshing, true);
				assert.equal((r.resB as FastResult).refreshing, true);
				assert.equal(r.active, profileB.subject, "连切后应停在最新账号");
				assert.equal(r.changedDelta, 1, "B 的后台校验不得被吞掉");
				assert.deepEqual(r.families, ["gemini-3-pro"], "后台拿到 families 就地刷新模型");
				assert.equal(r.refreshDelta, 0, "已有 families 时不得再多跑一次 agy models");
				assert.equal(r.probeDelta, 1, "旧账号的后台校验被取消，只有最新账号探 1 次");
				assert.equal(r.stateA, "ready", "取消旧后台校验不得把旧账号标 invalid");
				assert.equal(r.stateB, "ready");
			} },
		];
		for (const { mode, check } of cases) {
			const dir = await mkdtemp(join(tmpdir(), `pia-fast-${mode}-`));
			try {
				await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "--fast-worker", dir, mode], {
					env: { PATH: process.env.PATH, HOME: dir, PIA_DATA_DIR: dir, PIA_SECRETS: "file", PIA_OFFLINE: "1" },
					timeout: 20_000,
				});
				const raw = await readFile(join(dir, "fast-result.json"), "utf8");
				assert.ok(!raw.includes(rtA) && !raw.includes(rtB), "结果不得泄露 RT");
				check(JSON.parse(raw) as FastResult);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	});
}
