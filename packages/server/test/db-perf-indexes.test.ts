import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/db.ts";
import { createConversation, listConversations } from "../src/conversations.ts";
import { insertMessage, lastContextTokens } from "../src/messages.ts";
test("查询使用复合索引，消息契约与预览有界", () => {
 const plan=(sql:string,...args:any[])=>JSON.stringify(db.prepare("EXPLAIN QUERY PLAN "+sql).all(...args));
 for(const [column,index] of [["conversation_id","messages_conv_client"],["room_id","messages_room_client"]]) {
  assert.match(plan("SELECT * FROM messages WHERE "+column+" = ? AND client_id = ? ORDER BY rowid DESC LIMIT 1","c","key"),new RegExp(index));
 }
 for (const [sql, indexes, args] of [
  ["SELECT id, reply_snapshot FROM messages WHERE reply_to_id = ?", ["messages_reply_to"], ["id"]],
  ["SELECT content, meta FROM messages WHERE subagent_id = ? AND role = 'tool' ORDER BY rowid DESC LIMIT 5", ["messages_subagent"], ["id"]],
  ["SELECT rowid AS seq, * FROM messages WHERE (task_id = ? OR subagent_id = ?) AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 5", ["messages_task", "messages_subagent"], ["id","id",999]],
 ] as const) {
  const p=plan(sql,...args); assert.doesNotMatch(p,/SCAN messages/);
  for (const index of indexes) assert.match(p,new RegExp(index));
 }
 const usage="SELECT json_extract(meta, '$.usage') FROM messages WHERE conversation_id = ? AND role = 'assistant' AND json_extract(meta, '$.usage') IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1";
 const detail=plan(usage,"c"); assert.match(detail,/messages_conv_role_time/); assert.doesNotMatch(detail,/TEMP B-TREE/);
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run("perf","测试","A","#000",1);
 const conv=createConversation("perf");
 assert.equal(listConversations("perf")[0].message_count,0);
 const msg=insertMessage({agentId:"perf",conversationId:conv.id,role:"assistant",content:"中".repeat(500),clientId:"key",meta:{usage:{input:123}}});
 assert.equal(msg.clientId,"key"); assert.ok(!("client_id" in msg)); assert.equal(lastContextTokens(conv.id),123);
 const list=listConversations("perf"); assert.equal(list[0].message_count,1); assert.equal(list[0].last?.length,200);
});
