#!/usr/bin/env node
// 仅测试的 stdio ACP。只调用测试工具桥及其 stdio 转发入口，不调用模型。
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const send = (x) => process.stdout.write(`${JSON.stringify(x)}\n`);
const scenario = process.env.FAKE_NATIVE_SCENARIO ?? "meta";
const log = (x) => { if (process.env.FAKE_NATIVE_LOG) appendFileSync(process.env.FAKE_NATIVE_LOG, `${JSON.stringify(x)}\n`); };
const reply = (id, result) => send({ id, result });
const update = (s, u) => send({ method: "session/update", params: { sessionId: s, update: u } });
const say = (s, text) => update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const options = [{ optionId: "always", kind: "allow_always" }, ...(scenario === "no-once" ? [] : [{ optionId: "once", kind: "allow_once" }]), { optionId: "no", kind: "reject_once" }];
const pending = new Map();
let mcp = [];
let promptId;
let sessionId = "native-session";
let sequence = 0;
const configs = [{ id: "chosen-model", category: "model", currentValue: "model-a", options: [{ value: "model-a" }, { value: "model-b" }] }];
async function bridgeCall() {
	const server = mcp[0];
	if (!server.url) {
		const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) }, stdio: ["pipe", "pipe", "pipe"] });
		const waiting = new Map();
		createInterface({ input: child.stdout }).on("line", line => { const message = JSON.parse(line); waiting.get(message.id)?.(message); waiting.delete(message.id); });
		const post = (id, method, params) => new Promise(resolve => { waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
		try {
			const init = await post(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-native", version: "1" } });
			const listed = await post(2, "tools/list", {});
			log({ stdioInitialize: init.result, stdioTools: listed.result });
			return await post(3, "tools/call", { name: "echo", arguments: { text: "bridge" } });
		} finally { child.stdin.end(); await new Promise(resolve => child.once("exit", resolve)); }
	}
	const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])) };
	const post = (id, method, params) => fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }).then((r) => r.status === 202 ? null : r.json());
	await post(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-native", version: "1" } });
	return post(2, "tools/call", { name: "echo", arguments: { text: "bridge" } });
}
async function handle(m) {
	const p = m.params ?? {};
	log({ method: m.method, params: p, ...(m.method === "initialize" ? { env: process.env, argv: process.argv.slice(2), cwd: process.cwd() } : {}) });
	switch (m.method) {
		case "initialize": return reply(m.id, { protocolVersion: 1, agentCapabilities: { loadSession: scenario !== "no-load", ...(scenario === "stdio-mixed" ? {} : { mcpCapabilities: { http: scenario !== "no-http" } }), promptCapabilities: { image: true } }, authMethods: scenario === "auth-terminal" ? [{ id: "login", type: "terminal", args: ["--login"], env: { HOME: "/must-not-escape", API_KEY: "must-not-pass" } }] : scenario === "auth-api-key" ? [{ id: "api-key", name: "API key" }] : [{ id: "gemini-api-key", name: "API key" }, { id: "oauth-personal", name: "Google browser login" }] });
		case "authenticate":
			if (scenario === "auth-hang") return;
			return reply(m.id, {});
		case "session/new":
		case "session/load": {
			if (scenario === "server-error") return send({ id: m.id, error: { code: -32000, message: "MCP startup failed" } });
			if (scenario === "auth-required") return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
			sessionId = p.sessionId ?? sessionId;
			mcp = p.mcpServers;
			if (m.method === "session/load") {
				say(sessionId, "OLD BEFORE LOAD");
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "old", title: "old write", status: "in_progress" });
				setTimeout(() => update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" }), 10);
			}
			return reply(m.id, { sessionId, ...(scenario === "no-config" ? {} : scenario === "legacy-models" ? { models: { currentModelId: "model-a", availableModels: [{ modelId: "model-a", name: "A" }, { modelId: "model-b", name: "B" }] } } : { configOptions: configs }) });
		}
		case "session/set_config_option": return reply(m.id, { configOptions: configs });
        case "session/set_model": return reply(m.id, {});
		case "session/resume": return send({ id: m.id, error: { code: -32601, message: "resume forbidden" } });
		case "session/prompt": {
			promptId = m.id;
			sequence++;
			if (["native-long-tool", "native-stuck-tool", "native-cancelled", "native-canceled"].includes(scenario)) {
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "long", title: "run_command", status: "in_progress" });
				if (scenario.startsWith("native-cancel")) {
					update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "long", status: scenario.slice("native-".length) });
					return; // 只取消这一步，整轮停在等待下一条事件的状态。
				}
				if (scenario === "native-long-tool") {
					const poll = setInterval(() => {
						if (!existsSync("tool-done")) return;
						clearInterval(poll);
						update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "long", status: "completed" });
						reply(m.id, { stopReason: "end_turn" });
					}, 5);
					poll.unref();
				}
				return;
			}
			if (scenario === "hang" || scenario === "unknown-event") {
				say(sessionId, "started");
				return;
			}
			if (["permission", "no-once", "bad-session", "malformed"].includes(scenario)) {
				send({ id: `perm-${sequence}`, method: "session/request_permission", params: { sessionId: scenario === "bad-session" ? "foreign" : sessionId, ...(scenario === "malformed" ? {} : { toolCall: { toolCallId: "native-1", title: "Write" } }), options } });
				// 按 ACP：被取消的批准不自行结束这一轮，等 session/cancel 回 cancelled（否则宿主可能在 cancel 送达前关进程）
				pending.set(`perm-${sequence}`, (r) => { if (r?.outcome?.outcome === "cancelled") return; say(sessionId, JSON.stringify(r)); reply(m.id, { stopReason: "end_turn" }); });
				return;
			}
			if (["tools", "mixed", "stdio-mixed"].includes(scenario)) {
				update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "in_progress", rawInput: { path: "test.txt" } });
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-1", title: "pia_native-name", kind: "edit", status: "pending", locations: [{ path: "test.txt", line: 1 }] });
				if (["mixed", "stdio-mixed"].includes(scenario)) say(sessionId, JSON.stringify(await bridgeCall()));
				update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed", rawOutput: "done" });
			} else say(sessionId, JSON.stringify({ env: process.env, cwd: process.cwd(), argv: process.argv.slice(2), prompt: p.prompt, mcp, settings: process.env.GEMINI_CLI_HOME ? JSON.parse(readFileSync(`${process.env.GEMINI_CLI_HOME}/.gemini/settings.json`, "utf8")) : undefined }));
			return reply(m.id, { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } });
		}
		case "session/cancel": if (promptId) reply(promptId, { stopReason: "cancelled" }); return;
		default: return send({ id: m.id, error: { code: -32601, message: "unsupported" } });
	}
}
createInterface({ input: process.stdin }).on("line", (line) => {
	const m = JSON.parse(line);
	if (m.method) void handle(m);
	else if (pending.has(m.id)) { log({ permissionReply: m }); pending.get(m.id)(m.result); pending.delete(m.id); }
}).on("close", () => process.exit(0));
