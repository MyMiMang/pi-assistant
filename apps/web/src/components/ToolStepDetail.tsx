/**
 * 工具步骤展开后的按需结构化详情（严格零预解析：仅在用户手动展开该步骤时挂载并解析）。
 * - bash / run_command：命令 + 输出
 * - edit / edit_file：文件路径 + 复用 Cards.tsx 的 DiffView
 * - read / read_file：路径 + 行范围 + 内容片段
 * - 其他工具回退通用展示；结构化视图均保留次级「查看原始参数/结果」折叠区，零信息丢失。
 */
import { useMemo } from "react";
import { DiffView } from "./Cards";

export type ToolStepSummary =
	| { kind: "bash"; command: string; cwd?: string; output: string; nativeContent: string; locations: string }
	| { kind: "edit"; path: string; diff: string; result: string; nativeContent: string; locations: string }
	| { kind: "read"; path: string; range: string; snippet: string; nativeContent: string; locations: string }
	| { kind: "generic"; result: string; nativeContent: string; locations: string };

function asRecord(v: unknown): Record<string, unknown> {
	if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
	if (typeof v === "string") {
		try {
			const parsed = JSON.parse(v);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch {
			/* 非 JSON 字符串保持空对象，原文留在原始参数区 */
		}
	}
	return {};
}

const strOf = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

function buildDiffFromPair(oldText: string, newText: string): string {
	const lines: string[] = [];
	if (oldText) for (const l of oldText.split("\n")) lines.push(`-${l}`);
	if (newText) for (const l of newText.split("\n")) lines.push(`+${l}`);
	return lines.join("\n");
}

function extractEditDiff(meta: Record<string, unknown>, args: Record<string, unknown>): string {
	if (typeof meta.diff === "string" && meta.diff.trim()) return meta.diff;
	const oldText = strOf(args.oldText ?? args.old_string ?? args.Target);
	const newText = strOf(args.newText ?? args.new_string ?? args.Replacement);
	if (oldText || newText) return buildDiffFromPair(oldText, newText);
	const edits = Array.isArray(args.edits) ? args.edits : Array.isArray(args.Edits) ? args.Edits : null;
	if (edits?.length) {
		const chunks: string[] = [];
		for (let i = 0; i < edits.length; i++) {
			const e = asRecord(edits[i]);
			const part = buildDiffFromPair(strOf(e.oldText ?? e.Target), strOf(e.newText ?? e.Replacement));
			if (part) chunks.push(edits.length > 1 ? `@@ 改动 ${i + 1} @@\n${part}` : part);
		}
		if (chunks.length) return chunks.join("\n");
	}
	return "";
}

function formatReadRange(args: Record<string, unknown>): string {
	const start = Number(args.StartLine ?? args.offset);
	const end = Number(args.EndLine);
	const limit = Number(args.limit);
	if (Number.isFinite(start) && start > 0) {
		if (Number.isFinite(end) && end >= start) return `第 ${start}–${end} 行`;
		if (Number.isFinite(limit) && limit > 0) return `第 ${start}–${start + limit - 1} 行`;
		return `从第 ${start} 行起`;
	}
	if (Number.isFinite(limit) && limit > 0) return `前 ${limit} 行`;
	return "";
}

/** 纯逻辑解析：仅在步骤展开时调用，折叠态绝不调用。 */
export function parseToolStepSummary(toolName: string, meta: Record<string, unknown>): ToolStepSummary {
	const rawName = String(meta.toolName ?? toolName ?? "").toLowerCase();
	const shortName = rawName.includes("__") ? rawName.split("__").pop() ?? rawName : rawName;
	const args = asRecord(meta.args);
	const result = strOf(meta.result);
	const native = meta.executionSource === "native-acp";
	const nativeContent = native ? strOf(meta.nativeContent) : "";
	const locations = native ? strOf(meta.locations) : "";

	if (["bash", "run_command", "shell", "exec", "terminal"].includes(shortName)) {
		const command = strOf(args.command ?? args.cmd ?? args.CommandLine);
		const cwd = strOf(args.cwd ?? args.workdir) || undefined;
		if (command || result) return { kind: "bash", command, cwd, output: result, nativeContent, locations };
	}

	if (["edit", "edit_file", "patch", "str_replace"].includes(shortName)) {
		const path = strOf(args.path ?? args.Path ?? args.file_path ?? args.file);
		const diff = extractEditDiff(meta, args);
		if (path || diff) return { kind: "edit", path, diff, result, nativeContent, locations };
	}

	if (["read", "read_file", "view_file"].includes(shortName)) {
		const path = strOf(args.path ?? args.Path ?? args.file_path ?? args.file);
		const range = formatReadRange(args);
		if (path || result) return { kind: "read", path, range, snippet: result, nativeContent, locations };
	}

	return { kind: "generic", result, nativeContent, locations };
}

function formatRawBlock(meta: Record<string, unknown>): string {
	const native = meta.executionSource === "native-acp";
	let out = JSON.stringify(meta.args ?? {}, null, 2);
	if (meta.result) out += `\n\n—— 结果 ——\n${String(meta.result)}`;
	if (native && meta.nativeContent) out += `\n\n—— 过程 ——\n${String(meta.nativeContent)}`;
	if (native && meta.locations) out += `\n\n—— 位置 ——\n${String(meta.locations)}`;
	return out;
}

export function ToolStepDetail({ toolName, meta }: { toolName: string; meta: Record<string, unknown> }) {
	const summary = useMemo(() => parseToolStepSummary(toolName, meta), [toolName, meta]);
	const rawText = useMemo(() => formatRawBlock(meta), [meta]);

	if (summary.kind === "generic") {
		return (
			<pre className="pa-pre w-full" onClick={(e) => e.stopPropagation()} data-testid="step-detail-content" data-tool-kind="generic">
				{rawText}
			</pre>
		);
	}

	return (
		<div className="mt-1.5 w-full space-y-2 rounded-lg border border-line bg-bg/60 p-2.5 text-xs" onClick={(e) => e.stopPropagation()} data-testid="step-detail-content" data-tool-kind={summary.kind}>
			<div className="space-y-2" data-testid="step-detail-structured" data-kind={summary.kind}>
				{summary.kind === "bash" && (
					<>
						{summary.command && (
							<div className="space-y-1">
								<div className="flex items-center gap-2 text-[11px] font-medium text-mut2">
									<span>命令</span>
									{summary.cwd && <span className="truncate font-mono opacity-80">{summary.cwd}</span>}
								</div>
								<pre className="pa-pre !my-0 w-full">{summary.command}</pre>
							</div>
						)}
						{summary.output && (
							<div className="space-y-1">
								<div className="text-[11px] font-medium text-mut2">输出</div>
								<pre className="pa-pre !my-0 max-h-64 w-full overflow-auto">{summary.output}</pre>
							</div>
						)}
					</>
				)}
				{summary.kind === "edit" && (
					<>
						{summary.path && (
							<div className="flex items-center gap-1.5 text-[11px] text-mut2">
								<span className="shrink-0 font-medium">文件</span>
								<code className="min-w-0 truncate text-fg">{summary.path}</code>
							</div>
						)}
						{summary.diff && <DiffView diff={summary.diff} />}
						{summary.result && <pre className="pa-pre !my-0 max-h-48 w-full overflow-auto">{summary.result}</pre>}
					</>
				)}
				{summary.kind === "read" && (
					<>
						{summary.path && (
							<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-mut2">
								<span className="shrink-0 font-medium">文件</span>
								<code className="min-w-0 truncate text-fg">{summary.path}</code>
								{summary.range && <span className="rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-mut">{summary.range}</span>}
							</div>
						)}
						{summary.snippet && <pre className="pa-pre !my-0 max-h-64 w-full overflow-auto">{summary.snippet}</pre>}
					</>
				)}
				{summary.nativeContent && (
					<div className="space-y-1">
						<div className="text-[11px] font-medium text-mut2">过程</div>
						<pre className="pa-pre !my-0 max-h-48 w-full overflow-auto">{summary.nativeContent}</pre>
					</div>
				)}
				{summary.locations && (
					<div className="flex items-center gap-1.5 text-[11px] text-mut2">
						<span className="shrink-0 font-medium">位置</span>
						<code className="min-w-0 truncate text-fg">{summary.locations}</code>
					</div>
				)}
			</div>
			<details className="text-[11px] text-mut2" data-testid="step-detail-raw">
				<summary className="cursor-pointer select-none hover:text-fg">查看原始参数与结果</summary>
				<pre className="pa-pre mt-1.5 w-full">{rawText}</pre>
			</details>
		</div>
	);
}
