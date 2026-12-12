#!/usr/bin/env node
// 假的 `agy`（Antigravity CLI）：只给单测 / e2e 用，绝不调用真实的 agy。
// 读运行目录（cwd）里的 `.agents/plugins/pia/mcp_config.json`，像真的 agy 一样以 MCP 客户端身份通过 HTTP 调工具桥
//（先发非标准的 server/discover，再 initialize / tools/list；tools/call 带 progressToken `<uuid>:<step_index>`），
// 长驻：stdin 每行 `{"event":"user","message":{"content":"…"}}` 一轮，按场景输出 NDJSON（init / step_update / result）。
// 场景取自 FAKE_AGY_SCENARIO_FILE（每轮重读，e2e 里中途切换）或 FAKE_AGY_SCENARIO：
//   text | one-tool | two-tools | bash-approval（调 Pi 的 bash，e2e 走审批卡）| meta（回报收到的参数和首条消息）| env-dump（回报运行目录文件）
//   | hang（调工具后一直等，SIGINT 才结束）| tool-timeout（agy 自己掐断工具）| error（result 报错）| not-logged-in | resume-missing | crash
//   | usage-{steps,missing,no-done,error,result-only}（合成对话累计用量）
// 另外支持 `--version`、`models`（FAKE_AGY_LOGGED_IN=0 或脚本旁有 agy-logged-out 文件时模拟未登录，退出码 1）。FAKE_AGY_LOG=<文件> 时每次启动追加一行 JSON。
// FAKE_AGY_TRACE=<文件>：独立 JSONL 观测（launch / turn，含实际 conversationId、pid、seq、完整输入）；不改变旧启动日志与回复。
import { appendFileSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const scenarioOf = () => {
	const f = process.env.FAKE_AGY_SCENARIO_FILE;
	if (f) {
		try {
			return readFileSync(f, "utf8").trim() || "text";
		} catch {}
	}
	return process.env.FAKE_AGY_SCENARIO ?? "text";
};

if (argv[0] === "--version") {
	console.log(process.env.FAKE_AGY_VERSION || "1.4.7");
	process.exit(0);
}
if (argv[0] === "--help" || argv[0] === "-h") {
	console.log("agy <command>");
	if (!existsSync(join(process.env.PIA_DATA_DIR ?? "", "fake-no-acp")))
		console.log("  acp        Start the Agent Client Protocol server");
	console.log("  models     List available models");
	process.exit(0);
}
if (argv[0] === "usage" && argv[1] === "--json") {
	const failure = process.env.FAKE_AGY_USAGE_FAILURE;
	if (failure) { console.error(failure); process.exit(1); }
	const buckets = (id, weekly, fiveHour, reset) => [
		{ id: id + "-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: weekly, reset_time: reset },
		{ id: id + "-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: fiveHour, reset_time: reset },
	];
	out({ status: "SUCCESS", command: { name: "usage", data: { groups: [
		{ name: "Gemini Models", description: "Models within this group: Gemini 4 Neon", buckets: buckets("gemini", .8958, .9102, "2026-12-17T17:53:51Z") },
		{ name: "Claude and GPT models", buckets: buckets("3p", 1, 1, "1970-01-01T00:00:00Z") },
	] } } });
	process.exit(0);
}
const approvalBash = () => ({ command: "rm -f old-notes.txt && echo 已删除 old-notes.txt" });
const textOfResult = (r) => r?.result?.content?.map((b) => (b.type === "image" ? `[image:${b.mimeType}]` : b.text)).join("") ?? `error:${JSON.stringify(r?.error)}`;
if (argv[0] === "acp") {
	if (argv.includes("--login")) {
		// 终端登录替身：真实 agy 会停在「等你在浏览器授权」，这里同样保持存活直到被取消。
		// 登录模式也要记启动日志（下面的统一日志块会因阻塞而到不了）。
		{
			const lp = process.env.FAKE_AGY_LOG || (process.env.HOME ? join(process.env.HOME, "agy-starts.log") : "");
			if (process.env.HOME) writeFileSync(join(process.env.HOME, ".test-official-auth"), "ok");
			if (lp) appendFileSync(lp, `${JSON.stringify({ pid: process.pid, argv, home: process.env.HOME, login: true })}\n`);
		}
		process.stderr.write("[fake] 等待授权（测试替身，不联网）\n");
		// 无头 runner 的 stdin 是 /dev/null，一到 EOF 就结束会让「登录进行中」瞬间消失；
		// 这里只有收到取消信号（SIGTERM/SIGINT，默认行为即退出）才结束，普通 acp 路径的 stdin 语义不变。
		// 受控事件模拟「用户在浏览器完成授权」：测试创建该文件后替身以 0 退出；
		// 不依赖 stdin（无头 runner 的 stdin 是 /dev/null）。
		const doneFlag = process.env.HOME ? join(process.env.HOME, ".test-official-auth-done") : "";
		setInterval(() => { if (doneFlag && existsSync(doneFlag)) process.exit(0); }, 100);
		// 真正停在这里：不继续执行下面的 ACP/MCP 分支（登录模式不需要工具桥）。
		await new Promise(() => {});
	} else {
	// 最小 ACP：只做协议往返，不联网、不读凭据（测试专用）
	const rl = createInterface({ input: process.stdin });
	let seq = 0;
	const sessions = new Map();
	async function discover(servers) {
		const server = servers.find(s => s.name === "pia" && s.type === "http");
		if (!server) return;
		const url = server && new URL(server.url);
		if (!url || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.pathname.startsWith("/internal/tool-bridge/")) {
			throw new Error("fake-agy: 缺少本机 Pi MCP 工具桥");
		}
		const headers = { ...Object.fromEntries(server.headers.map(h => [h.name, h.value])), "content-type": "application/json", accept: "application/json, text/event-stream" };
		const post = async (id, method, params) => {
			const response = await fetch(url, { method: "POST", headers, redirect: "error", body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
			if (response.status === 202) return;
			if (!response.ok) throw new Error(`fake-agy: MCP HTTP ${response.status}`);
			return response.json();
		};
		const init = await post(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy-acp", version: "1" } });
		if (!init?.result) throw new Error("fake-agy: MCP 握手失败");
		await post(undefined, "notifications/initialized");
		const list = await post(2, "tools/list", {});
		if (!list?.result?.tools) throw new Error("fake-agy: MCP 目录读取失败");
		return post;
	}
	async function loadBridge(sessionId, servers) {
		// 模拟官方预载：本机桥不可达也能建会话，但绝不伪造 tools/list；是否放行由宿主判断。
		if (servers) sessions.set(sessionId, await discover(servers).catch(() => undefined));
	}
	async function bashThroughBridge(sessionId) {
		const post = sessions.get(sessionId);
		if (!post) throw new Error("fake-agy: 缺少本机 Pi MCP 工具桥");
		// 只由 Pi 工具桥执行；审批、拒绝和暂停都走原有宿主权限路径。
		const result = await post(3, "tools/call", { name: "bash", arguments: approvalBash() });
		return `got:${textOfResult(result)}`;
	}
	const modelIds = process.env.FAKE_AGY_MODELS_FILE ? JSON.parse(readFileSync(process.env.FAKE_AGY_MODELS_FILE, "utf8")) : [];
	const configOptions = modelIds.length ? [{ id: "model", name: "Model", category: "model", type: "select", currentValue: modelIds[0], options: modelIds.map(value => ({ value, name: value })) }] : [];
	const acpTrace = (event, fields) => { if (process.env.FAKE_AGY_TRACE) appendFileSync(process.env.FAKE_AGY_TRACE, JSON.stringify({ event, pid: process.pid, ...fields }) + "\n"); };
	rl.on("line", async (line) => {
		let msg;
		try { msg = JSON.parse(line); } catch { return; }
		if (msg.id === undefined) return;
		const method = msg.method;
		if (method === "initialize") {
			out({ jsonrpc: "2.0", id: msg.id, result: {
				protocolVersion: 1,
				agentCapabilities: { mcpCapabilities: { http: true }, loadSession: process.env.FAKE_AGY_ACP_NO_LOAD !== "1", sessionCapabilities: { resume: true, close: true, load: true }, promptCapabilities: { image: true, embeddedContext: true } },
				authMethods: [{ id: "google", name: "Google" }, { id: "api-key", name: "API key" }],
			} });
			return;
		}
		if (method === "session/new") {
			// 官方档案一致性：只有在该档案自己的 HOME 里由登录写下标记之后才允许建会话。
			// 目录算错（拿到空目录）时这里会明确拒绝，而不是静默"登录成功"。
			if (process.env.FAKE_AGY_LOGGED_IN === "0" || existsSync(join(dirname(process.argv[1]), "agy-logged-out")) ||
				(/^p_/.test(process.env.PIA_AGY_PROFILE_ID ?? "") && !process.env.PIA_FAKE_SKIP_AUTH_MARK && !existsSync(join(process.env.HOME ?? "/nonexistent", ".test-official-auth")))) {
				out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
				return;
			}
			const sid = `fake-acp-${++seq}`;
			await loadBridge(sid, msg.params?.mcpServers);
			out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
			return;
		}
		if (method === "session/load" || method === "session/resume") {
			const sid = msg.params?.sessionId ?? `fake-acp-${++seq}`;
			await loadBridge(sid, msg.params?.mcpServers);
			out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
			return;
		}
		if (method === "session/set_config_option" || method === "session/set_model") {
			acpTrace("model", { model: msg.params.value ?? msg.params.modelId, conversationId: msg.params.sessionId });
			out({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
			return;
		}
		if (method === "session/prompt") {
			const text = (msg.params.prompt ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");
			acpTrace("turn", { text, conversationId: msg.params.sessionId });
			const scenario = scenarioOf();
			let bashReply;
			if (scenario === "bash-approval") {
				try { bashReply = await bashThroughBridge(msg.params.sessionId); }
				catch (error) {
					out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error.message } });
					return;
				}
			}
			const reply = bashReply ?? (scenario === "summary" || (scenario === "summary-or-text" && text.includes("<conversation>"))
				? (await import("./working-handoff.mjs")).handoff("反重力")
				: `你好，收到：${scenario === "summary-or-text" ? text.slice(-256) : text}`);
			out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
			if (scenario === "acp-cumulative-with-context") {
				for (const used of [101, 123]) out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", used, size: 100_000 } } });
			}
			out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: scenario.startsWith("acp-cumulative-") ? 2_000_000 : 120, outputTokens: 45, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } } });
			return;
		}
		if (method === "session/cancel") {
			out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
			return;
		}
		out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${method}` } });
	});
	rl.on("close", () => process.exit(0));
	}
} else
if (argv[0] === "models") {
	// 服务进程的环境白名单会挡掉自定义变量：也认「脚本旁边有 agy-logged-out 文件」
	if (process.env.FAKE_AGY_LOGGED_IN === "0" || existsSync(join(dirname(process.argv[1]), "agy-logged-out"))) {
		console.error("Error: Please sign in to view available models.");
		process.exit(1);
	}
	console.log("Fetching available models...");
	for (const [id, name] of [
		["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
		["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
		["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
		["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
		["gemini-4-argon-high", "Gemini 4 Argon (High)"],
		["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
	])
		console.log(`${id}\t${name}`);
	process.exit(0);
}
const flag = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
// 按真实 CLI 的 headless 规则：未预先允许的 MCP 在到桥之前被软拒绝，result 仍为 SUCCESS。
const permissions = JSON.parse(flag("--settings") ?? "{}").permissions ?? {};
const conversationArg = flag("--conversation");
const conversationId = conversationArg ?? `fake-conv-${process.pid}-${Date.now().toString(36)}`;

// 启动日志：优先 FAKE_AGY_LOG；否则写到当前 HOME（隔离档案目录内，天然按本次运行/账号分开，便于并发测试各自计数）。
const logPath = process.env.FAKE_AGY_LOG || (process.env.HOME ? join(process.env.HOME, "agy-starts.log") : "");
if (logPath) appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, argv, home: process.env.HOME, conversation: conversationArg, model: flag("--model") })}\n`);
const trace = (event, fields = {}) => {
	if (process.env.FAKE_AGY_TRACE) appendFileSync(process.env.FAKE_AGY_TRACE, `${JSON.stringify({ event, pid: process.pid, conversationId, ...fields })}\n`);
};
trace("launch", { argv, conversation: conversationArg, model: flag("--model") });

const cfgPath = join(process.cwd(), ".agents", "plugins", "pia", "mcp_config.json");
// 只有带工具的会话才需要工具桥配置；登录/模型列表等路径不应因为没有该文件而崩掉。
let bridge = null;
try {
	const cfg = JSON.parse(readFileSync(cfgPath, "utf8")); // 真的 agy 也是读文件：令牌不放命令行
	bridge = cfg.mcpServers?.pia ?? null;
} catch {
	bridge = null;
}

// ---- MCP（streamable HTTP，POST）
let rpcId = 0;
async function rpc(method, params, { id, expectError } = {}) {
	if (!bridge) throw new Error("fake-agy: 缺少 mcp_config.json（该路径不涉及工具调用）");
	const body = id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: id ?? ++rpcId, method, params };
	const res = await fetch(bridge.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...bridge.headers }, body: JSON.stringify(body) });
	if (res.status === 202) return null;
	if (!res.ok && !expectError) throw new Error(`bridge HTTP ${res.status}`);
	return res.json();
}
async function handshake() {
	// 没有工具桥配置（登录探测、纯对话）时不需要握手：真实 agy 也不会因此崩掉。
	if (!bridge) return [];
	await rpc("server/discover", {}, { expectError: true }); // 非标准请求：桥回「方法不存在」，不影响后面
	await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "antigravity-client", version: "v1.0.0" } });
	await rpc("notifications/initialized", undefined, { id: null });
	const list = await rpc("tools/list", {});
	return list.result.tools;
}

let step = 0;
const stepUpdate = (s) => out({ event: "step_update", step_update: { conversation_id: conversationId, ...s } });
const usage = { input_tokens: 100, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 30, total_tokens: 120 };
function respond(text, stepUsage = usage, done = true) {
	const idx = step++;
	for (const part of text.match(/.{1,8}/gs) ?? [""]) stepUpdate({ step_index: idx, state: "ACTIVE", step_type: "agent_response", text_delta: part });
	if (done) stepUpdate({ step_index: idx, state: "DONE", step_type: "agent_response", text_delta: "\n", duration_seconds: 0.1, usage: stepUsage ?? undefined });
}
const resultOk = (text, turns = 1) => out({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: `${text}\n`, duration_seconds: 0.5, num_turns: turns, usage: { input_tokens: 200, output_tokens: 40, thinking_tokens: 0, cache_read_tokens: 60, total_tokens: 240 } } });
const resultErr = (error) => out({ event: "result", result: { conversation_id: conversationId, status: "ERROR", error, duration_seconds: 0.1, num_turns: 1, usage: {} } });
const toolName = (n) => `mcp_pia_pia_${n}`;
/** 一次工具调用：stdout 的 tool 步骤 + 对工具桥的 tools/call（progressToken 末段 = step_index） */
function startTool(name, args) {
	const idx = step++;
	stepUpdate({ step_index: idx, state: "ACTIVE", step_type: "tool", tool_name: toolName(name), tool_info: { name: toolName(name), parameters: args } });
	const rid = ++rpcId;
	if (!permissions.allow?.some(rule => ["mcp(pia_pia/*)", `mcp(pia_pia/${name})`].includes(rule))) {
		const error = `permission check failed for mcp "pia_pia/${name}": user denied permission for mcp(pia_pia/${name})`;
		stepUpdate({ step_index: idx, state: "ERROR", step_type: "tool", tool_name: toolName(name), tool_info: { name: toolName(name), parameters: args, error: { type: "permission", message: error } } });
		return { idx, rid, name, args, denied: true, promise: Promise.resolve({ result: { isError: true, content: [{ type: "text", text: error }] } }) };
	}
	const promise = rpc("tools/call", { name, arguments: args, _meta: { progressToken: `00000000-aaaa-bbbb-cccc-dddddddddddd:${idx}`, "antigravity.google/conversation_id": conversationId } }, { id: rid });
	return { idx, rid, name, args, promise };
}
const finishTool = (t, r) => !t.denied && stepUpdate({ step_index: t.idx, state: "DONE", step_type: "tool", tool_name: toolName(t.name), duration_seconds: 0.1, tool_info: { name: toolName(t.name), parameters: t.args, output: textOfResult(r) } });

process.on("SIGINT", () => {
	resultErr("interrupted");
	process.exit(1);
});

let tools = [];
// 恢复进程的服务端历史用量可超过 Pi 已见用量；本进程不能从首包知道其起点。
let usageSteps = conversationArg ? 10 : 0;
async function turn(text, seq) {
	const scenario = scenarioOf();
	trace("turn", { seq, text });
	stepUpdate({ step_index: step++, state: "DONE", step_type: "user_input" });
	if (scenario === "not-logged-in") {
		resultErr("Error: Please sign in to continue.");
		process.exit(3);
	}
	if (scenario === "crash") {
		console.error("AGY_ERROR: boom");
		process.exit(2);
	}
	if (scenario === "error") return resultErr("模型出错了");
	if (scenario === "summary" || (scenario === "summary-or-text" && text.includes("<conversation>"))) {
		if (tools.length || !text.includes("<conversation>")) return resultErr("summary fixture expected no tools and conversation");
		const { handoff } = await import("./working-handoff.mjs");
		respond(handoff("反重力"));
		return resultOk("summary");
	}
	if (scenario === "stage2-history") {
		const ref = text.match(/-> ok \(\d+字\) #([a-z0-9]+)/)?.[1];
		if (!ref) return resultErr("missing archive index");
		let offset = 0, record = "";
		while (offset !== null) {
			const tool = startTool("history_read", {entry_id:ref,offset,limit:8000});
			const r = await tool.promise;
			finishTool(tool,r);
			const page = JSON.parse(textOfResult(r));
			record += page.record;
			offset = page.nextOffset;
		}
		respond(JSON.stringify({ref,record})); return resultOk("history");
	}
	if (scenario === "stage1-stall") { respond("等待切换"); return; }
	if (scenario === "meta") {
		respond(JSON.stringify({ conversation: conversationArg, first: text, model: flag("--model"), agent: flag("--agent"), seq, argv, tools: tools.map((t) => t.name), alwaysLoad: tools.every((t) => t._meta?.["antigravity/alwaysLoad"] === true) }));
		return resultOk("meta");
	}
	if (scenario === "env-dump") {
		const mode = (p) => (statSync(p).mode & 0o777).toString(8);
		const dir = process.cwd();
		const agentPath = join(dir, ".agents", "agents", "pia.md");
		respond(
			JSON.stringify({
				dir,
				dirMode: mode(dir),
				mcpConfigMode: mode(cfgPath),
				mcpConfigText: readFileSync(cfgPath, "utf8"),
				agentMode: mode(agentPath),
				agentText: readFileSync(agentPath, "utf8"),
				pluginJson: readFileSync(join(dir, ".agents", "plugins", "pia", "plugin.json"), "utf8"),
				entries: readdirSync(dir),
				envKeys: Object.keys(process.env).sort(),
			}),
		);
		return resultOk("env");
	}
	if (["usage-partial-step", "usage-replay-step", "usage-no-step-id"].includes(scenario)) {
		const partial = scenario === "usage-partial-step";
		const unidentified = scenario === "usage-no-step-id";
		const stepUsage = partial ? { input_tokens: 100 } : usage;
		const done = (idx, text) => ({ step_index: idx, state: "DONE", step_type: "agent_response", text_delta: text, usage: stepUsage });
		const first = done(unidentified ? undefined : 1, `first:${seq}`);
		stepUpdate(first);
		if (!partial) {
			if (!unidentified) stepUpdate(first); // 原样重放，并且下一轮也使用索引 1
			const tool = startTool("echo", { text: `turn-${seq}` });
			finishTool(tool, await tool.promise);
			stepUpdate(done(unidentified ? undefined : 2, `last:${seq}`));
		}
		usageSteps += partial ? 1 : 2;
		out({ event: "result", result: { conversation_id: conversationId, num_turns: seq, status: "SUCCESS", usage: { input_tokens: 100 * usageSteps, output_tokens: 20 * usageSteps, cache_read_tokens: 30 * usageSteps } } });
		return;
	}
	if (["usage-steps", "usage-missing", "usage-no-done", "usage-error", "usage-result-only", "usage-result-repeat"].includes(scenario)) {
		// 对话级累计；每个数值相同的已知步骤仍是独立调用。
		const resultOnly = scenario === "usage-result-only" || scenario === "usage-result-repeat";
		const failed = scenario === "usage-error";
		const missing = scenario === "usage-missing";
		const cumulative = (turns) => Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, value * turns]));
		let final = `result-only:${conversationArg ? "resumed" : "fresh"}:${seq}`;
		if (!resultOnly) {
			respond(`before-tool:${seq}`);
			const tool = startTool("echo", { text: `turn-${seq}` });
			const result = await tool.promise;
			finishTool(tool, result);
			final = `after-tool:${textOfResult(result)}`;
		}
		respond(final, missing ? null : usage, !resultOnly && !failed && scenario !== "usage-no-done");
		// 失败轮只消耗工具前的已知一步，后继错误不凭空产生新用量。
		usageSteps += resultOnly || failed ? 1 : 2;
		const receipt = { event: "result", result: { conversation_id: conversationId, num_turns: seq, status: failed ? "ERROR" : "SUCCESS", error: failed ? "synthetic model error" : undefined, response: `${final}\n`, usage: cumulative(usageSteps) } };
		out(receipt);
		if (scenario === "usage-result-repeat") out(receipt); // 仅在该用例的最后一轮重放最终回执
		return;
	}
	if (scenario === "gateway" || scenario === "stage2-pack") {
		const call = async (name, args) => { const t = startTool(name, args); const r = await t.promise; finishTool(t, r); return r; };
		let final;
		if (scenario === "gateway") final = await (await import("./gateway-flow.mjs")).gatewayFlow(text, call);
		else { await call("activate_tools", { packs: ["browser"] }); final = "got:" + textOfResult(await call("run_pack_tool", { tool: "browser_fixture" })); }
		respond(final); return resultOk(final);
	}
	if (["one-tool", "bash-approval", "recovery-tool", "stage2-pack"].includes(scenario)) {
		respond("我来查一下。");
		const [name, args] = scenario === "recovery-tool" ? ["bash", { command: "printf 'agy-old-%s-result\\n' synthetic" }] : scenario === "bash-approval" ? ["bash", approvalBash()] : ["echo", { text: "hi" }];
		const call = scenario === "stage2-pack" ? (await import("./pack-step.mjs")).packStep(text, tools) : [name, args];
		const t = startTool(...call);
		const r = await t.promise;
		finishTool(t, r);
		const final = `got:${textOfResult(r)}`;
		respond(final);
		return resultOk(final);
	}
	if (scenario === "two-tools") {
		respond("同时查两个。");
		const a = startTool("echo", { text: "A" });
		const b = startTool("echo", { text: "B" });
		const [ra, rb] = await Promise.all([a.promise, b.promise]);
		finishTool(a, ra);
		finishTool(b, rb);
		const final = `got:${textOfResult(ra)}|${textOfResult(rb)}`;
		respond(final);
		return resultOk(final);
	}
	if (scenario === "tool-timeout") {
		const t = startTool("echo", { text: "slow" });
		await sleep(200);
		// agy 自己的超时：对桥发 notifications/cancelled，tool 步骤报 ERROR，模型据此继续
		await rpc("notifications/cancelled", { requestId: t.rid, reason: "timeout" }, { id: null });
		stepUpdate({ step_index: t.idx, state: "ERROR", step_type: "tool", tool_name: toolName("echo"), tool_info: { name: toolName("echo"), parameters: t.args } });
		const r = await t.promise;
		respond(`tool-cancelled:${textOfResult(r)}`);
		return resultOk("timeout");
	}
	if (scenario === "hang") {
		const t = startTool("echo", { text: "wait" });
		await t.promise; // abort 时桥回「已取消」
		await sleep(60_000); // 等 SIGINT
		return;
	}
	// text：回一句话
	const final = `你好，收到：${scenario === "summary-or-text" ? text.slice(-256) : text}`;
	respond(final);
	resultOk(final);
}

if (scenarioOf() === "resume-missing" && conversationArg) {
	console.error("AGY_ERROR: conversation not found");
	process.exit(3);
}
tools = await handshake();
out({ event: "init", conversation_id: conversationId, init: { model: flag("--model"), cwd: process.cwd(), agent: flag("--agent"), permission_mode: "request-review", tools: ["list_resources"] } });

// 一条消息一轮，按顺序执行；stdin 关闭后收摊退出
let chain = Promise.resolve();
let seq = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m.event !== "user") return; // 别的 event 值被静默忽略（和真 agy 一致）
	const text = typeof m.message?.content === "string" ? m.message.content : "";
	chain = chain.then(() => turn(text, ++seq)).catch((e) => console.error(String(e)));
}).on("close", () => chain.then(() => process.exit(0)));
