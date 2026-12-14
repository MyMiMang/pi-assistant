import "./setup.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Subagent, SubagentEvent } from "../src/subagents.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
process.env.PIA_MOCK = "1";
const { db, getSetting, setSetting } = await import("../src/db.ts");
const { initModels } = await import("../src/models.ts");
// 只用公开的内存 CredentialStore：绝不 new 默认安全后端 / 碰 OS 钥匙串（见 in-memory-credentials.ts）
await initModels(memoryCredentialStore());
const [s, sup] = await Promise.all([import("../src/subagents.ts"), import("../src/subagent-supervision.ts")]);
const W = await import("../src/task-waits.ts"); // 建 task_waits 表：终态唤醒跨机制去重会查它
const { createConversation } = await import("../src/conversations.ts");
const { listMessages, insertMessage } = await import("../src/messages.ts");
const { recordUsage, usageSummary } = await import("../src/usage/index.ts");
db.prepare("INSERT INTO agents(id, name, avatar, color, persona, created_at) VALUES(?,?,'🔧','#888','',?)").run("sub-test", "测试", Date.now());
const conv = createConversation("sub-test").id;
const model = { provider: "mock", id: "echo" };
const tick = () => new Promise((r) => setTimeout(r, 20));
const status = (id: string) => s.getSubagent(id)!.status;
const events = (id: string) => db.prepare("SELECT * FROM subagent_events WHERE subagent_id = ?").all(id);
const spawn = () => s.spawnSubagent("sub-test", conv, model, { task: "写代码" });
/** 造一个真实可读、无未配平工具调用的落库会话文件（恢复/续跑的安全核验会真的去读它）。 */
const safeSessionFile = (label: string) => {
	const dir = mkdtempSync(join(tmpdir(), "pia-sub-sess-"));
	const sm = SessionManager.create(dir, join(dir, "sessions"));
	sm.appendMessage({ role: "user", content: label } as never);
	sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "已执行" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }] } as never);
	sm.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }] } as never);
	return sm.getSessionFile()!;
};
/** 设置全局设置（含并发上限）；不传 maxConcurrent 时保留当前上限（不重置）。 */
const setSettings = (maxConcurrent?: number) => s.saveSubagentSettings({ maxMinutes: 60, ...(maxConcurrent === undefined ? {} : { maxConcurrent }) });
const cleanup = () => s.stopAgentSubagents("sub-test");

// 可控 driver：run 一直挂着，直到显式完成（completeNext）或停止；记录启动过的 id、续聊输入与插话。
let started: string[] = [];
let inputs: { text: string; messageId?: string }[] = [];
let steers: { text: string; messageId?: string }[] = [];
let resolvers: ((v: string) => void)[] = [];
function manualDriver(notify: (r: Subagent, e: SubagentEvent) => Promise<void> = async () => {}) {
	started = []; inputs = []; steers = []; resolvers = [];
	s.setSubagentDriver({
		run: (r, connect, input) => {
			started.push(r.id);
			if (input) inputs.push(input);
			return new Promise<string>((resolve) => { resolvers.push(resolve); connect(async () => resolve("停止"), async (text, messageId) => { steers.push({ text, messageId }); }); });
		},
		notify,
	});
}
const completeNext = () => { resolvers.shift()?.("结果"); };

export { W, conv, model, tick, status, events, spawn, safeSessionFile, setSettings, cleanup, started, inputs, steers, manualDriver, completeNext, db, getSetting, setSetting, s, sup, createConversation, listMessages, insertMessage, recordUsage, usageSummary };
