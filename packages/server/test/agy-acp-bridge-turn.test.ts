/**
 * 工具桥的轮次绑定（可控事件，不依赖时序）：
 * - 同一常驻运行被复用跑下一轮时，上一轮晚到的结果不能落到这一轮的调用上；
 * - 同一轮之内的合法早到结果与同 id 去重语义保持不变；
 * - 常驻进程续轮的同 id 新调用必须真正执行一次。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ToolBridge } from "../src/cli-agents/tool-bridge.ts";

const TOOLS = [{ name: "probe", description: "探针", inputSchema: { type: "object" as const, properties: {} } }];
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

function makeRun() {
	const bridge = new ToolBridge();
	const calls: Array<{ key: string; name: string }> = [];
	const run = bridge.register({
		tools: TOOLS,
		onCall: (c) => calls.push({ key: c.toolUseId, name: c.name }),
	});
	return { run, calls };
}

const call = (run: ReturnType<typeof makeRun>["run"], rpcId: number) =>
	run.handleMessage({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: "probe", arguments: {} } });

test("错轮回填被拒绝：上一轮晚到的结果不会落到下一轮同 id 的调用上", async () => {
	const { run, calls } = makeRun();
	const t1 = run.beginTurn();
	const first = call(run, 1);
	await new Promise((r) => setImmediate(r));
	assert.equal(calls.length, 1, "第一轮调用到达宿主");
	assert.equal(run.resolveTool("rpc-1", text("第一轮结果"), t1), true, "同轮回填放行");
	const r1 = await first;
	assert.equal((r1?.result as { content: Array<{ text: string }> }).content[0]!.text, "第一轮结果");

	// 新一轮：同 id 再次出现
	const t2 = run.beginTurn();
	assert.notEqual(t1, t2, "轮次序号自增");
	// 上一轮的结果现在才到：必须拒绝，且不能留下早到记录
	assert.equal(run.resolveTool("rpc-1", text("上一轮的迟到结果"), t1), false, "错轮回填被拒绝");

	const second = call(run, 1);
	await new Promise((r) => setImmediate(r));
	assert.equal(calls.length, 2, "本轮同 id 的新调用真正执行一次（没被上一轮记录挡掉）");
	assert.equal(run.resolveTool("rpc-1", text("第二轮结果"), t2), true, "本轮回填放行");
	const r2 = await second;
	assert.equal((r2?.result as { content: Array<{ text: string }> }).content[0]!.text, "第二轮结果");
	assert.equal(run.resolveTool("rpc-1", text("重复回填"), t2), false, "同轮重复回填仍被去重");
});

test("同轮合法早到结果与去重语义保留", async () => {
	const { run, calls } = makeRun();
	const t = run.beginTurn();
	assert.equal(run.resolveTool("rpc-9", text("早到结果"), t), true, "同轮早到结果可以预置");
	const res = await call(run, 9);
	assert.equal((res?.result as { content: Array<{ text: string }> }).content[0]!.text, "早到结果");
	assert.equal(calls.length, 0, "早到结果直接回，不再执行一次");

	// 换轮之后，上一轮预置的早到结果作废，不污染新轮
	const t2 = run.beginTurn();
	const p = call(run, 9);
	await new Promise((r) => setImmediate(r));
	assert.equal(calls.length, 1, "新轮同 id 的调用正常执行（没被上一轮早到记录顶掉）");
	assert.equal(run.resolveTool("rpc-9", text("新轮结果"), t2), true);
	const stale = await p;
	assert.notEqual((stale?.result as { content: Array<{ text: string }> }).content[0]!.text, "早到结果");
});

test("轮次不符的回填拒绝；本轮早到由桥预置、未交付过由进程层拒绝", () => {
	const { run } = makeRun();
	const t = run.beginTurn();
	// 桥这一层允许「本轮早到」：结果先到、调用后到。真正没交付过的 key 由 AcpProcess 的
	// key→轮次映射拒绝（`resolveTool` 查不到就直接返回 false），桥本身不承担这条。
	assert.equal(run.resolveTool("本轮早到", text("x"), t), true, "本轮早到结果预置");
	const t2 = run.beginTurn();
	assert.equal(run.resolveTool("本轮早到", text("x"), t), false, "上一轮的早到结果不能写进新轮");
	assert.equal(run.currentTurn, t2);
});
