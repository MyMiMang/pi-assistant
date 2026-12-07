import "./setup.ts";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { db, getSetting, setSetting } from "../src/db.ts";
import { EncryptedCredentialStore } from "../src/secrets.ts";
import { saveClaudeLegacyMirror, setEgressCredentialStore } from "../src/claude-egress/legacy-config.ts";
import { deleteProxy, findProxy, lockProxy, migrateLegacyClaude, publicProxies, readBindings, setBinding, setPoolCredentialStore,
	upsertProxy, PoolError, MIGRATED_PROXY_ID } from "../src/egress/pool-store.ts";
import { fetchThroughBridge, startBridge } from "../src/egress/socks-bridge.ts";
import { probeProxy, closeEgressRuntime } from "../src/egress/runtime.ts";

setPoolCredentialStore(new EncryptedCredentialStore());

test("代理池加密存储、脱敏输出与使用中删除拦截", () => {
	const node = upsertProxy({ rawProxy: "socks5://sample:fixture-secret@proxy.example:1080", name: "测试节点" });
	const raw = JSON.stringify(getSetting("egressProxyPoolV1", []));
	const sealed = getSetting<string>("egressProxySecretsV1", "");
	assert.doesNotMatch(raw, /fixture-secret/);
	assert.ok(sealed && !sealed.includes("fixture-secret"));
	const pub = publicProxies().find(p => p.id === node.id)!;
	assert.equal(pub.hasPassword, true);
	assert.doesNotMatch(JSON.stringify(pub), /fixture-secret/);
	assert.equal(findProxy(node.id)?.password, "fixture-secret");

	setBinding("claude", { enabled: true, proxyId: node.id });
	assert.deepEqual(publicProxies().find(p => p.id === node.id)?.usedBy.map(u => [u.channel, u.enabled]), [["claude", true]]);
	assert.throws(() => deleteProxy(node.id), (e: unknown) => e instanceof PoolError && e.status === 409);
	setBinding("claude", { enabled: false, proxyId: node.id });
	deleteProxy(node.id);
	assert.equal(findProxy(node.id), undefined);
});

test("旧 Claude 配置无感迁移，改地址时清理过期锁定", () => {
	db.prepare("DELETE FROM settings WHERE key IN ('egressProxyPoolV1','egressBindingsV1')").run();
	setEgressCredentialStore(new EncryptedCredentialStore());
	saveClaudeLegacyMirror({ enabled: true, protocol: "http", host: "old.example", port: 8080, forceIpv4: true, lockExitIp: true,
		lockedIp: "203.0.113.9", lockedCountry: "JP", lockedRegion: null, lockedTimezone: null, blockUnsupportedRegion: true,
		syncTimezoneLang: false, maxConcurrency: null, password: "old-secret" });
	migrateLegacyClaude();
	const migrated = findProxy(MIGRATED_PROXY_ID)!;
	assert.equal(migrated.host, "old.example");
	assert.equal(migrated.password, "old-secret");
	assert.equal(readBindings().claude.enabled, true);
	assert.equal(readBindings().claude.proxyId, MIGRATED_PROXY_ID);

	lockProxy(MIGRATED_PROXY_ID, { ip: "203.0.113.9", country: "JP" });
	assert.equal(findProxy(MIGRATED_PROXY_ID)?.lockedIp, "203.0.113.9");
	upsertProxy({ host: "new.example", port: 8081 }, MIGRATED_PROXY_ID);
	const updated = findProxy(MIGRATED_PROXY_ID)!;
	assert.equal(updated.lockedIp, null);
	assert.equal(updated.lockedCountry, null);
});

async function mockProxy(): Promise<{ port: number; close: () => Promise<void>; seen: string[] }> {
	const seen: string[] = [];
	const server = createServer((req, res) => {
		seen.push(`${req.method} ${req.url}`);
		if (!/^https?:\/\//.test(String(req.url))) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ip: "198.51.100.7", country_code: "JP", country: "Japan", region: "Tokyo", city: "Tokyo", timezone: { id: "Asia/Tokyo" }, connection: { isp: "Example" } }));
			return;
		}
		const target = new URL(String(req.url));
		const up = httpRequest({ host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
		up.on("error", () => { res.writeHead(502); res.end(); });
		req.pipe(up);
	});
	server.on("connect", (req, socket) => {
		seen.push(`CONNECT ${req.url}`);
		const [host, port] = String(req.url).split(":");
		const up = netConnect(Number(port), host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.pipe(socket); socket.pipe(up); });
		up.on("error", () => socket.destroy());
		socket.on("error", () => up.destroy());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { port: (server.address() as AddressInfo).port, close: async () => { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }, seen };
}

test("fetchThroughBridge 经本机桥走纯 TCP 隧道", async t => {
	const proxy = await mockProxy();
	t.after(async () => { await proxy.close(); closeEgressRuntime(); });
	const node = upsertProxy({ rawProxy: `http://127.0.0.1:${proxy.port}`, protocol: "http" });
	const bridge = await startBridge(node);
	t.after(() => bridge.close());
	const target = createServer((_q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ ip: "198.51.100.7" })); });
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	t.after(() => new Promise<void>(r => target.close(() => r())));
	const targetPort = (target.address() as AddressInfo).port;
	const res = await fetchThroughBridge(bridge.url, `http://127.0.0.1:${targetPort}/v1/ping`, { headers: { "x-probe": "1" } });
	assert.equal(res.status, 200);
	assert.equal((await res.json() as { ip: string }).ip, "198.51.100.7");
	assert.ok(proxy.seen.some(s => s.startsWith(`CONNECT 127.0.0.1:${targetPort}`)));
});

test("体检走专属代理并识别出口、锁定漂移熔断", async t => {
	const proxy = await mockProxy();
	t.after(async () => { await proxy.close(); closeEgressRuntime(); });
	const target = createServer((_q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ ip: "198.51.100.7", country_code: "JP", country: "Japan", region: "Tokyo", city: "Tokyo", timezone: "Asia/Tokyo", connection: { isp: "Example", org: "Example" } })); });
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	t.after(() => new Promise<void>(r => target.close(() => r())));
	const port = (target.address() as AddressInfo).port;
	const node = upsertProxy({ rawProxy: `http://127.0.0.1:${proxy.port}`, protocol: "http" });
	lockProxy(node.id, { ip: "198.51.100.7", country: "JP" });
	assert.equal(findProxy(node.id)?.lockedIp, "198.51.100.7");
	const endpoints = { ip: `http://127.0.0.1:${port}/ip`, claudeApi: `http://127.0.0.1:${port}/anthropic`, claudeWeb: `http://127.0.0.1:${port}/claude`, googleApi: `http://127.0.0.1:${port}/gapi`, googleAuth: `http://127.0.0.1:${port}/gauth` };
	const result = await probeProxy(findProxy(node.id)!, endpoints);
	assert.equal(result.exitIp, "198.51.100.7");
	assert.equal(result.lockedMatch, true);
	assert.equal(result.ok, true);
	lockProxy(node.id, { ip: "198.51.100.99" });
	const drifted = await probeProxy(findProxy(node.id)!, endpoints);
	assert.equal(drifted.lockedMatch, false);
	assert.equal(drifted.ok, false);
	assert.ok(drifted.blockReasons.some(r => r.includes("锁定")));
});
