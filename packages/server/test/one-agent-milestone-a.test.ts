/** 正式 HTTP / WS、临时 SQLite、内存凭据和 Pi Mock；不启动浏览器或任何外部渠道。 */
import { TEST_DATA_DIR, isTempDataDir } from "./setup.ts";
import assert from "node:assert/strict";
import { test, after, beforeEach } from "node:test";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

assert.ok(isTempDataDir(TEST_DATA_DIR));
Object.assign(process.env,{ PIA_PORT:"0", PIA_HOST:"127.0.0.1", PIA_MOCK:"1", PIA_SECRETS:"file" });
const M = await import("../src/models.ts");
await M.initModels(memoryCredentialStore());
assert.equal(M.defaultModel()?.provider,"mock");
const { db } = await import("../src/db.ts");
const { startHttp } = await import("../src/http.ts");
const { ensureOneAgentSchema } = await import("../src/one-agent/schema.ts");
const { recoverInbox, receive } = await import("../src/one-agent/inbox.ts");
const { homeConfig } = await import("../src/one-agent/home.ts");
const { bootstrapWorkItems } = await import("../src/work-items/exec.ts");
const { workView } = await import("../src/one-agent/work-view.ts");
const { runtime } = await import("../src/runtime.ts");
const { saveUpload } = await import("../src/files.ts");
const { observeTurn, hasCreateGrant, recordSuggestion, resolveSuggestion } = await import("../src/skill-intel.ts");
const server = startHttp();
await once(server,"listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:"+addr.port;
after(async () => { server.close(); await once(server,"close"); });
type Json = Record<string,any>;
async function request(path:string, body?:Json, code=200, method=body?"POST":"GET") {
	const url = base+(path.startsWith("/api/")?path:"/api/one-agent"+path);
	const res = await fetch(url,{ method,headers:{ "content-type":"application/json" },body:body?JSON.stringify(body):undefined });
	const text = await res.text();
	assert.equal(res.status,code,method+" "+path+": "+text.slice(0,450));
	return JSON.parse(text) as Json;
}
const config = (input:Json={enabled:true}) => request("/config",input,200,"PATCH");
const post = (clientId:string,text:string,b:Json={},code=200) => request("/messages",{ clientId,text,...b },code);
const act = (id:string,op:string,b:Json,code=200) => request("/work/"+id+"/"+op,b,code);
const count = (sql:string,...params:string[]) => Number(db.prepare("SELECT COUNT(*) AS n FROM "+sql).get(...params)!.n);
async function until(fn:()=>unknown) {
	const end = Date.now()+15_000;
	while (!fn()) {
		if (Date.now()>end) throw new Error("未等到："+String(fn));
		await delay(15);
	}
}
const status = (id:string) => db.prepare("SELECT status FROM work_items WHERE id=?").get(id)?.status;
async function done(id:string) {
	await until(() => status(id) === "done" || status(id) === "paused");
	const w = await request("/work/"+id);
	assert.equal(w.status,"done",JSON.stringify(w));
	return request("/deliverables/"+w.deliverableId);
}
function gate() {
	let release!:()=>void;
	const wait = new Promise<void>(r => { release=r; });
	return { wait, release };
}
const ok = (text:string) => ({ text, toolCalls:[], usage:{input:5,output:4}, stopReason:"stop" as const });
beforeEach(() => {
	assert.ok(isTempDataDir(TEST_DATA_DIR));
	for (const table of ["memory_fts","memory_items","memory_banks","work_item_events","work_item_runs","work_items","one_agent_commands","one_agent_segments","one_agent_events",
		"one_agent_evolutions","one_agent_evolution_evidence","one_agent_playbook_checks","one_agent_habit_tombstones",
		"one_agent_leases","one_agent_habits","one_agent_autonomy","one_agent_deliverables","messages","conversations","agents","one_agent_home"])
		db.exec("DELETE FROM "+table);
	ensureOneAgentSchema();
});

test("A · 默认关闭、开关回退、旧同意及旧发送入口不越界，普通对话仍可授权",async () => {
	assert.equal((await request("/config")).enabled,false);
	assert.equal(count("agents"),0);
	await post("off","方案A",{},409);
	assert.equal((await fetch(base+"/api/one-agent/config",{ headers:{origin:"null"} })).status,403);
	const original = await request("/api/agents",{ name:"旧助理" });
	const h = await config();
	assert.notEqual(h.agentId,original.id);
	assert.equal((await config()).conversationId,h.conversationId);
	assert.equal(count("one_agent_segments WHERE ordinal=0"),1);
	const rows = await request("/api/agents");
	assert.equal(JSON.stringify(rows).includes(h.agentId),false);
	for (const cid of [original.conversation_id,h.conversationId]) {
		const id = recordSuggestion(h.agentId,cid,{ kind:"create",topic:"整理资料" });
		resolveSuggestion(id,"accepted");
		assert.equal(hasCreateGrant(cid),cid===original.conversation_id);
	}
	assert.equal(observeTurn({ agentId:h.agentId,conversationId:h.conversationId,userText:"某个连续任务",tools:["bash"],usedSkills:[] }),null);
	assert.equal(count("task_patterns WHERE conversation_id=?",h.conversationId),0);
	assert.equal(await runtime(h.agentId,h.conversationId).send("可以"),"none");
	await request("/api/agents/"+h.agentId+"/messages",{text:"可以"},409);
	await request("/api/agents/"+h.agentId,undefined,409,"DELETE");
	await request("/api/conversations/"+h.conversationId,undefined,409,"DELETE");
	await config({enabled:false});
	assert.equal(hasCreateGrant(h.conversationId),false);
	assert.equal((await config()).agentId,h.agentId);
	assert.equal(count("agents"),2);
});
test("A · 同键并发重投、异参拒绝；短事务出错不留下消息和事件",async () => {
	await config();
	const [a,b] = await Promise.all([post("k","20 的 15% 是多少？"),post("k","20 的 15% 是多少？")]);
	assert.equal(a.command.id,b.command.id);
	assert.equal(a.userMessage.id,b.userMessage.id);
	assert.equal(a.immediateReply.content,"3");
	assert.equal(count("messages"),2);
	await post("k","不同",{},409);
	await post("k","20 的 15% 是多少？",{ephemeral:true},409);
	await post("","测试",{},400);
	const cursor = homeConfig().lastEventSeq;
	db.exec("CREATE TEMP TRIGGER fail_receive BEFORE INSERT ON one_agent_commands BEGIN SELECT RAISE(ABORT,'interrupt'); END");
	try { assert.throws(() => receive({clientId:"err",text:"方案 B"}),/interrupt/); }
	finally { db.exec("DROP TRIGGER fail_receive"); }
	assert.equal(count("messages"),2);
	assert.equal(homeConfig().lastEventSeq,cursor);
});
test("A · 真实 Mock 双方案，交付永久留存、原版续改不覆盖，模板不泄漏旧数据或沿用授权",async () => {
	await config();
	const [a,b] = await Promise.all([post("a","方案 A：起草海报"),post("b","方案 B：周报，旧数据 91823")]);
	assert.notEqual(a.workItem.id,b.workItem.id);
	const [x,y] = await Promise.all([done(a.workItem.id),done(b.workItem.id)]);
	assert.match(x.body,/海报/);
	assert.doesNotMatch(x.body,/91823/);
	assert.match(y.body,/91823/);
	assert.ok(y.outline);
	assert.equal(count("work_item_runs WHERE status='done'"),2);
	const v2 = await post("v2","加上时间表",{mode:"revise_deliverable",targetDeliverableId:y.id,expectedRevision:y.revision});
	const edit = await done(v2.workItem.id);
	assert.equal(edit.parentId,y.id);
	assert.match(edit.body,/时间表/);
	assert.notEqual(edit.id,y.id);
	await request("/deliverables/"+y.id+"/template",{reuse:true});
	const fresh = await post("fresh","起草新品通知");
	const product = await done(fresh.workItem.id);
	assert.doesNotMatch(product.body,/91823|周报/);
	assert.match(product.body,/沿用结构/);
	assert.equal((await request("/about")).reusedDeliverables[0].id,y.id);
	await request("/deliverables/"+y.id+"/template",{reuse:false});
	assert.deepEqual((await request("/about")).reusedDeliverables,[]);
	assert.equal((await request("/deliverables")).deliverables.length,4);
	assert.deepEqual(await request("/deliverables/"+y.id),y);
	assert.equal(count("subagents"),0);
});
test("A · 在飞 A/B 各自独立，旧恢复器不双启；翻篇、关闭后可停 A、取回 B，迟到回调丢弃",async t => {
	await config();
	const slow = gate(), sent:string[] = [], signals:AbortSignal[] = [];
	t.mock.method(M.models,"complete",async (_p:string,_m:string,o:{signal:AbortSignal;messages:{text:string}[]}) => {
		const text = o.messages[0].text;
		sent.push(text); signals.push(o.signal); await slow.wait;
		return ok("完成："+text);
	});
	const a = await post("a","方案 A 画布"), b = await post("b","方案 B 调研");
	await until(() => sent.length===2);
	assert.equal((await request("/work")).running,2);
	assert.equal(bootstrapWorkItems(),0);
	recoverInbox(); recoverInbox();
	assert.equal(sent.length,2);
	assert.equal(count("work_item_runs WHERE status='running'"),2);
	const page = await request("/turn-page",{clientId:"p"});
	assert.equal((await request("/turn-page",{clientId:"p"})).segmentId,page.segmentId);
	assert.equal(count("one_agent_segments WHERE closed_at IS NULL AND focus_work_id IS NULL"),1);
	assert.equal(count("messages WHERE role='system'"),1);
	await config({enabled:false});
	await post("another","新需求",{},409);
	assert.equal((await post("a","方案 A 画布")).command.id,a.command.id);
	const paused = await act(a.workItem.id,"pause",{expectedRevision:1});
	assert.equal(paused.revision,2);
	assert.equal(signals[0].aborted,true);
	assert.equal(signals[1].aborted,false);
	assert.equal(count("one_agent_leases WHERE run_id IS NOT NULL"),1);
	await request("/api/work-items/"+a.workItem.id+"/resume",{},409);
	slow.release();
	const product = await done(b.workItem.id);
	assert.match(product.body,/方案 B/);
	assert.equal(status(a.workItem.id),"paused");
	assert.equal(count("one_agent_deliverables"),1);
	assert.equal((await request("/deliverables")).deliverables[0].id,product.id);
	assert.equal((await config()).conversationId,a.userMessage.conversation_id);
	const r = await act(a.workItem.id,"resume",{expectedRevision:2});
	assert.equal(r.revision,3);
	assert.match((await done(a.workItem.id)).body,/方案 A/);
	assert.equal(sent.length,3);
});
test("A · 同一附件串行租约，取消释放后栅栏递增；每次只读取本入口上传",async t => {
	const h = await config();
	const file = saveUpload(h.agentId,"材料.txt",Buffer.from("附件中的特殊字样"));
	const slow = gate(), calls:string[]=[];
	t.mock.method(M.models,"complete",async (_p:string,_m:string,o:{messages:{text:string}[]}) => {
		calls.push(o.messages[0].text);
		if (calls.length===1) await slow.wait;
		return ok(o.messages[0].text);
	});
	await post("bad","排查",{attachments:["不存在"]},400);
	const a = await post("a","排查故障",{attachments:[file.id]});
	const b = await post("b","检查日志",{attachments:[file.id]});
	await until(() => calls.length===1);
	assert.equal(status(b.workItem.id),"pending");
	const result = await post("stop","只停排查故障，其他继续");
	assert.equal(result.workItem.id,a.workItem.id);
	const d = await done(b.workItem.id);
	slow.release();
	assert.equal(d.kind,"evidence");
	assert.match(d.body,/附件中的特殊字样/);
	assert.equal(db.prepare("SELECT fence_token FROM one_agent_leases WHERE resource=?").get("file:"+file.id)?.fence_token,2);
	assert.equal(count("one_agent_leases WHERE run_id IS NOT NULL"),0);
	assert.equal(workView(b.workItem.id).sceneKind,"evidence");
	await act(b.workItem.id,"screen-mode",{mode:"watch"},409);
});
test("A · 绑定确认只消费本版一次；自然语言、旧卡、重复、暂停和换版决定不能冒批",async () => {
	await config();
	await request("/autonomy/draft",{level:"ask"},200,"PATCH");
	const a = await post("a","方案 A"), b = await post("b","方案 B");
	const confirm = { decisionId:a.workItem.pendingDecision.decisionId,expectedRevision:1,optionId:"confirm" };
	await post("yes","可以");
	await post("stop","先停一下");
	assert.equal(status(a.workItem.id),"blocked");
	assert.equal(status(b.workItem.id),"blocked");
	await act(b.workItem.id,"decide",confirm,409);
	await act(a.workItem.id,"decide",{...confirm,expectedRevision:2},409);
	await act(a.workItem.id,"pause",{expectedRevision:1});
	await act(a.workItem.id,"decide",confirm,409);
	await act(a.workItem.id,"note",{expectedRevision:2,text:"别动"},409);
	const resumed = await act(a.workItem.id,"resume",{expectedRevision:2});
	assert.notEqual(resumed.pendingDecision.decisionId,confirm.decisionId);
	const yes = {...confirm,expectedRevision:3,decisionId:resumed.pendingDecision.decisionId};
	await act(a.workItem.id,"decide",yes);
	await act(a.workItem.id,"decide",yes,409);
	await done(a.workItem.id);
	assert.equal(count("work_item_runs"),1);
	assert.equal((await request("/work/"+b.workItem.id)).status,"blocked");
});
test("A · 显式补充可干净拆单，误开单可合并，撤项只出稿；旧操作不能覆盖新版本",async () => {
	await config();
	await request("/autonomy/draft",{level:"ask"},200,"PATCH");
	const a = await post("a","方案 A");
	const note = {targetWorkId:a.workItem.id,mode:"supplement",expectedRevision:1};
	const b = await post("b","方案 B",note);
	assert.match(b.workItem.requirement,/方案 B/);
	await post("stale","错版",note,409);
	const correct = (x:Json,fix:string,code=200) => request("/commands/"+x.command.id+"/correct",{fix},code);
	const split = await correct(b,"separate_task");
	assert.notEqual(split.workItem.id,a.workItem.id);
	assert.equal((await request("/work/"+a.workItem.id)).requirement,"方案 A");
	assert.equal((await correct(b,"separate_task")).workItem.id,split.workItem.id);
	const c = await post("c","方案 C");
	const merged = await correct(c,"merge_prev");
	assert.equal(merged.workItem.id,split.workItem.id);
	assert.match(merged.workItem.requirement,/方案 B\n补充：方案 C/);
	assert.equal(status(c.workItem.id),"cancelled");
	await correct(c,"draft_only",409);
	const d = await post("d","起草一封信");
	const draft = await correct(d,"draft_only");
	assert.equal(status(d.workItem.id),"cancelled");
	assert.equal(draft.command.workId,null);
	await until(() => count("one_agent_commands WHERE client_id='d' AND status='done'"));
	assert.match((await correct(d,"draft_only")).immediateReply.content,/起草一封信/);
	assert.equal(count("work_item_runs"),0);
});
test("A · 短答、润色绝不立项；临时隔离、习惯实效、代次墓碑与合并计数、撤回",async t => {
	await config();
	const spy = t.mock.method(M.models,"complete");
	assert.equal((await post("a","15% 是多少？")).immediateReply.content,"0.15");
	assert.equal((await post("b","3×7")).immediateReply.content,"21");
	assert.equal(spy.mock.callCount(),0);
	const original = (await request("/about")).habitGen;
	const h = await request("/habits",{text:"用简体中文",expectedHabitGen:original});
	await request("/habits/"+h.id,{text:"短句优先",expectedHabitGen:original},409,"PATCH");
	const patch = (v:Json) => request("/habits/"+h.id,v,200,"PATCH");
	await patch({text:"短句优先"});
	await post("polish","润色：这次更快了");
	await until(() => count("one_agent_commands WHERE client_id='polish' AND status='done'"));
	assert.equal(spy.mock.callCount(),1);
	assert.match(String(spy.mock.calls[0].arguments[2].systemPrompt),/短句优先/);
	assert.equal(count("work_items"),0);
	await patch({enabled:false});
	const del = await request("/habits/"+h.id,{},200,"DELETE");
	assert.equal(del.habitGen,original+4);
	assert.ok(db.prepare("SELECT deleted_at FROM one_agent_habits WHERE id=?").get(h.id)?.deleted_at);
	await request("/habits/"+h.id,{enabled:true},404,"PATCH");
	await config({ephemeralMode:true});
	const tmp = await post("once","以后少报中间进度");
	assert.ok(tmp.command.ephemeral);
	assert.equal(homeConfig().habitGen,del.habitGen);
	assert.equal(homeConfig().reportMode,"default");
	await config({ephemeralMode:false});
	await post("less","以后少报中间进度");
	const d = await post("d","起草简报");
	await done(d.workItem.id);
	assert.equal(homeConfig().mergedProgressCount,2);
	assert.equal(count("messages WHERE json_extract(meta,'$.kind')='progress'"),1);
	await request("/habits/reportMode",{enabled:false},200,"PATCH");
	assert.equal(homeConfig().reportMode,"default");
	const z = await post("z","起草清单");
	await done(z.workItem.id);
	assert.equal(homeConfig().mergedProgressCount,2);
	assert.equal(count("messages WHERE json_extract(meta,'$.kind')='progress'"),4);
});
test("A · 两次自查仍同因则熔断，只有显式恢复解锁；跨进程重开不双启",async t => {
	await config();
	const failed = t.mock.method(M.models,"complete",async () => ({ ...ok(""),stopReason:"error" as const,error:"network timeout" }));
	const w = (await post("bad","方案 A")).workItem;
	await until(() => status(w.id)==="paused");
	assert.equal(failed.mock.callCount(),3);
	const x = workView(w.id);
	assert.equal(x.autoRetries,2);
	assert.match(x.blocker!,/超时.*重试 2 次.*可以换/);
	assert.equal(count("work_item_runs WHERE status='error'"),3);
	const script = `const {recoverInbox}=await import('./src/one-agent/inbox.ts');
		const {db}=await import('./src/db.ts'); recoverInbox();recoverInbox();
		console.log(JSON.stringify(db.prepare("SELECT status,revision FROM work_items WHERE scope_kind='private'").all()));`;
	const text = execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",script],
		{cwd:import.meta.dirname+"/..",env:{...process.env,PIA_DATA_DIR:TEST_DATA_DIR},timeout:30000,encoding:"utf8"});
	assert.match(text,/"status":"paused","revision":2/);
	assert.equal(count("work_item_runs"),3);
});
test("A · 工作台旧任务只读、无证据空列表、时间线游标无重漏、WS 事件可按持久序号补齐",async () => {
	const h = await config();
	db.prepare("INSERT INTO work_items(id,title,room_id,status,created_by,created_at,updated_at) VALUES('old','旧任务','r','active','user',1,2)").run();
	db.prepare(`INSERT INTO subagents(id,agent_id,conversation_id,task,model_provider,model_id,model_reason,status,last_activity_at,created_at)
		VALUES('old-worker','old','old','旧帮手','mock','echo','','running',2,1)`).run();
	const socket = new WebSocket(base.replace("http:","ws:")+"/ws");
	const messages:Json[] = [];
	socket.on("message",raw => { const ev = JSON.parse(String(raw)); if (ev.type==="one_agent.event") messages.push(ev); });
	try {
		await once(socket,"open");
		await post("a","1+1"); await post("b","2+2");
		const n = db.prepare("SELECT total_changes() AS n").get()!.n;
		const snapshot = await request("/bootstrap");
		assert.equal(db.prepare("SELECT total_changes() AS n").get()!.n,n);
		assert.equal(snapshot.legacyTasks.length,2);
		assert.ok(snapshot.legacyTasks.every((x:Json) => x.readOnly));
		assert.deepEqual(snapshot.evolutions,[]);
		assert.deepEqual(snapshot.selfPatches,[]);
		const last = await request("/timeline?limit=2");
		const first = await request("/timeline?limit=2&beforeSeq="+last.nextBeforeSeq);
		assert.equal(first.hasMore,false);
		assert.deepEqual([...first.messages,...last.messages],snapshot.timeline.messages);
		assert.ok(last.messages.every((m:Json) => m.day && m.createdAt));
		const events = await request("/events?afterSeq="+h.lastEventSeq);
		await until(() => messages.length===events.events.length);
		assert.deepEqual(messages.map(m => m.seq),events.events.map((m:Json) => m.seq));
		assert.equal(snapshot.lastEventSeq,events.nextSeq);
	} finally { socket.close(); }
});

test("A · 已绑定页面才可交接；交回只释放页面，不解除暂停，纠错如实提示已交接",async t => {
	const h = await config();
	const { browserPagesFor } = await import("../src/browser.ts");
	const { BrowserInputControl } = await import("../src/browser-control.ts");
	const registry = browserPagesFor(h.agentId);
	const page = { title:async () => "验收页", url:() => "https://example.invalid", frames:()=>[], isClosed:()=>false };
	const record = { agentId:h.agentId, page:page as unknown as import("playwright-core").Page,
		identity:{pageId:"only-page",runtimeId:"rt",contextId:"ct",generation:1},isolated:false,control:new BrowserInputControl(()=>false) };
	t.mock.method(registry,"selected",()=>record);
	t.mock.method(registry,"get",(id:string) => { assert.equal(id,record.identity.pageId); return record; });
	t.mock.method(registry,"find",()=>record);
	const a = await post("a","排查当前浏览器页面");
	assert.equal(a.workItem.sceneKind,"live_page");
	assert.equal(a.workItem.browserPageId,"only-page");
	assert.ok(a.workItem.pendingDecision);
	const id = a.workItem.id;
	await act(id,"screen-mode",{mode:"takeover"});
	assert.equal(record.control.state,"user");
	const refused = await request("/commands/"+a.command.id+"/correct",{fix:"draft_only"});
	assert.equal(refused.corrected,false);
	assert.match(refused.externalEffects[0],/交接/);
	await act(id,"pause",{expectedRevision:1});
	const result = await act(id,"screen-mode",{mode:"watch"});
	assert.equal(record.control.state,"agent");
	assert.equal(result.status,"paused");
	assert.equal(result.revision,2);
	assert.equal(count("work_item_runs"),0);
	record.identity.generation++;
	await act(id,"screen-mode",{mode:"takeover"},409);
	assert.equal((await request("/work/"+id)).sceneKind,"evidence");
});

test("A · 持久恢复：结果未知的尝试只封存一次，未启动的队列续跑，显式暂停跨重开",async t => {
	await config();
	const gateA = gate();
	t.mock.method(M.models,"complete", async () => { await gateA.wait; return ok("不能落库"); });
	const a = await post("a","方案 A");
	await until(() => status(a.workItem.id)==="active");
	await act(a.workItem.id,"pause",{expectedRevision:1});
	gateA.release();
	const b = receive({clientId:"b",text:"起草方案 B"}).workItem!;
	db.prepare("UPDATE work_item_runs SET status='running' WHERE work_item_id=?").run(b.id);
	db.prepare("UPDATE work_items SET status='active' WHERE id=?").run(b.id);
	const c = receive({clientId:"c",text:"方案 C"}).workItem!;
	const script = `import {memoryCredentialStore} from "./test/in-memory-credentials.ts";
		const m=await import("./src/models.ts"); await m.initModels(memoryCredentialStore());
		const {recoverInbox}=await import("./src/one-agent/inbox.ts");
		const {db}=await import("./src/db.ts");
		recoverInbox();recoverInbox();
		for (let i=0; i<500 && !db.prepare("SELECT id FROM one_agent_deliverables").get(); i++) await new Promise(r=>setTimeout(r,20));`;
	execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",script],
		{cwd:import.meta.dirname+"/..",env:{...process.env,PIA_DATA_DIR:TEST_DATA_DIR},timeout:30000});
	assert.equal(status(a.workItem.id),"paused");
	assert.equal(status(b.id),"paused");
	assert.equal(workView(b.id).revision,2);
	assert.equal(status(c.id),"done");
	assert.equal(count("work_item_runs WHERE status='interrupted'"),1);
	assert.equal(count("one_agent_deliverables"),1);
	assert.equal(count("work_item_runs"),3);
});

test("A · 可恢复失败只重试到首次成功；临时隔离、确认及旧版拒绝不受普通消息影响",async t => {
	await config({enabled:true,reportMode:"minimal"});
	let calls = 0;
	t.mock.method(M.models,"complete",async () => ++calls===1 ? { ...ok(""),stopReason:"error",error:"ECONNRESET" } : ok("正文内容"));
	const a = await post("a","方案临时版",{ephemeral:true});
	const d = await done(a.workItem.id);
	assert.equal(calls,2);
	assert.equal(count("one_agent_deliverables"),1);
	assert.equal(count("messages WHERE json_extract(meta,'$.kind')='progress'"),0);
	assert.ok(homeConfig().mergedProgressCount>=3);
	assert.equal(d.ephemeral,true);
	await request("/deliverables/"+d.id+"/template",{reuse:true},409);
	assert.equal((await request("/about")).reusedDeliverables.length,0);
	assert.equal(count("memory_items"),0);
});
