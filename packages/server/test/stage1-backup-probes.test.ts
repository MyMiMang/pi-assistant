import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";
import { backupDatabaseAsync, stopDatabaseBackup } from "../src/db-backup.ts";
const exec = promisify(execFile);

test("worker 备份单飞、持续写入和完整性/0600；终止回收私有临时文件", async () => {
 db.exec("CREATE TABLE perf_backup(id INTEGER PRIMARY KEY, data TEXT)");
 const insert = db.prepare("INSERT INTO perf_backup(data) VALUES(?)");
 db.exec("BEGIN"); for(let i=0;i<4000;i++) insert.run('x'.repeat(2048)); db.exec("COMMIT");
 const dataDir=join(config.dataDir,'worker-backup');
 const first=backupDatabaseAsync({dataDir,force:true}); assert.equal(backupDatabaseAsync({dataDir,force:true}),first);
 let writes=0; const ticker=setInterval(()=>{insert.run('while-copying');writes++;},2);
 let result; try {result=await first;} finally {clearInterval(ticker);}
 assert.ok(writes>0,'主线程在备份期间仍能写入');assert.equal(statSync(result.path).mode&0o777,0o600);
 const copy=new DatabaseSync(result.path,{readOnly:true});try {assert.equal(copy.prepare('PRAGMA quick_check').get()!.quick_check,'ok');assert.ok(Number(copy.prepare('SELECT COUNT(*) n FROM perf_backup').get()!.n)>=4000);}finally{copy.close();}
 const second=backupDatabaseAsync({dataDir,force:true}); const rejected=assert.rejects(second,/中止/);await stopDatabaseBackup();await rejected;
 assert.equal(readdirSync(join(dataDir,'backups')).filter(p=>p.endsWith('.tmp')).length,0);
 await backupDatabaseAsync({dataDir,force:true});
});

test("私有 PATH 慢 Docker/ACP 探测异步且并发合并；失败短缓存，改装命令立即重探", async () => {
 const dir=join(config.dataDir,'fake-probes');mkdirSync(dir,{recursive:true});
 const node=JSON.stringify(process.execPath), trace=join(dir,'calls');
 const fake=`#!${process.execPath}\nimport{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(trace)},process.argv.slice(2).join(' ')+'\\n');setTimeout(()=>{console.log('offline');process.exit(1)},180);`;
 for(const name of ['docker','podman','agy']) writeFileSync(join(dir,name),fake,{mode:0o755});
 const sandbox=new URL('../src/sandbox.ts',import.meta.url).href;
 const backend=new URL('../src/desktop/backend.ts',import.meta.url).href;
 const agy=new URL('../src/pi-adapter/cli-models/antigravity.ts',import.meta.url).href;
 const script=join(dir,'run.mjs');
 writeFileSync(script,`import assert from 'node:assert/strict';import{readFileSync,writeFileSync}from'node:fs';
 const {dockerAvailable}=await import(${JSON.stringify(sandbox)});const{dockerBackend}=await import(${JSON.stringify(backend)});
 const{agySupportsAcpAsync}=await import(${JSON.stringify(agy)});
 let ticks=0;const timer=setInterval(()=>ticks++,5);
 try{assert.deepEqual(await Promise.all(Array.from({length:8},()=>dockerAvailable())),Array(8).fill(false));await dockerAvailable();
 assert.deepEqual(await Promise.all(Array.from({length:8},()=>dockerBackend.detect())),Array(8).fill({ok:false,reason:'没有检测到可用的 Docker 或 Podman（需要安装并启动）'}));await dockerBackend.detect();
 assert.equal(await agySupportsAcpAsync(${JSON.stringify(join(dir,'agy'))}),false);assert.equal(await agySupportsAcpAsync(${JSON.stringify(join(dir,'agy'))}),false);
 assert.ok(ticks>10,'探测不能同步冻结主线程');const calls=readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n');assert.equal(calls.length,4);
 writeFileSync(${JSON.stringify(join(dir,'agy'))},'#!'+${node}+'\\nconsole.log(" acp ");\\n',{mode:0o755});assert.equal(await agySupportsAcpAsync(${JSON.stringify(join(dir,'agy'))}),true);
 console.log(JSON.stringify({ticks,calls}));}finally{clearInterval(timer);}`);
 const result=await exec(process.execPath,['--import','tsx',script],{env:{...process.env,PATH:dir+':'+process.env.PATH,PIA_DATA_DIR:join(dir,'data'),PIA_WORKSPACE:join(dir,'workspace'),PIA_OFFLINE:'1',PIA_SECRETS:'file',PIA_MOCK:'1'},timeout:15000});
 assert.match(result.stdout,/"calls"/);
});

test("db user_version gate：重启不再重复列扫描，调优 PRAGMA 保持", async () => {
 const dir=join(config.dataDir,'migration-probe');mkdirSync(dir,{recursive:true});
 const script=join(dir,'probe.mjs'), target=new URL('../src/db.ts',import.meta.url).href;
 writeFileSync(script,`import{DatabaseSync}from'node:sqlite';const original=DatabaseSync.prototype.prepare;let info=0;DatabaseSync.prototype.prepare=function(sql){if(/PRAGMA table_info/i.test(sql))info++;return original.call(this,sql)};const{db}=await import(${JSON.stringify(target)});console.log(JSON.stringify({info,version:db.prepare('PRAGMA user_version').get().user_version,cache:db.prepare('PRAGMA cache_size').get().cache_size,temp:db.prepare('PRAGMA temp_store').get().temp_store,mmap:db.prepare('PRAGMA mmap_size').get().mmap_size}));db.close();`);
 const env={...process.env,PIA_DATA_DIR:join(dir,'data'),PIA_WORKSPACE:join(dir,'workspace'),PIA_OFFLINE:'1',PIA_SECRETS:'file'};
 const probe=async()=>JSON.parse((await exec(process.execPath,['--import','tsx',script],{env,timeout:15000})).stdout.trim());
 const first=await probe(),second=await probe();assert.ok(first.info>0);assert.equal(second.info,0);assert.equal(second.version,2);assert.equal(second.cache,-32768);assert.equal(second.temp,2);assert.equal(second.mmap,134217728);
});

test("GET /api/desktop：非 Docker 后端也异步探测 Docker，并合并并发及复用 30 秒缓存", async () => {
 const dir=join(config.dataDir,"desktop route probe");mkdirSync(dir,{recursive:true});
 const trace=join(dir,"calls"), docker=join(dir,"docker"), script=join(dir,"probe.mjs");
 writeFileSync(docker,`#!${process.execPath}
import{appendFileSync}from"node:fs";
if(process.argv[2]!=="version"){process.exit(9)}
appendFileSync(${JSON.stringify(trace)},"version\\n");
setTimeout(()=>{console.log("25.0");},180);
`,{mode:0o755});
 const route=new URL("../src/routes/desktop.ts",import.meta.url).href;
 writeFileSync(script,`import assert from"node:assert/strict";import{readFileSync}from"node:fs";import{Hono}from${JSON.stringify(import.meta.resolve("hono"))};
 Object.defineProperty(process,"platform",{value:"darwin"});
 const{mountDesktopRoutes}=await import(${JSON.stringify(route)});
 const app=new Hono();mountDesktopRoutes(app);
 let ticks=0;const timer=setInterval(()=>ticks++,5);
 try{
 const results=await Promise.all(Array.from({length:6},async()=>{const r=await app.request("/api/desktop");assert.equal(r.status,200);return r.json()}));
 for(const r of results){assert.equal(r.backend.id,"lima");assert.equal(r.settings.enabled,false);assert.equal(r.dockerAvailable,true)}
 assert.ok(ticks>10,"等待探测期间事件循环必须继续运行");
 const count=()=>readFileSync(${JSON.stringify(trace)},"utf8").trim().split("\\n").length;
 assert.equal(count(),1);
 const realNow=Date.now,at=realNow();
 try{Date.now=()=>at+29000;assert.equal((await(await app.request("/api/desktop")).json()).dockerAvailable,true);assert.equal(count(),1);
 Date.now=()=>at+31000;assert.equal((await(await app.request("/api/desktop")).json()).dockerAvailable,true);assert.equal(count(),2);
 }finally{Date.now=realNow}
 console.log("desktop-route-ok");
 }finally{clearInterval(timer)}
 `);
 const env={...process.env};delete env.PIA_DOCKER;
 const result=await exec(process.execPath,["--import","tsx",script],{env:{...env,PATH:dir+delimiter+(env.PATH??""),PIA_DATA_DIR:join(dir,"data"),PIA_WORKSPACE:join(dir,"workspace"),PIA_OFFLINE:"1",PIA_SECRETS:"file",PIA_MOCK:"1"},timeout:20000});
 assert.match(result.stdout,/desktop-route-ok/);
});

test("ACP 探测保留阻塞期间输出，真超时不缓存，显式清理立即重探", async () => {
 const {agySupportsAcpAsync,clearAgyAcpSupportCache}=await import("../src/pi-adapter/cli-models/antigravity.ts");
 const {existsSync}=await import("node:fs");
 const dir=join(config.dataDir,"acp-timer-race");mkdirSync(dir,{recursive:true});
 const fast=join(dir,"fast"),hang=join(dir,"hang"),controlled=join(dir,"controlled"),marker=join(dir,"ready");
 const done=join(dir,"done");
 writeFileSync(fast,`#!/bin/sh\nprintf ' acp \\n'\n: > "${done}"\n`,{mode:0o755});
 const pending=agySupportsAcpAsync(fast,60);
 const started=Date.now();while ((!existsSync(done) || Date.now()-started<150) && Date.now()-started<5000) {}
 assert.ok(existsSync(done),"子进程必须在父进程阻塞时完成输出");
 assert.equal(await pending,true);
 writeFileSync(hang,"#!/bin/sh\nwhile :; do :; done\n",{mode:0o755});
 assert.equal(await agySupportsAcpAsync(hang,100),false);
 writeFileSync(controlled,`#!/bin/sh
if [ -f "${marker}" ]; then printf ' acp \\n'; else exit 1; fi
`,{mode:0o755});
 assert.equal(await agySupportsAcpAsync(controlled,5000),false);
 writeFileSync(marker,"ready");
 assert.equal(await agySupportsAcpAsync(controlled,5000),false,"普通失败保留负缓存");
 clearAgyAcpSupportCache();
 assert.equal(await agySupportsAcpAsync(controlled,5000),true);
 // Same binary and stamp: external marker changes a hanging command into a successful one.
 const gate=join(dir,"gate"), release=join(dir,"release");
 writeFileSync(gate,`#!/bin/sh
if [ -f "${release}" ]; then printf ' acp \\n'; else while :; do :; done; fi
`,{mode:0o755});
 assert.equal(await agySupportsAcpAsync(gate,100),false);
 writeFileSync(release,"ready");
 assert.equal(await agySupportsAcpAsync(gate,5000),true,"超时不得写入负缓存");
});
