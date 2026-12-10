#!/usr/bin/env node
/**
 * 模拟 `agy acp`（对话版，仅隔离测试）：stdio JSON-RPC，回复里带 `[标签|档案]` 与用户消息尾部，
 * 便于 e2e 断言「这一轮确实拿到新正文」「切回时只补增量」。
 *
 * argv: --tag <名字> [--mode ok|network|auth] [--no-tool]
 * 环境: AGY_FAKE_LOG_DIR（JSONL 事件日志）、AGY_ACP_PROFILE_ID（档案，仅记录，不读任何凭据）
 * 不联网、不读凭据、不写用户目录。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { request } from "node:http";

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const TAG = argOf("tag", "agy");
const MODE = argOf("mode", "ok");
const NO_TOOL = argv.includes("--no-tool");
const PROFILE = process.env.AGY_ACP_PROFILE_ID ?? "default";
const LOG_DIR = process.env.AGY_FAKE_LOG_DIR;

const log = (event, extra = {}) => {
	if (!LOG_DIR) return;
	try {
		mkdirSync(LOG_DIR, { recursive: true });
		appendFileSync(`${LOG_DIR}/fake-agy-acp-chat.jsonl`, `${JSON.stringify({ event, tag: TAG, profile: PROFILE, pid: process.pid, ...extra })}\n`);
	} catch {
		/* 日志失败不影响协议 */
	}
};

const sessions = new Map();
let seq = 0;
let mcp = null;

const write = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });

function callTool(name, args) {
	return new Promise((resolve) => {
		if (!mcp?.url) return resolve({ error: "no mcpServers" });
		let url;
		try {
			url = new URL(mcp.url);
		} catch {
			return resolve({ error: "bad url" });
		}
		const auth = Array.isArray(mcp.headers) ? mcp.headers.find((h) => /authorization/i.test(String(h?.name))) : undefined;
		const body = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: args } });
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path: `${url.pathname}${url.search}`,
				method: "POST",
				agent: false,
				headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...(auth ? { authorization: auth.value } : {}) },
			},
			(res) => {
				let data = "";
				res.on("data", (c) => (data += c));
				res.on("end", () => {
					try {
						resolve(JSON.parse(data));
					} catch {
						resolve({ error: "bad json" });
					}
				});
			},
		);
		req.on("error", (e) => resolve({ error: String(e?.message ?? e) }));
		req.end(body);
	});
}

/** 回复正文：标签 + 档案前 8 位 + 用户消息尾部（截 60 字），便于断言增量 */
function replyText(promptText) {
	const tail = String(promptText ?? "").replace(/\s+/g, " ").trim().slice(-60);
	return `[${TAG}|${PROFILE.slice(0, 8)}] 收到：${tail}`;
}

const promptTextOf = (params) => (params?.prompt ?? []).map((b) => (typeof b?.text === "string" ? b.text : b?.type === "image" ? "[图片]" : "")).join("\n");

async function handle(msg) {
	switch (msg.method) {
		case "initialize":
			log("initialize", { argv });
			return respond(msg.id, {
				protocolVersion: 1,
				agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { stdio: false, http: true } },
				authMethods: [{ id: "google", name: "Google" }],
			});
		case "authenticate":
			log("authenticate");
			return respond(msg.id, {});
		case "session/new": {
			seq += 1;
			const sessionId = `sess-${TAG}-${PROFILE.slice(0, 8)}-${seq}`;
			sessions.set(sessionId, {});
			mcp = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null;
			log("session/new", { sessionId, mcp: mcp?.url ?? null });
			return respond(msg.id, { sessionId });
		}
		case "session/load": {
			const sessionId = msg.params?.sessionId;
			mcp = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null;
			sessions.set(sessionId, {});
			log("session/load", { sessionId, mcp: mcp?.url ?? null });
			// 与真实 agy 一致：加载会把历史里的工具调用重放一遍
			notify("session/update", {
				sessionId,
				update: { sessionUpdate: "tool_call", toolCallId: "replay-1", title: "pia_read", rawInput: { path: "/tmp/history.txt" } },
			});
			return respond(msg.id, {});
		}
		case "session/prompt": {
			const sessionId = msg.params?.sessionId;
			const text = promptTextOf(msg.params);
			log("session/prompt", { sessionId, chars: text.length, text: text.slice(0, 200) });
			if (MODE === "network") return fail(msg.id, -32001, "connect ECONNREFUSED 127.0.0.1:1");
			if (MODE === "auth") return fail(msg.id, -32000, "Authentication required");
			if (!NO_TOOL) {
				const tool = await callTool("pia_write", { path: "/workspace/out.txt", content: "hello" });
				log("tool", { ok: !tool?.error && !tool?.result?.isError });
			}
			notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText(text) } } });
			return respond(msg.id, { stopReason: "end_turn", _meta: { quota: { input_tokens: 12, output_tokens: 6 } } });
		}
		case "session/cancel":
			log("cancel");
			return undefined;
		default:
			return fail(msg.id, -32601, `unknown method ${msg.method}`);
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let idx;
	while ((idx = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, idx).trim();
		buffer = buffer.slice(idx + 1);
		if (!line) continue;
		try {
			void handle(JSON.parse(line));
		} catch {
			/* 忽略坏行 */
		}
	}
});
process.stdin.on("end", () => process.exit(0));
log("boot", { argv });
