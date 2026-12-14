/** 旧档案的加密存储与隔离验证。生产仅展示和移除旧记录；不在官方 ACP 登录路径探测旧凭据。 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { getSetting, setSetting } from "../db.ts";
import type { AgyFamily } from "./agy-models.ts";
import { EncryptedCredentialStore } from "../secrets.ts";
import { listAgyModels } from "./detect.ts";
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
import type { AgyAccountSource, AgyAccountVaultOptions } from "./agy-account-vault.ts";

const storageKey = "agyPrivateAccountsV1";

type Entry = { account: AgyAccount; material: string; state?: AgyAccountRow["state"]; source?: AgyAccountSource };
const AUTH_ERROR_RE = /sign in|log in|login|invalid_grant|unauthenticated|401/i;

const fallbackIdentity = (refreshToken: string, source: AgyAccountSource): AgyAccount => {
	const digest = createHash("sha256").update(refreshToken).digest("hex");
	return { subject: `rt:${digest.slice(0, 16)}`, email: `${source === "google" ? "Google 账号" : "RT 账号"} (${digest.slice(0, 6)})` };
};

export interface EgressContext { env?: Record<string, string>; transport: typeof fetch }

export function legacyVault({ storage, dataDir, command, commandArgs, probeCli, environment = {} }:
	Pick<AgyAccountVaultOptions, "storage" | "dataDir" | "command" | "commandArgs" | "probeCli" | "environment">) {
	const id = environment.PIA_AGY_OAUTH_CLIENT_ID?.trim();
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

	async function verifyStageCli(stageDir: string, signal: AbortSignal, ctx: EgressContext): Promise<AgyFamily[] | undefined> {
		try {
			if (probeCli) {
				const families = await probeCli(stageDir, signal);
				return families?.length ? families : undefined;
			} else {
				const cmd = command();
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

	const freshAccess = (file: ReturnType<typeof readAgyTokenFile>) => {
		const value = file?.parsed;
		return value?.accessToken && value.accessToken !== AGY_SEED_ACCESS_MARKER && value.accessToken !== "expired"
			&& Date.parse(value.expiry ?? "") > Date.now() + 60_000 ? value.accessToken : null;
	};

	return { vault, load, save, probeInStage, freshAccess };
}
