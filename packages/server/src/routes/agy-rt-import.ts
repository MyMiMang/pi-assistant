import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AgyRtError, createAgyRtImport, type AgyRtBackend } from "../cli-agents/agy-rt-import.ts";
import { unbindAccountProxy } from "../egress/pool-store.ts";
import { closeAntigravityBrowser } from "../egress/antigravity-browser.ts";
import { isAdmin, type Env } from "./common.ts";
import type { createAgyAccountVault } from "../cli-agents/agy-account-vault.ts";
import type { createAgyQuotaService } from "../cli-agents/agy-quota.ts";

export function mountAgyRtImport(app: Hono<Env>, backend?: AgyRtBackend, accountVault?: ReturnType<typeof createAgyAccountVault>, quota?: ReturnType<typeof createAgyQuotaService>) {
	const apply = accountVault ?? (backend && createAgyRtImport(backend));
	const path = "/api/agy-rt-import";
	const guard = async (c: import("hono").Context<Env>, next: import("hono").Next) => {
		c.header("Cache-Control", "no-store");
		if (!isAdmin(c)) return c.json({ error: "local_only" }, 403);
		await next();
	};
	app.get(path, guard, async c => {
		if (!apply) return c.json({ available: false, current: null, accounts: [] });
		try { return c.json(await apply.status(AbortSignal.timeout(10_000))); }
		catch { return c.json({ error: "cli_unverified" }, 502); }
	});
	const validPost = (c: import("hono").Context<Env>) => c.req.header("origin") === new URL(c.req.url).origin && /^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "");
	for (const refresh of [false, true]) app.on(refresh ? "POST" : "GET", `${path}/quota${refresh ? "/refresh" : ""}`, guard, bodyLimit({ maxSize: 8192 }), async c => {
		if (refresh && !validPost(c)) return c.json({ error: "invalid_input" }, 403);
		if (!quota) return c.json({ error: "import_unavailable" }, 503);
		if (!refresh) return c.json(await quota.get(c.req.raw.signal));
		const body = await c.req.json().catch(() => null);
		if (!body || typeof body !== "object" || Array.isArray(body)
			|| (body.subject !== undefined && (typeof body.subject !== "string" || !body.subject.trim() || body.subject.length > 128 || /[\x00-\x1f\x7f]/.test(body.subject)))
			|| (body.all !== undefined && typeof body.all !== "boolean")) return c.json({ error: "invalid_input" }, 400);
		return c.json(await quota.refresh({ subject: body.subject?.trim(), all: body.all }, c.req.raw.signal));
	});
	app.post(`${path}/rename`, guard, bodyLimit({ maxSize: 8192 }), async c => {
		if (!validPost(c)) return c.json({ error: "invalid_input" }, 403);
		if (!accountVault) return c.json({ error: "import_unavailable" }, 503);
		const body = await c.req.json().catch(() => null);
		try { return c.json(accountVault.rename(body?.subject, body?.label)); }
		catch (err) { return c.json({ error: err instanceof AgyRtError ? err.code : "import_failed" }, err instanceof AgyRtError ? 400 : 502); }
	});
	/**
	 * 官方档案时代：`add`（写入旧 RT）与 `switch`（切旧 RT 账号）已废止，固定返回 410。
	 * 官方账号的列出 / 登录 / 切换 / 移除 / 取消见下面保留的路径，前端按 GET 状态里的 source 区分。
	 */
	// 旧 RT 写入/切换固定 410，生产不保留任何环境开关后门；测试走显式依赖注入。
	const retired = new Set(["add", "switch"]);
	const ops = ["add", "switch", "switch-google", "remove", "google-login/start", "google-login/cancel"] as const;
	for (const op of ops) app.post(op === "add" ? path : `${path}/${op}`, guard, bodyLimit({ maxSize: 8192 }), async c => {
		// 来源/格式校验必须在废止结果之前：否则跨站请求会绕过 origin 校验直接拿到 410。
		if (!validPost(c)) return c.json({ error: "invalid_input" }, 403);
		if (retired.has(op)) return c.json({ error: "rt_import_deprecated" }, 410);

		if ((op === "switch-google" || op === "google-login/start" || op === "google-login/cancel") && !accountVault) return c.json({ error: "import_unavailable" }, 503);
		const controller = new AbortController();
		const socket = c.env?.incoming?.socket;
		const close = () => controller.abort();
		socket?.once?.("close", close);
		try {
			if (op === "google-login/start") {
				const body = await c.req.text();
				let input: unknown = {};
				try { input = body.trim() ? JSON.parse(body) : {}; } catch { return c.json({ error: "invalid_input" }, 400); }
				if (!input || typeof input !== "object" || Array.isArray(input)) return c.json({ error: "invalid_input" }, 400);
				const proxyId = (input as { proxyId?: unknown }).proxyId;
				if (proxyId !== undefined && proxyId !== null && (typeof proxyId !== "string" || proxyId.length > 128)) return c.json({ error: "invalid_input" }, 400);
				return c.json(accountVault!.startGoogleLogin({ proxyId: proxyId ?? null }));
			}
			if (op === "google-login/cancel") return c.json(accountVault!.cancelGoogleLogin());
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
			const payload = await c.req.json().catch(() => null);
			if (accountVault) {
				const result = await accountVault.mutate(op, payload, signal);
				// 删号清绑定；切号先关掉上一个账号的隔离窗口，避免继续显示旧账号。
				if (op === "remove" && payload && typeof payload === "object" && typeof (payload as { subject?: unknown }).subject === "string")
					unbindAccountProxy((payload as { subject: string }).subject);
				if (op === "switch" || op === "switch-google") closeAntigravityBrowser();
				return c.json(result);
			}
			return c.json(await (apply as ReturnType<typeof createAgyRtImport>).mutate(op as "add" | "switch" | "remove", payload, signal));
		} catch (err) {
			const code = err instanceof AgyRtError ? err.code : "import_failed";
			const status = code === "occupied" ? 409 : code === "import_unavailable" ? 503 : code === "import_failed" ? 502 : 400;
			return c.json({ error: code }, status);
		} finally { socket.off("close", close); }
	});
}
