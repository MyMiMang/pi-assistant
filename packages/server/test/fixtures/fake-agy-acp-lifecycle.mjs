#!/usr/bin/env node
/**
 * 生命周期专用假 ACP 子进程：只为证明「进程复用 / 意外退出后换 PID 并 load 原会话 / 切档案后旧进程消失」。
 *
 * 与 `fake-agy-acp.mjs` 的区别：这个不模拟工具重放，只把**每个请求是谁（pid）+ 方法 + 会话 id**
 * 追加到 `--trace <file>` 指定的文件里，供测试断言「同一个进程有没有重开会话」「新进程是 new 还是 load」。
 *
 * 只用 stdio JSON-RPC；不联网（除非 `--tool-call`：按 session/new 给的本地桥 URL 发一次工具调用）；
 * 不读凭据、不落盘会话库。
 */
import { appendFileSync } from "node:fs";
import { request } from "node:http";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};
const TRACE = value("--trace");
const TRACE_ENV = value("--trace-env");
const TOOL_CALL = flag("--tool-call");
/** 测试可控的回包文案 / 故障模式（不改协议，只改这一轮的结果） */
const REPLY = process.env.FAKE_ACP_REPLY ?? "ok";
const MODE = process.env.FAKE_ACP_MODE ?? "";
const LATE_MS = process.env.FAKE_ACP_LATE_MS ? Number(process.env.FAKE_ACP_LATE_MS) : 0;

const trace = (method, sid) => {
	if (!TRACE) return;
	try {
		appendFileSync(TRACE, `${process.pid} ${method}${sid ? ` ${sid}` : ""}\n`);
	} catch {
		/* 追踪失败不影响协议 */
	}
};

if (TRACE_ENV) {
	const pairs = TRACE_ENV.split(",").map((n) => `${n}=${process.env[n] === undefined ? "absent" : "present"}`);
	trace(`env ${pairs.join(" ")}`);
}

const write = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });

let seq = 0;
let sessionId;
let mcpUrl;
let mcpHeaders;

function callTool() {
	return new Promise((resolve) => {
		if (!mcpUrl) return resolve();
		let url;
		try {
			url = new URL(mcpUrl);
		} catch {
			return resolve();
		}
		const auth = Array.isArray(mcpHeaders) ? mcpHeaders.find((h) => /authorization/i.test(String(h?.name)))?.value : mcpHeaders?.authorization;
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path: `${url.pathname}${url.search}`,
				method: "POST",
				agent: false,
				headers: { "content-type": "application/json", ...(auth ? { authorization: String(auth) } : {}) },
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (c) => (body += c));
				res.on("end", () => {
					trace(`tool-status ${res.statusCode} ${body.slice(0, 160)}`);
					process.stderr.write(`[fake] tool-status ${res.statusCode} ${body.slice(0, 200)}\n`);
					resolve();
				});
			},
		);
		req.on("error", (e) => {
			trace(`tool-error ${e?.message ?? "unknown"}`);
			resolve();
		});
		req.setTimeout(1500, () => req.destroy());
		req.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "pia_probe", arguments: { probe: "lifecycle" }, _meta: { progressToken: "turn/step_1" } },
			}),
		);
	});
}

async function handle(msg) {
	const { id, method, params } = msg ?? {};
	trace(method, typeof params?.sessionId === "string" ? params.sessionId : undefined);
	switch (method) {
		case "initialize":
			return respond(id, {
				protocolVersion: 1,
				agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true, embeddedContext: true } },
				authMethods: [{ id: "google", name: "Google" }],
			});
		case "authenticate":
			return respond(id, {});
		case "session/new": {
			seq += 1;
			sessionId = `life-${process.pid}-${seq}`;
			const server = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : undefined;
			mcpUrl = server?.url;
			mcpHeaders = server?.headers;
			return respond(id, { sessionId });
		}
		case "session/load": {
			sessionId = params?.sessionId ?? sessionId;
			const server = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : undefined;
			if (server?.url) {
				mcpUrl = server.url;
				mcpHeaders = server.headers;
			}
			return respond(id, {});
		}
		case "session/resume":
			// ACP 语义：resume 要认下会话号并在后续 update 里带上它（空号会被上层判为找不到会话）
			sessionId = params?.sessionId ?? sessionId;
			return respond(id, { sessionId });
		case "session/prompt": {
			const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
			const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
			const images = blocks.filter((b) => b?.type === "image").length;
			// 记录本轮真正收到的文字与附件数，供测试断言「只补了增量」
			trace(`prompt images=${images} text=${JSON.stringify(text)}`, sessionId);
			if (MODE === "auth") return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required: please sign in" } });
			if (MODE === "network") {
				process.stderr.write("connect ECONNREFUSED 127.0.0.1:9 (network unreachable)\n");
				process.exit(1);
			}
			if (TOOL_CALL) await callTool();
			if (LATE_MS > 0) await new Promise((r) => setTimeout(r, LATE_MS));
			trace("reply-sending", sessionId);
			notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: REPLY } } });
			trace("reply-sent", sessionId);
			return respond(id, { stopReason: "end_turn" });
		}
		case "session/cancel":
		case "session/set_model":
		case "session/set_config_option":
			return id === undefined ? undefined : respond(id, {});
		default:
			return id === undefined ? undefined : write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported: ${method}` } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (;;) {
		const nl = buffer.indexOf("\n");
		if (nl < 0) break;
		const line = buffer.slice(0, nl).trim();
		buffer = buffer.slice(nl + 1);
		if (!line) continue;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			continue;
		}
		handle(msg).catch(() => {});
	}
});
process.stdin.on("end", () => process.exit(0));
