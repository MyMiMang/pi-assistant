/** Node 24 only. Isolated synthetic data and in-process HTTP handlers; never connects real models or Docker. */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Use Node 24');
const root=mkdtempSync(join(tmpdir(),'pia-stage1-bench-'));
for(const key of Object.keys(process.env)) if(/^(PIA_|HUHAO_)/.test(key)) delete process.env[key];
Object.assign(process.env,{PIA_DATA_DIR:root,PIA_WORKSPACE:join(root,'workspace'),PIA_OFFLINE:'1',PIA_SECRETS:'file',PIA_MOCK:'1',PIA_SANDBOX:'workspace'});
mkdirSync(process.env.PIA_WORKSPACE,{recursive:true});
const server=new URL('../../packages/server/',import.meta.url);
const load=p=>import(new URL(p,server));
const {setAgyLoginLaunchForTests}=await load('src/cli-agents/agy-login-hook.ts');
setAgyLoginLaunchForTests(()=>{throw new Error('Benchmark refuses login');});
const {db}=await load('src/db.ts');
const {initModels,cliChannelsReady}=await load('src/models.ts');
const {memoryCredentialStore}=await load('test/in-memory-credentials.ts');
await initModels(memoryCredentialStore());await cliChannelsReady();
const {mountAgentRoutes}=await load('src/routes/agents.ts');
const {mountRoomRoutes}=await load('src/routes/rooms.ts');
const {findTaskCard}=await load('src/card-location.ts');
const {touchDelegationActivity}=await load('src/agent-receipts.ts');
const {indexModelDb,matchingModels}=await load('src/pi-adapter/model-limits.ts');
const {backupDatabaseAsync,stopDatabaseBackup}=await load('src/db-backup.ts');
// Resolve Hono from the server's dependency graph, not a global installation.
const {createRequire}=await import('node:module');const require=createRequire(new URL('package.json',server));const {Hono}=require('hono');
const app=new Hono();mountAgentRoutes(app);mountRoomRoutes(app);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const hist=monitorEventLoopDelay({resolution:1});hist.enable();await delay(120);
const calibration={p50Ms:hist.percentile(50)/1e6,p99Ms:hist.percentile(99)/1e6};hist.reset();
const stamp=Date.now();
db.exec('BEGIN');
try {
 const a=db.prepare("INSERT INTO agents(id,name,avatar,color,conversation_id,created_at) VALUES(?,?,'P','#000',?,?)");
 const c=db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,'',?,?)");
 for(let i=0;i<35;i++){a.run('a'+i,'Agent '+i,'c'+i,stamp);c.run('c'+i,'a'+i,stamp,stamp);}
 const m=db.prepare("INSERT INTO messages(id,agent_id,conversation_id,room_id,role,content,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)");
 for(let i=0;i<50000;i++)m.run('m'+i,'a'+(i%35),'c'+(i%35),i%20===0?'r'+(i%5):null,i%17===0?'assistant':'tool','fixture '+i+' x'.repeat(150),'{}',stamp+i,stamp+i);
 m.run('card','a0','c0',null,'card','',JSON.stringify({kind:'task',taskId:'fixture-task'}),stamp,stamp);
 for(let i=0;i<5;i++){
  db.prepare("INSERT INTO rooms(id,name,created_at,updated_at) VALUES(?,?,?,?)").run('r'+i,'Room '+i,stamp,stamp);
  for(let j=0;j<7;j++)db.prepare("INSERT INTO room_members(room_id,agent_id,conversation_id,name,avatar,color,joined_at) VALUES(?,?,?,'A','P','#000',?)").run('r'+i,'a'+(i*7+j),'c'+(i*7+j),stamp);
  for(let j=0;j<20;j++)db.prepare("INSERT INTO work_items(id,room_id,title,owner_agent_id,status,created_by,created_at,updated_at) VALUES(?,?,?,?,'active','user',?,?)").run(`w${i}-${j}`,'r'+i,'Task '+j,'a'+(i*7+j%7),stamp,stamp);
 }
 const u=db.prepare("INSERT INTO usage_calls(id,ts,day,agent_id,provider,model,input,output) VALUES(?,?,'2026-12-01',?,'mock','echo',1000,100)");
 for(let i=0;i<50000;i++)u.run('u'+i,stamp+i,'a'+(i%35));
 db.exec('COMMIT');
}catch(e){db.exec('ROLLBACK');throw e;}
const percentile=(samples,p)=>[...samples].sort((a,b)=>a-b)[Math.min(samples.length-1,Math.floor(samples.length*p))];
await delay(10);hist.reset();
const statementProto=Object.getPrototypeOf(db.prepare('SELECT 1'));
const original=Object.fromEntries(['get','all','run','iterate'].map(name=>[name,statementProto[name]]));let queries=0;
for(const [name,fn] of Object.entries(original))statementProto[name]=function(...args){queries++;return fn.apply(this,args);};
async function measure(fn,n=80){await fn();const samples=[],startQueries=queries;for(let i=0;i<n;i++){const t=performance.now();await fn();samples.push(performance.now()-t);await new Promise(setImmediate);}return {samples:n,sqlCalls:queries-startQueries,sqlPerCall:(queries-startQueries)/n,p50Ms:percentile(samples,.5),p95Ms:percentile(samples,.95)};}
const request=async path=>{const res=await app.request('http://localhost'+path);assert.equal(res.status,200);return res.json();};
const report={node:process.version,fixture:{messages:50001,agents:35,rooms:5,workItems:100,usage:50000},calibration,rssBefore:process.memoryUsage().rss};
try{
 report.cards=await measure(()=>findTaskCard('task','fixture-task','c0'),1000);
 report.delegationPerToken=await measure(()=>touchDelegationActivity('ordinary-conversation'),10000);
 report.agents=await measure(()=>request('/api/agents'));
 report.rooms=await measure(()=>request('/api/rooms'));
 report.workItems=await measure(()=>request('/api/rooms/r0/work-items'));
 const catalog={fixture:Object.fromEntries(Array.from({length:10000},(_,i)=>['fixture-'+i,[200000,64000,3]]))};
 let t=performance.now();const index=indexModelDb(catalog);matchingModels('fixture-1',index);report.modelIndexBuildMs=performance.now()-t;
 t=performance.now();for(let i=0;i<50000;i++)matchingModels('fixture-'+i%10000,index);report.modelLookup50000Ms=performance.now()-t;
 const writes=[],latencies=[];let writeErrors=0,done=false;
 const write=db.prepare("UPDATE messages SET content=?,updated_at=? WHERE id='m1'");
 const backup=backupDatabaseAsync({force:true}).finally(()=>{done=true;});
 while(!done){const start=performance.now();try{write.run('concurrent '+writes.length,Date.now());}catch{writeErrors++;}writes.push(performance.now()-start);const t=performance.now();await request('/api/agents');latencies.push(performance.now()-t);await delay(1);}
 await backup;
 report.backup={writes:writes.length,writeErrors,writeP99Ms:percentile(writes,.99),writeMaxMs:Math.max(...writes),apiP99Ms:percentile(latencies,.99)};
 report.eventLoop={p50Ms:hist.percentile(50)/1e6,p95Ms:hist.percentile(95)/1e6,p99Ms:hist.percentile(99)/1e6,maxMs:hist.max/1e6};
 report.rssAfter=process.memoryUsage().rss;
 console.log(JSON.stringify(report,null,2));
}finally{for(const [name,fn] of Object.entries(original))statementProto[name]=fn;hist.disable();await stopDatabaseBackup();db.close();rmSync(root,{recursive:true,force:true});}
