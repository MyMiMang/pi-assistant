#!/usr/bin/env node
// 独立 ACP 时序替身。只访问本轮给出的本机工具桥，不记录请求头、地址或用户输入。
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [traceFile, mode] = process.argv.slice(2);
if (traceFile === "--help") {
	console.log(" usage: agy acp ");
	process.exit(0);
}

let sid, bridge, listing;
let seq = 0;
const trace = (method, fields) => appendFileSync(traceFile, JSON.stringify({ pid: process.pid, method, sid, ...fields }) + "\n");
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const reply = (id, result) => send({ id, result });

async function mcp(method, params) {
	const url = new URL(bridge.url);
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.pathname.startsWith("/internal/tool-bridge/")) {
		throw new Error("expected loopback bridge");
	}
	trace("mcp:" + method);
	const headers = Object.fromEntries(bridge.headers.map(h => [h.name, h.value]));
	const response = await fetch(url, {
		method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
		headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
	});
	if (!response.ok) throw new Error("bad MCP HTTP status: " + response.status);
	const { result, error } = await response.json();
	if (error) throw new Error("MCP error: " + error.code);
	return result;
}

async function discover() {
	await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
	if (mode === "init-only") return;
	const { tools } = await mcp("tools/list", {});
	if (!tools.some(t => t.name === "agent_delegate")) throw new Error("missing test tool");
	trace("catalog");
}

async function handle({ id, method, params }) {
	if (id == null) return;
	if (method === "initialize") {
		return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } });
	}
	if (method === "session/new" || method === "session/load") {
		sid = method === "session/load" ? params.sessionId : "synthetic-" + process.pid;
		bridge = params.mcpServers[0];
		trace(method);
		if (mode === "auth") return send({ id, error: { code: -32000, message: "Authentication required" } });
		if (mode === "crash") process.exit(9);
		if (mode === "ready" || mode === "init-only" || mode === "prompt-error") await discover();
		trace("session-ok");
		reply(id, { sessionId: sid });
		// 读行回调不串行等待此 Promise，过早发出的 prompt 会被立即记下，不能伪装成晚到。
		if (mode === "late") listing = delay(40).then(discover);
		if (mode === "exit-after-ok") setTimeout(() => process.exit(10), 15);
		return;
	}
	if (method === "session/prompt") {
		const text = params.prompt.map(b => b.text ?? "").join("\n");
		trace(method, { prefixes: text.split("fixture-system").length - 1 });
		if (mode === "prompt-error") return send({ id, error: { code: -32000, message: "发送前未收到 Pi 内置工具目录" } });
		let answer = "ok";
		if (text.includes("tool-probe")) {
			await listing;
			const result = await mcp("tools/call", { name: "agent_delegate", arguments: { probe: "fixture" } });
			answer = result.content.map(b => b.text).join("");
		}
		send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } } });
		return reply(id, { stopReason: "end_turn" });
	}
	reply(id, {});
}

createInterface({ input: process.stdin }).on("line", line => {
	const msg = JSON.parse(line);
	handle(msg).catch(error => send({ id: msg.id, error: { code: -32000, message: error.message } }));
});
process.stdin.on("end", () => process.exit(0));
