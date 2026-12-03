import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractRecallTerms } from "../src/memory/context-select.ts";
import { memory } from "../src/memory/index.ts";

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
