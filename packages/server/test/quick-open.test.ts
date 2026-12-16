/**
 * 快速打开（*_quick_open）的单测：假 `pi` + 假 `ctx.executeTool`，断言调用顺序、绑定校验、应用启动和参数限制。
 */
await import("./setup.ts");
import assert from "node:assert/strict";
import { test } from "node:test";

const { registerQuickOpen, registerQuickSteps } = await import("@pi-assistant/ext-computer");
type QuickStepsConfig = import("@pi-assistant/ext-computer").QuickStepsConfig;

const CFG: QuickStepsConfig = { provider: "typesafe", id: "jev-latest", images: false };
const HOST = "mcp__hostpc__";
const LARGE_WINDOW_ID = "9007199254740993";
const INVALID_WINDOW_IDS = ["", "abc", "-1", "1.5", Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity, 1.5, -1];

interface ExecResult {
	isError: boolean;
	result: { content: { type: string; text?: string }[]; structuredContent?: unknown };
}
type Exec = (tool: string, args: Record<string, unknown>) => Promise<ExecResult>;

interface Tool {
	name: string;
	parameters: { properties: Record<string, unknown> };
	execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<{ content: { type: string; text?: string }[]; details?: unknown }>;
}
const ok = (): ExecResult => ({ isError: false, result: { content: [{ type: "text", text: "ok" }] } });
const out = (structuredContent: Record<string, unknown>): ExecResult => ({ isError: false, result: { content: [{ type: "text", text: "ok" }], structuredContent: { structuredContent } } });
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("\n");

function register(o: { config?: QuickStepsConfig | null; target?: "sandbox" | "host"; browser?: boolean } = {}) {
	const tools = new Map<string, Tool>();
	const pi = { registerTool: (t: Tool) => tools.set(t.name, t), on: () => {}, registerMcpServer: () => {} };
	registerQuickOpen(pi as never, { prefix: o.target === "sandbox" ? "mcp__computer__" : HOST, target: o.target ?? "host", browser: o.browser ?? true, config: () => (o.config === undefined ? CFG : o.config) });
	return tools;
}
const ctxOf = (exec: Exec) => ({ executeTool: (name: string, args: unknown) => exec(name, args as Record<string, unknown>), modelRegistry: {} });
const short = (tool: string) => tool.replace(HOST, "");

function webWorld(o: { binding?: Record<string, unknown>; window_id?: number | string } = {}) {
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	let snapshots = 0;
	let clicked = 0;
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "browser_prepare") return out({ prepared_pid: 42 });
		if (n === "list_windows") return out({ windows: [{ window_id: o.window_id ?? 7, pid: 42, z_index: 3, app_name: "Chrome", title: "Chrome", is_on_screen: true }] });
		if (n === "browser_click") clicked++;
		if (n === "get_browser_state") {
			if (args.snapshot_format === "semantic_v2") {
				snapshots++;
				return out({ refs: [{ ref: `p${snapshots}:1`, role: "textbox", name: "名称" }], content_refs: [], outline: `- textbox "名称"${clicked ? `\n- heading "已点击"` : ""}`, title: "表单", url: "https://example.com/f" });
			}
			return out(o.binding ?? { target_id: "g1", tabs: [{ tab_id: "t1", active: true, url: "about:blank", title: "" }], binding_quality: "exact", mutation_allowed: true });
		}
		return ok();
	};
	return { exec, calls };
}

test("网页 isolated：browser_prepare → list_windows → 绑定 → navigate → 读页面；返回 target 和页面内容", async () => {
	const tools = register();
	const world = webWorld();
	const r = await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com/f" }, undefined, undefined, ctxOf(world.exec));
	assert.deepEqual(world.calls.map((c) => short(c.tool)), ["browser_prepare", "list_windows", "get_browser_state", "browser_navigate", "get_browser_state"]);
	assert.deepEqual(world.calls[0]!.args.profile, { mode: "isolated_new" });
	assert.equal(world.calls[2]!.args.window_id, 7);
	assert.equal(world.calls[3]!.args.url, "https://example.com/f");
	assert.equal(world.calls[4]!.args.snapshot_format, "semantic_v2");
	const text = textOf(r);
	assert.match(text, /已打开：https:\/\/example.com\/f/);
	assert.match(text, /target（传给 hostpc_quick_steps）：\{"kind":"browser","tab_id":"t1","target_id":"g1","session":"quick-/);
	assert.match(text, /页面内容：- textbox "名称"/);
	const details = (r as unknown as { details: { target: { tab_id: string } } }).details;
	assert.equal(details.target.tab_id, "t1");
});

test("网页 user：先找 Chrome 窗口再按现有资料绑定", async () => {
	const tools = register();
	const world = webWorld();
	await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com", browser: "user" }, undefined, undefined, ctxOf(world.exec));
	assert.equal(short(world.calls[0]!.tool), "list_windows");
	assert.equal(world.calls[0]!.args.app, "Chrome");
	assert.deepEqual(world.calls[1]!.args.strategy, { kind: "existing_profile" });
});

test("网页：list_windows 的大字符串 / 前导零 / 旧 number ID 原样传给 browser_prepare 和 get_browser_state", async () => {
	for (const browser of ["isolated", "user"] as const) {
		for (const window_id of [0, 7, Number.MAX_SAFE_INTEGER, "0", "0007", LARGE_WINDOW_ID]) {
			const tools = register();
			const world = webWorld({ window_id });
			const session = "window-id-test";
			const r = await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com", browser, session }, undefined, undefined, ctxOf(world.exec));
			assert.match(textOf(r), /已打开：https:\/\/example.com/);
			assert.deepEqual(world.calls.filter((c) => c.args.window_id !== undefined).map((c) => ({ tool: short(c.tool), args: c.args })), [
				...(browser === "user" ? [{ tool: "browser_prepare", args: { pid: 42, window_id, session, strategy: { kind: "existing_profile" } } }] : []),
				{ tool: "get_browser_state", args: { pid: 42, window_id, session } },
			]);
		}
	}
});

test("网页 user：非法 list_windows ID 不传给 browser_prepare / get_browser_state", async () => {
	for (const window_id of INVALID_WINDOW_IDS) {
		const world = webWorld({ window_id });
		await assert.rejects(register().get("hostpc_quick_open")!.execute("id", { url: "https://example.com", browser: "user" }, undefined, undefined, ctxOf(world.exec)), /没找到正在运行的 Chrome/);
		assert.deepEqual(world.calls.map((c) => short(c.tool)), ["list_windows"]);
	}
});

test("窗口排序：第一个绑定是 heuristic、第二个 exact → 用第二个", async () => {
	const tools = register();
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	let snapshots = 0;
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "browser_prepare") return out({ prepared_pid: 42 });
		if (n === "list_windows") return out({ windows: [{ window_id: 7, pid: 42, z_index: 9, is_on_screen: true, title: "辅助窗口", layer: 1 }, { window_id: 8, pid: 42, z_index: 1, is_on_screen: true, title: "Chrome", layer: 0 }] });
		if (n === "get_browser_state") {
			if (args.snapshot_format === "semantic_v2") return out({ refs: [{ ref: `p${++snapshots}:1`, role: "button", name: "确定" }], outline: "", title: "页", url: "https://e" });
			return args.window_id === 8 ? out({ target_id: "g1", tabs: [{ tab_id: "t1", active: true, url: "about:blank" }], binding_quality: "exact", mutation_allowed: true }) : out({ target_id: "g1", tabs: [], binding_quality: "heuristic", mutation_allowed: false });
		}
		return ok();
	};
	await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com" }, undefined, undefined, ctxOf(exec));
	assert.deepEqual(calls.filter((c) => short(c.tool) === "get_browser_state" && c.args.snapshot_format !== "semantic_v2").map((c) => c.args.window_id), [8], "排序把 layer 0 / 有标题的窗口放前面，只试了第二个");
});

test("所有窗口都绑定不了，但有 next_call 建议窗口 → 再试一次", async () => {
	const tools = register();
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "browser_prepare") return out({ prepared_pid: 42 });
		if (n === "list_windows") return out({ windows: [{ window_id: 7, pid: 42, z_index: 3, title: "Chrome", layer: 0 }] });
		if (n === "get_browser_state") {
			if (args.snapshot_format === "semantic_v2") return out({ refs: [], outline: "", title: "页", url: "https://e" });
			return args.window_id === 9
				? out({ target_id: "g1", tabs: [{ tab_id: "t9", active: true, url: "about:blank" }], binding_quality: "exact", mutation_allowed: true })
				: out({ binding_quality: "heuristic", mutation_allowed: false, next_call: { arguments: { window_id: 9 } } });
		}
		return ok();
	};
	const r = await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com" }, undefined, undefined, ctxOf(exec));
	assert.deepEqual(calls.filter((c) => short(c.tool) === "get_browser_state" && c.args.snapshot_format !== "semantic_v2").map((c) => c.args.window_id), [7, 9]);
	assert.match(textOf(r), /"tab_id":"t9"/);
});

test("window hint：顶层和 detail.next_call 中的大字符串 / 前导零 / 零 ID 原样用于绑定", async () => {
	for (const nested of [false, true]) {
		for (const window_id of [0, "0009", LARGE_WINDOW_ID]) {
			const next_call = { arguments: { window_id } };
			const world = webWorld({ binding: { binding_quality: "heuristic", mutation_allowed: false, ...(nested ? { detail: { next_call } } : { next_call }) } });
			const exec: Exec = async (tool, args) => {
				const result = await world.exec(tool, args);
				return short(tool) === "get_browser_state" && args.window_id === window_id
					? out({ target_id: "g9", tabs: [{ tab_id: "t9", active: true, url: "about:blank" }], binding_quality: "exact", mutation_allowed: true })
					: result;
			};
			const r = await register().get("hostpc_quick_open")!.execute("id", { url: "https://example.com", session: "hint-test" }, undefined, undefined, ctxOf(exec));
			assert.deepEqual(world.calls.filter((c) => short(c.tool) === "get_browser_state" && c.args.snapshot_format !== "semantic_v2").map((c) => c.args), [
				{ pid: 42, window_id: 7, session: "hint-test" }, { pid: 42, window_id, session: "hint-test" },
			]);
			assert.match(textOf(r), /"tab_id":"t9"/);
		}
	}
});

test("window hint：非法字符串和数字不触发额外绑定或导航", async () => {
	for (const nested of [false, true]) {
		for (const window_id of INVALID_WINDOW_IDS) {
			const next_call = { arguments: { window_id } };
			const world = webWorld({ binding: { binding_quality: "heuristic", mutation_allowed: false, ...(nested ? { detail: { next_call } } : { next_call }) } });
			await assert.rejects(register().get("hostpc_quick_open")!.execute("id", { url: "https://example.com" }, undefined, undefined, ctxOf(world.exec)), /浏览器绑定不可用/);
			assert.deepEqual(world.calls.map((c) => short(c.tool)), ["browser_prepare", "list_windows", "get_browser_state"]);
		}
	}
});

test("绑定不是 exact → 报错并带上 hint", async () => {
	const tools = register();
	const world = webWorld({ binding: { target_id: "g1", tabs: [], binding_quality: "heuristic", mutation_allowed: false, hint: "先检查浏览器权限" } });
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com" }, undefined, undefined, ctxOf(world.exec)), /先检查浏览器权限/);
});

test("应用：launch_app 用 name / bundle_id；list_windows → get_window_state", async () => {
	const tools = register();
	const appWorld = (launched: Record<string, unknown>) => {
		const calls: { tool: string; args: Record<string, unknown> }[] = [];
		const exec: Exec = async (tool, args) => {
			calls.push({ tool, args });
			const n = short(tool);
			if (n === "launch_app") return out(launched);
			if (n === "list_windows") return out({ windows: [{ window_id: 7, pid: 99, z_index: 1 }] });
			if (n === "get_window_state") return out({ elements: [{ element_token: "s1:1", role: "button", label: "确定" }] });
			return ok();
		};
		return { exec, calls };
	};
	const byName = appWorld({ pid: 99 });
	const r = await tools.get("hostpc_quick_open")!.execute("id", { app: "计算器" }, undefined, undefined, ctxOf(byName.exec));
	assert.equal(byName.calls[0]!.args.name, "计算器");
	assert.deepEqual(byName.calls.map((c) => short(c.tool)), ["launch_app", "list_windows", "get_window_state"]);
	assert.match(textOf(r), /target（传给 hostpc_quick_steps）：\{"kind":"window","pid":99,"window_id":7\}/);
	assert.match(textOf(r), /button「确定」/);
	const byBundle = appWorld({ pid: 99 });
	await tools.get("hostpc_quick_open")!.execute("id", { app: "com.apple.calculator" }, undefined, undefined, ctxOf(byBundle.exec));
	assert.equal(byBundle.calls[0]!.args.bundle_id, "com.apple.calculator");
	assert.equal(byBundle.calls[0]!.args.name, undefined);
});

test("应用：过滤非法 list_windows ID，大字符串经读取、steps、记住目标后仍不丢精度", async () => {
	const tools = new Map<string, Tool>();
	const pi = { registerTool: (t: Tool) => tools.set(t.name, t), on: () => {}, registerMcpServer: () => {} };
	registerQuickSteps(pi as never, { prefix: HOST, target: "host", browser: true, config: () => CFG });
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	let clicks = 0;
	let snapshots = 0;
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "launch_app") return out({ pid: 99 });
		if (n === "list_windows") return out({ windows: [
			...INVALID_WINDOW_IDS.map((window_id) => ({ window_id, pid: 99, z_index: 9, title: "非法窗口" })),
			{ window_id: LARGE_WINDOW_ID, pid: 99, z_index: 1, title: "计算器" },
		] });
		if (n === "get_window_state") return out({ elements: [{ element_token: `s${++snapshots}:1`, role: "button", label: "确定" }], tree_markdown: `- AXStaticText = "${clicks}"` });
		if (n === "click") clicks++;
		return ok();
	};
	const ctx = { executeTool: exec, modelRegistry: { findOfType: () => ({ input: ["text"] }), classify: async () => assert.fail("名字完全命中，不应调用模型") } };
	const steps = [{ do: "click", what: "确定" }];
	const r = await tools.get("hostpc_quick_open")!.execute("id", { app: "计算器", steps }, undefined, undefined, ctx);
	const target = { kind: "window", pid: 99, window_id: LARGE_WINDOW_ID };
	assert.deepEqual((r.details as { target: unknown }).target, target);
	assert.ok(textOf(r).includes(JSON.stringify(target)));
	assert.match(textOf(r), /全部 1 步做完/);
	const next = await tools.get("hostpc_quick_steps")!.execute("id", { steps }, undefined, undefined, ctx);
	assert.match(textOf(next), /全部 1 步做完/);
	assert.deepEqual(calls.map((c) => short(c.tool)), ["launch_app", "list_windows", "get_window_state", "get_window_state", "click", "get_window_state", "get_window_state", "click", "get_window_state"]);
	for (const c of calls.filter((c) => ["get_window_state", "click"].includes(short(c.tool)))) assert.equal(c.args.window_id, LARGE_WINDOW_ID);
	assert.deepEqual(calls[4]!.args, { pid: 99, window_id: LARGE_WINDOW_ID, element_token: "s2:1" });
	assert.deepEqual(calls[7]!.args, { pid: 99, window_id: LARGE_WINDOW_ID, element_token: "s4:1" });
});

test("应用：launch_app 没返回进程号时用 list_windows {app} 找", async () => {
	const tools = register();
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "launch_app") return out({});
		if (n === "list_windows" && args.app) return out({ windows: [{ window_id: 7, pid: 55, z_index: 0 }] });
		if (n === "list_windows") return out({ windows: [{ window_id: 7, pid: 55, z_index: 1 }] });
		if (n === "get_window_state") return out({ elements: [{ element_token: "s1:1", role: "button", label: "1" }] });
		return ok();
	};
	await tools.get("hostpc_quick_open")!.execute("id", { app: "计算器" }, undefined, undefined, ctxOf(exec));
	assert.deepEqual(calls.map((c) => short(c.tool)), ["launch_app", "list_windows", "list_windows", "get_window_state"]);
	assert.equal(calls[1]!.args.app, "计算器");
	assert.equal(calls[2]!.args.pid, 55);
});

test("url 和 app 都给 / 都不给 → 报错；sandbox 的参数里没有 url", async () => {
	const tools = register();
	const world = webWorld();
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", { url: "https://a", app: "计算器" }, undefined, undefined, ctxOf(world.exec)), /恰好给一个/);
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", {}, undefined, undefined, ctxOf(world.exec)), /恰好给一个/);
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", { url: "ftp://a" }, undefined, undefined, ctxOf(world.exec)), /只支持/);
	const sandbox = register({ target: "sandbox", browser: false });
	const tool = sandbox.get("computer_quick_open")!;
	assert.equal(tool.parameters.properties.url, undefined, "sandbox 的参数里没有 url");
	assert.equal(tool.parameters.properties.browser, undefined);
});

test("带 steps：同一次调用里执行并记住 target，下一步 quick_steps 可以不传 target", async () => {
	const tools = new Map<string, Tool>();
	const pi = { registerTool: (t: Tool) => tools.set(t.name, t), on: () => {}, registerMcpServer: () => {} };
	registerQuickSteps(pi as never, { prefix: HOST, target: "host", browser: true, config: () => CFG });
	const world = webWorld();
	const ctx = {
		executeTool: (name: string, args: unknown) => world.exec(name, args as Record<string, unknown>),
		modelRegistry: { findOfType: () => ({ provider: CFG.provider, id: CFG.id, input: ["text"] }), classify: async () => ({ stopReason: "error", answers: {} }) },
	};
	const r = await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com", steps: [{ do: "click", what: "名称" }] }, undefined, undefined, ctx);
	assert.equal(world.calls.filter((c) => short(c.tool) === "browser_click").length, 1, "打开后同一次调用里执行了步骤");
	assert.match(textOf(r), /全部 1 步做完/);
	assert.ok((r as unknown as { details: { action: { steps: unknown[] } } }).details.action.steps.length === 1);
	await tools.get("hostpc_quick_steps")!.execute("id", { steps: [{ do: "click", what: "名称" }] }, undefined, undefined, ctx);
	const clicks = world.calls.filter((c) => short(c.tool) === "browser_click");
	assert.equal(clicks.length, 2, "省略 target 也能接着在同一个标签页做");
	assert.equal(clicks[1]!.args.tab_id, "t1");
});

test("打开后已执行部分步骤再断开：保留进度，不误报没有开始也不重复执行", async () => {
	const world = webWorld();
	let clicks = 0;
	const ctx = {
		executeTool: async (name: string, args: Record<string, unknown>) => {
			if (short(name) === "browser_click" && ++clicks === 2) throw new Error("连接断开");
			return world.exec(name, args);
		},
		modelRegistry: { findOfType: () => ({ input: ["text"] }) },
	};
	const steps = Array(3).fill({ do: "click", what: "名称" });
	const r = await register().get("hostpc_quick_open")!.execute("id", { url: "https://example.com", steps }, undefined, undefined, ctx);
	assert.equal(clicks, 2);
	assert.match(textOf(r), /已完成前 1 步、第 2 步状态不明，请先重新观察.*连接断开/);
	assert.doesNotMatch(textOf(r), /步骤没有开始/);
	assert.equal((r.details as { action: { steps: unknown[] } }).action.steps.length, 1);
});

test("config() 为 null 时不注册", () => {
	const tools = register({ config: null });
	assert.equal(tools.size, 0);
});

test("网页 user：不替换用户正在看的标签页，没有空白标签页就报错；有空白页就用它", async () => {
	const tools = register();
	const busy = webWorld({ binding: { target_id: "g1", tabs: [{ tab_id: "t1", active: true, url: "https://mail.example.com/draft", title: "写信" }], binding_quality: "exact", mutation_allowed: true } });
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com", browser: "user" }, undefined, undefined, ctxOf(busy.exec)), /没有空白标签页/);
	assert.ok(!busy.calls.some((c) => short(c.tool) === "browser_navigate"), "不导航用户的标签页");
	const free = webWorld({ binding: { target_id: "g1", tabs: [{ tab_id: "t1", active: true, url: "https://mail.example.com/draft" }, { tab_id: "t2", active: false, url: "chrome://newtab/" }], binding_quality: "exact", mutation_allowed: true } });
	await tools.get("hostpc_quick_open")!.execute("id", { url: "https://example.com", browser: "user" }, undefined, undefined, ctxOf(free.exec));
	assert.equal(free.calls.find((c) => short(c.tool) === "browser_navigate")!.args.tab_id, "t2");
});

test("刚打开读到空页面：等一下再读，读到元素就停；file: 网址和带点的应用名按规则处理", async () => {
	const tools = register();
	let reads = 0;
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	const exec: Exec = async (tool, args) => {
		calls.push({ tool, args });
		const n = short(tool);
		if (n === "launch_app") return out({ pid: 9 });
		if (n === "list_windows") return out({ windows: [{ window_id: 3, pid: 9, z_index: 1 }] });
		if (n === "get_window_state") return out({ elements: ++reads < 3 ? [] : [{ element_token: "s1:1", role: "button", label: "保存" }] });
		return ok();
	};
	await tools.get("hostpc_quick_open")!.execute("id", { app: "/Applications/TextEdit.app" }, undefined, undefined, ctxOf(exec));
	assert.equal(reads, 3, "空页面重读到有元素为止");
	assert.equal(calls[0]!.args.name, "/Applications/TextEdit.app", ".app 路径按 name 传");
	await tools.get("hostpc_quick_open")!.execute("id", { app: "com.apple.TextEdit" }, undefined, undefined, ctxOf(exec));
	assert.equal(calls.filter((c) => short(c.tool) === "launch_app")[1]!.args.bundle_id, "com.apple.TextEdit");
	await assert.rejects(tools.get("hostpc_quick_open")!.execute("id", { url: "file:///tmp/a.html" }, undefined, undefined, ctxOf(exec)), /只支持 http/);
});
