import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { getSetting, setSetting } from "../db.ts";
import { bus } from "../bus.ts";
import type { AgyFamily } from "./agy-models.ts";
import { EncryptedCredentialStore } from "../secrets.ts";
import { agyAccountGate } from "./agy-account-gate.ts";
import { activeAgyRtAccount, agyRtHomeDir, setActiveAgyRtAccount } from "./agy-account-journal.ts";
import { buildAgyEnv } from "./agy-launch.ts";
import { listAgyModels } from "./detect.ts";
import { managedCliHome } from "./managed-env.ts";
import { AGY_QUOTA_DEFAULT, AgyQuotaFailure } from "./agy-quota.ts";
import {
	AGY_SEED_ACCESS_MARKER,
	agyTokenFilePath,
	extractJwtIdentity,
	fetchGoogleUserInfo,
	googleAgyIdentity,
	readAgyTokenFile,
	writeAgySeedTokenFile,
	writeAgyTokenFileAtomic,
} from "./agy-oauth-identity.ts";
import { AgyRtError, type AgyAccount, type AgyAccountRow } from "./agy-rt-import.ts";
import { terminalAuth } from "./terminal-auth.ts";

const storageKey = "agyPrivateAccountsV1";

export type AgyAccountSource = "rt" | "google";
type Entry = { account: AgyAccount; material: string; state?: AgyAccountRow["state"]; source?: AgyAccountSource };
export type AgyGoogleLoginStatus =
	| { state: "running" }
	| { state: "succeeded"; email: string }
	| { state: "failed"; code: AgyRtError["code"] }
	| { state: "cancelled" };

const AUTH_ERROR_RE = /sign in|log in|login|invalid_grant|unauthenticated|401/i;

export interface AgyAccountVaultOptions {
	storage: () => unknown;
	dataDir: () => string;
	command: () => string | null;
	commandArgs?: () => string[];
	onAccountChanged?: (families?: AgyFamily[]) => Promise<unknown>;
	/** 秒切后的模型刷新：装配层单飞后台执行，绝不阻塞切号响应。 */
	refreshInBackground?: () => void;
	environment?: Partial<Pick<NodeJS.ProcessEnv, "PIA_AGY_OAUTH_CLIENT_ID" | "PIA_AGY_OAUTH_CLIENT_SECRET">>;
	transport?: typeof fetch;
	onQuotaTargetChanged?: (key: string) => void;
	/** 激活账号切换后由装配层停掉旧长驻进程、关闭旧隔离窗口；底层不反向依赖 pi-adapter。 */
	onActiveAccountChanged?: () => void | Promise<void>;
	/** 测试可注入假 CLI 探测，生产默认调用受管 `agy models` */
	/** 测试注入的「跑一次 agy models」替身；返回 families 时等同于真实目录结果。 */
	probeCli?: (home: string, signal: AbortSignal) => Promise<AgyFamily[] | void>;
	/** 测试可注入假 Google 终端登录，生产默认在隔离目录运行受管 `agy acp --login` */
	loginCli?: (home: string, signal: AbortSignal) => Promise<void>;
	/** 专属代理钩子：返回本次出网要用的 env / transport；未启用代理时返回 { enabled: false } */
	egress?: (input: { purpose: "cli" | "quota" | "identity" | "login"; subject?: string; proxyId?: string | null; signal: AbortSignal }) => Promise<{ enabled?: boolean; env?: Record<string, string>; transport?: typeof fetch; release?: () => void }>;
	/** 显式指定 proxyId 添加/登录成功后回写账号绑定 */
	onProxyBound?: (subject: string, proxyId: string) => void;
}

const fallbackIdentity = (refreshToken: string, source: AgyAccountSource): AgyAccount => {
	const digest = createHash("sha256").update(refreshToken).digest("hex");
	return { subject: `rt:${digest.slice(0, 16)}`, email: `${source === "google" ? "Google 账号" : "RT 账号"} (${digest.slice(0, 6)})` };
};

export function createAgyAccountVault({
	storage,
	dataDir,
	command,
	commandArgs,
	onAccountChanged,
	refreshInBackground,
	environment = {},
	transport = fetch,
	egress,
	onProxyBound,
	onQuotaTargetChanged,
	onActiveAccountChanged,
	probeCli,
	loginCli,
}: AgyAccountVaultOptions) {
	const id = environment.PIA_AGY_OAUTH_CLIENT_ID?.trim();
	/** 一次出网调用解析出的代理上下文；显式传参，绝不放进闭包共享变量（并发会互相覆盖）。 */
	interface EgressContext { env?: Record<string, string>; transport: typeof fetch }
	const directEgress: EgressContext = { transport };
	// 代理一旦启用就必须走代理：钩子抛错时向上抛，绝不静默回落宿主网络。
	async function withEgress<T>(input: { purpose: "cli" | "quota" | "identity" | "login"; subject?: string; proxyId?: string | null; signal: AbortSignal }, fn: (ctx: EgressContext) => Promise<T>): Promise<T> {
		if (!egress) return fn(directEgress);
		const prepared = await egress(input);
		const ctx: EgressContext = prepared.enabled === false ? directEgress
			: { ...(prepared.env ? { env: prepared.env } : {}), transport: prepared.transport ?? transport };
		try { return await fn(ctx); } finally { prepared.release?.(); }
	}
	const vault = () => {
		const s = storage();
		return s instanceof EncryptedCredentialStore ? s : null;
	};
	function load(s: EncryptedCredentialStore): Entry[] {
		const sealed = getSetting<string | null>(storageKey, null);
		return sealed === null ? [] : s.openPrivateJson<Entry[]>(sealed);
	}
	function save(s: EncryptedCredentialStore, entries: Entry[]) {
		setSetting(storageKey, s.sealPrivateJson(entries));
	}
	function resolveCliCommand(): string | null {
		return command();
	}

	async function verifyStageCli(stageDir: string, signal: AbortSignal, ctx: EgressContext): Promise<AgyFamily[] | undefined> {
		try {
			if (probeCli) {
				const families = await probeCli(stageDir, signal);
				return families?.length ? families : undefined;
			} else {
				const cmd = resolveCliCommand();
				if (!cmd) throw new AgyRtError("import_unavailable");
				return await listAgyModels(cmd, { dataDir: dataDir(), commandArgs: commandArgs?.(), homeOverride: stageDir, signal, timeoutMs: 35_000, baseEnv: ctx.env });
			}
		} catch (err) {
			if (signal.aborted) throw new AgyRtError("cancelled");
			if (err instanceof AgyRtError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			if (AUTH_ERROR_RE.test(msg)) throw new AgyRtError("invalid_account");
			throw new AgyRtError("cli_unverified");
		}
	}

	async function resolveIdentity(after: ReturnType<typeof readAgyTokenFile>, latestRefreshToken: string, source: AgyAccountSource, signal: AbortSignal, ctx: EgressContext) {
		let account: AgyAccount | null = null;
		if (after?.parsed.accessToken && after.parsed.accessToken !== AGY_SEED_ACCESS_MARKER) {
			account = await fetchGoogleUserInfo(after.parsed.accessToken, signal, ctx.transport).catch(() => null);
		}
		if (!account && after?.parsed.idToken) {
			account = extractJwtIdentity(after.parsed.idToken);
		}
		const verify = id && /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(id)
			? googleAgyIdentity({ id, secret: environment.PIA_AGY_OAUTH_CLIENT_SECRET }, ctx.transport) : null;
		if (!account && verify) {
			account = await verify(latestRefreshToken, signal).catch(() => null);
		}
		if (!account) account = fallbackIdentity(latestRefreshToken, source);
		if (account.subject.length > 256 || !account.email.trim() || account.email.length > 254) {
			throw new AgyRtError("invalid_account");
		}
		return account;
	}

	async function makeStage(prefix: string) {
		const root = join(dataDir(), "cli-agents", "antigravity", "staging");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		return mkdtemp(join(root, prefix));
	}

	async function probeInStage(refreshToken: string, existingHome: string | null, signal: AbortSignal, ctx: EgressContext, source: AgyAccountSource = "rt", known?: AgyAccount) {
		const stageDir = await makeStage("stage-");
		try {
			const existing = existingHome ? readAgyTokenFile(existingHome) : null;
			const expiryMs = existing?.parsed.expiry ? Date.parse(existing.parsed.expiry) : Number.NaN;
			const reusable = !!existing && existing.parsed.refreshToken === refreshToken
				&& !!existing.parsed.accessToken && existing.parsed.accessToken !== AGY_SEED_ACCESS_MARKER
				&& Number.isFinite(expiryMs) && expiryMs > Date.now() + 60_000;
			if (reusable) writeAgyTokenFileAtomic(agyTokenFilePath(stageDir), existing.raw);
			else writeAgySeedTokenFile(stageDir, refreshToken);

			signal.throwIfAborted();
			const families = await verifyStageCli(stageDir as string, signal, ctx);
			signal.throwIfAborted();

			const after = readAgyTokenFile(stageDir);
			const latestRefreshToken = after?.parsed.refreshToken?.trim() || refreshToken;
			const rawContent = after?.raw ?? JSON.stringify({
				token: { access_token: AGY_SEED_ACCESS_MARKER, token_type: "Bearer", refresh_token: latestRefreshToken, expiry: "2020-01-01T00:00:00.000000Z" },
				auth_method: "consumer",
			});
			// 已识别过身份的账号（邮件地址 + 非 rt: 临时 id）在切号时跳过 userinfo 同步请求，少一次外网往返。
			const account = known && !known.subject.startsWith("rt:") && known.email.includes("@")
				? known : await resolveIdentity(after, latestRefreshToken, source, signal, ctx);
			return { account, latestRefreshToken, rawContent, families };
		} finally {
			await rm(stageDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	let busy = false;
	let googleLogin: AgyGoogleLoginStatus | null = null;
	let googleLoginController: AbortController | null = null;
	let quotaRefreshing = 0;
	const defaultHome = () => managedCliHome(dataDir(), "antigravity");
	const freshAccess = (file: ReturnType<typeof readAgyTokenFile>) => {
		const value = file?.parsed;
		return value?.accessToken && value.accessToken !== AGY_SEED_ACCESS_MARKER && value.accessToken !== "expired"
			&& Date.parse(value.expiry ?? "") > Date.now() + 60_000 ? value.accessToken : null;
	};
	/**
	 * 秒切后的后台轻量校验：一次 probe 同时完成身份确认与模型刷新——拿到 families 就地更新，不再多跑一次；
	 * 连切账号时先中止上一次的后台校验，保证最新账号一定被校验、旧结果不污染新状态。
	 */
	let verifyController: AbortController | null = null;
	function abortBackgroundVerify() {
		verifyController?.abort();
		verifyController = null;
	}
	function verifyInBackground(key: string, material: string, home: string, source: AgyAccountSource, known: AgyAccount) {
		abortBackgroundVerify();
		const controller = new AbortController();
		verifyController = controller;
		// 放到下一个宏任务：切号响应先返回，校验结果只用于钩正失效账号 / 刷新模型列表。
		setTimeout(() => {
			void (async () => {
				// 连切时可能在进宏任务前就被取消：直接放弃，不必再走代理门禁与探测。
				if (controller.signal.aborted) return;
				try {
					const verified = await withEgress({ purpose: "cli", subject: key, signal: controller.signal }, ctx => probeInStage(material, home, controller.signal, ctx, source, known));
					if (controller.signal.aborted || activeAgyRtAccount()?.subject !== key) return;
					if (verified.families?.length) await onAccountChanged?.(verified.families).catch(() => {});
					else refreshInBackground?.();
				} catch (err) {
					if (controller.signal.aborted) return;
					if (!(err instanceof AgyRtError && err.code === "invalid_account")) return;
					const s = vault();
					if (!s || activeAgyRtAccount()?.subject !== key) return;
					save(s, load(s).map(x => x.account.subject === key ? { ...x, state: "invalid" } : x));
					onQuotaTargetChanged?.(key);
					bus.emit({ type: "settings.changed" });
				}
			})().catch(() => {}).finally(() => {
				if (verifyController === controller) verifyController = null;
			});
		}, 0);
	}
	return {
		async quotaTargets() {
			const s = vault();
			const keys = s ? load(s).map(row => row.account.subject) : [];
			if (readAgyTokenFile(defaultHome())) keys.push(AGY_QUOTA_DEFAULT);
			const active = activeAgyRtAccount()?.subject ?? AGY_QUOTA_DEFAULT;
			return { keys, activeKey: keys.includes(active) ? active : null };
		},
		async quotaToken(key: string, refresh: boolean, signal: AbortSignal): Promise<string | null> {
			signal.throwIfAborted();
			const s = vault();
			const isDefault = key === AGY_QUOTA_DEFAULT;
			const row = !isDefault && s ? load(s).find(x => x.account.subject === key) : undefined;
			if (!isDefault && !row) return null;
			const home = isDefault ? defaultHome() : agyRtHomeDir(dataDir(), key);
			const before = readAgyTokenFile(home);
			const access = freshAccess(before);
			if (access || !refresh) return access;
			const material = before?.parsed.refreshToken?.trim() || row?.material;
			if (!material) return null;
			if (busy || googleLoginController) throw new AgyQuotaFailure("busy");
			if (!probeCli && !resolveCliCommand()) throw new AgyQuotaFailure("cli_not_installed");
			quotaRefreshing++;
			let stageDir: string | undefined;
			try {
				stageDir = await makeStage("quota-");
				if (isDefault && before) writeAgyTokenFileAtomic(agyTokenFilePath(stageDir), before.raw);
				else writeAgySeedTokenFile(stageDir, material);
				signal.throwIfAborted();
				await withEgress({ purpose: "quota", subject: isDefault ? undefined : row?.account.subject ?? key, signal }, ctx => verifyStageCli(stageDir as string, signal, ctx));
				signal.throwIfAborted();
				const after = readAgyTokenFile(stageDir);
				const token = freshAccess(after);
				if (!after || !token) return null;
				// Do not overwrite a token rotated by an existing CLI session during the probe.
				const current = readAgyTokenFile(home);
				if (current?.raw !== before?.raw) return freshAccess(current);
				writeAgyTokenFileAtomic(agyTokenFilePath(home), after.raw);
				const rotated = after.parsed.refreshToken;
				if (s && row && rotated && rotated !== row.material) save(s, load(s).map(x => x.account.subject === key ? { ...x, material: rotated } : x));
				return token;
			} catch (err) {
				if (err instanceof AgyRtError && err.code === "invalid_account") return null;
				throw err;
			} finally {
				if (stageDir) await rm(stageDir, { recursive: true, force: true }).catch(() => {});
				quotaRefreshing--;
			}
		},
		async status() {
			const s = vault();
			const hasCli = !!probeCli || !!resolveCliCommand();
			const hasGoogleLogin = !!s && (!!loginCli || !!resolveCliCommand()) && hasCli;
			const current = activeAgyRtAccount();
			return {
				available: !!s,
				canAdd: !!s && hasCli,
				canSwitch: !!s && hasCli,
				canGoogleLogin: hasGoogleLogin,
				googleLogin,
				current,
				accounts: s ? load(s).map(({ account, state, source }) => ({ ...account, state: state ?? ("ready" as const), source: source ?? ("rt" as const) })) : [],
				addReason: !s ? "protected_storage_unavailable" : !hasCli ? "cli_not_installed" : null,
			};
		},
		startGoogleLogin(input?: { proxyId?: string | null }) {
			const s = vault();
			if (!s) throw new AgyRtError("import_unavailable");
			const requestedProxy = typeof input?.proxyId === "string" && input.proxyId.trim() ? input.proxyId.trim() : null;
			if (requestedProxy && requestedProxy.length > 128) throw new AgyRtError("invalid_input");
			if ((!loginCli && !resolveCliCommand()) || (!probeCli && !resolveCliCommand())) throw new AgyRtError("import_unavailable");
			if (busy || googleLoginController || quotaRefreshing) throw new AgyRtError("occupied");
			const controller = new AbortController();
			googleLoginController = controller;
			googleLogin = { state: "running" };
			void (async () => {
				const root = join(dataDir(), "cli-agents", "antigravity", "staging");
				mkdirSync(root, { recursive: true, mode: 0o700 });
				const stageDir = await mkdtemp(join(root, "google-login-"));
				try {
					await withEgress({ purpose: "login", proxyId: requestedProxy, signal: controller.signal }, async ctx => {
					if (loginCli) {
						await loginCli(stageDir, controller.signal);
					} else {
						const cmd = resolveCliCommand();
						if (!cmd) throw new AgyRtError("import_unavailable");
						const env = buildAgyEnv({ dataDir: dataDir(), homeOverride: stageDir, baseEnv: ctx.env });
						await terminalAuth({
							command: cmd,
							args: [...(commandArgs?.() ?? []), "acp", "--login"],
							env,
							root: join(dataDir(), "cli-agents", "antigravity", "auth-runs"),
							signal: controller.signal,
						});
					}
					controller.signal.throwIfAborted();
					const afterLogin = readAgyTokenFile(stageDir);
					const loginRt = afterLogin?.parsed.refreshToken?.trim();
					if (!afterLogin || !loginRt) throw new AgyRtError("cli_unverified");

					await verifyStageCli(stageDir, controller.signal, ctx);
					controller.signal.throwIfAborted();

					const after = readAgyTokenFile(stageDir) ?? afterLogin;
					const latestRefreshToken = after.parsed.refreshToken?.trim() || loginRt;
					const account = await resolveIdentity(after, latestRefreshToken, "google", controller.signal, ctx);

					const sNow = vault();
					if (!sNow) throw new AgyRtError("import_unavailable");
					const homeDir = agyRtHomeDir(dataDir(), account.subject);
					writeAgyTokenFileAtomic(agyTokenFilePath(homeDir), after.raw);
					const rows = load(sNow).filter(x => x.account.subject !== account.subject);
					save(sNow, [...rows, { account, material: latestRefreshToken, state: "ready", source: "google" }]);
					onQuotaTargetChanged?.(account.subject);
					if (activeAgyRtAccount()?.subject === account.subject) {
						setActiveAgyRtAccount(account);
						if (onAccountChanged) await onAccountChanged().catch(() => {});
					}
					googleLogin = { state: "succeeded", email: account.email };
					if (requestedProxy) onProxyBound?.(account.subject, requestedProxy);
					});
				} catch (err) {
					if (controller.signal.aborted) googleLogin = { state: "cancelled" };
					else if (err instanceof AgyRtError) googleLogin = { state: "failed", code: err.code };
					else googleLogin = { state: "failed", code: "import_failed" };
				} finally {
					if (googleLoginController === controller) googleLoginController = null;
					await rm(stageDir, { recursive: true, force: true }).catch(() => {});
				}
			})();
			return { started: true };
		},
		cancelGoogleLogin() {
			if (googleLoginController) {
				googleLoginController.abort();
				googleLogin = { state: "cancelled" };
			}
			return { ok: true };
		},
		async mutate(op: "add" | "switch" | "switch-google" | "remove", input: unknown, signal: AbortSignal) {
			const s = vault();
			if (!s) throw new AgyRtError("import_unavailable");
			if (busy || googleLoginController || quotaRefreshing) throw new AgyRtError("occupied");
			busy = true;
			if (googleLogin?.state !== "running") googleLogin = null;
			let release: (() => void) | undefined;
			let notifyChanged = false;
			let verifiedFamilies: AgyFamily[] | undefined;
			// 后台任务一律记下来，等 finally 释放租约后再触发，避免与 agyAccountGate 抢租约。
			let pendingVerify: { key: string; material: string; home: string; source: AgyAccountSource; account: AgyAccount } | undefined;
			let refreshAfterRelease = false;
			try {
				const { subject, refreshToken } = (input ?? {}) as Record<string, unknown>;
				signal.throwIfAborted();
				// 新的一次切号 / 移除：旧账号的后台校验立刻作废，绝不吞掉这一次的校验。
				abortBackgroundVerify();

				if (op === "remove") {
					if (typeof subject !== "string" || !subject || subject.length > 256) throw new AgyRtError("invalid_input");
					if (activeAgyRtAccount()?.subject === subject) throw new AgyRtError("occupied");
					const rows = load(s);
					const next = rows.filter(x => x.account.subject !== subject);
					if (next.length !== rows.length) {
						save(s, next);
						onQuotaTargetChanged?.(subject);
						await rm(agyRtHomeDir(dataDir(), subject), { recursive: true, force: true }).catch(() => {});
					}
					return { ok: true };
				}

				if (op === "switch-google") {
					release = await agyAccountGate.manage() ?? undefined;
					if (!release) throw new AgyRtError("occupied");
					setActiveAgyRtAccount(null);
					onQuotaTargetChanged?.(AGY_QUOTA_DEFAULT);
					// 停旧常驻进程 / 旧隔离窗口必须同步，模型刷新放后台，立即返回。
					await onActiveAccountChanged?.();
					refreshAfterRelease = true;
					return { ok: true, refreshing: true };
				}

				if (!probeCli && !resolveCliCommand()) throw new AgyRtError("import_unavailable");

				if (op === "add") {
					if (typeof refreshToken !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(refreshToken)) throw new AgyRtError("invalid_input");
					const requestedProxy = typeof (input as Record<string, unknown>).proxyId === "string" && ((input as Record<string, unknown>).proxyId as string).trim()
						? ((input as Record<string, unknown>).proxyId as string).trim() : null;
					if (requestedProxy && requestedProxy.length > 128) throw new AgyRtError("invalid_input");
					const verified = await withEgress({ purpose: "login", proxyId: requestedProxy, signal }, ctx => probeInStage(refreshToken, null, signal, ctx, "rt"));
					const homeDir = agyRtHomeDir(dataDir(), verified.account.subject);
					writeAgyTokenFileAtomic(agyTokenFilePath(homeDir), verified.rawContent);
					const rows = load(s).filter(x => x.account.subject !== verified.account.subject);
					save(s, [...rows, { account: verified.account, material: verified.latestRefreshToken, state: "ready", source: "rt" }]);
					onQuotaTargetChanged?.(verified.account.subject);
					if (requestedProxy) onProxyBound?.(verified.account.subject, requestedProxy);
					return { email: verified.account.email, subject: verified.account.subject };
				}

				// op === "switch"
				if (typeof subject !== "string" || !subject || subject.length > 256) throw new AgyRtError("invalid_input");
				release = await agyAccountGate.manage() ?? undefined;
				if (!release) throw new AgyRtError("occupied");
				const rows = load(s);
				const target = rows.find(x => x.account.subject === subject);
				if (!target) throw new AgyRtError("invalid_account");

				const targetHome = agyRtHomeDir(dataDir(), target.account.subject);
				const existingToken = readAgyTokenFile(targetHome);
				// 快速路径：账号就绪且本地 token 可用、refresh token 对得上——只过代理门禁，就地切号，不等任何外网校验。
				if (target.state === "ready" && existingToken && freshAccess(existingToken) && existingToken.parsed.refreshToken === target.material) {
					await withEgress({ purpose: "cli", subject, signal }, async () => {
						setActiveAgyRtAccount(target.account);
						onQuotaTargetChanged?.(target.account.subject);
					});
					// 旧常驻 agy 仍带上一账号的登录态，必须立即停掉，绝不串号。
					await onActiveAccountChanged?.();
					pendingVerify = { key: target.account.subject, material: target.material, home: targetHome, source: target.source ?? "rt", account: target.account };
					return { email: target.account.email, subject: target.account.subject, refreshing: true };
				}
				let verified: Awaited<ReturnType<typeof probeInStage>>;
				try {
					// 切号走 cli 体检：成功结果缓存 2 分钟，不重复体检；失败/越区一律抛错熔断。
					verified = await withEgress({ purpose: "cli", subject, signal }, ctx => probeInStage(target.material, targetHome, signal, ctx, target.source ?? "rt", target.account));
				} catch (err) {
					if (err instanceof AgyRtError && err.code === "invalid_account") {
						save(s, rows.map(x => x.account.subject === subject ? { ...x, state: "invalid" } : x));
						onQuotaTargetChanged?.(subject);
					}
					throw err;
				}
				writeAgyTokenFileAtomic(agyTokenFilePath(targetHome), verified.rawContent);
				const nextEmail = !verified.account.subject.startsWith("rt:") ? verified.account.email : target.account.email;
				const committed: AgyAccount = { subject: target.account.subject, email: nextEmail };
				save(s, rows.map(x => x.account.subject === subject ? { account: committed, material: verified.latestRefreshToken, state: "ready", source: x.source ?? "rt" } : x));
				setActiveAgyRtAccount(committed);
				onQuotaTargetChanged?.(committed.subject);
				verifiedFamilies = verified.families;
				notifyChanged = true;
				// 切号后旧常驻 agy 仍带上一账号的代理与登录态，必须立即停掉，等下次启动按新号重建。
				await onActiveAccountChanged?.();
				return { email: committed.email, subject: committed.subject, refreshing: false };
			} catch (err) {
				if (err instanceof AgyRtError) throw err;
				if (signal.aborted) throw new AgyRtError("cancelled");
				throw new AgyRtError("import_failed");
			} finally {
				release?.();
				busy = false;
				if (pendingVerify) verifyInBackground(pendingVerify.key, pendingVerify.material, pendingVerify.home, pendingVerify.source, pendingVerify.account);
				if (refreshAfterRelease) refreshInBackground?.();
				if (notifyChanged && onAccountChanged) {
					await onAccountChanged(verifiedFamilies).catch(() => {});
				}
			}
		},
	};
}
