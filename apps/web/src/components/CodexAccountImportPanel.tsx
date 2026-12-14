/**
 * 内嵌展开式「万能 JSON 导入」面板（绝不用居中阻塞小弹窗）：
 * - 支持多选 / 拖拽多个 .json 文件与直接粘贴文本（官方 auth.json、CPA、sub2api 整包备份、拼接 JSON、NDJSON、纯令牌）；
 * - 客户端先校验 100 文件与 2MB 上限；提交后展示新增 / 更新 / 跳过 / 失败统计及逐条告警明细。
 */
import { AlertTriangle, CheckCircle2, FileJson, Info, Loader2, Trash2, Upload, X } from "lucide-react";
import { useId, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from "react";
import { useWindowDragReset } from "./Attachments";
import {
	CODEX_IMPORT_MAX_BYTES,
	CODEX_IMPORT_MAX_FILES,
	friendlyCodexAccountError,
	importCodexAccounts,
	validateCodexImportPayload,
	type CodexImportFile,
	type CodexImportNotice,
	type CodexImportResult,
} from "../codex-accounts-api";
import { Badge, Button, cx, fmtSize } from "./ui";

export interface SelectedImportFile extends CodexImportFile {
	id: string;
	bytes: number;
}

const ACTION_META = {
	created: { label: "新增", tone: "green" as const },
	updated: { label: "更新", tone: "sky" as const },
	skipped: { label: "跳过", tone: "zinc" as const },
	failed: { label: "失败", tone: "red" as const },
};

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export function groupImportWarnings(warnings: readonly CodexImportNotice[]) {
	const byIndex = new Map<number, CodexImportNotice[]>();
	for (const w of warnings) {
		const list = byIndex.get(w.index) ?? [];
		list.push(w);
		byIndex.set(w.index, list);
	}
	return byIndex;
}

export function CodexImportResultSummary({ result }: { result: CodexImportResult }) {
	const warningsByIndex = groupImportWarnings(result.warnings);
	const itemIndices = new Set(result.items.map((item) => item.index));
	const extraWarnings = result.warnings.filter((w) => !itemIndices.has(w.index));
	const extraErrors = result.errors.filter((e) => !itemIndices.has(e.index));

	return (
		<div className="space-y-2.5 rounded-xl border border-line bg-card p-3" role="status" data-testid="codex-import-result">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
					<CheckCircle2 size={14} className="shrink-0 text-emerald-500" />
					<span>导入完成（共解析 {result.total} 项）</span>
				</div>
				<div className="flex flex-wrap items-center gap-1.5" data-testid="codex-import-counts">
					<Badge tone="green">新增 {result.created}</Badge>
					<Badge tone="sky">更新 {result.updated}</Badge>
					<Badge tone="zinc">跳过 {result.skipped}</Badge>
					{result.failed > 0 ? <Badge tone="red">失败 {result.failed}</Badge> : <Badge tone="zinc">失败 0</Badge>}
				</div>
			</div>

			{result.items.length > 0 && (
				<ul className="scrollbar-thin max-h-56 space-y-1.5 overflow-y-auto pr-1" aria-label="导入明细" data-testid="codex-import-items">
					{result.items.map((item) => {
						const meta = ACTION_META[item.action];
						const itemWarnings = warningsByIndex.get(item.index) ?? [];
						const primary = item.email || item.name || `第 ${item.index + 1} 项`;
						const secondary = item.email && item.name && item.name !== item.email ? item.name : "";
						return (
							<li key={`${item.index}-${item.accountId ?? primary}`} className="rounded-lg border border-line/80 bg-hover/30 px-2.5 py-2 text-xs">
								<div className="flex flex-wrap items-center gap-1.5">
									<Badge tone={meta.tone}>{meta.label}</Badge>
									<span className="min-w-0 font-medium text-fg [overflow-wrap:anywhere]">{primary}</span>
									{secondary && <span className="min-w-0 text-[11px] text-mut [overflow-wrap:anywhere]">({secondary})</span>}
								</div>
								{(item.message || (item.action === "skipped" ? "已跳过（非 OpenAI/Codex OAuth 条目）" : "")) && (
									<div className={cx("mt-1 text-[11.5px] [overflow-wrap:anywhere]", item.action === "failed" ? "text-red-600 dark:text-red-400" : "text-mut")}>
										{item.message ?? "已跳过（非 OpenAI/Codex OAuth 条目）"}
									</div>
								)}
								{itemWarnings.map((w, wi) => (
									<div key={wi} className="mt-1 flex items-start gap-1 text-[11.5px] text-amber-700 dark:text-amber-300">
										<AlertTriangle size={12} className="mt-0.5 shrink-0" />
										<span className="min-w-0 [overflow-wrap:anywhere]">{w.message}</span>
									</div>
								))}
							</li>
						);
					})}
				</ul>
			)}

			{extraWarnings.length > 0 && (
				<div className="space-y-1 text-[11.5px] text-amber-700 dark:text-amber-300">
					{extraWarnings.map((w, i) => (
						<div key={i} className="flex items-start gap-1">
							<AlertTriangle size={12} className="mt-0.5 shrink-0" />
							<span className="[overflow-wrap:anywhere]">{w.name ? `${w.name}：` : ""}{w.message}</span>
						</div>
					))}
				</div>
			)}

			{extraErrors.length > 0 && (
				<div className="space-y-1 text-[11.5px] text-red-600 dark:text-red-400">
					{extraErrors.map((e, i) => (
						<div key={i} className="[overflow-wrap:anywhere]">{e.name ? `${e.name}：` : ""}{e.message}</div>
					))}
				</div>
			)}
		</div>
	);
}

export function CodexAccountImportPanel({
	disabled,
	onClose,
	onImported,
}: {
	disabled?: boolean;
	onClose: () => void;
	onImported: (result: CodexImportResult) => void | Promise<unknown>;
}) {
	const headingId = useId();
	const pasteId = useId();
	const pasteHintId = useId();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);
	const nextFileKey = useRef(0);

	const [files, setFiles] = useState<SelectedImportFile[]>([]);
	const [text, setText] = useState("");
	const [dragging, setDragging] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [result, setResult] = useState<CodexImportResult | null>(null);

	useWindowDragReset(dragging, () => {
		dragDepthRef.current = 0;
		setDragging(false);
	});

	const totalFileBytes = files.reduce((sum, f) => sum + f.bytes, 0);
	const estimatedPayloadBytes = totalFileBytes + utf8Bytes(text);

	const appendFiles = async (incoming: FileList | File[]) => {
		const list = Array.from(incoming);
		if (!list.length) return;
		setError("");
		if (files.length + list.length > CODEX_IMPORT_MAX_FILES) {
			setError(`最多只能选择 ${CODEX_IMPORT_MAX_FILES} 个文件，请分批导入。`);
			return;
		}
		const added: SelectedImportFile[] = [];
		let runningBytes = totalFileBytes + utf8Bytes(text);
		for (const file of list) {
			if (runningBytes + file.size > CODEX_IMPORT_MAX_BYTES) {
				setError("所选文件与文本合计超过 2 MB 上限，请减少数量或分批导入。");
				return;
			}
			const content = await file.text();
			const bytes = utf8Bytes(content);
			runningBytes += bytes;
			if (runningBytes > CODEX_IMPORT_MAX_BYTES) {
				setError("导入内容超过 2 MB 上限，请减少文件数量或分批导入。");
				return;
			}
			added.push({
				id: `file_${++nextFileKey.current}`,
				name: file.name || `import-${nextFileKey.current}.json`,
				content,
				bytes,
			});
		}
		setFiles((prev) => [...prev, ...added]);
	};

	const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
		const picked = e.target.files;
		if (picked?.length) void appendFiles(picked);
		e.target.value = "";
	};

	const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current += 1;
		setDragging(true);
	};

	const onDragOver = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		e.stopPropagation();
		if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
	};

	const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) setDragging(false);
	};

	const onDrop = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = 0;
		setDragging(false);
		if (disabled || busy) return;
		if (e.dataTransfer?.files?.length) void appendFiles(e.dataTransfer.files);
	};

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || disabled) return;
		const check = validateCodexImportPayload({
			content: text,
			contents: files.map((f) => ({ name: f.name, content: f.content })),
		});
		if (!check.ok) {
			setError(check.error);
			return;
		}
		setBusy(true);
		setError("");
		try {
			const res = await importCodexAccounts(check.payload);
			setResult(res);
			if (res.created > 0 || res.updated > 0) {
				setFiles([]);
				setText("");
			}
			setBusy(false);
			await Promise.resolve(onImported(res));
		} catch (err) {
			setError(friendlyCodexAccountError(err, "import"));
			setBusy(false);
		}
	};

	return (
		<div className="space-y-2.5 rounded-xl border border-line bg-hover/25 p-3" data-testid="codex-import-panel">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 id={headingId} className="text-xs font-semibold text-fg">
					万能 JSON 批量导入
				</h4>
				<Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy} data-testid="codex-import-close">
					<X size={13} /> 收起
				</Button>
			</div>

			<div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-testid="codex-import-notice">
				<Info size={14} className="mt-0.5 shrink-0" />
				<span className="min-w-0 leading-relaxed">
					支持官方 Codex、CPA、sub2api 导出备份或批量 JSON；同一份刷新令牌文件请勿在 CPA/sub2api 与 Pi 中同时运行，以免续期互相作废。
				</span>
			</div>

			<form className="space-y-3" onSubmit={(e) => void submit(e)} aria-labelledby={headingId}>
				<div
					onDragEnter={onDragEnter}
					onDragOver={onDragOver}
					onDragLeave={onDragLeave}
					onDrop={onDrop}
					data-testid="codex-import-dropzone"
					className={cx(
						"rounded-xl border border-dashed p-3 transition",
						dragging ? "border-accent bg-accent-soft/40" : "border-line bg-card",
					)}
				>
					<input
						ref={fileInputRef}
						type="file"
						multiple
						accept=".json,.txt,.jsonl,.ndjson,application/json,text/plain"
						onChange={onFileChange}
						className="sr-only"
						tabIndex={-1}
						data-testid="codex-import-file-input"
					/>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex min-w-0 items-center gap-2 text-xs text-mut">
							<Upload size={15} className="shrink-0 text-mut2" />
							<span className="min-w-0 [overflow-wrap:anywhere]">
								拖拽多个 <code className="rounded bg-hover px-1 py-0.5 text-[11px]">.json</code> 文件到此处，或点击右侧选择（最多 {CODEX_IMPORT_MAX_FILES} 个文件、总计 2 MB）
							</span>
						</div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={disabled || busy}
							onClick={() => fileInputRef.current?.click()}
							data-testid="codex-import-pick-files"
						>
							<FileJson size={13} /> 选择 .json 文件
						</Button>
					</div>

					{files.length > 0 && (
						<div className="mt-3 space-y-2 border-t border-line pt-2.5">
							<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mut">
								<span>已选 {files.length} 个文件（共 {fmtSize(totalFileBytes)} / 2 MB）</span>
								{files.length > 1 && (
									<button
										type="button"
										disabled={busy}
										onClick={() => setFiles([])}
										className="text-mut hover:text-fg"
										data-testid="codex-import-clear-files"
									>
										清空文件
									</button>
								)}
							</div>
							<ul className="scrollbar-thin max-h-36 space-y-1 overflow-y-auto pr-1" aria-label="已选择的文件" data-testid="codex-import-file-list">
								{files.map((file) => (
									<li key={file.id} className="flex items-center gap-2 rounded-lg bg-hover/50 px-2.5 py-1.5 text-xs">
										<FileJson size={13} className="shrink-0 text-mut" />
										<span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg" title={file.name}>
											{file.name}
										</span>
										<span className="shrink-0 text-[11px] text-mut2 tabular-nums">{fmtSize(file.bytes)}</span>
										<button
											type="button"
											disabled={busy}
											aria-label={`移除文件 ${file.name}`}
											onClick={() => setFiles((prev) => prev.filter((item) => item.id !== file.id))}
											className="rounded p-0.5 text-mut hover:bg-hover hover:text-fg"
										>
											<Trash2 size={12} />
										</button>
									</li>
								))}
							</ul>
						</div>
					)}
				</div>

				<div className="space-y-1.5">
					<div className="flex flex-wrap items-baseline justify-between gap-2">
						<label htmlFor={pasteId} className="text-xs font-medium text-fg">
							粘贴 JSON 或令牌文本
						</label>
						<span className="text-[11px] text-mut2 tabular-nums">当前合计约 {fmtSize(estimatedPayloadBytes)} / 2 MB</span>
					</div>
					<textarea
						id={pasteId}
						name="codexImportContent"
						rows={3}
						value={text}
						disabled={disabled || busy}
						onChange={(e) => {
							setText(e.target.value);
							if (error) setError("");
						}}
						autoComplete="off"
						autoCapitalize="off"
						autoCorrect="off"
						spellCheck={false}
						aria-describedby={pasteHintId}
						aria-invalid={error ? "true" : undefined}
						placeholder="支持单个 auth.json、JSON 数组、多个拼接 JSON、NDJSON、sub2api 导出备份或纯 access_token 文本…"
						className="scrollbar-thin w-full resize-y rounded-lg border border-line bg-card p-2.5 font-mono text-xs text-fg outline-none placeholder:text-mut2 focus:border-accent"
						data-testid="codex-import-textarea"
					/>
					<p id={pasteHintId} className="text-[11px] text-mut2">
						可同时选择多个文件并粘贴补充内容；服务端会自动去重并保留已有账号的备注和刷新令牌。
					</p>
				</div>

				{error && (
					<div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400" data-testid="codex-import-error">
						{error}
					</div>
				)}

				<div className="flex flex-wrap items-center justify-end gap-2">
					<Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy}>
						取消
					</Button>
					<Button
						type="submit"
						size="sm"
						variant="primary"
						disabled={disabled || busy || (files.length === 0 && !text.trim())}
						data-testid="codex-import-submit"
					>
						{busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
						{busy ? "导入中…" : "开始导入"}
					</Button>
				</div>
			</form>

			{result && <CodexImportResultSummary result={result} />}
		</div>
	);
}
