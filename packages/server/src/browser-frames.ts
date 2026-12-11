import { randomUUID } from "node:crypto";
import type { CDPSession } from "playwright-core";
import { sameBrowserIdentity, type BrowserFrame, type BrowserIdentity } from "@pi-assistant/shared";
import type { RegisteredBrowserPage } from "./browser-pages.ts";

/** 只读取 JPEG 段头，不解码像素；截断、无 SOF 或非法段长度均拒绝。 */
export function jpegDimensions(base64: string): { width: number; height: number } | null {
	return jpegDimensionsBuffer(Buffer.from(base64,"base64"));
}
export function jpegDimensionsBuffer(buf:Buffer): {width:number;height:number}|null {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
	let pos = 2;
	while (pos < buf.length) {
		if (buf[pos++] !== 0xff) return null;
		while (buf[pos] === 0xff) pos++;
		const marker = buf[pos++];
		if (marker === undefined || marker === 0xd9 || marker === 0xda) return null;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (pos + 2 > buf.length) return null;
		const len = buf.readUInt16BE(pos);
		if (len < 2 || pos + len > buf.length) return null;
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
			if (len < 8) return null;
			const height = buf.readUInt16BE(pos + 3), width = buf.readUInt16BE(pos + 5);
			return width && height ? { width, height } : null;
		}
		pos += len;
	}
	return null;
}

export function encodeBinaryBrowserFrame(frame:BrowserFrame,jpeg:Buffer):Buffer {
 const {data:_data,...header}=frame;
 const headBuf=Buffer.from(JSON.stringify(header),"utf8"),lenBuf=Buffer.allocUnsafe(4);
 lenBuf.writeUInt32BE(headBuf.length,0);
 return Buffer.concat([lenBuf,headBuf,jpeg]);
}
interface Viewer { send(frame: BrowserFrame,jpeg:Buffer): void; waiting?: BrowserFrame; confirmed: BrowserFrame[]; pending?: BrowserFrame }
/** 每个 Page 一个 CDP 流；浏览器 ACK 立即释放，慢查看者仅保留最新帧。 */
export class BrowserFrameStream {
	private viewers = new Map<string, Viewer>();
	private cdp?: CDPSession;
	private seq = 0;
	private serial = 0;
	private starting: Promise<void> | null = null;
	private streamIdentity?: BrowserIdentity;
	private repaint?: ReturnType<typeof setTimeout>;
	private repaintCount = 0;
	private latest?: BrowserFrame;
 private latestJpeg?: Buffer;
 private frameJpegs=new WeakMap<BrowserFrame,Buffer>();
	private width = 1280;
	private height = 860;
	private lastLayoutVerifiedAt = 0;
	private layoutEpoch = 0;
	private invalidateFrames() {
		this.lastLayoutVerifiedAt = 0; this.layoutEpoch++; this.latest = undefined; this.latestJpeg=undefined;
		for (const v of this.viewers.values()) { v.waiting = v.pending = undefined; v.confirmed = []; }
	}
	constructor(readonly record: RegisteredBrowserPage) {
		record.page.on("framenavigated", this.navigated);
		record.page.once("close", () => { void this.dispose(); });
	}
	private navigated = (frame: import("playwright-core").Frame) => { if (frame === this.record.page.mainFrame()) void this.restart().catch(() => {}); };
	private async restart() {
		this.serial++; this.streamIdentity = undefined; this.repaintCount = 0;
		clearTimeout(this.repaint); this.repaint = undefined;
		this.invalidateFrames();
		if (this.viewers.size) await this.start();
	}
	private start(): Promise<void> {
		if (this.starting) return this.starting;
		const serial = this.serial;
		this.starting = (async () => {
			let cdp = this.cdp;
			if (cdp) {
				try { await this.configure(cdp, serial); return; }
				catch { this.streamIdentity = undefined; this.cdp = undefined; await cdp.detach().catch(() => {}); }
			}
			if (serial !== this.serial || !this.viewers.size) return;
			cdp = await this.record.page.context().newCDPSession(this.record.page);
			if (serial !== this.serial || !this.viewers.size) { await cdp.detach(); return; }
			this.cdp = cdp;
			this.bind(cdp);
			try { await cdp.send("Page.enable"); await this.configure(cdp, serial); }
			catch (e) { if (this.cdp === cdp) this.cdp = undefined; await cdp.detach().catch(() => {}); throw e; }
		})().finally(async () => {
			this.starting = null;
			if (serial !== this.serial && this.viewers.size) await this.start();
		});
		return this.starting;
	}
	private async configure(cdp: CDPSession, serial: number) {
		this.streamIdentity = undefined;
		await cdp.send("Page.stopScreencast").catch(() => {});
		await cdp.send("Emulation.setDeviceMetricsOverride", { width: this.width, height: this.height, deviceScaleFactor: 1, mobile: false });
		await cdp.send("Emulation.setVisibleSize", { width: this.width, height: this.height });
		if (this.cdp !== cdp || serial !== this.serial || !this.viewers.size) return;
		this.streamIdentity = { ...this.record.identity };
		await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: this.width, maxHeight: this.height, everyNthFrame: 1 });
	}
	private bind(cdp: CDPSession) {
		cdp.on("Page.frameResized", () => { if (this.cdp !== cdp) return; this.invalidateFrames(); void this.validateLayout().catch(() => {}); });
		cdp.on("Page.screencastFrame", (event) => {
			void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
			const identity = this.streamIdentity;
			if (this.cdp !== cdp || !identity || !sameBrowserIdentity(identity, this.record.identity)) return;
			const jpeg=Buffer.from(event.data,"base64");
			const m = event.metadata, pixels = jpegDimensionsBuffer(jpeg);
			if (m.deviceWidth !== this.width || m.deviceHeight !== this.height || m.offsetTop !== 0 || m.pageScaleFactor !== 1 ||
				!pixels || pixels.width !== this.width || pixels.height !== this.height) {
				this.invalidateFrames(); this.scheduleRepaint(cdp);
				return;
			}
			clearTimeout(this.repaint); this.repaint = undefined;
			const frame: BrowserFrame = { ...identity, type: "frame", seq: ++this.seq, width: this.width, height: this.height, data: event.data };
			this.latest = frame; this.latestJpeg=jpeg; this.frameJpegs.set(frame,jpeg);
			for (const v of this.viewers.values()) this.offer(v, frame);
		});
	}
	private scheduleRepaint(cdp: CDPSession) {
		if (this.repaint || this.repaintCount >= 2) return;
		const serial = this.serial;
		this.repaintCount++;
		this.repaint = setTimeout(() => {
			this.repaint = undefined;
			if (serial === this.serial && this.cdp === cdp && this.viewers.size) void this.start().catch(() => {});
		}, 80);
		this.repaint.unref?.();
	}
	private offer(v: Viewer, frame: BrowserFrame, jpeg=this.frameJpegs.get(frame)!) {
		if (v.waiting) { v.pending = frame; return; }
		v.waiting = frame;
		v.send(frame,jpeg);
	}
	async subscribe(send: Viewer["send"]) {
		const id = randomUUID(), viewer: Viewer = { send, confirmed: [] };
		this.viewers.set(id, viewer);
		try { await this.startIfNeeded(); if (this.latest && !viewer.waiting) this.offer(viewer, this.latest,this.latestJpeg!); }
		catch (e) { this.viewers.delete(id); throw e; }
		return id;
	}
	private async startIfNeeded() { if (!this.cdp) await this.start(); }
	ack(id: string, identity: BrowserIdentity, seq: number, width: number, height: number): boolean {
		const v = this.viewers.get(id), f = v?.waiting, current = this.record.identity;
		if (!v || identity.runtimeId !== current.runtimeId || identity.contextId !== current.contextId || identity.pageId !== current.pageId) throw new Error("旧画面已失效，请等待新画面绘制");
		// 导航/重连期间在途的旧 ACK 不改变背压或确认状态，也不把正常连接踢掉。
		if (!f || !sameBrowserIdentity(identity, current) || !sameBrowserIdentity(f, current) || f.seq !== seq) return false;
		if (f.width !== width || f.height !== height) throw new Error("旧画面已失效，请等待新画面绘制");
		v.confirmed = [...v.confirmed.filter(old => sameBrowserIdentity(old, f) && old.width === f.width && old.height === f.height), f].slice(-8);
		v.waiting = undefined;
		// 先让路由回送绘制确认，再发下一帧，避免动画页面永远追不上确认。
		if (v.pending) setImmediate(() => {
			if (!this.viewers.has(id) || v.waiting || !v.pending) return;
			const next = v.pending; v.pending = undefined;
			if (sameBrowserIdentity(next, this.record.identity)) this.offer(v, next);
		});
		return true;
	}
	check(id: string, identity: BrowserIdentity, seq: number) {
		const f = this.viewers.get(id)?.confirmed.find(frame => frame.seq === seq);
		if (!f || f.width !== this.width || f.height !== this.height || !sameBrowserIdentity(f, identity) || !sameBrowserIdentity(f, this.record.identity)) throw new Error("画面尚未确认或已经变化，请等待当前画面");
		return f;
	}
	async validateLayout({ maxAgeMs = 0 }: { maxAgeMs?: number } = {}) {
		const cdp = this.cdp, epoch = this.layoutEpoch;
		if (!cdp) throw new Error("查看连接已断开");
		if (maxAgeMs > 0 && this.lastLayoutVerifiedAt > 0 && Date.now() - this.lastLayoutVerifiedAt < maxAgeMs) return;
		const metrics = await cdp.send("Page.getLayoutMetrics");
		if (this.cdp !== cdp || epoch !== this.layoutEpoch) throw new Error("网页画面正在更新");
		const layout = metrics.cssLayoutViewport;
		if (layout.clientWidth !== this.width || layout.clientHeight !== this.height) {
			this.record.identity.generation++;
			await this.restart();
			throw new Error("网页尺寸已变化，请等待新画面绘制后再操作");
		}
		this.lastLayoutVerifiedAt = Date.now();
	}
	async resize(width: number, height: number) {
		if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || width > 1920 || height < 240 || height > 1440) throw new Error("网页尺寸不受支持");
		this.width = width; this.height = height;
		this.record.identity.generation++;
		await this.restart();
	}
	unsubscribe(id: string) {
		this.viewers.delete(id);
		if (!this.viewers.size) { clearTimeout(this.repaint); this.repaint = undefined; this.streamIdentity = undefined; this.serial++; this.invalidateFrames(); const cdp = this.cdp; this.cdp = undefined; void cdp?.detach().catch(() => {}); }
	}
	async dispose() {
		this.record.page.off("framenavigated", this.navigated);
		clearTimeout(this.repaint); this.repaint = undefined; this.streamIdentity = undefined;
		this.viewers.clear(); this.serial++; this.invalidateFrames();
		const cdp = this.cdp; this.cdp = undefined;
		await cdp?.detach().catch(() => {});
	}
	get viewerCount() { return this.viewers.size; }
}
const streams = new WeakMap<RegisteredBrowserPage, BrowserFrameStream>();
export function browserFrames(record: RegisteredBrowserPage) {
	let stream = streams.get(record);
	if (!stream) { stream = new BrowserFrameStream(record); streams.set(record, stream); }
	return stream;
}
