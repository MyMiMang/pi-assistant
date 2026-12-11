import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
process.env.PIA_MEMORY_BOOT_TIMEOUT_MS = "100";
process.env.PIA_MEMORY_SYNC_TIMEOUT_MS = "200";
process.env.PIA_ROOM_TIDY_CONCURRENCY = "2";
const { db, setSetting } = await import("../src/db.ts");
const { sidecar } = await import("../src/memory/hindsight/sidecar.ts");
const settings = await import("../src/memory/hindsight/settings.ts");
const { hindsightMemory, flush, resyncAll } = await import("../src/memory/hindsight/provider.ts");

test("boot 单飞缓存、超时不缓存、遗忘/重建/重启失效；跨库 FIFO 隔离", async () => {
 let boots = 0, hang = false, aborted = 0;
 const calls: string[] = [];
 const srv = createServer(async (req, res) => {
  for await (const _ of req) { /* drain request */ }
  const url = req.url ?? "";
  const json = (code:number, data:unknown) => { res.writeHead(code,{"content-type":"application/json"});res.end(JSON.stringify(data)); };
  if(url==="/health") return json(200,{status:"healthy"});
  calls.push(req.method+" "+url);
  if(url.includes("mental-models") && req.method==="GET"){
   boots++;
   if(hang){res.on("close",()=>{aborted++;});return;}
   return setTimeout(()=>json(200,{items:[{name:"fixture",content:"safe memory"}]}),20);
  }
  if(req.method==="DELETE" && /\/banks\/agent_missing$/.test(url))return json(404,{detail:"Bank not found"});
  if(req.method==="DELETE" && /\/banks\/agent_purge_failure$/.test(url))return json(500,{detail:"fixture failure"});
  if(url.includes("/banks/agent_bad/") && req.method==="DELETE")return json(500,{detail:"fixture failure"});
  if(url.includes("/mental-models"))return json(200,{id:"fixture"});
  if(url.endsWith("/memories"))return json(200,{success:true});
  return json(200,{success:true});
 });
 await new Promise<void>(r=>srv.listen(0,"127.0.0.1",r));
 const port=(srv.address() as {port:number}).port;
 try {
  settings.saveHindsightSettings({mode:"remote",remoteUrl:`http://127.0.0.1:${port}`,remoteKey:"fixture"});
  await sidecar.restart();assert.equal(sidecar.ready,true);
  await hindsightMemory.ensureBank("agent_boot",{name:"boot"});
  await flush();
  // ensureBank launches asynchronous initialization; explicitly wait until its persisted marker exists.
  for(let i=0;i<100 && !db.prepare("SELECT 1 FROM hindsight_banks WHERE bank='agent_boot'").get();i++)await new Promise(r=>setTimeout(r,10));
  const first=await Promise.all(Array.from({length:5},()=>hindsightMemory.bootContext!("agent_boot")));
  assert.ok(first.every(x=>x.includes("safe memory")));assert.equal(boots,1);
  await hindsightMemory.bootContext!("agent_boot");assert.equal(boots,1);
  const {bus}=await import("../src/bus.ts");
  bus.emit({type:"memory.hindsight",health:{}});
  await hindsightMemory.bootContext!("agent_boot");assert.equal(boots,1,"health events must preserve cache");
  await resyncAll();await hindsightMemory.bootContext!("agent_boot");assert.equal(boots,2);
  await sidecar.restart();await hindsightMemory.bootContext!("agent_boot");assert.equal(boots,3);
  await hindsightMemory.forget("agent_boot",{all:true});await flush();
  await hindsightMemory.ensureBank("agent_boot",{name:"boot"});await flush();
  for(let i=0;i<100 && !db.prepare("SELECT 1 FROM hindsight_banks WHERE bank='agent_boot'").get();i++)await new Promise(r=>setTimeout(r,10));
  await hindsightMemory.bootContext!("agent_boot");assert.equal(boots,4);
  await resyncAll();hang=true;
  const started=Date.now();assert.equal(await hindsightMemory.bootContext!("agent_boot"),"");assert.ok(Date.now()-started<2000);
  assert.equal(await hindsightMemory.bootContext!("agent_boot"),"");assert.equal(boots,6);
  await new Promise(r=>setTimeout(r,20));assert.ok(aborted>=1);hang=false;
  assert.match(await hindsightMemory.bootContext!("agent_boot"),/safe memory/);assert.equal(boots,7);
  const sig=db.prepare("SELECT signature FROM hindsight_banks WHERE bank='agent_boot'").get()!.signature;
  for(const bank of ["agent_bad","agent_good","user"]){
   db.prepare("INSERT OR REPLACE INTO hindsight_banks(bank,signature,created_at) VALUES(?,?,0)").run(bank,sig!);
   db.prepare("INSERT INTO memory_sync(bank,item_id,op,created_at) VALUES(?,'first','delete',0)").run(bank);
  }
  db.prepare("INSERT INTO memory_sync(bank,item_id,op,created_at) VALUES('agent_bad','second','delete',0)").run();
  await flush();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_sync WHERE bank='agent_bad'").get()!.n,2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_sync WHERE bank IN ('agent_good','user')").get()!.n,0);
  assert.ok(!calls.some(x=>x.includes("agent_bad/documents/second")));
  db.prepare("INSERT INTO hindsight_banks(bank,signature,created_at) VALUES('agent_missing','stale',0)").run();
  await resyncAll();
  assert.equal(db.prepare("SELECT signature FROM hindsight_banks WHERE bank='agent_missing'").get()!.signature,sig);
  assert.ok(calls.some(x=>x==="DELETE /v1/default/banks/agent_missing"));
  assert.ok(calls.some(x=>x==="PUT /v1/default/banks/agent_missing" || x==="POST /v1/default/banks/agent_missing"));
  for(const bank of ["agent_missing","agent_purge_failure"])
   db.prepare("INSERT INTO memory_sync(bank,op,created_at) VALUES(?,'purge',0)").run(bank);
  await flush();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_sync WHERE bank='agent_missing'").get()!.n,0);
  assert.equal(db.prepare("SELECT 1 FROM hindsight_banks WHERE bank='agent_missing'").get(),undefined);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_sync WHERE bank='agent_purge_failure'").get()!.n,1);

 } finally {await sidecar.stop();srv.closeAllConnections();await new Promise<void>(r=>srv.close(()=>r()));}
});

test("群交付整理：不同 provider 重叠，同 provider 串行，全局上限二",async t=>{
 const R=await import("../src/runtime.ts"),rooms=await import("../src/rooms/index.ts"),AD=await import("../src/rooms/after-delivery.ts");
 const {memberConversation}=await import("../src/rooms/store.ts");
 const {setConversationSession}=await import("../src/conversations.ts");
 const {insertMessage}=await import("../src/messages.ts");
 const proto=Object.getPrototypeOf(R.runtime("tidy-probe","tidy-probe-conv"));
 t.mock.method(proto,"ensure",async()=>null);
 setSetting("defaultModel",{provider:"p1",id:"fixture"});
 const active=new Set<string>();let peak=0, count=0;
 t.mock.method(proto,"compact",async function(this:{id:string}){
  const provider=String(db.prepare("SELECT model_provider FROM agents WHERE id=?").get(this.id)!.model_provider || "p1");
  assert.ok(!active.has(provider));active.add(provider);peak=Math.max(peak,active.size);count++;
  await new Promise(r=>setTimeout(r,30));active.delete(provider);
 });
 const ids=["s3a","s3b","s3c","s3d","s3e"];
 for(const [i,id] of ids.entries())db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider) VALUES(?,?, 'A','#111',0,?)").run(id,id,[null,"p1","p2","p3","p4"][i]);
 const room=rooms.createRoom({name:"stage3",memberIds:ids,managerId:ids[0]});
 for(const id of ids){
  const cid=memberConversation(room.id,id);setConversationSession(cid,"fixture.jsonl");
  insertMessage({agentId:id,conversationId:cid,role:"assistant",content:"ok",meta:{usage:{input:160000,cacheRead:0,cacheWrite:0}}});
 }
 AD.afterDelivery(room.id,{id:"fixture",title:""},ids[0],{summary:"",files:[],notDone:""});
 AD.maybeTidy(room.id,{idle:true,openProjects:0});await AD.tidyingOf(room.id);
 assert.equal(count,5);assert.equal(peak,2);
});

test("归档命中只 open 一次；空闲工作视图无改动只投影一次",async t=>{
 const {SessionManager}=await import("@earendil-works/pi-coding-agent");
 const {config}=await import("../src/config.ts");
 const {join}=await import("node:path");
 const {mkdirSync,writeFileSync}=await import("node:fs");
 const {resolveForkPoint,forkSessionAt}=await import("../src/pi-adapter/session-fork.ts");
 const {archiveIdleWorkingContext}=await import("../src/pi-adapter/working-context-extension.ts");
 const dir=join(config.dataDir,"s3-fork");mkdirSync(dir);
 const file=join(dir,"archive.jsonl");
 writeFileSync(file,[
  {type:"session",version:3,id:"s3-session",timestamp:new Date().toISOString(),cwd:dir},
  {type:"message",id:"u1",parentId:null,timestamp:new Date().toISOString(),message:{role:"user",content:"original",timestamp:1}},
  {type:"message",id:"u2",parentId:"u1",timestamp:new Date().toISOString(),message:{role:"user",content:"next",timestamp:2}},
 ].map(x=>JSON.stringify(x)).join("\n")+"\n");
 const open=SessionManager.open.bind(SessionManager);let opens=0;
 t.mock.method(SessionManager,"open",(...args:Parameters<typeof SessionManager.open>)=>{opens++;return open(...args);});
 assert.equal(resolveForkPoint(file,"u2")!.text,"next");assert.equal(opens,1);
 opens=0;const branch=forkSessionAt(file,"u1",{cwd:dir,sessionDir:dir});
 assert.deepEqual(branch.entryIds,["u1"]);assert.equal(opens,1);
 let projections=0;
 const session={
  sessionManager:{buildSessionProjection(){projections++;return {entries:[],messages:[]};}},
  getActiveToolNames:()=>["history_read"],systemPrompt:"",state:{tools:[]},model:undefined,
 } as unknown as Parameters<typeof archiveIdleWorkingContext>[0];
 assert.ok(Number.isFinite(archiveIdleWorkingContext(session,200000)));assert.equal(projections,1);
});
