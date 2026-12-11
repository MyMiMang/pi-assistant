import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {performance} from "node:perf_hooks";
if(Number(process.versions.node.split(".")[0])!==24)throw Error("Use Node 24");
const dir=mkdtempSync(join(tmpdir(),"pia-stage2-bench-"));
for(const key of Object.keys(process.env))if(/^(PIA_|HUHAO_)/.test(key))delete process.env[key];
Object.assign(process.env,{PIA_DATA_DIR:dir,PIA_WORKSPACE:join(dir,"workspace"),PIA_OFFLINE:"1",PIA_SECRETS:"file",PIA_MOCK:"1"});
mkdirSync(process.env.PIA_WORKSPACE);
const load=p=>import(new URL("../../packages/server/src/"+p,import.meta.url));
const {db}=await load("db.ts");
try{
 const {usageSummary,dayOf}=await load("usage/index.ts");
 const {searchMessages}=await load("message-search.ts");
 const {listMessages}=await load("messages.ts");
 const {encodeBinaryBrowserFrame}=await load("browser-frames.ts");
 const at=Date.now(),day=dayOf(at);
 db.exec("BEGIN");
 const u=db.prepare("INSERT INTO usage_calls(id,ts,day,agent_id,provider,model,input,output,cost) VALUES(?,?,?,'bench','mock','echo',100,25,0.01)");
 for(let i=0;i<50000;i++)u.run("u"+i,at,day);
 const m=db.prepare("INSERT INTO messages(id,agent_id,conversation_id,role,content,search_ready,created_at,updated_at) VALUES(?,'bench','search','assistant',?,1,?,?)");
 for(let i=0;i<30000;i++)m.run("m"+i,i%1000===0?"Needle 发布测试":"ordinary message "+i,at+i,at+i);
 const tool=db.prepare("INSERT INTO messages(id,agent_id,conversation_id,role,meta,created_at,updated_at) VALUES(?,'bench','tools','tool',?,?,?)");
 for(let i=0;i<200;i++)tool.run("t"+i,JSON.stringify({args:{command:"echo fixture"},result:"x".repeat(20000),kind:"tool"}),at+i,at+i);
 db.exec("COMMIT");
 const measure=fn=>{
  const proto=Object.getPrototypeOf(db.prepare("SELECT 1")),names=["get","all","run","iterate"],original=names.map(n=>proto[n]);let sql=0;
  names.forEach((n,i)=>{proto[n]=function(...args){sql++;return original[i].apply(this,args)}});
  const start=performance.now();try{fn();return {ms:performance.now()-start,sql}}finally{names.forEach((n,i)=>proto[n]=original[i])}
 };
 const usage=measure(()=>usageSummary({range:"90d"}));
 const baseline=measure(()=>db.prepare("SELECT day,agent_id,COALESCE(room_id,''),provider,model,COUNT(*),SUM(input),SUM(output),SUM(cost) FROM usage_calls WHERE day>=? GROUP BY day,agent_id,COALESCE(room_id,''),provider,model").all(day));
 const scope={kind:"conversation",id:"search",agentId:"bench"};
 const hit=measure(()=>searchMessages(scope,"needle")),miss=measure(()=>searchMessages(scope,"absent-token"));
 const full=JSON.stringify(listMessages("bench",{conversationId:"tools",limit:200}));
 const compact=JSON.stringify(listMessages("bench",{conversationId:"tools",limit:200,compact:true}));
 const jpeg=Buffer.alloc(120000,127);jpeg[0]=255;jpeg[1]=216;
 const frame={type:"frame",runtimeId:"r",contextId:"c",pageId:"p",generation:1,seq:1,width:1280,height:860,data:jpeg.toString("base64")};
 const encode=fn=>{const start=performance.now();let bytes;for(let i=0;i<1000;i++)bytes=fn();return {bytes:Buffer.byteLength(bytes),msFor1000:performance.now()-start}};
 console.log(JSON.stringify({node:process.version,fixture:{usage:50000,messages:30000,tools:200},usageSummary:usage,rawAggregateBaseline:baseline,search:{hit,miss},messages:{fullBytes:Buffer.byteLength(full),compactBytes:Buffer.byteLength(compact)},frame:{json:encode(()=>JSON.stringify(frame)),binary:encode(()=>encodeBinaryBrowserFrame(frame,jpeg))}},null,2));
}finally{db.close();rmSync(dir,{recursive:true,force:true});}
