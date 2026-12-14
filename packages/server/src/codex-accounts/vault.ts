import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";
import { bus } from "../bus.ts";
import { env } from "../config.ts";
import { CODEX_CLIENT_ID, OpenAiNetworkError, requestOpenAiOAuthToken } from "./oauth.ts";
import { getSetting, setSetting, uid } from "../db.ts";
import type { CredentialStore } from "../pi-adapter/index.ts";
import { EncryptedCredentialStore } from "../secrets.ts";
import { activeCodexHome, codexAccountHome, readCodexAuth, setActiveCodexAccount, writeCodexAuth } from "./cli-sync.ts";
import { codexIdentityKey, parseCodexImports, type ImportedCodexAccount } from "./import-parser.ts";

type Credential = NonNullable<Awaited<ReturnType<CredentialStore["read"]>>>;
type Account = ImportedCodexAccount & {
	id: string; source: "synced" | "imported" | "oauth"; addedAt: number; updatedAt: number; lastUsedAt?: number;
	status: "ready" | "cooldown" | "invalid"; cooldownUntil?: number; cooldownReason?: string; lastError?: string;
	quota?: ProviderQuotaSnapshot;
};
type State = { accounts: Account[]; activeId: string | null };
type VaultOptions = {
	store: CredentialStore; dataDir: string; transport?: typeof fetch;
	beforeSwitch?: () => Promise<void>; afterSwitch?: () => void;
};
const storageKey = "codexAccountsVaultV1";
const settingsKey = "autoFailoverOnRateLimit";
const provider = "openai-codex";
const blank = (): State => ({ accounts: [], activeId: null });
const fromCredential = (c: Credential) => c.type === "oauth" && parseCodexImports({ content: JSON.stringify({
	access_token: c.access, refresh_token: c.refresh, expires_at: c.expires, account_id: c.accountId, id_token: c.idToken,
}) }, 0)[0]?.account || undefined;
const toCredential = (a: Account): Credential => ({ type: "oauth", access: a.accessToken, refresh: a.refreshToken ?? "", expires: a.expiresAt ?? Number.MAX_SAFE_INTEGER, accountId: a.accountId, idToken: a.idToken });
const publicAccount = (a: Account, activeId: string | null) => ({
	id: a.id, label: a.label ?? a.email ?? "Codex 账号", email: a.email, accountId: a.accountId, userId: a.userId,
	planType: a.planType, organizationId: a.organizationId, source: a.source, hasRefreshToken: !!a.refreshToken, hasIdToken: !!a.idToken,
	expiresAt: a.expiresAt, addedAt: a.addedAt, updatedAt: a.updatedAt, lastUsedAt: a.lastUsedAt,
	status: a.status === "cooldown" && (a.cooldownUntil ?? 0) <= Date.now() ? "ready" : a.status,
	cooldownUntil: a.cooldownUntil, cooldownReason: a.cooldownReason, lastError: a.lastError, active: a.id === activeId, quota: a.quota,
});
const compatible = (a: Account, b: ImportedCodexAccount) => a.identityKey === b.identityKey ||
	(!!a.accountId && a.accountId === b.accountId && (!a.userId || !b.userId));
const usable = (a: Account) => a.status !== "invalid" && (a.cooldownUntil ?? 0) <= Date.now() &&
	(!!a.refreshToken || (a.expiresAt ?? Infinity) > Date.now());

export class CodexVaultError extends Error {
	readonly status: 400 | 404 | 502;
	constructor(message: string, status: 400 | 404 | 502 = 400) {
		super(message);
		this.status = status;
	}
}

export class CodexVault {
	private state = blank();
	private chain: Promise<unknown> = Promise.resolve();
	private readonly loginContext = new AsyncLocalStorage<{ account?: ReturnType<typeof publicAccount> }>();
	private readonly encrypted: EncryptedCredentialStore | undefined;
	readonly credentials: CredentialStore;

	private readonly options: VaultOptions;
	private readonly refreshing = new Map<string, Promise<ReturnType<typeof publicAccount>>>();
	private repair?: NodeJS.Immediate;

	get oauthTransport() { return this.options.transport; }

	constructor(options: VaultOptions) {
		this.options = options;
		const store = options.store;
		this.encrypted = store instanceof EncryptedCredentialStore ? store : undefined;
		this.credentials = {
			list: (opts) => store.list(opts),
			read: (id, opts) => id === provider ? this.chain.then(() => store.read(id, opts)) : store.read(id, opts),
			modify: (id, fn, opts) => id === provider ? this.modifyCredential(async () => {
				const login = this.loginContext.getStore();
				const current = await store.read(id, opts);
				const result = await fn(current);
				if (result === undefined || result === current) return current;
				if (login) { login.account = await this.addLogin(result); return result; }
				const parsed = fromCredential(result);
				if (!parsed) return store.modify(id, async () => result, opts);
				const state = structuredClone(this.state);
				const active = state.accounts.find(a => a.id === state.activeId);
				if (!active) {
					const entry = this.upsert(state, parsed, "synced");
					await this.activate(state, entry.account.id);
					return toCredential(entry.account);
				}
				this.merge(active, parsed);
				await this.syncActive(active);
				this.save(state);
				return toCredential(active);
			}, opts?.signal) : store.modify(id, fn, opts),
			delete: (id, opts) => id === provider ? this.serial(() => this.activate(structuredClone(this.state), null), opts?.signal) : store.delete(id, opts),
		};
	}

	private serial<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
		const result = this.chain.then(() => { signal?.throwIfAborted(); return fn(); });
		this.chain = result.catch(() => {});
		return result;
	}

	// Pi 也会在凭据锁内按需续期。队列外等同账号的在途补齐，避免复用一次性的 refresh_token；
	// 不能在 serial 内等待，否则会挡住续期结果本身的提交。
	private async modifyCredential(update: () => Promise<Credential | undefined>, signal?: AbortSignal) {
		let waitingOn: string | undefined;
		for (;;) {
			const result = await this.serial(async () => {
				const id = this.state.activeId;
				if (waitingOn && id !== waitingOn) throw new CodexVaultError("Codex 账号已切换，请重试");
				const pending = id && this.refreshing.get(id);
				if (id && pending && !this.loginContext.getStore()) return { id, pending };
				return { value: await update() };
			}, signal);
			if (!result.pending) return result.value;
			waitingOn = result.id;
			await result.pending;
		}
	}

	async initialize() {
		const sealed = this.encrypted && getSetting<string | null>(storageKey, null);
		if (sealed && this.encrypted) {
			this.state = this.encrypted.openPrivateJson<State>(sealed);
			const active = this.state.accounts.find(a => a.id === this.state.activeId);
			if (active) { this.captureCli(this.state); await this.syncActive(active); this.save(this.state); }
			setActiveCodexAccount(this.options.dataDir, active?.id ?? null);
			this.scheduleRepair(active);
			return;
		}
		const previous = await this.options.store.read(provider);
		const cli = readCodexAuth(activeCodexHome(this.options.dataDir));
		const direct = previous && fromCredential(previous);
		const state = blank();
		if (cli) this.upsert(state, cli, "synced");
		const first = direct ? this.upsert(state, direct, "synced").account : state.accounts[0];
		if (first) await this.activate(state, first.id);
	}

	private save(state: State) {
		if (this.encrypted) setSetting(storageKey, this.encrypted.sealPrivateJson(state));
		this.state = state;
		bus.emit({ type: "codex-accounts.changed" });
	}

	private merge(a: Account, patch: ImportedCodexAccount) {
		for (const [key, value] of Object.entries(patch)) {
			if (value !== undefined && key !== "identityKey" && key !== "hasRefreshToken" && key !== "label") Object.assign(a, { [key]: value });
		}
		a.identityKey = codexIdentityKey(a);
		a.hasRefreshToken = !!a.refreshToken;
		a.updatedAt = Date.now();
	}

	private upsert(state: State, value: ImportedCodexAccount, source: Account["source"]) {
		const matches = state.accounts.filter(a => compatible(a, value));
		const account = matches.length === 1 ? matches[0] : matches.find(a => a.identityKey === value.identityKey);
		if (account) {
			const retainedRefresh = !value.refreshToken && !!account.refreshToken;
			this.merge(account, value);
			this.clear(account);
			return { account, action: "updated" as const, retainedRefresh };
		}
		const entry: Account = { ...value, id: uid("codex"), source, status: "ready", addedAt: Date.now(), updatedAt: Date.now() };
		state.accounts.push(entry);
		return { account: entry, action: "created" as const, retainedRefresh: false };
	}

	private captureCli(state: State) {
		const active = state.accounts.find(a => a.id === state.activeId);
		if (!active) return;
		const observed = readCodexAuth(codexAccountHome(this.options.dataDir, active.id));
		if (!observed || (observed.accountId && active.accountId && active.accountId !== observed.accountId) ||
			(observed.userId && active.userId && active.userId !== observed.userId)) return;
		if (observed.accessToken === active.accessToken) {
			// CLI 已有同一次登录的 ID 时，不能用旧库里的空值覆盖它，也不必再次续期。
			active.idToken ??= observed.idToken;
			return;
		}
		const observedAt = Date.parse(observed.lastRefresh ?? "");
		const knownAt = Date.parse(active.lastRefresh ?? "");
		if (!Number.isFinite(knownAt) || observedAt > knownAt) this.merge(active, observed);
	}

	private async syncActive(account: Account) {
		writeCodexAuth(codexAccountHome(this.options.dataDir, account.id), account);
		await this.options.store.modify(provider, async () => toCredential(account));
	}

	// 延至启动/切号完成后再补旧登录；只调度当前账号，离线与 Mock 仅允许显式注入的传输。
	private scheduleRepair(active?: Account) {
		clearImmediate(this.repair);
		if (!active?.refreshToken || active.idToken || active.status === "invalid") return;
		if (!this.options.transport && (env("OFFLINE") === "1" || env("MOCK") === "1")) return;
		const id = active.id;
		this.repair = setImmediate(() => {
			const current = this.state.accounts.find(a => a.id === id);
			if (this.state.activeId === id && current?.refreshToken && !current.idToken && current.status !== "invalid")
				void this.refreshAccountToken(id).catch(() => { /* 只有续期服务明确拒绝认证才标失效，不自动重试。 */ });
		}).unref();
	}

	private async activate(state: State, id: string | null, login = false) {
		const old = structuredClone(this.state);
		const oldId = old.activeId;
		const next = id ? this.require(state, id) : undefined;
		if (oldId !== id || login) await this.options.beforeSwitch?.();
		if (oldId !== id) {
			this.captureCli(state);
			this.captureCli(old);
		}
		try {
			if (next) { next.lastUsedAt = Date.now(); await this.syncActive(next); }
			else await this.options.store.delete(provider);
			setActiveCodexAccount(this.options.dataDir, id);
			state.activeId = id;
			this.save(state);
		} catch {
			const fallback = old.accounts.find(a => a.id === oldId);
			if (fallback) await this.syncActive(fallback);
			else await this.options.store.delete(provider);
			setActiveCodexAccount(this.options.dataDir, oldId);
			throw new CodexVaultError("切换 Codex 账号失败", 502);
		}
		if (oldId !== id || login) {
			bus.emit({ type: "settings.changed" });
			this.options.afterSwitch?.();
		}
		this.scheduleRepair(next);
	}

	private require(state: State, id: string) {
		const account = state.accounts.find(a => a.id === id);
		if (!account) throw new CodexVaultError("Codex 账号不存在", 404);
		return account;
	}

	private clear(a: Account) {
		a.status = "ready";
		delete a.cooldownUntil;
		delete a.cooldownReason;
		delete a.lastError;
	}

	snapshot() {
		return {
			available: true, activeId: this.state.activeId, autoFailoverOnRateLimit: getSetting(settingsKey, true),
			accounts: this.state.accounts.map(a => publicAccount(a, this.state.activeId)),
		};
	}

	setAutoFailover(value: boolean) {
		setSetting(settingsKey, value);
		bus.emit({ type: "codex-accounts.changed" });
		return value;
	}

	async importAccounts(input: Parameters<typeof parseCodexImports>[0] & { activateIfEmpty?: boolean }) {
		const entries = parseCodexImports(input);
		return this.serial(async () => {
			const state = structuredClone(this.state);
			const counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
			const warnings: { index: number; name?: string; message: string }[] = [];
			const errors: typeof warnings = [];
			const items = entries.map(entry => {
				const meta = { index: entry.index, name: entry.name };
				if (!entry.account) {
					const action = entry.skipped ? "skipped" : "failed";
					counts[action]++;
					if (entry.error) errors.push({ ...meta, message: entry.error });
					return { ...meta, action, message: entry.error };
				}
				const { account, action, retainedRefresh } = this.upsert(state, entry.account, "imported");
				counts[action]++;
				for (const message of entry.warnings) {
					warnings.push({ ...meta, message: retainedRefresh && message.startsWith("未包含 refresh_token") ? "本次未包含 refresh_token，已保留旧凭据" : message });
				}
				return { ...meta, action, accountId: account.id, email: account.email };
			});
			if (counts.created || counts.updated) {
				const activeId = state.activeId ?? (input.activateIfEmpty !== false ? state.accounts.find(usable)?.id : undefined);
				if (activeId && (activeId !== state.activeId || items.some(i => "accountId" in i && i.accountId === activeId))) await this.activate(state, activeId);
				else this.save(state);
			}
			return { total: entries.length, ...counts, activeId: this.state.activeId, items, warnings, errors };
		});
	}

	switchAccount(id: string) {
		return this.serial(async () => {
			const state = structuredClone(this.state);
			this.require(state, id);
			await this.activate(state, id);
			return publicAccount(this.require(this.state, id), id);
		});
	}

	patchAccount(id: string, patch: { label?: string; clearCooldown?: boolean }) {
		return this.serial(() => {
			const state = structuredClone(this.state);
			const account = this.require(state, id);
			if (patch.label !== undefined) account.label = patch.label;
			if (patch.clearCooldown && account.status === "cooldown") this.clear(account);
			account.updatedAt = Date.now();
			this.save(state);
			return publicAccount(account, state.activeId);
		});
	}

	deleteAccount(id: string) {
		return this.serial(async () => {
			const state = structuredClone(this.state);
			this.require(state, id);
			state.accounts = state.accounts.filter(a => a.id !== id);
			if (state.activeId === id) await this.activate(state, state.accounts.find(usable)?.id ?? null);
			else this.save(state);
			return this.state.activeId;
		});
	}

	private async addLogin(credential: Credential) {
		const imported = fromCredential(credential);
		if (!imported) throw new CodexVaultError("未收到 Codex OAuth 凭据");
		return this.activateLogin(imported);
	}

	private async activateLogin(imported: ImportedCodexAccount) {
		const state = structuredClone(this.state);
		const { account } = this.upsert(state, imported, "oauth");
		await this.activate(state, account.id, true);
		return publicAccount(account, state.activeId);
	}

	acceptLogin(credential: Credential, signal?: AbortSignal) { return this.serial(() => this.addLogin(credential), signal); }

	ingestCliLogin(account: ImportedCodexAccount) {
		return this.serial(() => {
			if (!account.idToken) throw new CodexVaultError("Codex 登录凭据不完整");
			return this.activateLogin(account);
		});
	}

	async withLogin<T>(action: () => Promise<T>) {
		const context: { account?: ReturnType<typeof publicAccount> } = {};
		await this.loginContext.run(context, action);
		return context.account;
	}

	apiKey(id: string) { return this.chain.then(() => this.state.accounts.find(a => a.id === id)?.accessToken); }

	observeQuota(id: string | null, quota: ProviderQuotaSnapshot) {
		if (!id || quota.status !== "ok") return;
		void this.serial(() => {
			const state = structuredClone(this.state);
			const a = state.accounts.find(x => x.id === id);
			if (!a || (a.quota?.fetchedAt ?? 0) > (quota.fetchedAt ?? 0)) return;
			a.quota = structuredClone(quota);
			this.save(state);
		}).catch(() => {});
	}

	failoverFrom(id: string, info: { invalid: boolean; resetAt?: number; reason: string; exclude?: ReadonlySet<string> }) {
		return this.serial(async () => {
			if (!getSetting(settingsKey, true)) return null;
			if (id !== this.state.activeId) {
				const active = this.state.activeId;
				return active && !info.exclude?.has(active) ? active : null;
			}
			const state = structuredClone(this.state);
			const failed = this.require(state, id);
			if (info.invalid) {
				this.clear(failed);
				failed.status = "invalid";
				failed.lastError = "Codex 账号认证已失效";
			} else {
				failed.status = "cooldown";
				failed.cooldownReason = "Codex 账号触及限额";
				failed.cooldownUntil = info.resetAt && Number.isFinite(info.resetAt) && info.resetAt > Date.now() ? info.resetAt : Date.now() + 15 * 60_000;
			}
			const priority = (a: Account) => Number(!!a.refreshToken) + Number((a.expiresAt ?? Infinity) > Date.now());
			const next = state.accounts.filter(a => a.id !== id && !info.exclude?.has(a.id) && usable(a))
				.sort((a, b) => priority(b) - priority(a))[0];
			if (next) await this.activate(state, next.id);
			else this.save(state);
			return next?.id ?? null;
		});
	}

	refreshAccountToken(id: string, signal?: AbortSignal) {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (id === this.state.activeId) clearImmediate(this.repair);
		const pending = this.refreshing.get(id);
		if (pending) return pending;
		const refresh = this.refresh(id, signal).finally(() => this.refreshing.delete(id));
		this.refreshing.set(id, refresh);
		return refresh;
	}

	private async refresh(id: string, signal?: AbortSignal) {
		// 网络等待不占用全库队列。提交时重读当前状态，旧请求不得覆盖重新登录或 CLI 轮换后的凭据。
		const original = await this.serial(() => {
			const state = structuredClone(this.state);
			this.captureCli(state);
			return this.require(state, id);
		}, signal);
		if (!original.refreshToken) throw new CodexVaultError("该账号没有 refresh_token，无法续期");
		const params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: original.refreshToken, client_id: CODEX_CLIENT_ID });
		const result = await requestOpenAiOAuthToken(params, { signal, transport: this.options.transport }).catch(error => {
			signal?.throwIfAborted();
			throw new CodexVaultError(error instanceof OpenAiNetworkError
				? "无法连接 OpenAI 续期服务，请检查网络或代理设置" : "OpenAI 续期响应无效", 502);
		});
		const { status, token, errorCode } = result;
		return this.serial(async () => {
			const state = structuredClone(this.state);
			this.captureCli(state);
			const account = this.require(state, id);
			if (account.refreshToken !== original.refreshToken || account.accessToken !== original.accessToken || account.idToken !== original.idToken)
				throw new CodexVaultError("Codex 账号凭据已更新，请重新校验");
			if (status === 401 || errorCode === "invalid_grant" || errorCode === "refresh_token_reused") {
				this.clear(account);
				account.status = "invalid";
				account.lastError = "Codex 账号认证已失效，请重新登录";
				this.save(state);
				throw new CodexVaultError(account.lastError, 502);
			}
			if (!result.ok) throw new CodexVaultError(`OpenAI 续期请求被拒绝（HTTP ${status}）`, 502);
			const expiresAt = typeof token.expires_in === "number" && Number.isFinite(token.expires_in) && token.expires_in > 0
				? Date.now() + token.expires_in * 1000 : undefined;
			const imported = parseCodexImports({ content: JSON.stringify({ ...token, expires_at: expiresAt, last_refresh: new Date().toISOString() }) })[0]?.account;
			if (!imported || (account.accountId && imported.accountId && account.accountId !== imported.accountId) ||
				(account.userId && imported.userId && account.userId !== imported.userId)) throw new CodexVaultError("OpenAI 返回的凭据无效", 502);
			this.merge(account, imported);
			this.clear(account);
			if (state.activeId === id) await this.syncActive(account);
			this.save(state);
			if (state.activeId === id) {
				await this.options.beforeSwitch?.();
				this.options.afterSwitch?.();
			}
			return publicAccount(account, state.activeId);
		});
	}
}

export let codexVault: CodexVault | undefined;
export async function initializeCodexVault(options: VaultOptions) {
	const vault = new CodexVault(options);
	await vault.initialize();
	codexVault = vault;
	return vault;
}
