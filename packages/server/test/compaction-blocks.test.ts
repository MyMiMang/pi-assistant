import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BLOCK_CHECKPOINT_TYPE, blockSourceScope, blockHash, planBlockCompaction, serializeCompactionRecords, splitBlockText } from "../src/pi-adapter/compaction-blocks.ts";
import { summaryPlan, summaryOutputBudget, maxSummaryReserve } from "../src/pi-adapter/compaction-budget.ts";
import { runBlockCompaction, type BlockProgress } from "../src/pi-adapter/compaction-runner.ts";
import { CHECKPOINT_TYPE, compactionAnchor } from "../src/pi-adapter/compaction-checkpoint.ts";

const model=(contextWindow=32000,provider="A")=>({provider,id:provider,api:"openai-completions",baseUrl:"mock://"+provider,contextWindow,maxTokens:4096}) as Model<string>;
const user=(content:string)=>({role:"user" as const,content,timestamp:1});
const reply=(text:string)=>({role:"assistant",stopReason:"stop",content:[{type:"text",text}],usage:{totalTokens:1}}) as AssistantMessage;
const plan=(m:Model<string>,history:ReturnType<typeof user>[],sm:SessionManager,focus="保留约束",previous="")=>
 planBlockCompaction(history,previous,focus,summaryPlan(m,[],"",focus),sm.getBranch());
const save=(sm:SessionManager)=>(d:unknown)=>{sm.appendCustomEntry(BLOCK_CHECKPOINT_TYPE,d);};
const signal=()=>new AbortController().signal;

test("结构化文本不双重转义，标准块逐 Unicode 标量无损切分",()=>{
 const value='中文😀 const a = {"line":"x\\n"};\n'.repeat(6000);
 const messages=[{role:"toolResult" as const,toolName:"read",toolCallId:"fixture",timestamp:1,isError:false,content:[{type:"text" as const,text:value}]}];
 const text=serializeCompactionRecords(messages);
 assert.equal(text,"[toolResult read id=fixture ok]\n"+value+"\n\n");
 const blocks=splitBlockText(text);
 assert.equal(blocks.join(""),text);
 for(const part of blocks) { assert.equal(Buffer.from(part).toString("utf8"),part); assert.ok(part.length<=26000); }
 assert.equal(blockHash(text,"focus"),blockHash(text,"focus"));
 assert.notEqual(blockHash(text,"focus"),blockHash(text,"other"));
});

test("跨模型恢复前三块零重复，旧 v3 共存；历史或 focus 变更不复用",async()=>{
 const sm=SessionManager.inMemory(); sm.appendMessage(user("branch"));
 sm.appendCustomEntry(CHECKPOINT_TYPE,{identity:"old-v3",completed:1,summary:"旧摘要"});
 const anchor=compactionAnchor(sm.getBranch());
 const history=Array.from({length:8},(_,i)=>user("唯一块"+i+"\n"+"历史中文"+i+"\n"+"数".repeat(10000)));
 const first=plan(model(),history,sm); assert.equal(first.direct,false); assert.ok(first.blocks.length>3);
 let calls=0;
 await assert.rejects(runBlockCompaction(first,signal(),async()=>{if(++calls===4)throw Error("quota");return reply("已完成块"+calls);},undefined,save(sm)),/quota/);
 assert.equal(sm.getBranch().filter(e=>e.type==="custom"&&e.customType===BLOCK_CHECKPOINT_TYPE).length,3);
 assert.equal(compactionAnchor(sm.getBranch()),anchor);
 const second=plan(model(64000,"B"),history,sm);
 assert.deepEqual(second.blocks,first.blocks);
 const forbidden=first.blocks.slice(0,3).map(b=>b.text);
 let resumedCalls=0; let last:BlockProgress|undefined;
 await runBlockCompaction(second,signal(),async ctx=>{
  resumedCalls++;const text=JSON.stringify(ctx.messages);
  for(const old of forbidden) assert.ok(!text.includes(JSON.stringify(old).slice(1,-1)));
  return reply("B块摘要"+resumedCalls);
 },undefined,save(sm),p=>{last=p;});
 assert.equal(resumedCalls,first.blocks.length-3+1);
 assert.equal(last?.resumed,3);assert.equal(last?.completed,last?.total);
 assert.equal(plan(model(),[...history,user("新增历史")],sm).cache.size,0);
 assert.equal(plan(model(),history,sm,"新的重点").cache.size,0);
 sm.appendCompaction("正式摘要",sm.getBranch()[0].id,1);
 assert.equal(plan(model(),history,sm).cache.size,0);
});

test("切模型尾部切点改变仍复用相同标准前缀；新增事实历史才失效",()=>{
 const sm=SessionManager.inMemory();
 const prefix=user("原始前缀"+"中".repeat(40000)),tail=user("不同窗口可能纳入的较近历史");
 sm.appendMessage(prefix);sm.appendMessage(tail);
 const scope=blockSourceScope(sm.getBranch());
 const a=planBlockCompaction([prefix],"","",summaryPlan(model(),[],"",""),sm.getBranch(),scope);
 const first=a.blocks[0];
 save(sm)({version:1,sourceHash:a.sourceHash,blockHash:first.hash,summary:"此前已保存的块"});
 sm.appendModelChange("B","different");
 assert.equal(blockSourceScope(sm.getBranch()),scope);
 const b=planBlockCompaction([prefix,tail],"","",summaryPlan(model(64000,"B"),[],"",""),sm.getBranch(),blockSourceScope(sm.getBranch()));
 assert.equal(b.blocks[0].hash,first.hash);
 assert.equal(b.cache.get(first.hash),"此前已保存的块");
 sm.appendMessage(user("新增用户事实"));
 const changed=planBlockCompaction([prefix,tail],"","",summaryPlan(model(),[],"",""),sm.getBranch(),blockSourceScope(sm.getBranch()));
 assert.equal(changed.cache.size,0);
});

test("大窗口直通一次；输出预算按窗口且字符渠道 carry 有界",async()=>{
 for(const [window,expected] of [[32000,1000],[128000,2048],[256000,3072]]){
  assert.equal(summaryOutputBudget(model(window)),expected);
 }
 const agy={...model(1000000),provider:"antigravity",api:"antigravity-cli"};
 assert.ok(maxSummaryReserve(agy,0).length<=60000*0.28);
 const sm=SessionManager.inMemory(), p=plan(model(1000000),[user("代码\n"+'const x = {"a":"中文😀"};\n'.repeat(6000))],sm);
 assert.equal(p.direct,true);
 let calls=0;await runBlockCompaction(p,signal(),async()=>{calls++;return reply("六节交接单");},undefined,save(sm));
 assert.equal(calls,1);
});

test("超长候选先落盘，恢复只收短已存结果；取消后的完整结果也留存",async()=>{
 const sm=SessionManager.inMemory(),history=[user("原文独有标记")],p=plan(model(),history,sm);
 const oversized="摘要独有标记"+"待办".repeat(3000);let calls=0;
 await assert.rejects(runBlockCompaction(p,signal(),async ctx=>{
  calls++;if(calls===1)return reply(oversized);
  assert.equal(plan(model(),history,sm).cache.get(p.directKey),oversized);
  assert.doesNotMatch(JSON.stringify(ctx.messages),/原文独有标记/);throw Error("quota");
 },undefined,save(sm)),/quota/);
 let retry=0;
 await runBlockCompaction(plan(model(32000,"B"),history,sm),signal(),async ctx=>{
  retry++; assert.match(JSON.stringify(ctx.messages),/summary-to-shorten/);
  assert.doesNotMatch(JSON.stringify(ctx.messages),/原文独有标记/);return reply("短摘要");
 },undefined,save(sm));
 assert.equal(retry,1);
 const stopped=SessionManager.inMemory(),abort=new AbortController();
 await assert.rejects(runBlockCompaction(plan(model(),history,stopped),abort.signal,async()=>{abort.abort();return reply("迟到完整摘要");},undefined,save(stopped)));
 assert.equal(plan(model(),history,stopped).cache.size,1);
});

test("合成代码工具日志：相对旧多层 JSON 调用段数至少减少一半",async()=>{
 const value=('const path = "C:\\\\tmp\\\\fixture";\\n'+JSON.stringify({text:'中文😀"\\\\\\n'})).repeat(5000);
 const history=[{role:"toolResult" as const,toolCallId:"bench",toolName:"read",timestamp:1,isError:false,content:[{type:"text" as const,text:value}]}];
 const target=model(256000);
 const limits=summaryPlan(target,[],"","");
 const oldLimits=summaryPlan({...target,maxTokens:1024},[],"","");
 const oldText=JSON.stringify({role:"toolResult",text:JSON.stringify(history[0].content)})+"\n";
 const legacySegments=splitBlockText(oldText,oldLimits.limit,Infinity,true).length;
 const sm=SessionManager.inMemory(),p=planBlockCompaction(history,"","",limits,sm.getBranch());
 let calls=0;
 await runBlockCompaction(p,signal(),async()=>reply("摘要"+(++calls)),undefined,save(sm));
 assert.ok(calls<=legacySegments/2,JSON.stringify({legacySegments,calls}));
 console.log("BLOCK_BENCH "+JSON.stringify({legacySegments,calls}));
});

test("自适应输出降低收短次数，真正超长仍保存后收短",async()=>{
 const counts:number[]=[];
 for(const window of [32000,256000]){
  const sm=SessionManager.inMemory(),p=plan(model(window),[user("已核验的合成历史")],sm);
  let n=0;
  await runBlockCompaction(p,signal(),async()=>reply(++n===1?"已核验事实。".repeat(700):"短摘要"),undefined,save(sm));
  counts.push(n);
 }
 assert.deepEqual(counts,[2,1]);
});

test("分层归约全部可恢复，字符渠道每个实际请求仍在预算内",async()=>{
 const sm=SessionManager.inMemory(),m={...model(32000),provider:"antigravity",api:"antigravity-cli"};
 const history=Array.from({length:18},(_,i)=>user("块"+i+"\n"+"文".repeat(9000)));
 const p=plan(m,history,sm);let calls=0;let last:BlockProgress|undefined;
 await runBlockCompaction(p,signal(),async ctx=>{
  calls++;const text=ctx.messages[0].content;assert.equal(typeof text,"string");
  assert.ok(JSON.stringify(text).length<=p.charBudget);
  return reply("摘要"+calls+"事".repeat(1800));
 },undefined,save(sm),state=>{last=state;if(state.completed===p.blocks.length)assert.ok(state.total>state.completed,"Map 后仍预留 Reduce 进度");});
 assert.ok(calls>p.blocks.length+1,"多层归约不只一次 merge");
 assert.equal(last?.completed,last?.total);
 let retries=0;
 await runBlockCompaction(plan(m,history,sm),signal(),async()=>{retries++;return reply("不应调用");},undefined,save(sm));
 assert.equal(retries,0);
});

test("极小窗口只对子块分拆，归约检查点重开可复用",async()=>{
 const sm=SessionManager.inMemory(), history=[user("a".repeat(42000))],m={...model(8000),maxTokens:512};
 const p=plan(m,history,sm);assert.equal(p.direct,false);
 let calls=0;
 await runBlockCompaction(p,signal(),async()=>reply("短摘要"+(++calls)),undefined,save(sm));
 assert.ok(calls>p.blocks.length);
 let replay=0; await runBlockCompaction(plan(m,history,sm),signal(),async()=>{replay++;return reply("不应调用");},undefined,save(sm));
 assert.equal(replay,0);
});
