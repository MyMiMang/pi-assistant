import { db, now, uid } from "../db.ts";
import { existingBrowserPages } from "../browser.ts";
import { event, type WorkItemRow } from "../work-items/store.ts";
import { append, atomic, emitOneAgentEvent } from "./events.ts";
import { cancelAttempts, queue } from "./execution.ts";
import { scheduleReview } from "./evolution.ts";
import { autonomyFor } from "./habits.ts";
import { conflict, HomeError, required, requireOpen } from "./home.ts";
import { canChange, checkedRow, deliverable, planOf, privateRow, workView, type Plan } from "./work-view.ts";

export { MAX_SELF_HEAL } from "./execution.ts";
export { workView, workList, deliverable, deliverables, template, screenMode } from "./work-view.ts";
const user = { kind:"user" as const };
type Source = { commandId:string; messageId:string; segmentId:string; ephemeral:boolean; files:string[]; parentId?:string };
function resources(id:string,text:string,p:Plan) {
	const keys = new Set(["work:"+id,...p.files.map(f => "file:"+f)]);
	if (p.parentId) keys.add("original:"+p.parentId);
	if (p.page) keys.add("page:"+p.page.pageId);
	// 同名目标保守串行；字符串绝不作为本机路径打开。
	for (const m of text.matchAll(/\.(?:md|docx?|xlsx?|pptx?|pdf|txt|csv|json|html|tsx?|jsx?|py)\b/giu)) {
		// 先找扩展名再向左看，避免十万字无分隔长文触发二次方回溯。
		const prefix = text.slice(Math.max(0,m.index!-180),m.index).match(/[\p{L}\p{N}_.-]+$/u)?.[0];
		if (prefix) keys.add("target:"+(prefix+m[0]).replace(/^(?:请|帮我|改|写|修改|编辑|更新|排查)+/u,"").normalize("NFKC").toLowerCase());
		if (keys.size>64) throw new HomeError("目标过多，请拆分处理。");
	}
	return [...keys].sort();
}
function offer(w:WorkItemRow) {
	const p = planOf(w);
	if (!p.page && autonomyFor(p.kind) !== "ask") { queue(w); return; }
	const decision = {
		decisionId:uid("oadq"), expectedRevision:w.revision, workId:w.id,
		question:(p.page ? "允许只读核对本次指定网页的标题吗？" : "开始处理本版材料吗？")+"仅针对这一次与这一版有效。",
		options:[{id:"confirm",label:"仅这一次"},{id:"decline",label:"先不做"}],
	};
	const msg = append("assistant",decision.question,{ kind:"decision",workId:w.id,revision:w.revision,segmentId:p.segmentId,ephemeral:p.ephemeral });
	db.prepare("UPDATE work_items SET status='blocked',needs_user=?,latest_progress='等你确认' WHERE id=?")
		.run(JSON.stringify({ ...decision,messageId:msg.id }),w.id);
	event(w.id,"decision_requested",user,w.revision,{ decisionId:decision.decisionId });
	emitOneAgentEvent("work.decision",{ workId:w.id,revision:w.revision,decisionId:decision.decisionId });
}
/** 调用方已在收件事务中。 */
export function newWork(text:string, src:Source) {
	const h = requireOpen(), id = uid("oaw"), t = now();
	const parent = src.parentId ? deliverable(src.parentId) : undefined;
	const live = /(?:当前|这个|本次|选中|正在看).{0,5}(?:网页|页面|浏览器)/.test(text);
	const page = live ? existingBrowserPages(h.agentId!)?.selected() : undefined;
	const kind = parent?.kind === "evidence" || live || /排查|调研|只读|调查|分析原因|核查|检查日志|查证/.test(text) ? "evidence" : "draft";
	const ephemeral = src.ephemeral || !!parent?.ephemeral;
	const template = !parent && !ephemeral && db.prepare("SELECT standards FROM one_agent_deliverables WHERE kind=? AND reuse=1 AND ephemeral=0").get(kind);
	const p:Plan = { kind, commandId:src.commandId, files:src.files, parentId:src.parentId, segmentId:src.segmentId, ephemeral,
		page:page && !page.page.isClosed() ? { ...page.identity } : undefined,
		cards:["整理材料",...(kind === "draft" ? ["起草成品"] : []),"独立核对"], resources:[],
		projectKey:parent ? planOf(privateRow(parent.workId)).projectKey ?? parent.workId : id,
		template:template ? String(template.standards) : undefined };
	p.resources = resources(id,text,p);
	const title = (parent ? "修改："+parent.title : text || "整理上传材料").split("\n")[0].slice(0,80);
	db.prepare(`INSERT INTO work_items(id,scope_kind,conversation_id,title,requirement,done_criteria,owner_agent_id,status,
		created_by,source_message_id,created_at,updated_at,private_plan) VALUES(?,'private',?,?,?,?,?,'pending','user',?,?,?,?)`)
		.run(id,h.conversationId,title,text,kind === "draft" ? "只交稿，不发送、不修改原件" : "只核对提供的材料，不修改配置",
			h.agentId,src.messageId,t,t,JSON.stringify(p));
	event(id,"created",user,1,{ commandId:src.commandId });
	offer(privateRow(id));
	return privateRow(id);
}
function invalidate(row:WorkItemRow,status:"paused"|"cancelled"|"pending",reason:string) {
	cancelAttempts(row.id);
	const revision = row.revision+1;
	db.prepare(`UPDATE work_items SET revision=?,status=?,needs_user=NULL,blocker=?,updated_at=?,latest_progress=?,
		verification=NULL,completed_at=NULL,auto_retries=0 WHERE id=?`).run(revision,status,status==="paused"?reason:null,now(),reason,row.id);
	event(row.id,status,user,revision,{ reason });
	emitOneAgentEvent("work."+status,{ workId:row.id,revision });
}
export function pause(row:WorkItemRow, reason="已按要求暂停") {
	if (!["active","pending","blocked"].includes(row.status)) conflict("这件事当前无法暂停。");
	invalidate(row,"paused",reason);
	return privateRow(row.id);
}
export function resume(row:WorkItemRow) {
	requireOpen();
	if (row.status !== "paused") conflict("仅可显式恢复已暂停的事项。");
	invalidate(row,"pending","已恢复");
	offer(privateRow(row.id));
	return privateRow(row.id);
}
function changeable(w:WorkItemRow) {
	if (!canChange(w)) conflict("这件事已暂停或撤销，不能通过补充或纠错恢复。");
}
export function withdraw(w:WorkItemRow) {
	changeable(w);
	invalidate(w,"cancelled","已按纠错撤销");
}
export function snapshot(w:WorkItemRow) {
	return JSON.stringify({ requirement:w.requirement, plan:w.private_plan, status:w.status, progress:w.latest_progress,
		verification:w.verification, completedAt:w.completed_at, revision:w.revision });
}
export function supplement(w:WorkItemRow,text:string,source?:Source) {
	requireOpen();
	changeable(w);
	const p = planOf(w);
	if (source && p.ephemeral !== source.ephemeral) conflict("临时聊天与普通事项不能混合补充。");
	const requirement = required(w.requirement+"\n补充："+required(text));
	if (source) {
		p.commandId = source.commandId;
		p.files = [...new Set([...p.files,...source.files])];
		p.segmentId = source.segmentId;
	}
	p.resources = resources(w.id,requirement,p);
	p.evidence = undefined;
	p.checked = false;
	p.outline = undefined;
	invalidate(w,"pending","已补充要求");
	db.prepare("UPDATE work_items SET requirement=?,private_plan=? WHERE id=?").run(requirement,JSON.stringify(p),w.id);
	event(w.id,"note",user,w.revision+1,{ text:text.slice(0,500),commandId:source?.commandId });
	if (!p.ephemeral) scheduleReview();
	offer(privateRow(w.id));
	return privateRow(w.id);
}
/** 回滚的是原要求而非版本号。旧决定失效；已交付的不再执行，原成品永久保留。 */
export function restore(w:WorkItemRow,json:string) {
	changeable(w);
	const old = JSON.parse(json);
	invalidate(w,"pending","已撤回补充");
	db.prepare("UPDATE work_items SET requirement=?,private_plan=? WHERE id=?").run(old.requirement,old.plan,w.id);
	if (old.status === "done") {
		db.prepare("UPDATE work_items SET status='done',verification=?,completed_at=?,latest_progress=? WHERE id=?")
			.run(old.verification,old.completedAt,old.progress,w.id);
	} else offer(privateRow(w.id));
}
export function act(id:string,action:"pause"|"resume"|"decide"|"note",b:Record<string,unknown>) {
	return atomic(() => {
		const w = checkedRow(id,b.expectedRevision);
		if (action === "pause") pause(w,b.reason === undefined ? undefined : required(b.reason,500));
		else if (action === "resume") resume(w);
		else if (action === "note") supplement(w,required(b.text));
		else {
			requireOpen();
			const d = w.needs_user && JSON.parse(w.needs_user);
			if (w.status !== "blocked" || !d || d.decisionId !== b.decisionId || d.expectedRevision !== w.revision)
				conflict("这个问题已更新、已处理或已暂停。","stale_decision");
			if (b.optionId !== "confirm" && b.optionId !== "decline") throw new HomeError("选项不属于这个问题。");
			event(id,"decided",user,w.revision,{ decisionId:d.decisionId,optionId:b.optionId });
			if (b.optionId === "decline") pause(w,"本次未同意");
			else queue(w);
		}
		return workView(id);
	});
}
