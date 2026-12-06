import "./setup.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { browserPagesFor, closeAllBrowsers, existingBrowserPages, findChrome } from "../src/browser.ts";
import { bus, type BusEvent } from "../src/bus.ts";
import { db } from "../src/db.ts";
import { mountBrowserRoutes } from "../src/routes/browser.ts";
import type { Env } from "../src/routes/common.ts";

const id = "browser-open-fixture";
db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(id, "fixture", "x", "x", 0);
const app = new Hono<Env>();
mountBrowserRoutes(app);
const post = (url: unknown, newTab?: unknown, origin?: string) => app.request(`/api/agents/${id}/browser/open`, {
	method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify({ url, newTab }),
});

test("拒绝非法 URL、标签页参数与跨站请求且不启动浏览器", async () => {
	for (const url of ["", " ", null, "javascript:alert(1)", "file:///tmp/foo", "data:text/plain,test", "https://", `https://example.test/${"x".repeat(2048)}`]) {
		assert.equal((await post(url)).status, 400);
	}
	assert.equal((await post("https://example.test", "true")).status, 400);
	assert.equal((await post("https://example.test", true, "https://evil.invalid")).status, 403);
	assert.equal(existingBrowserPages(id), undefined);
});

test("空白开页、复用、新标签、用户控制及助理主动导航广播", { skip: !findChrome(), timeout: 45_000 }, async t => {
	const server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>fixture</title><p>local page</p>"));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const events: BusEvent[] = [];
	const off = bus.on(event => { if (event.type === "browser.opened") events.push(event); });
	t.after(async () => { off(); await closeAllBrowsers(); server.closeAllConnections(); server.close(); });
	const first = await post(base);
	assert.equal(first.status, 200, await first.clone().text());
	const payload = await first.json() as { ok: boolean; pageId: string; current: string; pages: { control: string }[]; paused: boolean };
	assert.equal(payload.current, payload.pageId);
	assert.equal(payload.pages[0].control, "user");
	assert.equal(payload.paused, false);
	assert.deepEqual(events.map(({ source, url }) => [source, url]), [["user", `${base}/`]]);
	const next = await post(`${base}/next`);
	assert.equal((await next.json() as { pageId: string }).pageId, payload.pageId);
	const tab = await post(base, true);
	assert.notEqual((await tab.json() as { pageId: string }).pageId, payload.pageId);
	const registry = browserPagesFor(id);
	const page = await registry.newPage();
	for (const suffix of ["/agent", "/again"]) await registry.run(page, registry.capture(page), () => page.goto(base + suffix));
	assert.deepEqual(events.filter(e => e.source === "agent").map(e => e.url), [`${base}/agent`, `${base}/again`]);
	const open = t.mock.method(registry, "openForUser", async (url: URL) => { assert.equal(url.protocol, "https:"); return payload.pageId; });
	assert.equal((await post("https://example.test/")).status, 200);
	assert.equal(open.mock.calls.length, 1);
});
