import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserFrameState, decodeBrowserFrame, drawBrowserFrame, resizeBrowserCanvas } from "../apps/web/src/browser-frame.ts";
import { createBrowserWheel } from "../apps/web/src/browser-wheel.ts";

const frame = (extra = {}) => ({ type: "frame", runtimeId: "r", contextId: "c", pageId: "p", generation: 1, seq: 1, width: 1280, height: 860, data: "", ...extra });
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function wheelFixture() {
	let serial = 0;
	const timers = new Map(), calls = [], errors = [], completions = [];
	const lane = createBrowserWheel(delta => {
		calls.push(delta);
		return new Promise((resolve, reject) => completions.push({ resolve, reject }));
	}, e => errors.push(e.message), fn => { timers.set(++serial, fn); return serial; }, id => timers.delete(id));
	lane.setReady(true); lane.setEnabled(true);
	return { lane, calls, errors, completions, flush() { const list = [...timers.values()]; timers.clear(); for (const fn of list) fn(); } };
}
test("画布同尺寸不触碰 backing store，只设置变化的维度", () => {
	let width = 1280, height = 860, writes = 0;
	const canvas = { get width() { return width; }, set width(v) { writes++; width = v; }, get height() { return height; }, set height(v) { writes++; height = v; } };
	resizeBrowserCanvas(canvas, 1280, 860); assert.equal(writes, 0);
	resizeBrowserCanvas(canvas, 640, 480); assert.equal(writes, 2);
	resizeBrowserCanvas(canvas, 640, 480); assert.equal(writes, 2);
	resizeBrowserCanvas(canvas, 640, 860); assert.equal(writes, 3);
});
test("同 identity 同尺寸连续绘制保留已确认 seq，新 drawn 才推进；错误确认不放行", () => {
	const s = createBrowserFrameState(), first = frame(), next = frame({ seq: 2 });
	assert.equal(s.receive(first), true); s.display(first);
	assert.equal(s.drawn, null); assert.equal(s.confirm(first), first);
	assert.equal(s.receive(next), false); s.display(next);
	assert.equal(s.drawn, first);
	assert.equal(s.confirm({ ...next, generation: 2 }), null);
	assert.equal(s.confirm(first), null); assert.equal(s.drawn, first);
	assert.equal(s.confirm(next), next); assert.equal(s.drawn.seq, 2);
});
test("页面/运行环境/文档代际/尺寸变化在解码前失效；断线不保留已确认帧", () => {
	for (const change of [{ pageId: "other" }, { contextId: "other" }, { runtimeId: "other" }, { generation: 2 }, { width: 640 }, { height: 480 }]) {
		const s = createBrowserFrameState(), first = frame(), next = frame({ ...change, seq: 2 });
		s.receive(first); s.display(first); s.confirm(first);
		assert.equal(s.receive(next), true); assert.equal(s.drawn, null);
		s.display(first); assert.equal(s.confirm(first), null);
		s.display(next); s.confirm(next); s.clear();
		assert.equal(s.drawn, null); assert.equal(s.frame, null); assert.equal(s.confirm(next), null);
	}
});
test("bitmap 绘制成功/过期/尺寸错误/绘制失败均 close，不绘制过期结果", () => {
	let closed = 0, painted = 0;
	const decoded = () => ({ source: {}, width: 1280, height: 860, close() { closed++; } });
	const canvas = { width: 1280, height: 860, getContext: () => ({ drawImage() { painted++; } }) };
	assert.equal(drawBrowserFrame(canvas, decoded(), frame(), false), false);
	assert.equal(painted, 0); assert.equal(closed, 1);
	assert.equal(drawBrowserFrame(canvas, decoded(), frame(), true), true);
	assert.equal(painted, 1); assert.equal(closed, 2);
	assert.throws(() => drawBrowserFrame(canvas, decoded(), frame({ width: 1 }), true), /尺寸/);
	assert.equal(closed, 3);
	canvas.getContext = () => ({ drawImage() { throw new Error("draw failed"); } });
	assert.throws(() => drawBrowserFrame(canvas, decoded(), frame(), true), /draw failed/);
	assert.equal(closed, 4);
});
test("JPEG 首选 bitmap，失败或缺失回退 Image，释放位图资源", async () => {
	const bitmap = globalThis.createImageBitmap, Image = globalThis.Image;
	let closes = 0, fallback = 0;
	try {
		globalThis.createImageBitmap = async blob => { assert.equal(blob.type, "image/jpeg"); return { width: 2, height: 3, close() { closes++; } }; };
		const decoded = await decodeBrowserFrame("AA=="); assert.equal(decoded.width, 2); decoded.close(); assert.equal(closes, 1);
		globalThis.Image = class { naturalWidth = 4; naturalHeight = 5; set src(value) { if (value) { fallback++; this.onload(); } } };
		for (const impl of [undefined, async () => { throw new Error("unsupported"); }]) {
			globalThis.createImageBitmap = impl;
			const d = await decodeBrowserFrame("AA=="); assert.equal(d.width, 4); d.close();
		}
		assert.equal(fallback, 2);
	} finally { globalThis.createImageBitmap = bitmap; globalThis.Image = Image; }
});
test("5 次 120 合并 600；在途继续积累；正负夹紧，零不发送", async () => {
	const f = wheelFixture();
	for (let i = 0; i < 5; i++) f.lane.wheel(120);
	assert.deepEqual(f.calls, []); f.flush(); assert.deepEqual(f.calls, [600]);
	for (let i = 0; i < 5; i++) f.lane.wheel(1000);
	f.flush(); assert.deepEqual(f.calls, [600]);
	f.completions.shift().resolve(); await tick(); assert.deepEqual(f.calls, [600, 3000]);
	f.lane.wheel(-9000); f.flush(); f.completions.shift().resolve(); await tick();
	assert.deepEqual(f.calls, [600, 3000, -3000]);
	f.completions.shift().resolve(); await tick();
	f.lane.wheel(120); f.lane.wheel(-120); f.flush(); assert.equal(f.calls.length, 3);
});
test("断线/切页/失权/暂停/失败清除队列，旧请求完成不会重放", async () => {
	for (const reason of ["断线", "切页", "失权", "暂停", "画面失效"]) {
		const f = wheelFixture();
		f.lane.wheel(120); f.flush(); f.lane.wheel(600);
		f.lane.clear(new Error(reason)); f.lane.setEnabled(false);
		f.flush(); f.completions.shift().resolve(); await tick();
		f.lane.setEnabled(true); f.flush(); assert.deepEqual(f.calls, [120], reason);
	}
	const f = wheelFixture(); f.lane.wheel(120); f.flush(); f.lane.wheel(600);
	f.completions.shift().reject(new Error("failed")); await tick(); f.flush();
	assert.deepEqual(f.calls, [120]); assert.deepEqual(f.errors, ["failed"]);
});
test("普通点击与滚轮串行，普通操作到来丢弃未发滚轮，表面失效时暂不冲刷", async () => {
	const f = wheelFixture(); let click = 0, finish;
	f.lane.wheel(120); f.flush(); f.lane.wheel(600);
	const normal = f.lane.run(() => { click++; return new Promise(resolve => { finish = resolve; }); });
	f.flush(); assert.equal(click, 0);
	f.completions.shift().resolve(); await tick(); assert.equal(click, 1); assert.deepEqual(f.calls, [120]);
	f.lane.wheel(240); f.flush(); assert.equal(f.calls.length, 1);
	f.lane.setReady(false); finish(); await normal; await tick(); assert.equal(f.calls.length, 1);
	f.lane.setReady(true); assert.deepEqual(f.calls, [120, 240]); f.completions.shift().resolve(); await tick();
});
test("清空同时拒绝尚未发送的普通请求，防断线后迟到提交", async () => {
	const f = wheelFixture(); let invoked = false;
	f.lane.setReady(false);
	const request = f.lane.run(async () => { invoked = true; });
	f.lane.clear(); await assert.rejects(request, /取消/);
	f.lane.setReady(true); assert.equal(invoked, false);
});
