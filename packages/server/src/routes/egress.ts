/** 统一代理池与绑定接口：Claude 与反重力共用一套节点，绝不允许静默回落本机网络。 */
import type { Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config as serverConfig } from "../config.ts";
import { bus } from "../bus.ts";
import { isAdmin, type Env } from "./common.ts";
import { applyClaudeConfig, deleteProxy, findProxy, lockProxy, publicProxies, publicProxy, readBindings,
	PoolError, setBinding, upsertProxy, claudeProxyConfig, type AntigravityBinding, type EgressBinding } from "../egress/pool-store.ts";
import { closeBridge, invalidateEgress, lastProbe, probeProxy, type AntigravityEgressInput } from "../egress/runtime.ts";
import { closeClaudeLoginBrowser, loginBrowserStatus } from "../claude-egress/login-browser.ts";
import { resetEgress } from "../claude-egress/guard.ts";
import { syncClaudeLegacyMirror } from "../egress/pool-store.ts";
import { antigravityBrowserStatus, clearAntigravityBrowserProfile, closeAntigravityBrowser, openAntigravityBrowser,
	AntigravityBrowserError } from "../egress/antigravity-browser.ts";
import { EgressBlocked } from "../egress/runtime.ts";
import { runPoolProbe } from "../egress/probe.ts";
import { startBridge } from "../egress/socks-bridge.ts";
import { parseProxyInput } from "../claude-egress/config.ts";

const path = "/api/egress";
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
/** 把已知的拦截/校验错误原样交给前端，只有未知异常才回落到「请求无效」。 */
const fail = (c: { json: (body: unknown, status: 400) => Response }, error: unknown) => {
	if (error instanceof PoolError) return c.json({ error: error.message }, error.status as 400);
	if (error instanceof AntigravityBrowserError) return c.json({ error: error.message }, error.status as 400);
	if (error instanceof EgressBlocked) return c.json({ error: error.message }, 400);
	return c.json({ error: error instanceof Error && error.message ? error.message : "请求无效" }, 400);
};

/** 节点是否被任一已启用渠道（含反重力单账号）引用。 */
function nodeInUse(id: string) {
	const all = readBindings();
	return {
		claude: all.claude.enabled && all.claude.proxyId === id,
		antigravity: all.antigravity.enabled && (all.antigravity.proxyId === id ||
			Object.values(all.antigravity.accountProxyIds).includes(id)),
	};
}

/** 只在真有渠道在用这个节点时才停会话/窗口；空闲节点只关自己的桥。 */
function settleNode(id: string, reason: string) {
	const used = nodeInUse(id);
	closeBridge(id);
	if (used.claude && used.antigravity) { settleBoth(reason); return; }
	if (used.claude) { settle("claude", reason); return; }
	if (used.antigravity) { settle("antigravity", reason); return; }
	bus.emit({ type: "egress.changed", reason });
	bus.emit({ type: "settings.changed" });
}
async function body(c: { req: { json: <T>() => Promise<T> } }) {
	const raw = await c.req.json<unknown>().catch(() => undefined);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PoolError("请求内容无效", 400);
	return raw as Record<string, unknown>;
}
const bool = (raw: unknown, fallback: boolean) => raw === undefined ? fallback : raw === true;
const concurrency = (raw: unknown) => raw === null || raw === undefined ? null
	: typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 4 ? raw as 1 | 2 | 3 | 4 : undefined;

/** 变更节点/绑定后统一收尾：关旧桥、停长驻进程与隔离窗口、广播变更。 */
function settle(channel: "claude" | "antigravity", reason: string, invalidate = true) {
	if (invalidate) invalidateEgress(reason);
	bus.emit({ type: "settings.changed" });
	if (channel === "claude") {
		resetEgress();
		syncClaudeLegacyMirror();
		void closeClaudeLoginBrowser();
		bus.emit({ type: "claude-egress.changed" });
		return;
	}
	bus.emit({ type: "egress.changed", reason });
	void closeAntigravityBrowser();
}

/** 节点被任一渠道引用时，两个渠道都要收尾，避免残留长驻进程或旧隔离窗口。 */
function settleBoth(reason: string) {
	invalidateEgress(reason);
	resetEgress();
	syncClaudeLegacyMirror();
	void closeClaudeLoginBrowser();
	void closeAntigravityBrowser();
	bus.emit({ type: "claude-egress.changed" });
	bus.emit({ type: "egress.changed", reason });
	bus.emit({ type: "settings.changed" });
}

export interface MountEgressOptions {
	dataDir: string;
	/** 体检端点的注入入口，供测试把探测指向本地假服务。 */
	prepare?: (input: AntigravityEgressInput) => Promise<unknown>;
	/** 体检端点覆盖，供测试指向本地假服务。 */
	endpoints?: Partial<import("../egress/probe.ts").ProbeEndpoints>;
}

export function mountEgress(app: Hono<Env>, options: MountEgressOptions = { dataDir: serverConfig.dataDir }) {
	app.use(path, gate);
	app.use(`${path}/*`, gate);
	app.get(path, c => {
		const bindings = readBindings();
		const proxies = publicProxies();
		const probes = Object.fromEntries(proxies.map(proxy => [proxy.id, lastProbe(proxy.id)]).filter(([, result]) => result));
		const used = new Set<string>();
		if (bindings.claude.enabled && bindings.claude.proxyId) used.add(bindings.claude.proxyId);
		if (bindings.antigravity.enabled && bindings.antigravity.proxyId) used.add(bindings.antigravity.proxyId);
		for (const id of Object.values(bindings.antigravity.accountProxyIds)) if (id && bindings.antigravity.enabled) used.add(id);
		const activeProxyIds = Array.from(used);
		return c.json({ available: true, proxies, bindings, probes, activeProxyIds,
			antigravityBrowser: antigravityBrowserStatus(options.dataDir, c.req.query("subject") ?? null),
			claudeBrowser: loginBrowserStatus(options.dataDir) });
	});
	app.post(`${path}/proxies`, bounded, async c => {
		try {
			const input = await body(c);
			const proxy = upsertProxy(input);
			// 新增空闲节点不影响正在运行的会话与桥，只通知前端刷新。
			bus.emit({ type: "egress.changed", reason: "新增代理节点" });
			bus.emit({ type: "settings.changed" });
			return c.json({ ok: true, proxy: publicProxy(proxy) });
		} catch (error) { return fail(c, error); }
	});
	app.put(`${path}/proxies/:id`, bounded, async c => {
		try {
			const proxy = upsertProxy(await body(c), c.req.param("id"));
			settleNode(proxy.id, "代理节点配置已更新");
			return c.json({ ok: true, proxy: publicProxy(proxy) });
		} catch (error) { return fail(c, error); }
	});
	app.delete(`${path}/proxies/:id`, async c => {
		try {
			const id = c.req.param("id");
			const used = nodeInUse(id);
			deleteProxy(id);
			if (used.claude) settle("claude", "代理节点已删除");
			else if (used.antigravity) settle("antigravity", "代理节点已删除");
			else { closeBridge(id); bus.emit({ type: "egress.changed", reason: "代理节点已删除" }); bus.emit({ type: "settings.changed" }); }
			return c.json({ ok: true });
		} catch (error) { return fail(c, error); }
	});
	app.post(`${path}/proxies/:id/probe`, bounded, async c => {
		try {
			const node = findProxy(c.req.param("id"));
			if (!node) throw new PoolError("代理不存在", 404);
			const result = await probeProxy(node, options.endpoints);
			bus.emit({ type: "egress.changed", reason: "probe" });
			return c.json({ ok: true, result });
		} catch (error) { return fail(c, error); }
	});
	app.post(`${path}/probe-draft`, bounded, async c => {
		try {
			const draft = await body(c);
			const parsed = typeof draft.rawProxy === "string" && draft.rawProxy.trim() ? parseProxyInput(draft.rawProxy.trim()) : undefined;
			const host = (typeof draft.host === "string" && draft.host.trim() ? draft.host.trim() : parsed?.host) ?? "";
			const rawPort = typeof draft.port === "number" ? draft.port : parsed?.port;
			const port = Number(rawPort);
			if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new PoolError("请填写代理地址", 400);
			if (/[\s\u0000-\u001f]/.test(host)) throw new PoolError("代理主机无效", 400);
			const protocol = parsed?.protocol ?? (draft.protocol === "http" || draft.protocol === "https" ? draft.protocol : "socks5");
			// 编辑已保存节点时表单可能不回传账号密码：未改则复用已保存值，避免草稿体检 407。
			const saved = typeof draft.proxyId === "string" ? findProxy(draft.proxyId) : undefined;
			const cleared = draft.clearPassword === true;
			const username = parsed?.username ?? (typeof draft.username === "string" && draft.username ? draft.username : (cleared ? undefined : saved?.username));
			const password = parsed?.password ?? (typeof draft.password === "string" && draft.password ? draft.password : (cleared ? undefined : saved?.password));
			const bridge = await startBridge({ protocol, host, port,
				...(username ? { username } : {}), ...(password ? { password } : {}), forceIpv4: bool(draft.forceIpv4, true) });
			try {
				const result = await runPoolProbe(bridge.url, { endpoints: options.endpoints, forceIpv4: bool(draft.forceIpv4, true), lock: { ip: null, country: null, region: null, timezone: null } });
				return c.json({ ok: true, result });
			} finally { bridge.close(); }
		} catch (error) { return fail(c, error); }
	});
	app.post(`${path}/proxies/:id/lock`, bounded, async c => {
		try {
			const proxy = lockProxy(c.req.param("id"), await body(c));
			bus.emit({ type: "egress.changed", reason: "lock" });
			return c.json({ ok: true, proxy: publicProxy(proxy) });
		} catch (error) { return fail(c, error); }
	});
	const claudeBinding = async (c: Parameters<MiddlewareHandler<Env>>[0]) => {
		const input = await body(c);
		const enabled = bool(input.enabled, false);
		const proxyId = typeof input.proxyId === "string" ? input.proxyId : null;
		if (enabled && (!proxyId || !findProxy(proxyId))) throw new PoolError("请先选择一个有效的代理节点再开启 Claude 专属代理", 400);
		const maxConcurrency = concurrency(input.maxConcurrency);
		if (maxConcurrency === undefined) throw new PoolError("并发上限只能是 1-4 或留空", 400);
		const binding: EgressBinding = { enabled, proxyId, lockExitIp: bool(input.lockExitIp, false),
			blockUnsupportedRegion: bool(input.blockUnsupportedRegion, true), syncTimezoneLang: bool(input.syncTimezoneLang, false),
			maxConcurrency };
		setBinding("claude", binding);
		const node = findProxy(proxyId);
		if (node) {
			applyClaudeConfig({ enabled, protocol: node.protocol, host: node.host, port: node.port, ...(node.username ? { username: node.username } : {}),
				...(node.password ? { password: node.password } : {}), forceIpv4: node.forceIpv4, lockExitIp: binding.lockExitIp, lockedIp: node.lockedIp,
				lockedCountry: node.lockedCountry, lockedRegion: node.lockedRegion, lockedTimezone: node.lockedTimezone,
				blockUnsupportedRegion: binding.blockUnsupportedRegion, syncTimezoneLang: binding.syncTimezoneLang, maxConcurrency: binding.maxConcurrency });
		}
		settle("claude", "Claude 代理绑定已更新");
		// 绝不回传明文密码：前端只需要绑定关系。
		return c.json({ ok: true, binding });
	};
	app.put(`${path}/bindings/claude`, bounded, async c => {
		try { return await claudeBinding(c); } catch (error) { return fail(c, error); }
	});
	app.put(`${path}/bindings/antigravity`, bounded, async c => {
		try {
			const input = await body(c);
			const enabled = bool(input.enabled, false);
			const proxyId = typeof input.proxyId === "string" ? input.proxyId : null;
			if (enabled && (!proxyId || !findProxy(proxyId))) throw new PoolError("请先选择一个有效的代理节点再开启反重力专属代理", 400);
			const maxConcurrency = concurrency(input.maxConcurrency);
			if (maxConcurrency === undefined) throw new PoolError("并发上限只能是 1-4 或留空", 400);
			const binding = setBinding("antigravity", { enabled, proxyId, lockExitIp: bool(input.lockExitIp, false),
				blockUnsupportedRegion: bool(input.blockUnsupportedRegion, true), syncTimezoneLang: bool(input.syncTimezoneLang, false),
				maxConcurrency } as Partial<AntigravityBinding>);
			settle("antigravity", "反重力代理绑定已更新");
			return c.json({ ok: true, binding });
		} catch (error) { return fail(c, error); }
	});
	app.put(`${path}/bindings/antigravity/accounts/:subject`, bounded, async c => {
		try {
			const subject = decodeURIComponent(c.req.param("subject")).slice(0, 200);
			const input = await body(c);
			const proxyId = typeof input.proxyId === "string" && input.proxyId ? input.proxyId : null;
			if (proxyId && !findProxy(proxyId)) throw new PoolError("代理节点不存在", 400);
			const current = readBindings().antigravity.accountProxyIds;
			const accountProxyIds = { ...current };
			if (proxyId) accountProxyIds[subject] = proxyId; else delete accountProxyIds[subject];
			const binding = setBinding("antigravity", { accountProxyIds });
			settle("antigravity", "反重力账号代理绑定已更新");
			return c.json({ ok: true, binding });
		} catch (error) { return fail(c, error); }
	});
	app.post(`${path}/antigravity/browser/open`, bounded, async c => {
		try {
			const input = await body(c);
			const opened = await openAntigravityBrowser({ dataDir: options.dataDir,
				...(input.target === undefined ? {} : { target: input.target }),
				...(typeof input.subject === "string" && input.subject ? { subject: input.subject } : {}),
				...(typeof input.proxyId === "string" && input.proxyId ? { proxyId: input.proxyId } : {}),
				...(options.endpoints ? { endpoints: options.endpoints } : {}) });
			return c.json({ ok: true, browser: opened.browser, probe: opened.probe });
		} catch (error) { return fail(c, error); }
	});
	app.post(`${path}/antigravity/browser/close`, async c => {
		const raw = await c.req.json<unknown>().catch(() => undefined);
		const subject = raw && typeof raw === "object" && typeof (raw as { subject?: unknown }).subject === "string"
			? (raw as { subject: string }).subject : c.req.query("subject") ?? null;
		await closeAntigravityBrowser();
		return c.json({ ok: true, browser: antigravityBrowserStatus(options.dataDir, subject) });
	});
	app.delete(`${path}/antigravity/browser/profile`, async c => {
		try {
			const subject = c.req.query("subject");
			const browser = await clearAntigravityBrowserProfile(options.dataDir, subject ?? null);
			return c.json({ ok: true, browser });
		} catch (error) { return fail(c, error); }
	});
}
