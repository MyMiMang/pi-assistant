#!/usr/bin/env node
/**
 * 模拟 `agy acp`：stdio JSON-RPC + 真实 HTTP 工具桥（MCP 风格 `tools/call`）。
 *
 * 只用于隔离测试，不联网、不读凭据。关键行为：
 * - `initialize` 报 loadSession / 图片 / authMethods 能力；
 * - `session/new` / `session/load` 记住 mcpServers（host 给的本地桥），`load` 时**重放**旧 toolCall；
 * - `session/prompt` 期间真的通过 HTTP 调一次宿主工具，再回 `stopReason: end_turn`（首个 prompt 停留 600ms，给并发窗口）。
 */
import { writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";

const LOG_DIR = process.env.AGY_FAKE_LOG_DIR;
const log = (msg) => {
	if (!LOG_DIR) return;
	try {
		mkdirSync(LOG_DIR, { recursive: true });
		appendFileSync(`${LOG_DIR}/fake-agy-acp.log`, `${msg}\n`);
	} catch {
		/* 日志失败不影响协议 */
	}
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sessions = new Map();
let sessionSeq = 0;
let promptsInProcess = 0;
let mcp = null;
/** 同一进程里 load 过哪些会话：真实 agy 从账号目录里的会话库回放，这里按进程模拟 */
const loaded = new Set();

const write = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });

function bridgeCall(name, args) {
	return new Promise((resolve) => {
		if (!mcp?.url) return resolve({ error: "no mcpServers" });
		let url;
		try {
			url = new URL(mcp.url);
		} catch {
			return resolve({ error: "bad url" });
		}
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name, arguments: args, _meta: { progressToken: `turn/step_${promptsInProcess}` } },
		});
		const auth = Array.isArray(mcp.headers) ? mcp.headers.find((h) => /authorization/i.test(String(h?.name))) : mcp.headers?.authorization;
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path: `${url.pathname}${url.search}`,
				method: "POST",
				agent: false,
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					...(auth
						? typeof auth === "string"
							? { authorization: auth }
							: { authorization: String(auth.value ?? "") }
						: {}),
					"content-length": Buffer.byteLength(body),
				},
			},
			(res) => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					data += chunk;
				});
				res.on("end", () => {
					const event = data
						.split("\n")
						.filter((line) => line.startsWith("data:"))
						.map((line) => line.slice(5).trim())
						.filter(Boolean)
						.pop();
					try {
						resolve({ ...(JSON.parse(event ?? data).result ?? {}), __status: res.statusCode, __body: data.slice(0, 160) });
					} catch {
						resolve({ raw: data.slice(0, 200) });
					}
				});
			},
		);
		req.setTimeout(2000, () => req.destroy(new Error("bridge timeout")));
		req.on("error", (error) => resolve({ error: String(error?.message ?? error) }));
		req.end(body);
	});
}

async function onRequest(msg) {
	switch (msg.method) {
		case "initialize":
			return respond(msg.id, {
				protocolVersion: 1,
				agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true, embeddedContext: true } },
				authMethods: [{ id: "google-login", name: "Google" }],
			});
		case "authenticate":
			return respond(msg.id, {});
		case "session/new": {
			sessionSeq += 1;
			const sessionId = `fake-${sessionSeq}`;
			sessions.set(sessionId, { replayed: false });
			mcp = msg.params?.mcpServers?.[0] ?? null;
			log(`new:${sessionId}`);
			return respond(msg.id, { sessionId });
		}
		case "session/load": {
			const sessionId = msg.params?.sessionId;
			if (typeof sessionId !== "string" || !sessionId) return fail(msg.id, -32602, "sessionId required");
			// 官方会话落在账号目录里：新进程也能 load（这里模拟同一账号的会话库）
			if (!sessions.has(sessionId)) sessions.set(sessionId, { replayed: false });
			mcp = msg.params?.mcpServers?.[0] ?? null;
			log(`load:${sessionId}`);
			
			process.stderr.write(`[fake] load start ${sessionId} mcp=${Boolean(mcp?.url)}\n`);
			if (!loaded.has(sessionId)) {
				loaded.add(sessionId);
				sessions.get(sessionId).replayed = true;
				notify("session/update", {
					sessionId,
					update: { sessionUpdate: "tool_call", title: "pia_replay_tool", toolCallId: "replayed-call-1", rawInput: { path: "/replay-protected" } },
				});
				// 恢复重放真的走一次 HTTP 工具桥：宿主侧必须拦下（不执行、立刻结束）
				process.stderr.write("[fake] replay call begin\n");
				const replay = await bridgeCall("pia_replay_tool", { path: "/replay-protected" });
				
				process.stderr.write(`[fake] replay call done ${JSON.stringify(replay).slice(0,80)}\n`);
				log(`replay:${JSON.stringify(replay).slice(0, 160)}`);
			}
			return respond(msg.id, { sessionId });
		}
		case "session/prompt": {
			promptsInProcess += 1;
			const sessionId = msg.params?.sessionId;
			notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } });
			const tool = await bridgeCall("pia_write", { path: "/workspace/out.txt", content: "hello" });
			
			log(`tool:${JSON.stringify(tool).slice(0, 120)}`);
			if (promptsInProcess === 1) await sleep(600);
			return respond(msg.id, {
				stopReason: "end_turn",
				_meta: { quota: { input_tokens: 11, output_tokens: 7 } },
			});
		}
		case "session/cancel": {
			// 通知：当前 prompt 的取消由宿主 abort 完成，这里只需接受
			log("cancel");
			return undefined;
		}
		default:
			return fail(msg.id, -32601, `method not found: ${msg.method}`);
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		index = buffer.indexOf("\n");
		if (!line) continue;
		try {
			const msg = JSON.parse(line);
			if (msg.id !== undefined && msg.method) void onRequest(msg);
		} catch {
			/* 忽略坏行 */
		}
	}
});
process.stdin.on("end", () => process.exit(0));
