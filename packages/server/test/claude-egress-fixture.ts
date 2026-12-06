import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";

export async function listen(server: Server | import("node:net").Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as { port: number }).port;
}

export async function egressFixture() {
	const geo = { ip: "203.0.113.42", country_code: "US", timezone: { id: "America/New_York" } };
	const target = createServer((req, res) => {
		assert.equal(req.headers["proxy-authorization"], undefined);
		if (req.method === "HEAD") res.writeHead(401).end();
		else res.end(JSON.stringify(geo));
	});
	const targetPort = await listen(target);
	const destinations: string[] = [];
	const proxy = createServer();
	proxy.on("connect", (req, client, head) => {
		destinations.push(req.url!);
		assert.equal(req.headers["proxy-authorization"], `Basic ${Buffer.from("sample:fixture-secret").toString("base64")}`);
		client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length) (client as Socket).unshift(head);
		target.emit("connection", client);
		client.resume();
	});
	const port = await listen(proxy);
	const url = `http://probe-only.invalid:${targetPort}/`;
	return { geo, endpoints: { ip: url, api: url, web: url }, destinations, rawProxy: `http://sample:fixture-secret@127.0.0.1:${port}`,
		close() { proxy.close(); target.closeAllConnections(); target.close(); } };
}
