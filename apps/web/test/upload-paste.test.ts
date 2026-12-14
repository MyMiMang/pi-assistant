import assert from "node:assert/strict";
import { test } from "node:test";
import { pasteFiles } from "../src/components/Attachments.tsx";
import { uploadChunks } from "../src/upload.ts";

function installMockFetch(handler: (url: string, init: RequestInit) => Promise<Response>) {
	const origFetch = globalThis.fetch;
	const origLoc = (globalThis as any).location;
	if (!origLoc) (globalThis as any).location = { origin: "http://127.0.0.1:1" };
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {})) as typeof fetch;
	return () => {
		globalThis.fetch = origFetch;
		if (!origLoc) delete (globalThis as any).location;
	};
}

test("uploadChunks：PUT 请求体为 Uint8Array 且跨块字节与原文件完全一致", async () => {
	const src = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	const file = new File([src], "demo.bin", { type: "application/octet-stream" });
	const received = new Uint8Array(src.length);
	const bodies: unknown[] = [];
	const progress: number[] = [];

	const restore = installMockFetch(async (url, init) => {
		if (init.method === "POST") {
			return new Response(JSON.stringify({ uploadId: "up-1" }), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (init.method === "PUT") {
			assert.ok(init.body instanceof Uint8Array, "PUT body 必须是 Uint8Array（避免 WKWebView 吞 Blob.slice）");
			bodies.push(init.body);
			const u = new URL(url, "http://127.0.0.1:1");
			const offset = Number(u.searchParams.get("offset"));
			received.set(init.body, offset);
			const nextOffset = offset + init.body.byteLength;
			const done = nextOffset === src.length;
			return new Response(
				JSON.stringify({ offset: nextOffset, ...(done ? { file: { fileId: "f1", name: file.name, mime: file.type, size: file.size } } : {}) }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		throw new Error(`unexpected ${init.method} ${url}`);
	});

	try {
		const res = await uploadChunks("/api/agents/a1/upload", file, (c) => progress.push(c), undefined, 4);
		assert.equal(res.fileId, "f1");
		assert.equal(bodies.length, 3);
		assert.deepEqual(received, src);
		assert.deepEqual(progress, [0, 4, 8, 10]);
	} finally {
		restore();
	}
});

test("uploadChunks：分块 PUT 超时后中断、调用 DELETE 清理会话并抛出清晰中文错误", async () => {
	const file = new File([new Uint8Array([11, 22, 33, 44])], "shot.png", { type: "image/png" });
	const deleted: string[] = [];
	let putAborted = false;

	const restore = installMockFetch(async (url, init) => {
		if (init.method === "POST") {
			return new Response(JSON.stringify({ uploadId: "up-timeout" }), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (init.method === "PUT") {
			return await new Promise<Response>((_, reject) => {
				init.signal?.addEventListener("abort", () => {
					putAborted = true;
					reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
				}, { once: true });
			});
		}
		if (init.method === "DELETE") {
			deleted.push(url);
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		}
		throw new Error(`unexpected ${init.method} ${url}`);
	});

	try {
		await assert.rejects(
			() => uploadChunks("/api/agents/a1/upload", file, undefined, undefined, 4, { createTimeoutMs: 500, chunkTimeoutMs: 40 }),
			/上传超时，请重试/,
		);
		assert.equal(putAborted, true, "超时应主动中止挂起的 PUT 请求");
		assert.deepEqual(deleted, ["/api/agents/a1/upload/up-timeout"], "超时失败后必须调用 DELETE 清理会话");
	} finally {
		restore();
	}
});

test("uploadChunks：POST 创建会话超时后抛出清晰中文错误且不悬挂", async () => {
	const file = new File([new Uint8Array([1, 2])], "a.png", { type: "image/png" });
	const restore = installMockFetch(async (_url, init) => {
		return await new Promise<Response>((_, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
		});
	});
	try {
		await assert.rejects(
			() => uploadChunks("/api/agents/a1/upload", file, undefined, undefined, 4, { createTimeoutMs: 40, chunkTimeoutMs: 500 }),
			/上传超时，请重试/,
		);
	} finally {
		restore();
	}
});

test("pasteFiles：在 paste 同步调用栈内立刻启动 arrayBuffer() 脱离剪贴板句柄，支持 items 兜底与失败报错", async () => {
	// 1. 模拟 WebKit 惰性剪贴板 File：仅在 paste 同步栈内第一次 arrayBuffer() 有效，返回后句柄失效
	const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
	let syncWindowOpen = true;
	let readCalls = 0;
	const lazyFile = new File([payload], "image.png", { type: "image/png" });
	Object.defineProperty(lazyFile, "arrayBuffer", {
		value() {
			readCalls += 1;
			if (!syncWindowOpen) return Promise.reject(new Error("clipboard handle expired"));
			return Promise.resolve(payload.buffer.slice(0));
		},
	});

	let prevented = false;
	const received: File[] = [];
	const errors: string[] = [];
	const done = pasteFiles(
		{
			clipboardData: { files: [lazyFile], items: [] } as unknown as DataTransfer,
			preventDefault: () => { prevented = true; },
		},
		(fs) => received.push(...fs),
		(msg) => errors.push(msg),
	);
	// 立刻关闭同步窗口：若未在同步栈调用 arrayBuffer() 则必失败
	syncWindowOpen = false;
	assert.equal(prevented, true, "有文件时应立即 preventDefault");
	assert.equal(readCalls, 1, "必须在 paste 同步调用栈内立即触发 arrayBuffer()");
	await done;
	assert.deepEqual(errors, []);
	assert.equal(received.length, 1);
	assert.match(received[0].name, /^粘贴的图片-\d+\.png$/);
	assert.deepEqual(new Uint8Array(await received[0].arrayBuffer()), payload, "脱离句柄后的独立 File 仍可读出完整字节");

	// 2. clipboardData.files 为空时兜底从 clipboardData.items 提取 kind === "file"
	const itemBytes = new Uint8Array([7, 8, 9]);
	const itemFile = new File([itemBytes], "clip.jpg", { type: "image/jpeg" });
	const fromItems: File[] = [];
	await pasteFiles(
		{
			clipboardData: {
				files: [],
				items: [
					{ kind: "string", getAsFile: () => null },
					{ kind: "file", getAsFile: () => itemFile },
				],
			} as unknown as DataTransfer,
			preventDefault: () => {},
		},
		(fs) => fromItems.push(...fs),
	);
	assert.equal(fromItems.length, 1);
	assert.equal(fromItems[0].name, "clip.jpg");
	assert.deepEqual(new Uint8Array(await fromItems[0].arrayBuffer()), itemBytes);

	// 3. 剪贴板读取超时时，通过 onError 提示清晰中文错误，不卡 0%
	const hangingFile = new File([new Uint8Array([1])], "image.png", { type: "image/png" });
	Object.defineProperty(hangingFile, "arrayBuffer", { value: () => new Promise<ArrayBuffer>(() => {}) });
	const addedOnTimeout: File[] = [];
	const timeoutErrors: string[] = [];
	await pasteFiles(
		{
			clipboardData: { files: [hangingFile], items: [] } as unknown as DataTransfer,
			preventDefault: () => {},
		},
		(fs) => addedOnTimeout.push(...fs),
		{ timeoutMs: 30, onError: (m) => timeoutErrors.push(m) },
	);
	assert.equal(addedOnTimeout.length, 0);
	assert.equal(timeoutErrors.length, 1);
	assert.match(timeoutErrors[0], /读取剪贴板图片失败/);
});
