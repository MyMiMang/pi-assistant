import { MAX_UPLOAD_SIZE, UPLOAD_CHUNK_SIZE } from "@pi-assistant/shared";
import { api, getTargetEpoch } from "./api.ts";
import type { Attachment } from "./types.ts";

/** 只报告服务端确认的字节数；不把网络已发送当成上传成功。 */
export type UploadProgress = (confirmedBytes: number, totalBytes: number) => void;
export type UploadFn = (file: File, onProgress?: UploadProgress, signal?: AbortSignal) => Promise<Attachment>;

export const UPLOAD_CREATE_TIMEOUT_MS = 15_000;
export const UPLOAD_CHUNK_TIMEOUT_MS = 90_000;
const UPLOAD_CLEANUP_TIMEOUT_MS = 10_000;

export interface UploadChunkTimeouts {
	createTimeoutMs?: number;
	chunkTimeoutMs?: number;
}

function createTimeoutScope(timeoutMs: number, external?: AbortSignal) {
	const ctrl = new AbortController();
	let timedOut = false;
	const onExternalAbort = () => ctrl.abort(external?.reason);
	if (external) {
		if (external.aborted) ctrl.abort(external.reason);
		else external.addEventListener("abort", onExternalAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		ctrl.abort(new Error("上传超时，请重试。"));
	}, timeoutMs);
	return {
		signal: ctrl.signal,
		timedOut: () => timedOut,
		dispose: () => {
			clearTimeout(timer);
			external?.removeEventListener("abort", onExternalAbort);
		},
	};
}

/** 将当前分块读成具体内存字节，避免把 Blob.slice() 句柄直接传给 WKWebView fetch(PUT) 卡在 0%。 */
function readChunkBytes(blob: Blob, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", onAbort, { once: true });
		blob.arrayBuffer().then(
			(buf) => {
				signal.removeEventListener("abort", onAbort);
				resolve(new Uint8Array(buf));
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export async function uploadChunks(
	path: string,
	file: File,
	onProgress?: UploadProgress,
	signal?: AbortSignal,
	chunkSize = UPLOAD_CHUNK_SIZE,
	timeouts?: UploadChunkTimeouts,
): Promise<Attachment> {
	if (file.size > MAX_UPLOAD_SIZE) throw new Error("单个文件不能超过 2GB。");
	if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > UPLOAD_CHUNK_SIZE) throw new Error("上传分块大小无效。");
	const createTimeoutMs = timeouts?.createTimeoutMs ?? UPLOAD_CREATE_TIMEOUT_MS;
	const chunkTimeoutMs = timeouts?.chunkTimeoutMs ?? UPLOAD_CHUNK_TIMEOUT_MS;
	signal?.throwIfAborted();
	const epoch = getTargetEpoch();
	let uploadId: string | undefined;
	try {
		// 创建请求不随外部 signal 中断：即便用户此时取消，也先取回编号再清理，避免留下未知会话；仅加超时保护防止永久挂死。
		const createScope = createTimeoutScope(createTimeoutMs);
		let created: { uploadId: string };
		try {
			created = await api<{ uploadId: string }>(path, { method: "POST", json: { name: file.name, size: file.size }, signal: createScope.signal });
		} catch (error) {
			if (createScope.timedOut()) throw new Error("上传超时，请重试。");
			throw error;
		} finally {
			createScope.dispose();
		}
		uploadId = created.uploadId;
		if (!uploadId) throw new Error("创建上传失败，请重试。");
		signal?.throwIfAborted();
		onProgress?.(0, file.size);
		let offset = 0;
		let index = 0;
		do {
			signal?.throwIfAborted();
			const end = Math.min(offset + chunkSize, file.size);
			const chunkScope = createTimeoutScope(chunkTimeoutMs, signal);
			let result: { offset: number; file?: Attachment };
			try {
				const body = await readChunkBytes(file.slice(offset, end), chunkScope.signal);
				result = await api<{ offset: number; file?: Attachment }>(`${path}/${encodeURIComponent(uploadId)}?offset=${offset}&index=${index}`, {
					method: "PUT",
					headers: { "content-type": "application/octet-stream" },
					body,
					signal: chunkScope.signal,
				});
			} catch (error) {
				if (chunkScope.timedOut()) throw new Error("上传超时，请重试。");
				throw error;
			} finally {
				chunkScope.dispose();
			}
			if (result.offset !== end) throw new Error("上传进度校验失败，请重新上传。");
			if (end === file.size && !result.file) throw new Error("文件上传未完成，请重试。");
			if (end < file.size && result.file) throw new Error("文件上传结果异常，请重试。");
			offset = result.offset;
			onProgress?.(offset, file.size);
			if (result.file) return result.file;
			index++;
		} while (offset < file.size);
		throw new Error("文件上传未完成，请重试。");
	} catch (error) {
		if (uploadId && epoch === getTargetEpoch()) {
			const cleanupScope = createTimeoutScope(UPLOAD_CLEANUP_TIMEOUT_MS);
			try {
				await api(`${path}/${encodeURIComponent(uploadId)}`, { method: "DELETE", signal: cleanupScope.signal });
			} catch { /* 清理失败不覆盖原始错误，也不复用已取消的 signal。 */ } finally {
				cleanupScope.dispose();
			}
		}
		throw error;
	}
}

export const upload = (agentId: string, file: File, onProgress?: UploadProgress, signal?: AbortSignal) => uploadChunks(`/api/agents/${agentId}/upload`, file, onProgress, signal);
export const uploadRoom = (roomId: string, file: File, onProgress?: UploadProgress, signal?: AbortSignal) => uploadChunks(`/api/rooms/${roomId}/upload`, file, onProgress, signal);
