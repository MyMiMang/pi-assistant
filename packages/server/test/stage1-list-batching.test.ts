import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { initModels, cliChannelsReady } from "../src/models.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { agentJson, listAgentJson } from "../src/routes/agents.ts";
import { listAgents } from "../src/runtime.ts";
import { listRooms, roomJson } from "../src/rooms/index.ts";
import { listWorkItems, summarizeItems, summary, type WorkItemRow } from "../src/work-items/store.ts";
import type { RoomRow } from "../src/rooms/store.ts";
await initModels(memoryCredentialStore());await cliChannelsReady();
const at=Date.now();
for(let i=0;i<35;i++){
 db.prepare("INSERT INTO agents(id,name,avatar,color,conversation_id,created_at) VALUES(?,?,'A','#000',?,?)").run('batch-a'+i,'Agent '+i,'batch-c'+i,at);
 db.prepare("INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,'',?,?)").run('batch-c'+i,'batch-a'+i,at,at);
 db.prepare("INSERT INTO messages(id,agent_id,conversation_id,role,content,created_at,updated_at) VALUES(?,?,?,'assistant',?,?,?)").run('batch-m'+i,'batch-a'+i,'batch-c'+i,'long'.repeat(100),at,at);
}
for(let i=0;i<5;i++){
 db.prepare("INSERT INTO rooms(id,name,created_at,updated_at) VALUES(?,?,?,?)").run('batch-r'+i,'Room '+i,at,at);
 for(let j=0;j<7;j++)db.prepare("INSERT INTO room_members(room_id,agent_id,conversation_id,name,avatar,color,joined_at) VALUES(?,?,?,'A','A','#000',?)").run('batch-r'+i,'batch-a'+(i*7+j),'batch-c'+(i*7+j),at);
 for(let j=0;j<20;j++)db.prepare("INSERT INTO work_items(id,room_id,title,status,owner_agent_id,created_by,created_at,updated_at) VALUES(?,?,'work','active',?,'user',?,?)").run(`batch-w${i}-${j}`,'batch-r'+i,'batch-a'+(i*7+j%7),at,at);
}
function sqlCount(fn:()=>void){const proto=Object.getPrototypeOf(db.prepare('SELECT 1')), names=['get','all','run'];const original=names.map(n=>proto[n]);let count=0;names.forEach((n,i)=>{proto[n]=function(...args:unknown[]){count++;return original[i].apply(this,args);};});try{fn();return count;}finally{names.forEach((n,i)=>proto[n]=original[i]);}}

test("35 助理列表字段不变，热读取固定 2 SQL；5 群不按成员/任务放大查询",()=>{
 const expected=listAgents().map(a=>agentJson(a));
 assert.deepEqual(JSON.parse(JSON.stringify(listAgentJson())),JSON.parse(JSON.stringify(expected)));assert.equal(sqlCount(()=>listAgentJson()),2);
 const rooms=db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC').all() as unknown as RoomRow[];
 const old=rooms.map(r=>roomJson(r));assert.deepEqual(JSON.parse(JSON.stringify(listRooms())),JSON.parse(JSON.stringify(old)));
 assert.ok(sqlCount(()=>listRooms())<=9);
});

test("任务页摘要与逐条路径一致，批量固定查询且保留分组统计",()=>{
 const rows=db.prepare("SELECT * FROM work_items WHERE room_id='batch-r0' ORDER BY updated_at DESC,id DESC").all() as unknown as WorkItemRow[];
 assert.deepEqual(summarizeItems(rows),rows.map(r=>summary(r)));
 const result=listWorkItems('batch-r0');assert.equal(result.items.length,20);assert.equal(result.counts.active,20);assert.equal(result.groups.doing,20);
 assert.ok(sqlCount(()=>listWorkItems('batch-r0'))<=6);
});
