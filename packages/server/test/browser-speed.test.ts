import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { BrowserFrameStream } from "../src/browser-frames.ts";
import { BrowserPages, type RegisteredBrowserPage } from "../src/browser-pages.ts";
import type { BrowserFrame } from "@pi-assistant/shared";

const tick = () => new Promise<void>(r => setImmediate(r));
function fixture() {
 const cdp = new EventEmitter() as EventEmitter & { send: (name: string) => Promise<any>; detach: () => Promise<void> };
 let metrics = 0, width = 1280, height = 860;
 cdp.send = async name => { if (name === "Page.getLayoutMetrics") { metrics++; return { cssLayoutViewport: { clientWidth: width, clientHeight: height } }; } };
 cdp.detach = async () => {};
 const page = new EventEmitter() as any, main = {};
 page.mainFrame = () => main; page.context = () => ({ newCDPSession: async () => cdp });
 const record = { page, identity: { runtimeId: "r", contextId: "c", pageId: "p", generation: 1 } } as RegisteredBrowserPage;
 const stream = new BrowserFrameStream(record);
 const emit = (w = width, h = height) => cdp.emit("Page.screencastFrame", { sessionId: 1, data: "jpeg", metadata: { deviceWidth: w, deviceHeight: h, offsetTop: 0, pageScaleFactor: 1 } });
 return { stream, record, cdp, page, main, emit, metrics: () => metrics, dimensions: (w: number,h: number) => { width=w; height=h; } };
}
test("已确认同尺寸帧仅保留最近8帧，未ACK/尺寸错误/导航/代际及断线拒绝", async () => {
 const f = fixture(), frames: BrowserFrame[] = [], id = await f.stream.subscribe(x => frames.push(x));
 try {
  for (let i=0;i<10;i++) {
   f.emit(); const last = frames.at(-1)!;
   assert.throws(() => f.stream.check(id,last,last.seq), /尚未确认/);
   f.stream.ack(id,last,last.seq,last.width,last.height);
  }
  for (const frame of frames.slice(-8)) assert.equal(f.stream.check(id,frame,frame.seq),frame);
  assert.throws(() => f.stream.check(id,frames[0],frames[0].seq), /尚未确认/);
  const old = frames.at(-1)!;
  f.emit(1000,700); assert.throws(() => f.stream.check(id,old,old.seq), /尚未确认/);
  f.emit(); const current = frames.at(-1)!; f.stream.ack(id,current,current.seq,current.width,current.height);
  f.record.identity.generation++; assert.throws(() => f.stream.check(id,current,current.seq), /尚未确认/);
  f.page.emit("framenavigated",f.main); await tick(); f.emit();
  const nav = frames.at(-1)!; f.stream.ack(id,nav,nav.seq,nav.width,nav.height);
  f.dimensions(1000,700); await f.stream.resize(1000,700);
  assert.throws(() => f.stream.check(id,nav,nav.seq), /尚未确认/);
  f.stream.unsubscribe(id); assert.throws(() => f.stream.check(id,nav,nav.seq), /尚未确认/);
 } finally { await f.stream.dispose(); }
});
test("布局校验默认实时，短窗复用；frameResized/resize/导航和CDP切换立即失效", async () => {
 const f = fixture(), id = await f.stream.subscribe(() => {});
 try {
  await f.stream.validateLayout(); await f.stream.validateLayout(); assert.equal(f.metrics(),2);
  await f.stream.validateLayout({maxAgeMs:400}); assert.equal(f.metrics(),2);
  f.cdp.emit("Page.frameResized"); await tick(); assert.equal(f.metrics(),3);
  await f.stream.validateLayout({maxAgeMs:400}); assert.equal(f.metrics(),3);
  f.page.emit("framenavigated",f.main); await tick();
  await f.stream.validateLayout({maxAgeMs:400}); assert.equal(f.metrics(),4);
  f.dimensions(1000,700); await f.stream.resize(1000,700);
  await f.stream.validateLayout({maxAgeMs:400}); assert.equal(f.metrics(),5);
  f.stream.unsubscribe(id); await f.stream.subscribe(() => {});
  await f.stream.validateLayout({maxAgeMs:400}); assert.equal(f.metrics(),6);
  f.dimensions(900,600); await assert.rejects(f.stream.validateLayout(),/尺寸已变化/);
 } finally { await f.stream.dispose(); }
});
test("BrowserPages 新页、popup、选页、主帧导航、关闭、invalidate通知且退订干净", async () => {
 const ctx = new EventEmitter() as any, main = {};
 const page = (opener: any = null) => {
  const p = new EventEmitter() as any;
  p.context=()=>ctx; p.isClosed=()=>false; p.mainFrame=()=>main; p.opener=async()=>opener; return p;
 };
 ctx.newPage = async()=>page();
 const pages = new BrowserPages("fake",{context:async()=>({ctx,runtimeId:"r"}),isolated:async()=>ctx,paused:()=>false});
 let changes=0; const off=pages.subscribe(()=>changes++);
 const first: any = await pages.newPage(); assert.equal(changes,1);
 pages.select(first); assert.equal(changes,2);
 first.emit("framenavigated",{}); assert.equal(changes,2);
 first.emit("framenavigated",main); assert.equal(changes,3);
 const popup=page(first); ctx.emit("page",popup); await tick(); assert.equal(changes,4);
 popup.emit("close"); assert.equal(changes,5);
 pages.invalidate(); assert.equal(changes,6);
 off(); await pages.newPage(); pages.invalidate(); assert.equal(changes,6);
});
