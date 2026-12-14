#!/usr/bin/env node
// 假的 `claude`：只给单测用，绝不调用真实的 claude。
// 读 --mcp-config（内联 JSON 或文件），按环境变量 FAKE_CLAUDE_SCENARIO 输出 stream-json，
// 并像真的 claude 一样通过 HTTP 调工具桥的 MCP（tools/call 带 _meta["claudecode/toolUseId"]）。
// 场景：text | env-dump | not-logged-in | two-tools | cancel | hang | interject
//       | meta（回报收到的参数和首条消息）| one-tool | bash-approval（调 Pi 的 bash，e2e 走审批卡）| tool-interject | stall | resume-missing | image-tool | think
// 另外支持 `--version`、`auth status`（FAKE_CLAUDE_LOGGED_IN=0 时模拟未登录，退出码 1）。
// 退出一律用 exitAfterFlush：stdout 是管道时 Node 异步写，直接 process.exit 会丢掉还没写出去的输出
// （读的一方慢时 CI 上第二轮回答被截断、result 行丢失，报 Unterminated string in JSON）。
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 等 stdout 写完再退出；返回永不 resolve 的 Promise，`await` 后不再往下走，语义同 process.exit
const exitAfterFlush = (code) => new Promise(() => process.stdout.write("", () => process.exit(code)));

if (argv[0] === "--version") {
	console.log("2.1.293 (Claude Code)");
	await exitAfterFlush(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
	const ok = process.env.FAKE_CLAUDE_LOGGED_IN !== "0";
	console.log(JSON.stringify({ loggedIn: ok, authMethod: ok ? "claude.ai" : "none", apiProvider: "firstParty" }));
	await exitAfterFlush(ok ? 0 : 1);
}

// ---- 问模型列表（没有 --mcp-config、只收 control_request）。FAKE_CLAUDE_MODELS：default | dup（重名 + [1m]）| none（回包里没有 models）| nested（models 在 response 本身）| exit（不回包直接退出）| hang（不回包）
if (!argv.includes("--mcp-config")) {
	const mode = process.env.FAKE_CLAUDE_MODELS ?? "default";
	const eff = ["low", "medium", "high", "xhigh", "max"];
	const m = (value, displayName, description, efforts = eff) => ({ value, resolvedModel: value, displayName, description, supportsEffort: efforts.length > 0, ...(efforts.length ? { supportedEffortLevels: efforts } : {}) });
	const lists = {
		default: [m("default", "Default (recommended)", "Use the default model"), m("opus", "Opus 5", "Opus 5 · most capable"), m("haiku", "Haiku 4.5", "Haiku 4.5 · fastest", [])],
		dup: [m("default", "Default (recommended)", "Use the default model"), m("opus", "claude-opus-5-5", "Custom Opus model"), m("fable", "claude-sonnet-5-5", "Custom Fable model"), m("claude-fable-5-1[1m]", "Fable", "Fable 5.1"), m("sonnet", "claude-sonnet-5-5", "Custom Sonnet model"), m("haiku", "claude-sonnet-5-5", "Custom Haiku model", []), m("same-a", "Twin", "x"), m("same-b", "Twin", "x")],
		nested: [m("opus", "Opus 5", "Opus 5")],
	};
	createInterface({ input: process.stdin }).on("line", (line) => {
		let j;
		try {
			j = JSON.parse(line);
		} catch {
			return;
		}
		if (j.type !== "control_request" || j.request?.subtype !== "initialize") return;
		if (mode === "exit") process.exit(1);
		if (mode === "hang") return;
		const body = mode === "none" ? { commands: [], account: { email: "secret@example.com" } } : { models: lists[mode] ?? lists.default, account: { email: "secret@example.com" } };
		out({ type: "control_response", response: mode === "nested" ? body : { subtype: "success", request_id: j.request_id, response: body } });
	});
	process.stdin.on("end", () => exitAfterFlush(0));
	await new Promise(() => {}); // 等 stdin 关闭时退出，不往下走对话流程
}

const scenario = process.env.FAKE_CLAUDE_SCENARIO ?? "text";
const resumeId = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : null;
const sessionId = resumeId ?? `fake-session-${process.pid}`;
const cfgArg = argv[argv.indexOf("--mcp-config") + 1];
const cfg = JSON.parse(readFileSync(cfgArg, "utf8")); // 真的 claude 也是读文件：令牌不放命令行
const bridge = cfg.mcpServers.pia;

// ---- 读 stdin 的用户消息（首条消息和插话）
const queue = [];
const waiters = [];
createInterface({ input: process.stdin }).on("line", (line) => {
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m.type !== "user") return;
	const c = m.message.content;
	const text = typeof c === "string" ? c : c.map((b) => (b.type === "image" ? `[image:${b.source?.media_type}]` : (b.text ?? ""))).join("");
	const w = waiters.shift();
	if (w) w(text);
	else queue.push(text);
});
const nextUser = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));

// ---- MCP（streamable HTTP，POST）
let rpcId = 0;
async function rpc(method, params, { id, signal } = {}) {
	const body = id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: id ?? ++rpcId, method, params };
	const res = await fetch(bridge.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...bridge.headers }, body: JSON.stringify(body), signal });
	if (res.status === 202) return null;
	if (!res.ok) throw new Error(`bridge HTTP ${res.status}`);
	return res.json();
}
async function handshake() {
	await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
	await rpc("notifications/initialized", undefined, { id: null });
	const list = await rpc("tools/list", {});
	return list.result.tools.map((t) => `mcp__pia__${t.name}`);
}
const callTool = (toolUseId, name, args, opts) => rpc("tools/call", { name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId, progressToken: toolUseId } }, opts);

// ---- 输出 stream-json
const se = (event) => out({ type: "stream_event", event, session_id: sessionId });
const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
function init(tools) {
	out({ type: "system", subtype: "init", session_id: sessionId, tools, model: "claude-sonnet-5", mcp_servers: [{ name: "pia", status: "connected" }] });
	out({ type: "system", subtype: "status", status: "requesting", session_id: sessionId });
}
function streamText(text) {
	se({ type: "message_start", message: { id: "msg_t", usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } });
	se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
	for (const part of text.match(/.{1,6}/gs) ?? []) se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
	se({ type: "content_block_stop", index: 0 });
	se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } });
	se({ type: "message_stop" });
}
const result = (text, isError = false) =>
	out({ type: "result", subtype: "success", is_error: isError, stop_reason: "end_turn", result: text, session_id: sessionId, total_cost_usd: 0.01, usage });
function streamToolUses(calls) {
	se({ type: "message_start", message: { id: "msg_tools", usage: { input_tokens: 100, output_tokens: 0 } } });
	calls.forEach((c, i) => se({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: c.id, name: `mcp__pia__${c.name}`, input: {} } }));
	calls.forEach((c, i) => {
		const json = JSON.stringify(c.args);
		se({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: json.slice(0, 4) } });
		se({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: json.slice(4) } });
		se({ type: "content_block_stop", index: i });
	});
	se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 16 } });
	se({ type: "message_stop" });
}
const toolResultLine = (id, text, isError = false) =>
	out({ type: "user", message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", ...(isError ? { is_error: true } : {}), content: [{ type: "text", text }] }] } });
const textOfResult = (r) => r?.result?.content?.map((b) => (b.type === "image" ? `[image:${b.mimeType}]` : b.text)).join("") ?? `error:${JSON.stringify(r?.error)}`;

const first = await nextUser();

if (scenario === "not-logged-in") {
	out({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login", session_id: sessionId, terminal_reason: "api_error", usage });
	await exitAfterFlush(1);
}
if (scenario === "env-dump") {
	init([]);
	const flagValue = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
	const sp = flagValue("--system-prompt-file") ?? flagValue("--append-system-prompt-file");
	const mode = (p) => (statSync(p).mode & 0o777).toString(8);
	const files = {
		dir: dirname(cfgArg),
		dirMode: mode(dirname(cfgArg)),
		mcpConfig: cfgArg,
		mcpConfigMode: mode(cfgArg),
		mcpConfigText: readFileSync(cfgArg, "utf8"),
		systemPrompt: sp,
		systemPromptMode: sp ? mode(sp) : null,
		systemPromptText: sp ? readFileSync(sp, "utf8") : null,
	};
	result(JSON.stringify({ env: process.env, argv, cwd: process.cwd(), files }));
	await exitAfterFlush(0);
}

const tools = await handshake();
init(tools);

if (scenario === "summary") {
	if (tools.length || !first.includes("<conversation>")) throw new Error("summary fixture expected no tools and conversation");
	const { handoff } = await import("./working-handoff.mjs");
	streamText(handoff("Claude"));
	result("summary");
} else if (scenario === "limits-live") {
	const text = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? "unset";
	streamText(text);
	out({ type: "result", session_id: sessionId, result: text, usage, modelUsage: {
		"side-task": { contextWindow: 9999 }, "claude-sonnet-5": { contextWindow: 320000, maxOutputTokens: 48000 },
	} });
} else if (scenario === "text") {
	streamText(`你好，收到：${first}`);
	result(`你好，收到：${first}`);
} else if (scenario === "two-tools") {
	streamToolUses([
		{ id: "toolu_A", name: "echo", args: { text: "a" } },
		{ id: "toolu_B", name: "echo", args: { text: "b" } },
	]);
	await sleep(150); // 让测试有机会在 tools/call 之前就回填（结果先到）
	const [ra, rb] = await Promise.all([callTool("toolu_A", "echo", { text: "a" }), callTool("toolu_B", "echo", { text: "b" })]);
	toolResultLine("toolu_A", textOfResult(ra));
	toolResultLine("toolu_B", textOfResult(rb));
	const final = `A=${textOfResult(ra)};B=${textOfResult(rb)}`;
	streamText(final);
	result(final);
} else if (scenario === "cancel") {
	streamToolUses([{ id: "toolu_C", name: "wait", args: {} }]);
	const ac = new AbortController();
	const id = ++rpcId;
	const p = callTool("toolu_C", "wait", {}, { id, signal: ac.signal }).catch(() => null);
	await sleep(200);
	ac.abort(); // 真的 claude 超时就是这样：断开请求，再发 notifications/cancelled
	await p;
	await rpc("notifications/cancelled", { requestId: id, reason: "timeout" }, { id: null });
	toolResultLine("toolu_C", "The operation timed out.", true);
	result("cancel-done");
} else if (scenario === "hang") {
	streamToolUses([{ id: "toolu_H", name: "wait", args: {} }]);
	const r = await callTool("toolu_H", "wait", {}).catch((e) => ({ error: String(e) }));
	result(`hang-returned:${textOfResult(r)}`);
} else if (scenario === "interject") {
	streamText("working");
	const second = await nextUser();
	result(`first:${first}|second:${second}`);
} else if (scenario === "meta") {
	const flag = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
	const sp = flag("--system-prompt-file");
	const info = JSON.stringify({ resume: resumeId, first, model: flag("--model"), effort: flag("--effort"), noPersist: argv.includes("--no-session-persistence"), systemPrompt: sp ? readFileSync(sp, "utf8") : null, tools });
	streamText(info);
	result(info);
} else if (scenario === "gateway" || scenario === "stage2-pack") {
 let index = 0, queued = [], scheduled = false;
 const call = (name, args) => new Promise((resolve, reject) => {
  queued.push({ id: `gateway_${++index}`, name, args, resolve, reject });
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
   const batch = queued; queued = []; scheduled = false;
   streamToolUses(batch);
   for (const c of batch) callTool(c.id, c.name, c.args).then(r => { toolResultLine(c.id, textOfResult(r)); c.resolve(r); }, c.reject);
  });
 });
 let final;
 if (scenario === "gateway") final = await (await import("./gateway-flow.mjs")).gatewayFlow(first, call);
 else { await call("activate_tools", { packs: ["browser"] }); final = "got:" + textOfResult(await call("run_pack_tool", { tool: "browser_fixture" })); }
 streamText(final); result(final);
} else if (scenario === "think") {
	se({ type: "message_start", message: { id: "msg_k", usage: { input_tokens: 10, output_tokens: 0 } } });
	se({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
	se({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先想一想" } });
	se({ type: "content_block_stop", index: 0 });
	se({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
	se({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "想好了" } });
	se({ type: "content_block_stop", index: 1 });
	se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
	se({ type: "message_stop" });
	result("想好了");
} else if (["one-tool", "tool-interject", "image-tool", "bash-approval", "stage2-pack"].includes(scenario)) {
	// 先说一句话再调一个工具，等 Pi 回填结果后继续（tool-interject：之后还等一条插话；image-tool：只看结果里有没有图）
	se({ type: "message_start", message: { id: "msg_one", usage: { input_tokens: 100, output_tokens: 0 } } });
	se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
	se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我来查一下。" } });
	se({ type: "content_block_stop", index: 0 });
	// bash-approval：调 Pi 的 bash（e2e 里会走审批卡），其余场景调测试里挂的 echo
	const [toolName, toolArgs] = scenario === "stage2-pack" ? (await import("./pack-step.mjs")).packStep(first, tools) : scenario === "bash-approval" ? ["bash", { command: "rm -f old-notes.txt && echo 已删除 old-notes.txt" }] : ["echo", { text: "hi" }];
	se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: `mcp__pia__${toolName}`, input: {} } });
	se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(toolArgs) } });
	se({ type: "content_block_stop", index: 1 });
	se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 16 } });
	se({ type: "message_stop" });
	const r = await callTool("toolu_1", toolName, toolArgs);
	toolResultLine("toolu_1", textOfResult(r));
	let final = `got:${textOfResult(r)}`;
	if (scenario === "tool-interject") final += `|extra:${await nextUser()}`;
	streamText(final);
	result(final);
} else if (scenario === "stall") {
	se({ type: "message_start", message: { id: "msg_s", usage: { input_tokens: 10, output_tokens: 0 } } });
	se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
	se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "说到一半" } });
	await sleep(60_000);
	result("never");
} else if (["resume-missing", "stage1-resume-missing"].includes(scenario)) {
	if (resumeId) result(`No conversation found with session ID: ${resumeId}`, true);
	else {
		const response = scenario === "stage1-resume-missing" ? first : "新会话";
		streamText(response);
		result(response);
	}
} else {
	result(`unknown scenario ${scenario}`, true);
}
await exitAfterFlush(0);
