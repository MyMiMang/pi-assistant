import "./setup.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createSecureServer, type Server as SecureServer } from "node:https";
import { connect } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bus } from "../src/bus.ts";
import { activeCodexHome, setActiveCodexAccount } from "../src/codex-accounts/cli-sync.ts";
import { CODEX_CLIENT_ID, requestOpenAiOAuthToken, runCodexOAuthLogin } from "../src/codex-accounts/oauth.ts";
import { CodexVault } from "../src/codex-accounts/vault.ts";
import { config } from "../src/config.ts";
import { answerLogin, cancelLogin, codexLoginStatus, isCodexLogin, loginLog, startLogin } from "../src/login-flows.ts";
import type { LoginEvent, LoginPrompt } from "../src/pi-adapter/index.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const jwt = (claims: object) => "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture";
const tokens = {
	access_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-acct" } }),
	id_token: jwt({ email: "fixture@example.test" }), refresh_token: "fixture-refresh-secret", expires_in: 3600,
};
const tokenPath = "/oauth/token";
const code = "fixture-code+with&special=characters";

async function listen(t: TestContext, server: Server | SecureServer) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.close(); server.closeAllConnections(); });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return address.port;
}

async function oauthServer(t: TestContext) {
	const requests: { path: string; method: string; headers: IncomingHttpHeaders; body: string }[] = [];
	let polls = 0;
	const port = await listen(t, createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push({ path: req.url!, method: req.method!, headers: req.headers, body });
		res.setHeader("content-type", "application/json");
		switch (req.url) {
			case tokenPath: return res.end(JSON.stringify(tokens));
			case "/api/accounts/deviceauth/usercode":
				return res.end(JSON.stringify({ device_auth_id: "fixture-device-secret", user_code: "DEMO-1234", interval: "1" }));
			case "/api/accounts/deviceauth/token":
				if (!polls++) return res.writeHead(403).end("pending");
				return res.end(JSON.stringify({ authorization_code: code, code_verifier: "fixture-verifier" }));
			case "/redirect": return res.writeHead(302, { location: tokenPath }).end();
			default: return res.writeHead(403).end("<html>private response</html>");
		}
	}));
	const origin = "http://127.0.0.1:" + port;
	const transport: typeof fetch = (url, init) => fetch(origin + new URL(String(url)).pathname, init);
	return { requests, origin, port, tokenUrl: origin + tokenPath, transport };
}

function vaultOf(t: TestContext, transport: typeof fetch) {
	const dataDir = mkdtempSync(join(config.dataDir, "oauth-"));
	t.after(() => { setActiveCodexAccount(dataDir, null); rmSync(dataDir, { recursive: true, force: true }); });
	const store = memoryCredentialStore();
	return { vault: new CodexVault({ store, dataDir, transport }), store, dataDir };
}

function assertStored({ vault, dataDir }: ReturnType<typeof vaultOf>) {
	const snapshot = vault.snapshot();
	assert.equal(snapshot.accounts.length, 1);
	assert.equal(snapshot.accounts[0].hasIdToken, true);
	assert.equal(snapshot.accounts[0].active, true);
	assert.equal(snapshot.accounts[0].source, "oauth");
	assert.equal(snapshot.accounts[0].email, "fixture@example.test");
	const home = activeCodexHome(dataDir);
	const stored = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
	assert.deepEqual(stored.tokens, { access_token: tokens.access_token, refresh_token: tokens.refresh_token, id_token: tokens.id_token, account_id: "fixture-acct" });
	assert.match(readFileSync(join(home, "config.toml"), "utf8"), /^cli_auth_credentials_store = "file"$/m);
	for (const secret of [tokens.access_token, tokens.id_token, tokens.refresh_token]) assert.ok(!JSON.stringify(snapshot).includes(secret));
}

test("浏览器 PKCE：只接受本轮回调；换码及 Pi / CLI 两端保留完整凭据", { timeout: 10_000 }, async t => {
	const local = await oauthServer(t);
	const f = vaultOf(t, local.transport);
	const start = Date.now();
	let notify!: (url: URL) => void;
	const notified = new Promise<URL>(resolve => { notify = resolve; });
	const controller = new AbortController();
	t.after(() => controller.abort());
	const login = runCodexOAuthLogin({
		signal: controller.signal,
		prompt: async p => {
			if (p.type === "select") return "browser";
			assert.equal(p.type, "manual_code");
			assert.match(p.message, /粘贴/);
			return new Promise<string>(() => {});
		},
		notify: e => { if (e.type === "auth_url") notify(new URL(e.url)); },
	}, { tokenUrl: local.tokenUrl, env: {}, callbackPort: 0 });
	const url = await notified;
	assert.equal(url.origin + url.pathname, "https://auth.openai.com/oauth/authorize");
	const params = url.searchParams;
	for (const [k, v] of Object.entries({
		response_type: "code", client_id: "app_EMoamEEZ73f0CkXaXp7hrann", scope: "openid profile email offline_access",
		code_challenge_method: "S256", originator: "pi", id_token_add_organizations: "true", codex_cli_simplified_flow: "true",
	})) assert.equal(params.get(k), v);
	const callback = new URL(params.get("redirect_uri")!);
	assert.equal(callback.hostname, "localhost");
	assert.equal(callback.pathname, "/auth/callback");
	callback.hostname = "127.0.0.1";
	callback.search = new URLSearchParams({ state: "wrong", code }).toString();
	assert.equal((await fetch(callback)).status, 400);
	assert.equal(local.requests.length, 0);
	callback.searchParams.set("state", params.get("state")!);
	const response = await fetch(callback);
	assert.equal(response.status, 200);
	assert.ok(!(await response.text()).includes(code));
	const credential = await login;
	assert.equal(credential.idToken, tokens.id_token);
	assert.equal(credential.refresh, tokens.refresh_token);
	assert.equal(credential.access, tokens.access_token);
	assert.ok(credential.expires >= start + 3600000 && credential.expires <= Date.now() + 3600000);
	assert.equal(local.requests.length, 1);
	const r = local.requests[0];
	assert.equal(r.method, "POST");
	assert.equal(r.path, tokenPath);
	assert.equal(r.headers["content-type"], "application/x-www-form-urlencoded");
	assert.equal(r.headers.accept, "application/json");
	const form = new URLSearchParams(r.body);
	assert.equal(form.get("code"), code);
	assert.equal(form.get("grant_type"), "authorization_code");
	assert.equal(form.get("client_id"), CODEX_CLIENT_ID);
	assert.equal(form.get("redirect_uri"), params.get("redirect_uri"));
	const verifier = form.get("code_verifier")!;
	assert.match(verifier, /^[\w-]{43,128}$/);
	assert.equal(createHash("sha256").update(verifier).digest("base64url"), params.get("code_challenge"));
	await f.vault.acceptLogin(credential);
	assertStored(f);
	assert.deepEqual(await f.store.read("openai-codex"), credential);
});

test("回调端口已占用：提示手动粘贴，拒绝过期 state，不回显错误正文或授权码", async t => {
	const local = await oauthServer(t);
	let link!: URL;
	const login = (valid: boolean) => runCodexOAuthLogin({
		prompt: async p => {
			if (p.type === "select") return "browser";
			const redirect = link.searchParams.get("redirect_uri")!;
			assert.equal(p.placeholder, redirect);
			return redirect + "?" + new URLSearchParams({ code, state: valid ? link.searchParams.get("state")! : "old" });
		},
		notify: e => {
			assert.equal(e.type, "auth_url");
			assert.match(e.instructions!, /端口不可用/);
			link = new URL(e.url);
		},
	}, { callbackPort: local.port, tokenUrl: local.tokenUrl, env: {} });
	await assert.rejects(login(false), /与本次登录不匹配/);
	assert.equal(local.requests.length, 0);
	const f = vaultOf(t, local.transport);
	await f.vault.acceptLogin(await login(true));
	assert.equal(new URLSearchParams(local.requests[0].body).get("code"), code);
	assertStored(f);
});

async function waitStatus(id: string, ready: (log: ReturnType<typeof loginLog>) => boolean) {
	const end = Date.now() + 8000;
	while (!ready(loginLog(id))) {
		if (Date.now() > end) assert.fail("登录事件未按时送达");
		await delay(10);
	}
	return codexLoginStatus(id)!;
}

test("设备码：共用登录事件和账号库，等待授权再换码，状态、WS 只含公开信息", async t => {
	const local = await oauthServer(t);
	const f = vaultOf(t, local.transport);
	const events: { seq: number }[] = [];
	t.after(bus.on(e => { if (e.type === "login.event") events.push(e); }));
	const id = startLogin("openai-codex", "oauth", f.vault);
	assert.ok(isCodexLogin(id));
	const first = (await waitStatus(id, log => log.length > 0)).events[0];
	assert.equal(first.kind, "prompt");
	const prompt = first.prompt as LoginPrompt;
	assert.equal(prompt.type, "select");
	assert.deepEqual(prompt.options.map(o => o.label), ["浏览器登录（推荐）", "设备码登录（无浏览器/远程环境）"]);
	assert.equal(answerLogin(id, "stale", "device_code"), false);
	assert.equal(answerLogin(id, String(first.promptId), "device_code"), true);
	const done = await waitStatus(id, log => log.some(e => e.kind === "done"));
	assert.equal(done.ok, true);
	assert.equal(done.account?.hasIdToken, true);
	assert.deepEqual(done.events.map(e => e.kind), ["prompt", "notify", "done"]);
	assert.ok(events.every(({ seq }, index) => Number.isInteger(seq) && (!index || seq > events[index - 1].seq)));
	assert.deepEqual(events, done.events.map((event, i) => ({ type: "login.event", flowId: id, providerId: "openai-codex", event, seq: events[i].seq })));
	const device = done.events[1].event as LoginEvent;
	assert.equal(device.type, "device_code");
	assert.equal(device.userCode, "DEMO-1234");
	assert.equal(device.verificationUri, "https://auth.openai.com/codex/device");
	assert.equal(local.requests.length, 4);
	assert.deepEqual(JSON.parse(local.requests[0].body), { client_id: CODEX_CLIENT_ID });
	for (const poll of local.requests.slice(1, 3)) {
		assert.equal(poll.path, "/api/accounts/deviceauth/token");
		assert.deepEqual(JSON.parse(poll.body), { device_auth_id: "fixture-device-secret", user_code: device.userCode });
	}
	const form = new URLSearchParams(local.requests[3].body);
	assert.equal(form.get("code"), code);
	assert.equal(form.get("code_verifier"), "fixture-verifier");
	assert.equal(form.get("redirect_uri"), "https://auth.openai.com/deviceauth/callback");
	for (const secret of [tokens.access_token, tokens.id_token, tokens.refresh_token, "fixture-device-secret", code, "fixture-verifier"])
		assert.ok(!JSON.stringify([events, done]).includes(secret));
	assertStored(f);
});

test("取消时释放待答提示；缺 id_token 拒绝落库，错误不回显上游原文", async t => {
	const f = vaultOf(t, async url => {
		if (String(url).endsWith("/usercode")) return Response.json({ device_auth_id: "fake", user_code: "test", interval: 1 });
		if (String(url).endsWith("/deviceauth/token")) return Response.json({ authorization_code: "example", code_verifier: "dummy" });
		return Response.json({ ...tokens, id_token: undefined });
	});
	const first = startLogin("openai-codex", "oauth", f.vault);
	const pending = await waitStatus(first, log => !!log.length);
	assert.ok(cancelLogin(first));
	assert.equal(answerLogin(first, String(pending.events[0].promptId), "browser"), false);
	assert.equal((await waitStatus(first, log => log.some(e => e.kind === "done"))).error, "已取消");
	const id = startLogin("openai-codex", "oauth", f.vault);
	const prompt = (await waitStatus(id, log => !!log.length)).events[0];
	assert.ok(answerLogin(id, String(prompt.promptId), "device_code"));
	const failed = await waitStatus(id, log => log.some(e => e.kind === "done"));
	assert.equal(failed.ok, false);
	assert.match(String(failed.error), /未返回完整/);
	assert.ok(!JSON.stringify(failed).includes(tokens.refresh_token));
	assert.equal(f.vault.snapshot().accounts.length, 0);
});

test("表单传输：显式 transport 优先，禁止重定向，非 JSON 保留 HTTP 状态；取消向下传播", async t => {
	const local = await oauthServer(t);
	const form = new URLSearchParams({ grant_type: "refresh_token" });
	const result = await requestOpenAiOAuthToken(form, { env: { HTTPS_PROXY: "http://127.0.0.1:1" }, transport: async (url, init) => {
		assert.equal(String(url), "https://auth.openai.com/oauth/token");
		assert.equal(init?.redirect, "error");
		assert.ok(init.signal);
		return fetch(local.origin + "/denied", init);
	} });
	assert.equal(result.status, 403);
	assert.deepEqual(result.token, {});
	await assert.rejects(requestOpenAiOAuthToken(form, { tokenUrl: local.origin + "/redirect", env: {} }));
	assert.deepEqual(local.requests.map(r => r.path), ["/denied", "/redirect"]);
	const controller = new AbortController();
	const blocked = requestOpenAiOAuthToken(form, { signal: controller.signal, transport: async (_, init) => {
		await once(init!.signal!, "abort");
		throw new Error("aborted");
	} });
	controller.abort();
	await assert.rejects(blocked, { name: "AbortError" });
	await assert.rejects(requestOpenAiOAuthToken(form, { transport: async () => { throw new Error("fixture-private"); } }), { networkError: true });
});

function bridgeTo(proxy: Server | SecureServer, port: number) {
	const connects: string[] = [];
	proxy.on("connect", (req, socket, head) => {
		connects.push(req.url!);
		const remote = connect(port, "127.0.0.1", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) remote.write(head);
			remote.pipe(socket).pipe(remote);
		});
		socket.on("error", () => remote.destroy());
		remote.on("error", () => socket.destroy());
	});
	return connects;
}

test("本地 HTTP CONNECT：四种代理环境变量均生效，请求只经过回环代理，失败不回退直连", async t => {
	const local = await oauthServer(t);
	const proxy = createServer();
	const connects = bridgeTo(proxy, local.port);
	const port = await listen(t, proxy);
	const form = new URLSearchParams({ grant_type: "refresh_token" });
	for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
		const r = await requestOpenAiOAuthToken(form, { tokenUrl: local.tokenUrl, env: { [name]: "http://127.0.0.1:" + port } });
		assert.equal(r.token.id_token, tokens.id_token);
	}
	assert.deepEqual(connects, Array(4).fill("127.0.0.1:" + local.port));
	assert.ok(local.requests.every(r => r.body === form.toString() && r.headers.accept === "application/json"));
	// HTTPS 代理不能误用明文 CONNECT：这个只会 HTTP 的本地假代理必须失败。
	await assert.rejects(requestOpenAiOAuthToken(form, { tokenUrl: local.tokenUrl, env: { HTTPS_PROXY: "https://127.0.0.1:" + port } }), { networkError: true });
	assert.equal(local.requests.length, 4);
});

test("本地 HTTPS CONNECT：代理和目标均验证证书，代理认证不进入上游请求", { timeout: 10_000 }, async t => {
	const dir = mkdtempSync(join(config.dataDir, "mock-tls-"));
	const previous = getCACertificates();
	t.after(() => { setDefaultCACertificates(previous); rmSync(dir, { recursive: true, force: true }); });
	execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem",
		"-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { cwd: dir, stdio: "ignore" });
	const cert = readFileSync(join(dir, "cert.pem"), "utf8");
	const options = { key: readFileSync(join(dir, "key.pem")), cert };
	const proxy = createSecureServer(options);
	const controller = new AbortController();
	let proxyHeader: string | undefined, targetHeaders: IncomingHttpHeaders | undefined, body = "";
	proxy.on("connect", req => { proxyHeader = req.headers["proxy-authorization"]; });
	const target = await listen(t, createSecureServer(options, async (req, res) => {
		targetHeaders = req.headers;
		for await (const chunk of req) body += chunk;
		if (req.url === "/stall") {
			res.write("partial response");
			setTimeout(() => controller.abort(), 25);
			return;
		}
		res.end(JSON.stringify(tokens));
	}));
	const connects = bridgeTo(proxy, target);
	const port = await listen(t, proxy);
	const tokenUrl = "https://127.0.0.1:" + target + tokenPath;
	const env = { HTTPS_PROXY: "https://fixture:demo@127.0.0.1:" + port };
	const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "test-a+b" });
	await assert.rejects(requestOpenAiOAuthToken(form, { env, tokenUrl }), { networkError: true });
	assert.equal(connects.length, 0);
	setDefaultCACertificates([cert]);
	const result = await requestOpenAiOAuthToken(form, { env, tokenUrl });
	assert.equal(result.token.id_token, tokens.id_token);
	assert.deepEqual(connects, ["127.0.0.1:" + target]);
	assert.equal(proxyHeader, "Basic " + Buffer.from("fixture:demo").toString("base64"));
	assert.equal(targetHeaders?.["proxy-authorization"], undefined);
	assert.equal(targetHeaders?.["content-type"], "application/x-www-form-urlencoded");
	assert.equal(targetHeaders?.accept, "application/json");
	assert.equal(body, form.toString());
	await assert.rejects(requestOpenAiOAuthToken(form, {
		env, tokenUrl: new URL("/stall", tokenUrl).href, signal: controller.signal,
	}), { name: "AbortError" });
});

test("取消等待中的浏览器授权释放回调端口，不换码", { timeout: 5_000 }, async t => {
	const controller = new AbortController();
	let port!: number, requests = 0;
	const login = runCodexOAuthLogin({
		signal: controller.signal,
		prompt: async p => {
			if (p.type === "select") return "browser";
			controller.abort();
			return new Promise<string>(() => {});
		},
		notify: e => {
			assert.equal(e.type, "auth_url");
			port = Number(new URL(new URL(e.url).searchParams.get("redirect_uri")!).port);
		},
	}, { callbackPort: 0, transport: async () => { requests++; return Response.json(tokens); } });
	await assert.rejects(login, { name: "AbortError" });
	assert.ok(port > 0);
	assert.equal(requests, 0);
	const again = createServer();
	t.after(() => { again.close(); });
	again.listen(port, "127.0.0.1");
	await once(again, "listening");
});
