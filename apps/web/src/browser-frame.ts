import { sameBrowserIdentity, type BrowserFrame, type BrowserIdentity } from "@pi-assistant/shared";

export const sameBrowserSurface = (a: BrowserFrame, b: BrowserFrame) =>
	sameBrowserIdentity(a, b) && a.width === b.width && a.height === b.height;

/** 收帧、真正绘制、服务端确认分开；同尺寸动画不能作废上一张已确认画面。 */
export function createBrowserFrameState() {
	let incoming: BrowserFrame | null = null, frame: BrowserFrame | null = null, drawn: BrowserFrame | null = null;
	return {
		get frame() { return frame; },
		get drawn() { return drawn; },
		receive(next: BrowserFrame) {
			const changed = !incoming || !sameBrowserSurface(incoming, next);
			if (changed) frame = drawn = null;
			incoming = next;
			return changed;
		},
		display(next: BrowserFrame) { if (incoming === next) frame = next; },
		confirm(identity: BrowserIdentity & { seq: number }) {
			if (frame?.seq !== identity.seq || !sameBrowserIdentity(frame, identity)) return null;
			drawn = frame;
			return drawn;
		},
		matches(identity: BrowserIdentity) { return !incoming || sameBrowserIdentity(incoming, identity); },
		clear() { incoming = frame = drawn = null; },
	};
}

/** 设置相同尺寸也会销毁 backing store，所以逐维判断，避免重复清屏。 */
export function resizeBrowserCanvas(canvas: Pick<HTMLCanvasElement, "width" | "height">, width: number, height: number) {
	if (canvas.width !== width) canvas.width = width;
	if (canvas.height !== height) canvas.height = height;
}
export interface DecodedBrowserFrame { source: CanvasImageSource; width: number; height: number; close(): void }

const utf8 = new TextDecoder();

/** 解析二进制网页帧：[uint32 BE headerLen][UTF-8 JSON header][原始 JPEG 字节]。 */
export function parseBinaryBrowserFrame(buf: ArrayBuffer): { frame: BrowserFrame; jpeg: Uint8Array } | null {
	if (!(buf instanceof ArrayBuffer) || buf.byteLength < 6) return null;
	const headerLen = new DataView(buf).getUint32(0, false);
	if (headerLen <= 0 || headerLen > 65536 || 4 + headerLen >= buf.byteLength) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8.decode(new Uint8Array(buf, 4, headerLen)));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const h = parsed as Record<string, unknown>;
	if (
		h.type !== "frame" ||
		typeof h.runtimeId !== "string" ||
		typeof h.contextId !== "string" ||
		typeof h.pageId !== "string" ||
		typeof h.generation !== "number" ||
		!Number.isFinite(h.generation) ||
		typeof h.seq !== "number" ||
		!Number.isFinite(h.seq) ||
		typeof h.width !== "number" ||
		!Number.isFinite(h.width) ||
		h.width <= 0 ||
		typeof h.height !== "number" ||
		!Number.isFinite(h.height) ||
		h.height <= 0
	) {
		return null;
	}
	return {
		frame: {
			type: "frame",
			runtimeId: h.runtimeId,
			contextId: h.contextId,
			pageId: h.pageId,
			generation: h.generation,
			seq: h.seq,
			width: h.width,
			height: h.height,
			data: "",
		},
		jpeg: new Uint8Array(buf, 4 + headerLen),
	};
}

function toJpegBlob(data: string | Uint8Array): Blob {
	if (typeof data === "string") {
		const raw = atob(data), bytes = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
		return new Blob([bytes], { type: "image/jpeg" });
	}
	const bytes: Uint8Array<ArrayBuffer> = data.buffer instanceof ArrayBuffer ? (data as Uint8Array<ArrayBuffer>) : new Uint8Array(data);
	return new Blob([bytes], { type: "image/jpeg" });
}

/** JPEG 二进制直接构造 Blob 跳过 base64；兼容 Safari 15.4，bitmap 不可用/解码失败时回退 Image 并安全释放 Blob URL。 */
export async function decodeBrowserFrame(data: string | Uint8Array): Promise<DecodedBrowserFrame> {
	const blob = typeof data !== "string" || typeof createImageBitmap === "function" ? toJpegBlob(data) : null;
	if (blob && typeof createImageBitmap === "function") {
		try {
			const bitmap = await createImageBitmap(blob);
			return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
		} catch { /* WKWebView 不支持此 JPEG 解码时沿用 Image。 */ }
	}
	return new Promise((resolve, reject) => {
		const image = new Image();
		const blobUrl = typeof data !== "string" && blob && typeof URL?.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
		let revoked = false;
		const cleanup = () => {
			image.onload = image.onerror = null;
			image.src = "";
			if (blobUrl && !revoked) {
				revoked = true;
				URL.revokeObjectURL(blobUrl);
			}
		};
		image.onload = () => resolve({ source: image, width: image.naturalWidth, height: image.naturalHeight, close: cleanup });
		image.onerror = () => {
			cleanup();
			reject(new Error("网页画面解码失败，请重新连接"));
		};
		if (blobUrl) image.src = blobUrl;
		else if (typeof data === "string") image.src = `data:image/jpeg;base64,${data}`;
		else {
			cleanup();
			reject(new Error("网页画面解码失败，请重新连接"));
		}
	});
}

/** 竞态过期、尺寸错误、无 context、绘制抛错都释放 bitmap。 */
export function drawBrowserFrame(canvas: HTMLCanvasElement | null, decoded: DecodedBrowserFrame, frame: BrowserFrame, current: boolean) {
	try {
		if (!current || !canvas) return false;
		if (decoded.width !== frame.width || decoded.height !== frame.height) throw new Error("网页画面尺寸不匹配，请重新连接");
		const context = canvas.getContext("2d");
		if (!context) throw new Error("无法绘制网页画面，请重新连接");
		resizeBrowserCanvas(canvas, frame.width, frame.height);
		context.drawImage(decoded.source, 0, 0);
		return true;
	} finally { decoded.close(); }
}
