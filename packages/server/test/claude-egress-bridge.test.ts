import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { once } from "node:events";
import { startBridge } from "../src/claude-egress/socks-bridge.ts";
import { egressFixture, listen } from "./claude-egress-fixture.ts";
import { parseProxyInput } from "../src/claude-egress/config.ts";

function connectVia(url: string, auth = true) {
	const proxy = new URL(url);
	return new Promise<{ status?: number; socket: import("node:net").Socket }>((resolve, reject) => {
		const req = request({ hostname: proxy.hostname, port: proxy.port, method: "CONNECT", path: "only-remote.invalid:443",
			headers: auth ? { "Proxy-Authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}` } : {} });
		req.once("connect", (res, socket) => resolve({ status: res.statusCode, socket }));
		req.once("error", reject);
		req.end();
	});
}

test("SOCKS5 用户密码认证、域名类型、双向隧道、本机认证与关闭", { timeout: 10_000 }, async t => {
	const proxy = createServer(socket => {
		let step = 0;
		socket.on("data", (data: Buffer) => {
			if (++step === 1) { assert.deepEqual([...data], [5, 1, 2]); socket.write(Buffer.from([5, 2])); }
			else if (step === 2) { assert.deepEqual([...data], [1, 1, 117, 1, 112]); socket.write(Buffer.from([1, 0])); }
			else if (step === 3) {
				assert.deepEqual([...data.subarray(0, 4)], [5, 1, 0, 3]);
				assert.equal(data.subarray(5, -2).toString(), "only-remote.invalid");
				assert.equal(data.readUInt16BE(data.length - 2), 443);
				socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
			} else socket.write(data);
		});
	});
	const port = await listen(proxy);
	t.after(() => proxy.close());
	const bridge = await startBridge({ host: "127.0.0.1", port, protocol: "socks5", username: "u", password: "p", forceIpv4: true });
	t.after(() => bridge.close());
	const denied = await connectVia(bridge.url, false);
	denied.socket.destroy();
	assert.equal(denied.status, 407);
	const allowed = await connectVia(bridge.url);
	assert.equal(allowed.status, 200);
	const data = once(allowed.socket, "data");
	allowed.socket.write("echo");
	assert.equal(String((await data)[0]), "echo");
	const closed = once(allowed.socket, "close");
	bridge.close();
	await closed;
	const socket = connect({ host: "127.0.0.1", port: Number(new URL(bridge.url).port) });
	const [error] = await once(socket, "error");
	assert.equal(error.code, "ECONNREFUSED");
});

test("普通 HTTP 请求经上游 CONNECT 转发，目标不收到代理凭据", { timeout: 10_000 }, async t => {
	const fixture = await egressFixture();
	t.after(fixture.close);
	const bridge = await startBridge({ ...parseProxyInput(fixture.rawProxy), forceIpv4: true });
	t.after(() => bridge.close());
	const proxy = new URL(bridge.url);
	const body = await new Promise<string>((resolve, reject) => {
		const req = request({ hostname: proxy.hostname, port: proxy.port, path: fixture.endpoints.ip,
			headers: { "Proxy-Authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}` } }, res => {
			let body = "";
			res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve(body)).on("error", reject);
		});
		req.on("error", reject).end();
	});
	assert.deepEqual(JSON.parse(body), fixture.geo);
	assert.deepEqual(fixture.destinations, [new URL(fixture.endpoints.ip).host]);
});
