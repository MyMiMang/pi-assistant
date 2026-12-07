import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config as serverConfig } from "../config.ts";
import { bus } from "../bus.ts";
import { patchConfig, publicConfig, readConfig, saveConfig } from "../claude-egress/config.ts";
import { bridgeActive, lastProbe, resetEgress, runEgressProbe } from "../claude-egress/guard.ts";
import { ClaudeBrowserError, clearClaudeIsolatedBrowserProfile, closeClaudeLoginBrowser, loginBrowserStatus, openClaudeManagedBrowser } from "../claude-egress/login-browser.ts";
import { clearHistory, history } from "../claude-egress/probe.ts";
import { isAdmin, type Env } from "./common.ts";

const path = "/api/claude-egress";
const gate: MiddlewareHandler<Env> = async (c, next) => {
	c.header("Cache-Control", "no-store");
	if (!isAdmin(c)) return c.json({ error: "local_only" }, 403);
	if (c.req.method !== "GET" && (c.req.header("origin") !== new URL(c.req.url).origin ||
		(c.req.method !== "DELETE" && !/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")))) {
		return c.json({ error: "invalid_input" }, 403);
	}
	return next();
};
const bounded = bodyLimit({ maxSize: 8192, onError: c => c.json({ error: "payload_too_large" }, 413) });
async function input(c: Context<Env>) {
	const raw = await c.req.json<unknown>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
	return raw as Record<string, unknown>;
}
async function update(c: Context<Env>, values: Record<string, unknown>) {
	const config = patchConfig(values);
	saveConfig(config);
	resetEgress();
	await closeClaudeLoginBrowser();
	bus.emit({ type: "claude-egress.changed" });
	bus.emit({ type: "settings.changed" });
	return c.json({ ok: true, config: publicConfig(config) });
}
export function mountClaudeEgress(app: Hono<Env>, endpoints?: Parameters<typeof runEgressProbe>[1],
	browser: Pick<Parameters<typeof openClaudeManagedBrowser>[0], "dataDir" | "chromePath" | "spawnChrome"> = { dataDir: serverConfig.dataDir }) {
	const browserStatus = () => loginBrowserStatus(browser.dataDir, process.platform, browser.chromePath);
	app.use(path, gate);
	app.use(`${path}/*`, gate);
	app.get(path, c => {
		try { return c.json({ available: true, config: publicConfig(readConfig()), lastProbe: lastProbe(), history: history(), bridgeActive: bridgeActive(), loginBrowser: browserStatus() }); }
		catch { return c.json({ error: "无法读取 Claude 专属代理配置" }, 503); }
	});
	app.put(path, bounded, async c => {
		try { return await update(c, await input(c)); }
		catch { return c.json({ error: "无法保存 Claude 专属代理配置" }, 400); }
	});
	app.post(`${path}/probe`, bounded, async c => {
		try {
			const draft = (await c.req.text()).trim() ? await input(c) : {};
			const result = await runEgressProbe(Object.keys(draft).length ? draft : undefined, endpoints);
			bus.emit({ type: "claude-egress.changed" });
			return c.json({ ok: true, result, history: history() });
		} catch { return c.json({ error: "无法启动 Claude 代理体检，请检查代理配置" }, 400); }
	});
	app.post(`${path}/lock`, bounded, async c => {
		try {
			const body = await input(c);
			if (body.ip === undefined) throw new Error();
			return await update(c, { lockExitIp: body.ip !== null, lockedIp: body.ip, lockedCountry: body.country ?? null, lockedRegion: body.region ?? null, lockedTimezone: body.timezone ?? null });
		} catch { return c.json({ error: "出口 IP 锁定参数无效" }, 400); }
	});
	app.post(`${path}/browser/open`, bounded, async c => {
		try {
			const { target } = await input(c);
			const { probe } = await openClaudeManagedBrowser({ ...browser, target, endpoints });
			return c.json({ ok: true, loginBrowser: browserStatus(), probe });
		} catch (error) {
			if (error instanceof ClaudeBrowserError) return c.json({ error: error.message }, error.status);
			return c.json({ error: "无法打开 Claude 专属浏览器" }, 400);
		}
	});
	app.post(`${path}/browser/close`, async c => {
		try {
			await closeClaudeLoginBrowser();
			return c.json({ ok: true, loginBrowser: browserStatus() });
		} catch { return c.json({ error: "无法关闭 Claude 专属浏览器" }, 503); }
	});
	app.delete(`${path}/browser/profile`, async c => {
		try {
			await clearClaudeIsolatedBrowserProfile(browser.dataDir);
			return c.json({ ok: true, loginBrowser: browserStatus() });
		} catch { return c.json({ error: "无法清空 Claude 隔离浏览器资料" }, 503); }
	});
	app.delete(`${path}/history`, c => {
		clearHistory();
		bus.emit({ type: "claude-egress.changed" });
		return c.json({ ok: true });
	});
}
