import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { selectContextMemory, extractRecallTerms } from "../src/memory/context-select.ts";
import { memory } from "../src/memory/index.ts";

test("总结配额受保护，总预算包含脚注，无总结时让给后续", () => {
 const visible = Array.from({length:20},(_,i)=>({id:"core"+i,bank:"user",scope:"user" as const,kind:"fact" as const,status:"verified" as const,category:"profile" as const,text:"用户偏好"+ "长".repeat(90),createdAt:new Date().toISOString()}));
 const related = Array.from({length:10},(_,i)=>({...visible[i],id:"related"+i,category:"project" as const,text:"相关项目"+ "细节".repeat(40)}));
 for (const helper of [false,true]) {
  const budget=helper?1000:2200;
  const notes = visible.slice(0,3).map((i,n)=>({...i,id:"note"+n,bank:"agent_budget",scope:"agent" as const,kind:"note" as const,category:"note" as const,text:"近期便签"+"进展".repeat(40)}));
  const input={visible:[...visible,...notes],related,budget,helper,parent:true,taskId:null};
  const result=selectContextMemory({...input,insights:["心智模型一"+"总结".repeat(300),"心智模型二"+"总结".repeat(300)]});
  assert.ok(result.length<=budget); assert.match(result,/自动整理出的认识/);
  assert.match(result,/心智模型一/); assert.match(result,/心智模型二/);
  assert.ok(result.indexOf("自动整理出的认识")<result.indexOf("可能相关"));
  const empty=selectContextMemory({...input,insights:[]});
  assert.doesNotMatch(empty,/自动整理出的认识/); assert.ok(empty.length<=budget);
  assert.ok((empty.match(/related/g)??[]).length >= (result.match(/related/g)??[]).length);
 }
});
test("默认作用域按分类推导，显式共享与帮手隔离不变", async () => {
 const agent="scope-calibration";
 for(const [content,category,scope] of [
  ["项目采用SQLite",undefined,"agent"],
  ["用户偏好简洁",undefined,"user"],
  ["全局规则：先核对证据",undefined,"user"],
  ["具体规则","project","agent"],
  ["用户全局约定","rule","user"],
 ] as const) {
  const r=await memory.remember(agent,null,{content,category});
  assert.equal((await memory.list(agent)).find(i=>i.id===r.id)?.scope,scope);
 }
 const explicit=await memory.remember(agent,null,{content:"显式共享的项目事实",scope:"user",category:"project"});
 assert.equal((await memory.list(agent)).find(i=>i.id===explicit.id)?.scope,"user");
 const helper=await memory.remember(agent,"c",{content:"用户偏好简洁回答",actor:"subagent",taskId:"t"});
 const row=(await memory.list(agent,undefined,undefined,{parent:true})).find(i=>i.id===helper.id)!;
 assert.equal(row.scope,"task"); assert.equal(row.status,"draft");
});
test("中文和混合查询过滤停用词，合并 FTS 与二字匹配", async () => {
 assert.deepEqual(extractRecallTerms("请问，画布、豆包和微信！Node 24；A？"),["画布","豆包","微信","node","24"]);
 const agent="recall-terms";
 await memory.remember(agent,null,{scope:"agent",content:"画布采用淡紫色"});
 await memory.remember(agent,null,{scope:"agent",content:"TypeScript 程序负责索引"});
 await memory.remember(agent,null,{scope:"agent",content:"西瓜配酸奶"});
 const matches=await memory.recall(agent,null,"画布 TypeScript");
 assert.equal(matches.length,2);
 assert.ok(matches.some(i=>i.text.includes("画布")));
 assert.ok(matches.some(i=>i.text.includes("TypeScript")));
});

test("跨项目事实不常驻；话题召回、短期和草稿视角分别筛选",async()=>{
 const agent="recall-context", conv="context-main";
 await memory.remember(agent,conv,{scope:"user",content:"用户叫米米"});
 await memory.remember(agent,conv,{scope:"agent",content:"本助理约定核对原档"});
 const topic=await memory.remember("other-agent",null,{scope:"user",category:"project",content:"画布项目采用淡紫色主题，与旧稿区分"});
 await memory.remember("other-agent",null,{scope:"user",category:"project",content:"电影项目用片场白纸风格"});
 await memory.remember(agent,conv,{scope:"conversation",kind:"note",content:"今天先暂停验收"});
 await memory.remember(agent,conv,{scope:"task",actor:"subagent",taskId:"one",content:"本任务草稿可读"});
 await memory.remember(agent,conv,{scope:"task",actor:"subagent",taskId:"other",content:"另一任务草稿不串位"});
 const quiet=await memory.context(agent,conv,"");
 assert.match(quiet,/用户叫米米/); assert.match(quiet,/核对原档/); assert.match(quiet,/暂停验收/);
 assert.match(quiet,/2 条帮手\/后台草稿/); assert.doesNotMatch(quiet,/淡紫色|片场白纸|本任务草稿可读/);
 assert.match(quiet,/可用 memory_recall/);
 const relevant=await memory.context(agent,conv,"画布主题");
 assert.ok(relevant.includes(topic.id)); assert.doesNotMatch(relevant,/片场白纸/);
 const helper=await memory.context(agent,conv,"画布主题",undefined,{parent:false,taskId:"one"});
 assert.ok(helper.length<=1000); assert.match(helper,/本任务草稿可读/); assert.doesNotMatch(helper,/另一任务草稿不串位/);
 assert.ok(relevant.length<=2200);
});
