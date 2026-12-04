import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { createConversation, getConversation } from "../src/conversations.ts";
import { runtime } from "../src/agent-runtime/agent-runtime.ts";
import { initModels, models } from "../src/models.ts";
import { registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
await initModels(memoryCredentialStore());
await registerMockProvider(models);
let serial = 0;
function fixture() {
 const id = `lifecycle-${++serial}`;
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?, 'A','#aaa',0,'mock','echo')").run(id,id);
 return runtime(id,createConversation(id,id).id);
}
function gate() {
 let release!: () => void;
 const promise = new Promise<void>(resolve => { release=resolve; });
 return {promise,release};
}
test("冷启动并发入口只加载一个会话，失败释放后可重试", async t => {
 const r=fixture(), hold=gate(), resolve=r.resolveModel.bind(r);
 const probe=t.mock.method(r,"resolveModel",async (...args: Parameters<typeof resolve>)=>{await hold.promise;return resolve(...args);});
 const pending=[r.ensure(),r.ensure(),r.ensure()];
 hold.release();
 const sessions=await Promise.all(pending);
 t.after(async()=>{for(const s of new Set(sessions))if(s!==r.session)s?.dispose();await r.detachSession();});
 assert.equal(probe.mock.callCount(),1);
 assert.equal(new Set(sessions).size,1);
 assert.equal(sessions[0],r.session);
 probe.mock.restore();
 const failed=fixture();
 const fail=t.mock.method(failed,"resolveModel",async()=>{throw new Error("synthetic creation failure");});
 await assert.rejects(failed.ensure(),/synthetic creation failure/);
 fail.mock.restore();
 assert.ok(await failed.ensure());
 await failed.detachSession();
});
test("停止或释放使正在加载的会话失效，不发布迟到实例与文件指针",async t=>{
 for(const action of ["abort","detachSession"] as const){
  const r=fixture(),hold=gate(),resolve=r.resolveModel.bind(r);
  t.mock.method(r,"resolveModel",async(...args:Parameters<typeof resolve>)=>{await hold.promise;return resolve(...args);});
  const pending=r.ensure();
  await r[action]();
  hold.release();
  assert.equal(await pending,null);
  assert.equal(r.session,null);
  assert.equal(getConversation(r.conversationId)?.session_file,null);
  assert.ok(await r.ensure(),"取消之后允许显式新请求");
  await r.detachSession();
 }
});

test("解绑会话订阅后，已排队的 entry_id 微任务不能再写消息映射",async t=>{
 const {subscribeSession}=await import("../src/pi-adapter/session-events.ts");
 const r=fixture(),s=await r.ensure();assert.ok(s);
 t.after(()=>r.detachSession());
 let emit!:Parameters<typeof s.subscribe>[0];
 t.mock.method(s,"subscribe",(listener: Parameters<typeof s.subscribe>[0])=>{emit=listener;return()=>{};});
 const events:string[]=[];
 const off=subscribeSession(s,e=>events.push(e.type));
 const message={role:"user" as const,content:"旧会话迟到映射",timestamp:Date.now()};
 s.sessionManager.appendMessage(message);
 emit({type:"message_end",message});off();
 await Promise.resolve();
 assert.deepEqual(events,[]);
});
