import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { BrowserFrameStream, jpegDimensions } from "../src/browser-frames.ts";
import { BrowserPages, type RegisteredBrowserPage } from "../src/browser-pages.ts";
import type { BrowserFrame } from "@pi-assistant/shared";

const tick = () => new Promise<void>(r => setImmediate(r));
function jpeg(w:number,h:number,marker=0xc0) {
 const b=Buffer.from([0xff,0xd8,0xff,marker,0,11,8,0,0,0,0,1,1,0x11,0,0xff,0xd9]);
 b.writeUInt16BE(h,7); b.writeUInt16BE(w,9); return b.toString("base64");
}
function fixture() {
 let cdp = new EventEmitter() as EventEmitter & { send: (name: string) => Promise<any>; detach: () => Promise<void> };
 let metrics = 0, width = 1280, height = 860, created=0, detached=0, fail=false, starts=0;
 const create=()=>{
  cdp=new EventEmitter() as typeof cdp;
  cdp.send = async name => {
   if(name==="Emulation.setVisibleSize"&&fail){fail=false;throw Error("target changed");}
   if(name==="Page.startScreencast")starts++;
   if (name === "Page.getLayoutMetrics") { metrics++; return { cssLayoutViewport: { clientWidth: width, clientHeight: height } }; }
  };
  cdp.detach=async()=>{detached++;}; created++; return cdp;
 };
 const page = new EventEmitter() as any, main = {};
 page.mainFrame = () => main; page.context = () => ({ newCDPSession: async () => create() });
 const record = { page, identity: { runtimeId: "r", contextId: "c", pageId: "p", generation: 1 } } as RegisteredBrowserPage;
 const stream = new BrowserFrameStream(record);
 const emit = (w = width, h = height, pixels = jpeg(w,h)) => cdp.emit("Page.screencastFrame", { sessionId: 1, data: pixels, metadata: { deviceWidth: w, deviceHeight: h, offsetTop: 0, pageScaleFactor: 1 } });
 return { stream, record, get cdp(){return cdp;}, created:()=>created, detached:()=>detached, starts:()=>starts, fail:()=>{fail=true;}, page, main, emit, metrics: () => metrics, dimensions: (w: number,h: number) => { width=w; height=h; } };
}
test("JPEG SOF0/SOF2与APP/填充段解析，截断或非法段拒绝",()=>{
 for(const marker of [0xc0,0xc2]){
  const b=Buffer.from(jpeg(1280,860,marker),"base64");
  assert.deepEqual(jpegDimensions(b.toString("base64")),{width:1280,height:860});
  const prefixed=Buffer.concat([b.subarray(0,2),Buffer.from([0xff,0xe1,0,8,69,120,105,102,0,0,0xff,0xff,0x01]),b.subarray(2)]);
  assert.deepEqual(jpegDimensions(prefixed.toString("base64")),{width:1280,height:860});
  for(let i=0;i<15;i++)assert.equal(jpegDimensions(b.subarray(0,i).toString("base64")),null);
 }
 for(const bytes of [[0xff,0xd8,0xff,0xe0,0,1],[0xff,0xd8,0xff,0xda],[0xff,0xd8,0xff,0xd9],[0xff,0xd8,0xff,0xc4,0,2]])assert.equal(jpegDimensions(Buffer.from(bytes).toString("base64")),null);
 assert.equal(jpegDimensions("not jpeg"),null);
});
test("真实像素错配丢弃；导航复用单监听，失败才重建，静态页补帧有界",async()=>{
 const f=fixture(),frames:BrowserFrame[]=[],id=await f.stream.subscribe(x=>frames.push(x));
 try{
  f.emit(1280,860,jpeg(1280,773)); assert.equal(frames.length,0);
  await new Promise(r=>setTimeout(r,110)); assert.equal(f.starts(),2);
  f.emit(); const frame=frames.at(-1)!;
  assert.equal(f.stream.ack(id,frame,frame.seq,frame.width,frame.height),true);
  for(let i=0;i<3;i++){f.record.identity.generation++;f.page.emit("framenavigated",f.main);await tick();}
  assert.equal(f.created(),1);assert.equal(f.detached(),0);
  assert.equal(f.cdp.listenerCount("Page.screencastFrame"),1);assert.equal(f.cdp.listenerCount("Page.frameResized"),1);
  f.fail();f.page.emit("framenavigated",f.main);await tick();
  assert.equal(f.created(),2);assert.equal(f.detached(),1);
  const starts=f.starts();
  for(let i=0;i<4;i++){f.emit(1280,860,jpeg(1280,773));await new Promise(r=>setTimeout(r,110));}
  assert.equal(f.starts(),starts+2,"同一serial最多补两次");
  f.emit();const next=frames.at(-1)!;assert.equal(f.stream.ack(id,next,next.seq,next.width,next.height),true);
 }finally{await f.stream.dispose();}
});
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
test("导航旧ACK静默忽略，不释放新帧背压；跨页和匹配帧尺寸篡改仍拒绝", async () => {
 const f=fixture(), frames:BrowserFrame[]=[], id=await f.stream.subscribe(x=>frames.push(x));
 try {
  f.emit(); const old=frames.at(-1)!;
  f.record.identity.generation++; f.page.emit("framenavigated",f.main);
  assert.equal(f.stream.ack(id,old,old.seq,old.width,old.height),false);
  await tick(); f.emit(); const current=frames.at(-1)!;
  f.emit(); const count=frames.length;
  assert.equal(f.stream.ack(id,old,old.seq,old.width,old.height),false);
  assert.equal(f.stream.ack(id,current,current.seq+99,current.width,current.height),false);
  await tick(); assert.equal(frames.length,count,"旧ACK不能释放waiting/pending");
  assert.throws(()=>f.stream.check(id,old,old.seq),/尚未确认/);
  assert.throws(()=>f.stream.check(id,current,current.seq),/尚未确认/);
  for(const key of ["runtimeId","contextId","pageId"]) assert.throws(()=>f.stream.ack(id,{...current,[key]:"other"},current.seq,current.width,current.height),/失效/);
  assert.throws(()=>f.stream.ack("missing",current,current.seq,current.width,current.height),/失效/);
  assert.throws(()=>f.stream.ack(id,current,current.seq,current.width+1,current.height),/失效/);
  assert.throws(()=>f.stream.ack(id,current,current.seq,current.width,current.height+1),/失效/);
  assert.equal(f.stream.ack(id,current,current.seq,current.width,current.height),true);
  assert.equal(f.stream.check(id,current,current.seq),current);
  await tick(); assert.equal(frames.length,count+1,"正常ACK继续发送最新pending");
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
