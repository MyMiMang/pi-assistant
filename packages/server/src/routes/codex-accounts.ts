import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { codexVault, CodexVaultError, type CodexVault } from "../codex-accounts/vault.ts";
import { answerLogin, cancelLogin, codexLoginStatus, isCodexLogin, startLogin } from "../login-flows.ts";
import { isAdmin, type Env } from "./common.ts";

const path = "/api/codex-accounts";
const invalidInput = (c: Context<Env>) => c.json({ error: "invalid_input" }, 400);
const unavailable = (c: Context<Env>) => c.json({ error: "codex_accounts_unavailable" }, 503);
const object = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const readObject = async (c: Context<Env>) => object(await c.req.json<unknown>().catch(() => undefined));

export const codexAccountAdmin: MiddlewareHandler<Env> = async (c, next) => {
	c.header("Cache-Control", "no-store");
	if (!isAdmin(c)) return c.json({ error: "local_only" }, 403);
	return next();
};

export function validCodexAccountMutation(c: Context<Env>, json: boolean) {
	const origin = c.req.header("origin");
	return origin === new URL(c.req.url).origin &&
		(!json || /^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? ""));
}

const mutation: MiddlewareHandler<Env> = async (c, next) => validCodexAccountMutation(c, c.req.method !== "DELETE")
	? next() : c.json({ error: "invalid_input" }, 403);
const bounded = (maxSize: number) => bodyLimit({
	maxSize,
	onError: c => c.json({ error: "payload_too_large" }, 413),
});

type VaultAction = (c: Context<Env>, vault: CodexVault) => Promise<Response> | Response;
function withVault(getVault: () => CodexVault | undefined, action: VaultAction) {
	return async (c: Context<Env>) => {
		const vault = getVault();
		if (!vault) return unavailable(c);
		try { return await action(c, vault); }
		catch (error) {
			if (error instanceof CodexVaultError) return c.json({ error: error.message }, error.status);
			return c.json({ error: "codex_account_operation_failed" }, 502);
		}
	};
}

export function mountCodexAccounts(app: Hono<Env>, getVault: () => CodexVault | undefined = () => codexVault, readCliStatus?: () => Promise<{ installed: boolean; loggedIn: boolean }>) {
	const run = (action: VaultAction) => withVault(getVault, action);
	app.get(path, codexAccountAdmin, async c => {
		const cli = await readCliStatus?.().catch(() => undefined);
		return c.json({ ...(getVault()?.snapshot() ?? {
			available: false, activeId: null, autoFailoverOnRateLimit: true, accounts: [],
		}), cliInstalled: cli?.installed ?? false, cliLoggedIn: cli?.loggedIn ?? false });
	});
	app.post(`${path}/import`, codexAccountAdmin, mutation, bounded(2 * 1024 * 1024), run(async (c, vault) => {
		const input = await readObject(c);
		if (!input) return invalidInput(c);
		const { content, contents, activateIfEmpty } = input;
		if ((content !== undefined && typeof content !== "string") ||
			(activateIfEmpty !== undefined && typeof activateIfEmpty !== "boolean") ||
			(contents !== undefined && (!Array.isArray(contents) || contents.length > 100))) return invalidInput(c);
		const files: Array<{ name?: string; content: string }> = [];
		for (const value of contents ?? []) {
			const file = object(value);
			if (!file || typeof file.content !== "string" ||
				(file.name !== undefined && (typeof file.name !== "string" || file.name.length > 255))) return invalidInput(c);
			files.push({ name: file.name, content: file.content });
		}
		if (content === undefined && files.length === 0) return invalidInput(c);
		return c.json(await vault.importAccounts({ content, contents: files, activateIfEmpty }));
	}));
	app.put(`${path}/settings`, codexAccountAdmin, mutation, bounded(8192), run(async (c, vault) => {
		const input = await readObject(c);
		if (typeof input?.autoFailoverOnRateLimit !== "boolean") return invalidInput(c);
		return c.json({ ok: true, autoFailoverOnRateLimit: await vault.setAutoFailover(input.autoFailoverOnRateLimit) });
	}));
	app.post(`${path}/login/start`, codexAccountAdmin, mutation, bounded(8192), run((c, vault) =>
		c.json({ flowId: startLogin("openai-codex", "oauth", vault) })));
	app.get(`${path}/login/:flowId`, codexAccountAdmin, c => {
		const status = codexLoginStatus(c.req.param("flowId"));
		return status ? c.json(status) : c.json({ error: "login_not_found" }, 404);
	});
	app.post(`${path}/login/:flowId`, codexAccountAdmin, mutation, bounded(8192), async c => {
		const id = c.req.param("flowId");
		if (!isCodexLogin(id)) return c.json({ error: "login_not_found" }, 404);
		const input = await readObject(c);
		if (typeof input?.promptId !== "string" || typeof input.value !== "string") return invalidInput(c);
		return c.json({ ok: answerLogin(id, input.promptId, input.value) });
	});
	app.delete(`${path}/login/:flowId`, codexAccountAdmin, mutation, c => {
		const id = c.req.param("flowId");
		return isCodexLogin(id) ? c.json({ ok: cancelLogin(id) }) : c.json({ error: "login_not_found" }, 404);
	});
	app.post(`${path}/switch`, codexAccountAdmin, mutation, bounded(8192), run(async (c, vault) => {
		const input = await readObject(c);
		if (typeof input?.id !== "string" || !input.id) return invalidInput(c);
		const account = await vault.switchAccount(input.id);
		return c.json({ ok: true, activeId: account.id, account });
	}));
	app.patch(`${path}/:id`, codexAccountAdmin, mutation, bounded(8192), run(async (c, vault) => {
		const input = await readObject(c);
		if (!input) return invalidInput(c);
		const { label, clearCooldown } = input;
		if ((label !== undefined && (typeof label !== "string" || !label.trim() || label.length > 120)) ||
			(clearCooldown !== undefined && typeof clearCooldown !== "boolean") ||
			(label === undefined && clearCooldown === undefined)) return invalidInput(c);
		return c.json({ ok: true, account: await vault.patchAccount(c.req.param("id")!, { label: label?.trim(), clearCooldown }) });
	}));
	app.delete(`${path}/:id`, codexAccountAdmin, mutation, run(async (c, vault) =>
		c.json({ ok: true, activeId: await vault.deleteAccount(c.req.param("id")!) })));
	app.post(`${path}/:id/refresh`, codexAccountAdmin, mutation, bounded(8192), run(async (c, vault) => {
		const controller = new AbortController();
		const socket = c.env?.incoming?.socket;
		const close = () => controller.abort();
		socket?.once("close", close);
		const signal = AbortSignal.any([c.req.raw.signal, controller.signal, AbortSignal.timeout(30_000)]);
		try {
			return c.json({ ok: true, account: await vault.refreshAccountToken(c.req.param("id")!, signal) });
		} catch (error) {
			if (signal.aborted) return c.json({ error: "cancelled" }, 408);
			throw error;
		} finally { socket?.off("close", close); }
	}));
}
