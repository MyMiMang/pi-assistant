import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectPlatformOptionalDeps } from "../src/cli-agents/native-install.ts";
test("平台可选依赖：缺失、完整、取反、any、libc 组合、损坏锁和符号链接",()=>{
 const dir=mkdtempSync(join(tmpdir(),"optional-deps-"));
 const env={platform:"linux" as const,arch:"arm64",libc:"glibc"};
 const check=()=>inspectPlatformOptionalDeps(dir,"@test/cli",env);
 try {
  assert.deepEqual(check(),{missing:[],presentPaths:[]});
  const packages:Record<string,unknown>={"node_modules/@test/cli":{optionalDependencies:{binary:"*",foreign:"*",negated:"*",any:"*", "linux-arm64":"*", "linux-arm64-musl":"*"}},
   "node_modules/binary":{os:["linux"],cpu:["arm64"]},"node_modules/foreign":{os:["darwin"]},
   "node_modules/negated":{os:["!linux"]},"node_modules/any":{os:["any"]},
   "node_modules/linux-arm64":{os:["linux"],cpu:["arm64"]},"node_modules/linux-arm64-musl":{os:["linux"],cpu:["arm64"]}};
  writeFileSync(join(dir,"package-lock.json"),JSON.stringify({packages}));
  assert.deepEqual(check().missing,["binary","any","linux-arm64 / linux-arm64-musl"]);
  for(const name of ["binary","any","linux-arm64-musl"]){mkdirSync(join(dir,"node_modules",name),{recursive:true});writeFileSync(join(dir,"node_modules",name,"package.json"),"{}");}
  assert.equal(check().missing.length,0);assert.equal(check().presentPaths.length,3);
  rmSync(join(dir,"node_modules/binary"),{recursive:true});symlinkSync(join(dir,"node_modules/any"),join(dir,"node_modules/binary"),"junction");
  assert.deepEqual(check().missing,["binary"]);
  writeFileSync(join(dir,"package-lock.json"),"{");assert.deepEqual(check().missing,["package-lock.json"]);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test("npm 零退出但缺平台包拒绝切换；同版本坏目录修复、缓存失效、启动清理保旧",async()=>{
 const {NativeInstaller}=await import("../src/cli-agents/native-install.ts");
 const {createHash}=await import("node:crypto");
 const {readFileSync,existsSync}=await import("node:fs");
 const dir=mkdtempSync(join(tmpdir(),"optional-install-")),bytes=Buffer.from("fixture");
 const integrity="sha512-"+createHash("sha512").update(bytes).digest("base64");
 let version="1.0.0",complete=true;
 const release=(v:string)=>({packageName:"@test/cli",version:v,integrity,bin:"cli"});
 const installer=new NativeInstaller({dataDir:dir,releases:{gemini:release(version)},run:async r=>{
  if(r.args[0]==="pack"){version=r.args[1].split("@").pop()!;writeFileSync(join(r.cwd,"pkg.tgz"),bytes);return JSON.stringify([{filename:"pkg.tgz"}]);}
  assert.ok(r.args.includes("--fetch-retries=5"));assert.ok(r.args.includes("--fetch-timeout=600000"));
  const pkg=join(r.cwd,"node_modules/@test/cli");mkdirSync(pkg,{recursive:true});
  writeFileSync(join(pkg,"package.json"),JSON.stringify({name:"@test/cli",version,bin:{cli:"entry.js"}}));writeFileSync(join(pkg,"entry.js"),"console.log('fixture')");
  writeFileSync(join(r.cwd,"package-lock.json"),JSON.stringify({packages:{"node_modules/@test/cli":{optionalDependencies:{binary:"*"}},"node_modules/binary":{os:[process.platform],cpu:[process.arch]}}}));
  if(complete){mkdirSync(join(r.cwd,"node_modules/binary"));writeFileSync(join(r.cwd,"node_modules/binary/package.json"),"{}");}
  return "";
 }});
 try{
  await installer.install("gemini");
  const root=join(dir,"cli-agents/gemini"),pointer=()=>readFileSync(join(root,"current.json"),"utf8");
  const old=pointer();complete=false;
  await assert.rejects(installer.install("gemini",release("2.0.0")),/安装不完整/);assert.equal(pointer(),old);
  complete=true;await installer.install("gemini",release("2.0.0"));
  assert.ok(installer.installed("gemini"));
  rmSync(join(root,"2.0.0/node_modules/binary"),{recursive:true});
  assert.equal(installer.installed("gemini"),null);assert.match(installer.installIssue("gemini")!,/安装不完整/);
  installer.cleanupOnStartup();assert.ok(existsSync(join(root,"1.0.0")));
  await installer.install("gemini",release("2.0.0"));assert.ok(installer.installed("gemini"));assert.equal(installer.installIssue("gemini"),undefined);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test("四种 CLI 非零版本检测拒绝且不回显敏感 stderr；Codex 登录非零仍为已安装",async()=>{
 const {detectClaude,detectCodex,detectAgy,detectOpencode}=await import("../src/cli-agents/detect.ts");
 const dir=mkdtempSync(join(tmpdir(),"optional-detect-"));const file=join(dir,"fake.mjs");
 try{
  for(const missing of [true,false]){
   writeFileSync(file,`console.error(${JSON.stringify((missing?"Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: ":"")+"SECRET_NOT_FOR_OUTPUT https://private.example")});process.exit(1);`);
   for(const detect of [detectClaude,detectCodex,detectAgy,detectOpencode]){
    const status=await detect({command:process.execPath,commandArgs:[file],dataDir:dir,homeOverride:dir,baseEnv:{HOME:dir},timeoutMs:5000});
    assert.equal(status.installed,false);assert.equal(status.loggedIn,false);
    if(missing) assert.ok(status.error!.includes("（@openai/codex-darwin-arm64）"));
    assert.match(status.error!,missing?/缺少平台运行组件/:/退出码 1/);assert.doesNotMatch(status.error!,/SECRET|private.example/);
   }
  }
  writeFileSync(file,"if(process.argv.includes('--version')){console.log('1.2.3')}else{console.error('SECRET');process.exit(1)}");
  const status=await detectCodex({command:process.execPath,commandArgs:[file],baseEnv:{HOME:dir}});
  assert.equal(status.installed,true);assert.equal(status.loggedIn,false);assert.equal(status.error,undefined);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test("两种服务呈现安装缺损，操作中隐藏旧诊断",async t=>{
 const {nativeInstaller}=await import("../src/cli-agents/managed-install.ts");
 const {managedActions}=await import("../src/cli-agents/managed-actions.ts");
 const {nativeService}=await import("../src/native-cli-service.ts");
 t.mock.method(nativeInstaller,"installed",()=>null);
 t.mock.method(nativeInstaller,"installIssue",()=>"fixture 安装不完整");
 let reject!: (e:Error)=>void;
 t.mock.method(nativeInstaller,"install",()=>new Promise((_r,j)=>{reject=j;}));
 const managed=managedActions("codex","CODEX_COMMAND",()=>null,async()=>{});
 assert.match(managed.extra().error!,/安装不完整/);
 managed.actions.install();assert.equal(managed.extra().error,undefined);
 for(let i=0;i<200 && !reject;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(typeof reject,"function");reject(new Error("fixture end"));await new Promise(r=>setTimeout(r,10));
 const service=nativeService("gemini");
 const models={} as Parameters<typeof service.check>[0];
 try{
  assert.match(String((await service.check(models)).error),/安装不完整/);
  service.actions!.install();
  assert.equal((await service.check(models)).error,undefined);
  for(let i=0;i<200 && !reject;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(typeof reject,"function");reject(new Error("fixture end"));await new Promise(r=>setTimeout(r,10));
 }finally{service.dispose();}
});
