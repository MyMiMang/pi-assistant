/** Complete file evidence stays in compaction details; the model carries a bounded index. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractFileOps } from "./compaction-tail.ts";

const labels = { readFiles: "读取", writtenFiles: "写入", editedFiles: "编辑", modifiedFiles: "修改（旧记录）" };
type FileKind = keyof typeof labels;
export type CompactionFiles = Record<FileKind, string[]>;
export const LATEST_COMPACTION = "latest-compaction";
const indexHeader = "\n\n文件操作索引（历史调用，不代表项目验收通过）：\n";
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Only remove recognized generated suffixes. Unknown text remains part of the handoff. */
export function splitCompactionFiles(summary: string, details: unknown = {}) {
	const old = (details ?? {}) as Record<string, unknown>;
	const files: CompactionFiles = { readFiles: strings(old.readFiles), writtenFiles: strings(old.writtenFiles), editedFiles: strings(old.editedFiles), modifiedFiles: strings(old.modifiedFiles) };
	const current = compactionFileAppendix(files);
	if (current && summary.endsWith(current)) summary = summary.slice(0, -current.length);
	for (const header of ["\n\n文件操作记录（来自已发生的调用）：\n", "\n\n文件操作记录（历史工具调用，不代表计划已执行）：\n"]) {
		const at = summary.lastIndexOf(header);
		if (at < 0) continue;
		const rows = summary.slice(at + header.length).split("\n");
		const parsed = rows.map(line => {
			const kind = (Object.keys(labels) as FileKind[]).find(k => line.startsWith(`${labels[k]}：`) && line.length > labels[k].length + 1);
			return kind ? { kind, path: line.slice(labels[kind].length + 1) } : undefined;
		});
		if (parsed.some(row => !row)) continue;
		for (const row of parsed) files[row!.kind].push(row!.path);
		summary = summary.slice(0, at);
	}
	// Pi's older public compaction format, before our Chinese appendix.
	const sdk = summary.match(/\n\n((?:<(read-files|modified-files)>\n[\s\S]*?\n<\/\2>\s*)+)$/);
	if (sdk) {
		for (const match of sdk[1].matchAll(/<(read-files|modified-files)>\n([\s\S]*?)\n<\/\1>/g)) {
			const kind = match[1] === "read-files" ? "readFiles" : "modifiedFiles";
			files[kind] = [...files[kind], ...match[2].split("\n")];
		}
		summary = summary.slice(0, sdk.index);
	}
	for (const kind of Object.keys(labels) as FileKind[]) files[kind] = [...new Set(files[kind])];
	return { summary, files };
}

export function describeCompactionFiles(branch: readonly SessionEntry[], endId: string): CompactionFiles {
	const prior = branch.findLast(e => e.type === "compaction");
	const { files } = splitCompactionFiles(prior?.summary ?? "", prior?.details);
	const moved = extractFileOps(branch, endId);
	return { ...files, readFiles: [...new Set([...files.readFiles, ...moved.readFiles])],
		writtenFiles: [...new Set([...files.writtenFiles, ...moved.writtenFiles])], editedFiles: [...new Set([...files.editedFiles, ...moved.editedFiles])] };
}

export function compactionFileAppendix(files: CompactionFiles): string {
	const kinds = Object.keys(labels) as FileKind[];
	if (!kinds.some(kind => files[kind].length)) return "";
	const index = indexHeader + kinds.map(kind => `${labels[kind]} ${files[kind].length} 项`).join("；")
		+ `。完整清单用 history_read(entry_id="${LATEST_COMPACTION}") 回查；后续按返回的 entryId 和 nextOffset 分页。\n`;
	let inline = "";
	for (const kind of kinds) for (const path of files[kind]) {
		const line = `${labels[kind]}：${path}\n`;
		// Either include the whole small list or only its index, never partial paths.
		if (index.length + inline.length + line.length > 2048) return index;
		inline += line;
	}
	return index + inline;
}
