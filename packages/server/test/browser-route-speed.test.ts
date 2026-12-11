import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import type { BrowserFrame } from "@pi-assistant/shared";
import { browserPagesFor, closeAllBrowsers, findChrome } from "../src/browser.ts";
import { browserFrames, jpegDimensions } from "../src/browser-frames.ts";
import { mountBrowserRoutes, upgradeBrowserViewer } from "../src/routes/browser.ts";
import { db } from "../src/db.ts";
import type { Env } from "../src/routes/common.ts";
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
async function until(check:()=>boolean) {
 const end=Date.now()+10000;
 while(!check()){if(Date.now()>end)throw Error("browser fixture timeout");await sleep(20);}
}
for (const binary of [false,true]) test(`真实本地WS（${binary?"binary":"JSON"}）：click/wheel/key/text不读全量title，状态变化推送与断线清理不降级`, {skip:!findChrome(),timeout:45000}, async t=>{
 const agentId="browser-speed-"+binary;
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(agentId,"fixture","x","x",0);
 const registry=browserPagesFor(agentId), page=await registry.newPage(), record=registry.find(page)!;
 const app=new Hono<Env>();
 app.use("*",async(c,next)=>{c.set("caller",{deviceId:null} as never);return next();});
 app.get("/fixture",c=>c.html('<title>fixture</title><input id="text"><button>click</button>'+ (c.req.query("animated")?'<style>@keyframes pulse{to{opacity:.2}}button{animation:pulse .2s infinite alternate}</style>':"")));
 mountBrowserRoutes(app);
 const server=serve({fetch:app.fetch,port:0,hostname:"127.0.0.1"});await once(server,"listening");
 const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 server.on("upgrade",(req,socket,head)=>upgradeBrowserViewer(req,socket,head,new URL(req.url!,base)));
 await page.goto(base+"/fixture");
 let sockets:WebSocket[]=[], subscriptions=0;
 const subscribe=registry.subscribe.bind(registry);
 t.mock.method(registry,"subscribe",(listener:()=>void)=>{subscriptions++;const off=subscribe(listener);return ()=>{subscriptions--;off();};});
 t.after(async()=>{for(const ws of sockets)ws.terminate();await browserFrames(record).dispose();await closeAllBrowsers();(server as import("node:http").Server).closeAllConnections();server.close();});
 const origin={Origin:base};
 assert.equal((await fetch(base+`/api/agents/${agentId}/browser/state`,{headers:{Origin:"https://evil.invalid"}})).status,403);
 const ticket=await fetch(base+`/api/agents/${agentId}/browser/ticket`,{method:"POST",headers:{...origin,"Content-Type":"application/json"},body:JSON.stringify({pageId:record.identity.pageId})}).then(r=>r.json()) as {ticket:string};
 const ws=new WebSocket(base.replace("http:","ws:")+"/viewer?ticket="+ticket.ticket+(binary?"&binary=1":""),{origin:base});sockets.push(ws);
 const messages:any[]=[], frames=new Map<number,BrowserFrame>();let drawn:BrowserFrame|undefined;
 ws.on("message",(raw,isBinary)=>{
  let m;
  if(isBinary){
   assert.equal(binary,true);const bytes=Buffer.from(raw as Buffer),len=bytes.readUInt32BE(0);
   m=JSON.parse(bytes.subarray(4,4+len).toString());assert.equal(m.data,undefined);
   m.data=bytes.subarray(4+len).toString("base64");assert.equal(m.type,"frame");
  }else{m=JSON.parse(String(raw));if(m.type==="frame")assert.equal(binary,false);}
 messages.push(m);
  if(m.type==="frame"){assert.deepEqual(jpegDimensions(m.data),{width:m.width,height:m.height});frames.set(m.seq,m);ws.send(JSON.stringify({...m,type:"ack",data:undefined}));}
  if(m.type==="drawn")drawn=frames.get(m.seq);
 });
 await once(ws,"open");await until(()=>!!drawn&&messages.some(m=>m.type==="state"));assert.equal(subscriptions,1);
 let serial=0;
 const request=async(type:string,extra:Record<string,unknown>={})=>{
  const requestId=String(++serial);
  ws.send(JSON.stringify({...record.identity,seq:drawn?.seq,controlGeneration:record.control.generation,type,requestId,...extra}));
  await until(()=>messages.some(m=>m.type==="result"&&m.requestId===requestId));
  return messages.find(m=>m.type==="result"&&m.requestId===requestId);
 };
 let result=await request("takeover");assert.equal(result.error,undefined);await until(()=>messages.some(m=>m.type==="state"&&m.pages.some((p:any)=>p.control==="user")));
 await sleep(150);
 let titles=0, release!:()=>void;
 const gate=new Promise<void>(r=>{release=r;});t.after(()=>release());
 const title=t.mock.method(page,"title",async()=>{titles++;await gate;return "fixture";});
 for(const input of [{kind:"click",x:20,y:20},{kind:"wheel",deltaY:100},{kind:"key",key:"Tab"},{kind:"text",text:"离线"}]){
  result=await request("input",input);assert.equal(result.error,undefined);
 }
 assert.equal(titles,0,"普通成功输入不触发info/title");
 const statesBefore=messages.filter(m=>m.type==="state").length;
 // select still pushes state: title remains blocked but result does not wait for it.
 result=await request("select");assert.equal(result.error,undefined);await until(()=>titles>0);
 assert.equal(messages.filter(m=>m.type==="state").length,statesBefore);
 release();title.mock.restore();await until(()=>messages.filter(m=>m.type==="state").length>statesBefore);
 const oldDrawn=drawn!;
 result=await request("input",{kind:"navigate",url:base+"/fixture?next"});assert.equal(result.error,undefined);
 await until(()=>messages.some(m=>m.type==="state"&&m.pages.some((p:any)=>p.url.includes("?next"))));
 await until(()=>!!drawn&&drawn.generation===record.identity.generation);
 const ackStart=messages.length;
 ws.send(JSON.stringify({...oldDrawn,type:"ack",data:undefined}));
 ws.send(JSON.stringify({...record.identity,type:"ack",seq:oldDrawn.seq,width:oldDrawn.width,height:oldDrawn.height}));
 await sleep(120);
 assert.equal(ws.readyState,WebSocket.OPEN);
 assert.equal(messages.slice(ackStart).some(m=>m.type==="error"||(m.type==="drawn"&&m.seq===oldDrawn.seq)),false);
 result=await request("input",{...oldDrawn,type:"input",kind:"wheel",deltaY:1});
 assert.ok(result.error,"旧帧输入依旧拒绝");
 result=await request("input",{kind:"wheel",deltaY:1});assert.equal(result.error,undefined,"新帧确认后输入可用");
 for(const animated of [false,true]){
  for(const action of ["navigate","reload"]){
   const generation=record.identity.generation;
   if(action==="navigate")result=await request("input",{kind:"navigate",url:base+"/fixture?next"+(animated?"&animated=1":"")});
   else {await page.reload();result={};}
   assert.equal(result.error,undefined);
   await until(()=>!!drawn&&drawn.generation>generation&&drawn.generation===record.identity.generation);
   result=await request("input",{kind:"wheel",deltaY:1});assert.equal(result.error,undefined);
  }
 }
 result=await request("give-back");assert.equal(result.error,undefined);
 await until(()=>messages.some(m=>m.type==="state"&&m.pages.some((p:any)=>p.control==="agent")));
 const beforePopup=messages.filter(m=>m.type==="state").length;
 await registry.newPage();await until(()=>messages.filter(m=>m.type==="state").length>beforePopup&&messages.some(m=>m.type==="state"&&m.pages.length===2));
 ws.close();await once(ws,"close");await until(()=>subscriptions===0);
 const beforeClosed=messages.length;registry.select(page);await sleep(120);assert.equal(messages.length,beforeClosed);
 assert.equal(page.isClosed(),false,"退订不关闭业务页");assert.equal(record.control.state,"agent");
});
