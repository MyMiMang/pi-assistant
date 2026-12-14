/**
 * Pi 1.10.0 的 OpenAI 登录只返回 access/refresh；官方 CLI 还需要 id_token。
 * 上游公开登录契约完整保留它后，可切回 SDK。回调只监听回环，不记录授权码或响应正文。
 */
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type IncomingMessage } from "node:http";
import { request as secureRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "node:tls";
import { fetchThroughBridge } from "../egress/socks-bridge.ts";
import type { LoginInteraction, LoginPrompt } from "../pi-adapter/index.ts";
import { parseCodexImports } from "./import-parser.ts";

export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const auth = "https://auth.openai.com";
const timeoutMs = 15_000;
const maxResponseBytes = 512 * 1024;
type Json = Record<string, unknown>;
type TokenOptions = { signal?: AbortSignal; transport?: typeof fetch; env?: NodeJS.ProcessEnv; tokenUrl?: string };
type LoginOptions = Omit<TokenOptions, "signal"> & { callbackPort?: number };
const object = (v: unknown): Json => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const string = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;

export class CodexOAuthError extends Error {}
export class OpenAiNetworkError extends CodexOAuthError {
	readonly networkError = true;
	constructor() { super("无法连接 OpenAI 登录服务，请检查网络或代理设置"); }
}

function proxyOf(env: NodeJS.ProcessEnv) {
	for (const value of [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy]) {
		if (!value || !URL.canParse(value)) continue;
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") return url;
	}
}

// 共享的桥只接受明文 HTTP CONNECT。HTTPS 代理必须先校验代理证书，隧道内再校验目标证书。
async function postViaTlsProxy(proxy: URL, url: URL, headers: Record<string, string>, body: string, signal: AbortSignal) {
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	const address = `${url.hostname}:${port}`;
	const basic = proxy.username && Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
	const tunnel = secureRequest({
		hostname: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || 443, method: "CONNECT", path: address, signal, agent: false,
		headers: { Host: address, ...(basic && { "Proxy-Authorization": "Basic " + basic }) },
	});
	tunnel.end();
	const [reply, socket, head] = await once(tunnel, "connect") as [IncomingMessage, Socket, Buffer];
	try {
		if (reply.statusCode !== 200) throw new Error("代理连接失败");
		if (head.length) socket.unshift(head);
		signal.throwIfAborted();
		const stream = url.protocol === "https:" ? connect({ socket, host: hostname, servername: isIP(hostname) ? undefined : hostname }) : socket;
		const response = await new Promise<IncomingMessage>((resolve, reject) => {
			const call = request({ hostname, port, method: "POST", path: url.pathname + url.search, headers, signal, createConnection: () => stream }, resolve);
			// 响应头到达后中止仍可能在 ClientRequest 上发 error，不能提前摘掉监听。
			call.on("error", reject);
			call.end(body);
		});
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of response) {
			if ((size += chunk.length) > maxResponseBytes) throw new CodexOAuthError("OpenAI 响应过大");
			chunks.push(chunk);
		}
		return new Response(size ? Buffer.concat(chunks) : null, { status: response.statusCode ?? 502 });
	} finally { socket.destroy(); }
}

async function post(url: string, body: URLSearchParams | string, opts: TokenOptions) {
	const timer = AbortSignal.timeout(timeoutMs);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;
	const headers = { "Content-Type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded", Accept: "application/json" };
	const init: RequestInit = { method: "POST", headers, body, signal, redirect: "error" };
	const proxy = opts.transport ? undefined : proxyOf(opts.env ?? process.env);
	let response: Response;
	let raw: string;
	try {
		signal.throwIfAborted();
		if (!proxy) response = await (opts.transport ?? fetch)(url, init);
		else if (proxy.protocol === "http:") response = await fetchThroughBridge(proxy.href, url, { ...init, timeoutMs, maxResponseBytes });
		else response = await postViaTlsProxy(proxy, new URL(url), headers, body.toString(), signal);
		// HTTP 已明确拒绝时，即使错误页解码失败也保留状态码；不回显原始响应。
		raw = await response.text().catch(error => { if (response.ok) throw error; return ""; });
	} catch (error) {
		opts.signal?.throwIfAborted();
		if (error instanceof CodexOAuthError) throw error;
		if (error instanceof Error && error.message === "体检响应过大") throw new CodexOAuthError("OpenAI 响应过大");
		if (error instanceof Error && /redirect/i.test(String(error.cause))) throw new CodexOAuthError("OpenAI 登录服务返回了不允许的重定向");
		throw new OpenAiNetworkError();
	}
	let token: Json = {};
	try { token = object(JSON.parse(raw)); } catch { /* 代理错误页也保留 HTTP 状态，不回显原文。 */ }
	const errorCode = string(token.error) ?? string(object(token.error).code) ?? string(token.code);
	return { status: response.status, ok: response.ok, token, errorCode };
}

export function requestOpenAiOAuthToken(params: URLSearchParams, opts: TokenOptions = {}) {
	return post(opts.tokenUrl ?? auth + "/oauth/token", params, opts);
}

// 登录选择、手动输入、自动回调和取消只能有一个胜者。
async function ask(ui: LoginInteraction, prompt: LoginPrompt, signal: AbortSignal, callback?: Promise<string>) {
	signal.throwIfAborted();
	let abort!: () => void;
	const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
	signal.addEventListener("abort", abort, { once: true });
	try {
		const choices = [ui.prompt(prompt), cancelled];
		if (callback) choices.push(callback);
		return await Promise.race(choices);
	} finally { signal.removeEventListener("abort", abort); }
}

function pastedCode(value: string, redirect: string, state: string) {
	const input = value.trim();
	let params: URLSearchParams;
	if (URL.canParse(input)) {
		const url = new URL(input);
		if (url.origin + url.pathname !== redirect) throw new CodexOAuthError("请粘贴本次登录的完整回调地址");
		params = url.searchParams;
	} else if (/^\??(?:code|state)=/.test(input)) {
		params = new URLSearchParams(input);
	} else {
		// 兼容官方手动粘贴的纯授权码或 code#state；纯码仍受本次 PKCE 校验保护。
		const [code, supplied] = input.split("#", 2);
		if (code && (supplied === undefined || supplied === state)) return code;
		throw new CodexOAuthError("授权码为空或与本次登录不匹配");
	}
	if (params.get("state") !== state || !params.get("code")) throw new CodexOAuthError("回调已失效或与本次登录不匹配");
	return params.get("code")!;
}

async function browserLogin(ui: LoginInteraction, signal: AbortSignal, port = 1455) {
	const verifier = randomBytes(48).toString("base64url");
	const state = randomBytes(24).toString("base64url");
	let received!: (value: string) => void;
	const callback = new Promise<string>(resolve => { received = resolve; });
	const server = createServer((req, res) => {
		res.setHeader("Content-Type", "text/plain; charset=utf-8");
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		const base = "http://localhost";
		if (req.method !== "GET" || !req.url || !URL.canParse(req.url, base)) return res.writeHead(404).end();
		const url = new URL(req.url, base);
		if (url.pathname !== "/auth/callback") return res.writeHead(404).end();
		const query = url.searchParams;
		if (query.get("state") !== state) return res.writeHead(400).end("不是本次登录的回调");
		if (query.has("error")) { received(""); return res.writeHead(400).end("未获得授权，请返回 Pi 查看。"); }
		if (!query.get("code")) return res.writeHead(400).end("缺少授权码");
		received(url.search);
		res.end("已收到授权，请关闭此页面并返回 Pi 查看登录结果。");
	});
	try {
		try {
			server.listen({ host: "127.0.0.1", port });
			await once(server, "listening");
		} catch { /* 1455 被官方 CLI 等占用时，保留相同 redirect_uri，允许粘贴。 */ }
		const address = server.address();
		const redirect = `http://localhost:${address && typeof address !== "string" ? address.port : port}/auth/callback`;
		const query = new URLSearchParams({
			client_id: CODEX_CLIENT_ID, response_type: "code", redirect_uri: redirect, scope: "openid profile email offline_access",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state,
			id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "pi",
		});
		signal.throwIfAborted();
		ui.notify({ type: "auth_url", url: auth + "/oauth/authorize?" + query,
			instructions: server.listening ? "请在浏览器中完成 OpenAI 授权，登录结果会自动返回。" : "本机回调端口不可用，请完成授权后粘贴浏览器地址栏中的完整回调地址。" });
		const input = await ask(ui, { type: "manual_code", message: "若未自动返回，请粘贴浏览器中的完整回调地址或授权码。", placeholder: redirect }, signal, callback);
		if (!input) throw new CodexOAuthError("未获得 OpenAI 授权");
		return { code: pastedCode(input, redirect, state), verifier, redirect };
	} finally {
		server.close();
		server.closeAllConnections();
	}
}

async function deviceLogin(ui: LoginInteraction, opts: TokenOptions, signal: AbortSignal) {
	const device = auth + "/api/accounts/deviceauth/";
	const start = await post(device + "usercode", JSON.stringify({ client_id: CODEX_CLIENT_ID }), opts);
	if (!start.ok) throw new CodexOAuthError(`OpenAI 设备码请求失败（HTTP ${start.status}）`);
	const id = string(start.token.device_auth_id), userCode = string(start.token.user_code);
	let interval = Number(start.token.interval ?? 5);
	if (!id || !userCode || !Number.isFinite(interval) || interval < 0) throw new CodexOAuthError("OpenAI 返回的设备码无效");
	interval = Math.max(1, interval);
	ui.notify({ type: "device_code", userCode, verificationUri: auth + "/codex/device", intervalSeconds: interval, expiresInSeconds: 900 });
	for (;;) {
		const next = await post(device + "token", JSON.stringify({ device_auth_id: id, user_code: userCode }), opts);
		if (next.ok) {
			const code = string(next.token.authorization_code), verifier = string(next.token.code_verifier);
			if (!code || !verifier) throw new CodexOAuthError("OpenAI 设备码授权结果不完整");
			return { code, verifier, redirect: auth + "/deviceauth/callback" };
		}
		if (next.errorCode === "slow_down") interval += 5;
		else if (![403, 404].includes(next.status) && next.errorCode !== "deviceauth_authorization_pending")
			throw new CodexOAuthError(`OpenAI 设备码授权失败（HTTP ${next.status}）`);
		await sleep(Math.min(interval, 900) * 1000, undefined, { signal });
	}
}

export async function runCodexOAuthLogin(ui: LoginInteraction, options: LoginOptions = {}) {
	const expiry = AbortSignal.timeout(15 * 60_000);
	const signal = ui.signal ? AbortSignal.any([ui.signal, expiry]) : expiry;
	const opts = { ...options, signal };
	try {
		const method = await ask(ui, { type: "select", message: "选择 Codex 登录方式", options: [
			{ id: "browser", label: "浏览器登录（推荐）" },
			{ id: "device_code", label: "设备码登录（无浏览器/远程环境）" },
		] }, signal);
		if (method !== "browser" && method !== "device_code") throw new CodexOAuthError("请选择有效的登录方式");
		const grant = method === "browser" ? await browserLogin(ui, signal, options.callbackPort) : await deviceLogin(ui, opts, signal);
		const { status, ok, token } = await requestOpenAiOAuthToken(new URLSearchParams({
			grant_type: "authorization_code", client_id: CODEX_CLIENT_ID, code: grant.code, code_verifier: grant.verifier, redirect_uri: grant.redirect,
		}), opts);
		signal.throwIfAborted();
		if (!ok) throw new CodexOAuthError(`OpenAI 授权失败（HTTP ${status}），请重新登录`);
		const account = parseCodexImports({ content: JSON.stringify(token) })[0]?.account;
		const seconds = token.expires_in;
		if (!account?.accessToken || !account.refreshToken || !account.idToken || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
			throw new CodexOAuthError("OpenAI 未返回完整的登录凭据，请重新登录");
		return { type: "oauth" as const, access: account.accessToken, refresh: account.refreshToken, idToken: account.idToken,
			expires: Date.now() + seconds * 1000, accountId: account.accountId };
	} catch (error) {
		if (expiry.aborted) throw new CodexOAuthError("Codex 登录已超时，请重新登录");
		throw error;
	}
}
