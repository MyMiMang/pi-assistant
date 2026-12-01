import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionFileAppendix, describeCompactionFiles, splitCompactionFiles } from "../src/pi-adapter/compaction-files.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { readHistoryRecord } from "../src/pi-adapter/working-context.ts";

test("旧中文和 SDK 文件附录迁入完整元数据，摘要正文和未知尾文不裁剪", () => {
	const body = "当前目标：继续验收。src/key.ts 是关键文件；停止发布。";
	for (const suffix of [
		"\n\n文件操作记录（来自已发生的调用）：\n读取：old.ts\n写入：new.ts",
		"\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n读取：old.ts\n写入：new.ts",
		"\n\n<read-files>\nold.ts\n</read-files>\n\n<modified-files>\nnew.ts\n</modified-files>",
	]) {
		const result = splitCompactionFiles(body + suffix, { readFiles: ["old.ts", "other.ts"] });
		assert.equal(result.summary, body);
		assert.deepEqual(result.files.readFiles, ["old.ts", "other.ts"]);
		assert.ok([...result.files.writtenFiles, ...result.files.modifiedFiles].includes("new.ts"));
		const indexed = body + compactionFileAppendix(result.files);
		assert.deepEqual(splitCompactionFiles(indexed, result.files), result);
		assert.equal(splitCompactionFiles(body + suffix + "\n用户补充：别删原文").summary, body + suffix + "\n用户补充：别删原文");
	}
});

test("大文件清单不进入模型索引，所有路径仍能分页回查；旧 ID 和分支边界稳定", () => {
	const manager = SessionManager.inMemory();
	const tail = manager.appendMessage({ role: "user", content: "继续", timestamp: 1 });
	const files = { readFiles: Array.from({ length: 1200 }, (_, i) => `/synthetic/${i}/${"long-path-".repeat(8)}.ts`), writtenFiles: [], editedFiles: [], modifiedFiles: [] };
	const appendix = compactionFileAppendix(files);
	assert.ok(appendix.length < 2048);
	assert.match(appendix, /读取 1200 项/);
	assert.doesNotMatch(appendix, /long-path/);
	const id = manager.appendCompaction("待验收" + appendix, tail, 100000, files);
	const firstBlock = readHistoryRecord(manager.getBranch(), { entry_id: "latest-compaction" }).content[0];
	assert.equal(firstBlock.type, "text");
	if (firstBlock.type !== "text") throw new Error("missing history text");
	const first = JSON.parse(firstBlock.text);
	assert.equal(first.entryId, id);
	manager.appendCompaction("另一份摘要", tail, 100, { readFiles: ["later.ts"] });
	let offset: number | null = 0, original = "";
	while (offset !== null) {
		const block = readHistoryRecord(manager.getBranch(), { entry_id: first.entryId, offset, limit: 8000 }).content[0];
		if (block.type !== "text") throw new Error("missing history page");
		const page = JSON.parse(block.text);
		original += page.record; offset = page.nextOffset;
	}
	assert.deepEqual(JSON.parse(original).details, files);
	manager.branch(tail);
	assert.throws(() => readHistoryRecord(manager.getBranch(), { entry_id: id }), /当前会话分支/);
	assert.throws(() => readHistoryRecord(manager.getBranch(), { entry_id: "latest-compaction" }), /当前会话分支/);
});

test("上次保留的工具往返在下一次整理归档时进入文件事实", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("write", { path: "kept.ts" });
	const tail = manager.appendMessage(fauxAssistantMessage([call]));
	manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: "write", content: [{ type: "text", text: "ok" }], timestamp: 1, isError: false });
	manager.appendCompaction("前次摘要", tail, 100, { readFiles: ["before.ts"] });
	const next = manager.appendMessage({ role: "user", content: "继续", timestamp: 2 });
	assert.deepEqual(describeCompactionFiles(manager.getBranch(), next), { readFiles: ["before.ts"], writtenFiles: ["kept.ts"], editedFiles: [], modifiedFiles: [] });
});
