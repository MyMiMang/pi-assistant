import "./setup.ts";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import type { Env } from "../src/routes/common.ts";
import { mountEgress } from "../src/routes/egress.ts";
import { getSetting } from "../src/db.ts";
import { closeEgressRuntime, closeBridge, invalidateEgress, lastProbe, resetEgressRuntimeForTests } from "../src/egress/runtime.ts";
import { closeAntigravityBrowser, antigravityBrowserStatus, openAntigravityBrowser } from "../src/egress/antigravity-browser.ts";
import { claudeProxyConfig, findProxy, lockProxy, readBindings, setBinding, setPoolCredentialStore, upsertProxy } from "../src/egress/pool-store.ts";
import { resetEgress } from "../src/claude-egress/guard.ts";
import { egressFixture, listen } from "./claude-egress-fixture.ts";

const probeEndpoints = (url: string) => ({ ip: url, claudeApi: url, claudeWeb: url, googleApi: url, googleAuth: url });
/** 本地假地理信息端点：走同一条代理桥访问，断言出口信息解析正确。 */
async function geoServer(text: string) {
	const server = createServer((req, res) => { if (req.method === "HEAD") return res.writeHead(401).end(); res.setHeader("content-type", "application/json"); res.end(text); });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close: () => new Promise<void>(r => server.close(() => r())) };
}
const dataDir = () => mkdtemp(join(tmpdir(), "egress-routes-"));
/** 仅测试用：与 EncryptedCredentialStore 相同的私有 JSON 加解密契约，不触碰系统钥匙串。 */
const fakeStore = {
	sealPrivateJson: (value: unknown) => `pia:${Buffer.from(JSON.stringify(value)).toString("base64")}`,
	openPrivateJson: (sealed: string) => JSON.parse(Buffer.from(sealed.slice(4), "base64").toString("utf8")) as never,
};
const useFakeStore = () => setPoolCredentialStore(fakeStore as never);

test("节点密码加密落库、公开视图与快照不泄露", { timeout: 20000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const geo = await geoServer(JSON.stringify({ ip: "203.0.113.42", country_code: "US", country: "United States", timezone: "America/New_York" }));
	const dir = await dataDir();
	t.after(async () => { closeEgressRuntime(); resetEgress(); fixture.close(); await geo.close(); await rm(dir, { recursive: true, force: true }); });
	let origins: string[] = [];
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: c.req.header("x-admin") === "1" } as Env["Variables"]["caller"]); return next(); });
	mountEgress(app, { dataDir: dir, endpoints: probeEndpoints(geo.url) });
	const origin = "http://localhost";
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await app.request(`${origin}/api/egress${path}`, { method, headers: { origin, "content-type": "application/json", "x-admin": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await res.text();
		assert.doesNotMatch(text, /fixture-secret/);
		return { status: res.status, body: JSON.parse(text) as any, text };
	};
	assert.equal((await send("GET", "")).status, 200);
	const created = await send("POST", "/proxies", { name: "东京", rawProxy: fixture.rawProxy });
	assert.equal(created.status, 200);
	assert.equal(created.body.proxy.hasPassword, true);
	const id = created.body.proxy.id as string;
	assert.match(String(getSetting("egressProxySecretsV1", "")), /^pia:/);
	assert.doesNotMatch(String(getSetting("egressProxySecretsV1", "")), /fixture-secret/);
	assert.equal((await send("PUT", "/bindings/claude", { enabled: true, proxyId: id })).status, 200);
	const probed = await send("POST", `/proxies/${id}/probe`);
	assert.equal(probed.body.result.exitIp, "203.0.113.42");
	const draft = await send("POST", "/probe-draft", { proxyId: id, host: "127.0.0.1", port: Number(new URL(fixture.rawProxy).port), protocol: "http" });
	assert.equal(draft.body.result.exitIp, "203.0.113.42");
	const snapshot = await send("GET", "");
	assert.equal(snapshot.body.activeProxyIds[0], id);
	assert.equal(snapshot.body.bindings.claude.enabled, true);
	assert.equal(snapshot.body.claudeBrowser.mode, "idle");
	assert.equal(snapshot.body.claudeBrowser.protections.remoteDns, true);
	assert.equal(snapshot.body.claudeBrowser.chromeAvailable, true);
	origins = snapshot.body.proxies.map((p: { id: string }) => p.id);
	assert.deepEqual(origins, [id]);
	assert.equal((await send("PUT", "/bindings/antigravity", { enabled: true, proxyId: id, maxConcurrency: 9 })).status, 400);
});

test("绑定已启用但节点缺失时保持 enabled=true 交上层熔断", async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const dir = await dataDir();
	t.after(async () => { closeEgressRuntime(); await rm(dir, { recursive: true, force: true }); });
	setBinding("claude", { enabled: true, proxyId: "px_missing", lockExitIp: false, blockUnsupportedRegion: true, syncTimezoneLang: false, maxConcurrency: null });
	const config = claudeProxyConfig();
	assert.equal(config.enabled, true);
	assert.equal(config.host, "");
	assert.equal(config.password, undefined);
	resetEgress();
});

test("反重力隔离窗口用独立无鉴权回环桥，失效即关闭", { timeout: 20000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const geo = await geoServer(JSON.stringify({ ip: "203.0.113.42", country_code: "US", center: { latitude: 40, longitude: -74 } }));
	const dir = await dataDir();
	t.after(async () => { await closeAntigravityBrowser(); closeEgressRuntime(); fixture.close(); await geo.close(); await rm(dir, { recursive: true, force: true }); });
	const node = upsertProxy({ rawProxy: fixture.rawProxy, protocol: "http" });
	setBinding("antigravity", { enabled: true, proxyId: node.id, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: null });
	const args: string[][] = [];
	const result = await openAntigravityBrowser({ dataDir: dir, target: "google-account", subject: "acc-a", endpoints: probeEndpoints(geo.url),
		chromePath: process.execPath, spawnChrome: (_cmd, argv) => { args.push(argv); return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]); } });
	assert.equal(result.browser.active, true);
	assert.equal(result.browser.mode, "isolated_chrome");
	assert.equal(result.browser.protections.disableQuic, true);
	const proxyArg = args[0].find(a => a.startsWith("--proxy-server="))!;
	const port = Number(new URL(proxyArg.slice("--proxy-server=".length)).port);
	assert.ok(port > 0);
	invalidateEgress("test");
	for (let i = 0; i < 60 && antigravityBrowserStatus(dir, "acc-a").active; i++) await new Promise(r => setTimeout(r, 50));
	assert.equal(antigravityBrowserStatus(dir, "acc-a").active, false);
	closeBridge(node.id);
	await closeAntigravityBrowser();
});

test("空闲新增节点不打断运行中的桥，使用中节点删除返回 409", { timeout: 15000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const dir = await dataDir();
	t.after(async () => { closeEgressRuntime(); fixture.close(); await rm(dir, { recursive: true, force: true }); });
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: true } as Env["Variables"]["caller"]); return next(); });
	mountEgress(app, { dataDir: dir });
	const send = (method: string, path: string, body?: unknown) => app.request(`http://localhost/api/egress${path}`, { method, headers: { origin: "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	const first = await send("POST", "/proxies", { rawProxy: fixture.rawProxy });
	const firstId = (await first.json() as any).proxy.id as string;
	await send("PUT", "/bindings/claude", { enabled: true, proxyId: firstId });
	const second = await send("POST", "/proxies", { rawProxy: fixture.rawProxy });
	assert.equal(second.status, 200);
	assert.ok(findProxy(firstId));
	const blocked = await send("DELETE", `/proxies/${firstId}`);
	assert.equal(blocked.status, 409);
	assert.match(await blocked.text(), /正被使用/);
	const idleId = (await second.json() as any).proxy.id as string;
	assert.equal((await send("DELETE", `/proxies/${idleId}`)).status, 200);
});

test("锁定 IP 校验与解锁清空地区，草稿清除密码不复用旧密码", { timeout: 25000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const geo = await geoServer(JSON.stringify({ ip: "203.0.113.42", country_code: "US", timezone: "America/New_York" }));
	const dir = await dataDir();
	t.after(async () => { closeEgressRuntime(); fixture.close(); await geo.close(); await rm(dir, { recursive: true, force: true }); });
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: true } as Env["Variables"]["caller"]); return next(); });
	mountEgress(app, { dataDir: dir, endpoints: probeEndpoints(geo.url) });
	const origin = "http://localhost";
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await app.request(`${origin}/api/egress${path}`, { method, headers: { origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: res.status, body: JSON.parse(await res.text()) as any };
	};
	const node = upsertProxy({ rawProxy: fixture.rawProxy, protocol: "http" });
	assert.throws(() => lockProxy(node.id, { ip: "不是IP" }), (e: Error) => /锁定 IP 无效/.test(e.message));
	const locked = await send("POST", `/proxies/${node.id}/lock`, { ip: "203.0.113.42", country: "US", region: "NY", timezone: "America/New_York" });
	assert.equal(locked.status, 200);
	assert.equal(locked.body.proxy.lockedCountry, "US");
	const unlocked = await send("POST", `/proxies/${node.id}/lock`, { ip: null });
	assert.equal(unlocked.body.proxy.lockedIp, null);
	assert.equal(unlocked.body.proxy.lockedCountry, null);
	assert.equal(unlocked.body.proxy.lockedTimezone, null);
	// 用只记录 Proxy-Authorization 的本地代理，验证 clearPassword 后不再复用旧密码。
	const seen: Array<string | undefined> = [];
	const recorder = createServer();
	recorder.on("connect", (req, socket) => { seen.push(req.headers["proxy-authorization"] as string | undefined); socket.end("HTTP/1.1 200 Connection Established\r\n\r\n"); });
	const recorderPort = await listen(recorder);
	t.after(() => recorder.close());
	const draft = { proxyId: node.id, host: "127.0.0.1", port: recorderPort, protocol: "http" as const };
	const reused = await send("POST", "/probe-draft", draft);
	assert.equal(reused.status, 200);
	assert.equal(seen[0], `Basic ${Buffer.from("sample:fixture-secret").toString("base64")}`);
	const cleared = await send("POST", "/probe-draft", { ...draft, clearPassword: true });
	assert.equal(cleared.status, 200);
	assert.equal(seen.at(-1), undefined);
});

test("改空闲节点只关自己的桥，不误杀在用窗口与会话", { timeout: 25000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const geo = await geoServer(JSON.stringify({ ip: "203.0.113.42", country_code: "US", timezone: "America/New_York" }));
	const dir = await dataDir();
	t.after(async () => { closeEgressRuntime(); fixture.close(); await geo.close(); await rm(dir, { recursive: true, force: true }); });
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: true } as Env["Variables"]["caller"]); return next(); });
	mountEgress(app, { dataDir: dir, endpoints: probeEndpoints(geo.url) });
	const origin = "http://localhost";
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await app.request(`${origin}/api/egress${path}`, { method, headers: { origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: res.status, body: JSON.parse(await res.text()) as any };
	};
	const idle = upsertProxy({ name: "空闲", rawProxy: fixture.rawProxy, protocol: "http" });
	const busy = upsertProxy({ name: "在用", rawProxy: fixture.rawProxy, protocol: "http" });
	setBinding("claude", { enabled: true, proxyId: busy.id, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: null });
	assert.equal((await send("POST", `/proxies/${idle.id}/probe`)).status, 200);
	const idleUpdate = await send("PUT", `/proxies/${idle.id}`, { name: "空闲改名" });
	assert.equal(idleUpdate.status, 200);
	assert.equal((await send("POST", `/proxies/${busy.id}/probe`)).body.result.ok, true, "在用节点的桥不该被空闲节点改名打断");
	assert.equal((await send("DELETE", `/proxies/${busy.id}`)).status, 409);
	assert.equal(readBindings().claude.proxyId, busy.id);
	resetEgress();
});

test("反重力窗口接口透出真实原因与扁平结果", { timeout: 25000 }, async t => {
	resetEgressRuntimeForTests(); useFakeStore();
	const fixture = await egressFixture();
	const geo = await geoServer(JSON.stringify({ ip: "203.0.113.42", country_code: "US", timezone: "America/New_York" }));
	const dir = await dataDir();
	t.after(async () => { await closeAntigravityBrowser(); closeEgressRuntime(); fixture.close(); await geo.close(); await rm(dir, { recursive: true, force: true }); });
	const app = new Hono<Env>();
	app.use("*", (c, next) => { c.set("caller", { local: true } as Env["Variables"]["caller"]); return next(); });
	mountEgress(app, { dataDir: dir, endpoints: probeEndpoints(geo.url) });
	const origin = "http://localhost";
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await app.request(`${origin}/api/egress${path}`, { method, headers: { origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: res.status, body: JSON.parse(await res.text()) as any };
	};
	setBinding("antigravity", { enabled: false, proxyId: null, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: null });
	const blocked = await send("POST", "/antigravity/browser/open", { target: "google-login" });
	assert.equal(blocked.status, 400);
	assert.match(blocked.body.error, /反重力专属代理未开启/);
	const badTarget = await send("POST", "/antigravity/browser/open", { target: "evil" });
	assert.equal(badTarget.status, 400);
	assert.match(badTarget.body.error, /不支持的打开目标/);
	const closed = await send("POST", "/antigravity/browser/close", {});
	assert.equal(closed.status, 200);
	assert.equal(closed.body.browser.mode, "idle");
	assert.equal(closed.body.browser.protections.disableQuic, true);
	// 关闭后 profileExists 反映磁盘真实目录（这里还没建过目录）。
	assert.equal(closed.body.browser.profileExists, false);

	const node = upsertProxy({ rawProxy: fixture.rawProxy, protocol: "http" });
	setBinding("antigravity", { enabled: true, proxyId: node.id, lockExitIp: false, blockUnsupportedRegion: false, syncTimezoneLang: false, maxConcurrency: null });
	const args: string[][] = [];
	const spawned = (_cmd: string, argv: string[]) => { args.push(argv); return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]); };
	const opened = await openAntigravityBrowser({ dataDir: dir, target: "google-account", subject: "acc-a", endpoints: probeEndpoints(geo.url),
		chromePath: process.execPath, spawnChrome: spawned });
	assert.equal(opened.probe?.exitIp, "203.0.113.42");
	await assert.rejects(openAntigravityBrowser({ dataDir: dir, target: "google-account", subject: "acc-a", endpoints: probeEndpoints(geo.url),
		chromePath: process.execPath, spawnChrome: spawned }), (e: Error) => /已打开/.test(e.message));
	closeBridge(node.id);
});
