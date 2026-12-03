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

/** JPEG 二进制不是 UTF-8；兼容 Safari 15.4，bitmap 不可用/解码失败时回退 Image。 */
export async function decodeBrowserFrame(data: string): Promise<DecodedBrowserFrame> {
	if (typeof createImageBitmap === "function") {
		try {
			const raw = atob(data), bytes = new Uint8Array(raw.length);
			for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
			const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
			return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
		} catch { /* WKWebView 不支持此 JPEG 解码时沿用 Image。 */ }
	}
	return new Promise((resolve, reject) => {
		const image = new Image();
		image.onload = () => resolve({ source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => { image.onload = image.onerror = null; image.src = ""; } });
		image.onerror = () => reject(new Error("网页画面解码失败，请重新连接"));
		image.src = `data:image/jpeg;base64,${data}`;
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
