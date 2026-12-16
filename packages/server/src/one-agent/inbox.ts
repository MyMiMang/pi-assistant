import { createHash } from "node:crypto";
import { db, now, uid } from "../db.ts";
import { getFile } from "../files.ts";
import { event } from "../work-items/store.ts";
import { scheduleReview } from "./evolution.ts";
import { getMessage } from "../messages.ts";
import { isStopCommand } from "../interject.ts";
import { CAPS } from "../channels/caps.ts";
import { append, afterCommit, atomic, emitOneAgentEvent } from "./events.ts";
import { calculate, ExecutionError, infer, shortText } from "./fast-reply.ts";
import { conflict, flag, homeConfig, HomeError, lastEventSeq, required, requireOpen } from "./home.ts";
import { reportMode } from "./habits.ts";
import { availableFixes, clientKey, focus, focusOn, type Command } from "./segments.ts";
import { newWork, pause, restore, resume, snapshot, supplement, withdraw } from "./private-work.ts";
import { checkedRow, deliverable, privateRow, workView } from "./work-view.ts";
import { materials, recoverWork } from "./execution.ts";
export { emitOneAgentEvent } from "./events.ts";

function command(id:string) {
	const c = db.prepare("SELECT * FROM one_agent_commands WHERE id=?").get(id) as Command | undefined;
	if (!c) throw new HomeError("未找到这次收件。",404);
	return c;
}
function result(id:string) {
	const c = command(id);
	const product = c.work_id && db.prepare("SELECT id FROM one_agent_deliverables WHERE work_id=? AND revision=?").get(c.work_id,c.revision);
	return {
		command:{ id,clientId:c.client_id,kind:c.kind,status:c.status,workId:c.work_id,revision:c.revision,
			messageId:c.message_id,segmentId:c.segment_id,ephemeral:!!c.ephemeral,createdAt:c.created_at,fix:c.fix,availableFixes:availableFixes(c) },
		userMessage:getMessage(c.message_id), immediateReply:c.reply_id ? getMessage(c.reply_id) : undefined,
		workItem:c.work_id ? workView(c.work_id) : undefined, deliverable:product ? deliverable(String(product.id)) : undefined,
		lastEventSeq:lastEventSeq(), externalEffects:JSON.parse(c.external_effects) as string[],
	};
}
function answer(c:Command,text:string,failed=false) {
	const msg = append("assistant",text,{ kind:failed?"reply_error":"reply", commandId:c.id, segmentId:c.segment_id, ephemeral:!!c.ephemeral });
	db.prepare("UPDATE one_agent_commands SET status=?,reply_id=? WHERE id=?").run(failed?"error":"done",msg.id,c.id);
	emitOneAgentEvent("command.answered",{ commandId:c.id,replyId:msg.id });
}
const inFlight = new Set<string>();
function drainReplies() {
	if (inFlight.size >= 4) return;
	const pending = db.prepare("SELECT id FROM one_agent_commands WHERE status='queued' ORDER BY created_at,rowid LIMIT ?").all(4-inFlight.size);
	for (const row of pending) {
		const id = String(row.id);
		if (!db.prepare("UPDATE one_agent_commands SET status='running' WHERE id=? AND status='queued'").run(id).changes) continue;
		inFlight.add(id);
		const c = command(id);
		void reply(c).catch(e => {
			const reason = e instanceof ExecutionError ? e.message : "本次文本请求未完成";
			atomic(() => { if (command(id).status === "running") answer(c,reason+"，请重试。",true); });
		}).catch(e => console.error("[one-agent] 无法保存短答",e)).finally(() => { inFlight.delete(id); setImmediate(drainReplies); });
	}
}
async function reply(c:Command) {
	const original = getMessage(c.message_id)!;
	const signal = AbortSignal.timeout(60_000);
	let text = original.content;
	if (c.fix === "draft_only") {
		const input = await materials({ requirement:text,owner_agent_id:original.agent_id },{
			files:original.meta.attachments as string[], parentId:original.meta.parentId as string | undefined,
		},signal);
		text = "只写文字稿，不执行任何外部操作。\n"+input;
	}
	const body = await infer("reply",text,!!c.ephemeral,signal);
	atomic(() => {
		if (command(c.id).status === "running") answer(c,body);
	});
}
function enqueueReply(id:string) {
	db.prepare("UPDATE one_agent_commands SET status='queued' WHERE id=?").run(id);
	afterCommit(() => setImmediate(drainReplies));
}
function associate(id:string,w:ReturnType<typeof privateRow>,kind:string,rollback?:string) {
	db.prepare(`UPDATE one_agent_commands SET work_id=?,revision=?,kind=?,status='accepted',rollback_json=? WHERE id=?`)
		.run(w.id,w.revision,kind,rollback??null,id);
	const c = command(id);
	if (!c.ephemeral || homeConfig().ephemeralMode) focusOn(c.segment_id,w.id);
}

function control(text:string) {
	if (isStopCommand(text) || /^(暂停|先暂停|先停一下)[。！! ]*$/.test(text)) return { stop:true, name:"" };
	const m = text.match(/^(?:请)?(?:只停|暂停|停下|停止|恢复|继续)(?:一下)?\s*([^，,。!?！？\n]{0,50}?)(?:[，,]\s*(?:其他|其它)继续)?[。！!]?$/);
	if (!m) return;
	return { stop: !/^(?:请)?(?:继续|恢复)/.test(text), name:m[1].trim() };
}
function target(stop:boolean,name:string,ephemeral:boolean) {
	if (!name) return;
	const hits = db.prepare(`SELECT id FROM work_items WHERE scope_kind='private'
		AND status ${stop ? "IN ('pending','active','blocked')" : "='paused'"} AND instr(title,?)>0
		AND json_extract(private_plan,'$.ephemeral')=? LIMIT 2`).all(name,+ephemeral);
	return hits.length === 1 ? String(hits[0].id) : undefined;
}
type Fields = Record<string,unknown>;
function parse(b:Fields) {
	const key = clientKey(b.clientId);
	if (typeof b.text !== "string" || b.text.length > CAPS.app.maxText) throw new HomeError("请检查消息正文和长度。");
	const files = b.attachments === undefined ? [] : b.attachments;
	if (!Array.isArray(files) || files.length>20 || files.some(x => typeof x !== "string" || !x.trim())) throw new HomeError("附件列表无效。");
	if (!b.text.trim() && !files.length) throw new HomeError("不能发送空白消息。");
	const mode = b.mode === undefined ? "auto" : b.mode;
	if (mode !== "auto" && mode !== "new" && mode !== "supplement" && mode !== "revise_deliverable") throw new HomeError("发送方式无效。");
	const work = b.targetWorkId === undefined ? undefined : required(b.targetWorkId,128);
	const product = b.targetDeliverableId === undefined ? undefined : required(b.targetDeliverableId,128);
	const ephemeral = b.ephemeral === undefined ? undefined : flag(b.ephemeral);
	const revision = b.expectedRevision;
	if (revision !== undefined && !Number.isSafeInteger(revision)) throw new HomeError("版本无效。");
	const digest = createHash("sha256").update(JSON.stringify([b.text,files,mode,work,product,revision,ephemeral])).digest("hex");
	return { key,mode,work,product,revision,files:files as string[],ephemeral,digest,raw:b.text };
}
export function receive(b:Fields) {
	const input = parse(b);
	const { key,mode,work,product,revision,files,digest,raw } = input;
	return atomic(() => {
		const prior = db.prepare("SELECT id,digest FROM one_agent_commands WHERE client_id=?").get(key);
		if (prior) {
			if (digest !== prior.digest) conflict("这个收件标识已经用于不同内容。","client_id_conflict");
			return result(String(prior.id));
		}
		const h = requireOpen(), text = raw.trim();
		for (const id of files) {
			const f = getFile(id);
			if (!f || f.agent_id !== h.agentId || f.room_id || f.direction !== "in") throw new HomeError("附件失效或不属于这个入口。");
		}
		if ((work && product) || (mode === "new" && (work || product)) || (mode === "supplement" && !work) ||
			(mode === "revise_deliverable" && !product) || (revision !== undefined && !work && !product)) throw new HomeError("请明确本次操作的唯一对象。");
		const parent = product ? deliverable(product) : undefined;
		if (parent && revision !== undefined && parent.revision !== revision) conflict();
		const ephemeral = h.ephemeralMode || !!input.ephemeral || !!parent?.ephemeral;
		const segmentId = h.activeSegmentId!, id = uid("oac");
		const prev = ephemeral === h.ephemeralMode ? focus(segmentId) : null;
		const priorRev = prev ? privateRow(prev).revision : null;
		const message = append("user",raw,{ commandId:id,ephemeral,attachments:files,parentId:product },key);
		db.prepare(`INSERT INTO one_agent_commands(id,client_id,digest,segment_id,message_id,ephemeral,kind,status,prev_id,prev_revision,created_at)
			VALUES(?,?,?,?,?,?,'reply','accepted',?,?,?)`).run(id,key,digest,segmentId,message.id,+ephemeral,prev,priorRev,now());
		const src = { commandId:id,messageId:message.id,segmentId,files,ephemeral,parentId:product };
		const ctl = mode === "auto" && !files.length && !product && control(text);
		if (ctl) {
			const found = work ?? target(ctl.stop,ctl.name,ephemeral);
			if (!found) answer(command(id),"请在「正在做的事」中选择具体事项。还没有暂停或恢复任何任务。");
			else {
				const w = work ? checkedRow(found,revision) : privateRow(found);
				if (work && ctl.name && !w.title.includes(ctl.name)) conflict("指令与所选事项不一致。");
				const row = ctl.stop ? pause(w) : resume(w);
				associate(id,row,ctl.stop?"pause":"resume");
				answer(command(id),(ctl.stop?"已暂停：":"已恢复：")+w.title);
			}
		} else if (parent) {
			associate(id,newWork(text,src),"revise_deliverable");
		} else if (work) {
			const w = checkedRow(work,revision);
			if (w.needs_user && /^(好的?|可以|确认|同意|是|行)[。！!]*$/.test(text)) conflict("请使用这件事当前的单次确认卡。","decision_required");
			associate(id,supplement(w,text,src),"supplement",snapshot(w));
		} else if (mode === "auto" && !files.length) {
			const value = calculate(text);
			if (value !== undefined) answer(command(id),value);
			else if (/^(以后少报中间进度|以后只报结果|恢复默认汇报)[。！!]*$/.test(text)) {
				if (!ephemeral) reportMode(text.startsWith("恢复")?"default":text.includes("只报")?"minimal":"digest");
				answer(command(id),ephemeral?"临时聊天不会改变汇报偏好。":"已调整汇报频率，可在「关于我」撤回。");
			} else if (/^(好的?|可以|同意|行|确认)[。！!]*$/.test(text)) {
				answer(command(id),"收到。未批准任何操作；请在对应事项的确认卡上决定。");
			} else if (shortText(text)) enqueueReply(id);
			else associate(id,newWork(text,src),"new");
		} else associate(id,newWork(text,src),"new");
		emitOneAgentEvent("command.received",{ commandId:id,messageId:message.id });
		return result(id);
	});
}

export function correct(id:string,fix:unknown) {
	if (fix !== "separate_task" && fix !== "merge_prev" && fix !== "draft_only") throw new HomeError("未知纠错方式。");
	return atomic(() => {
		const c = command(id);
		if (c.fix === fix) return result(id);
		requireOpen();
		if (JSON.parse(c.external_effects).length) return { ...result(id), corrected:false };
		if (!c.work_id || !availableFixes(c).includes(fix)) conflict("这次收件已不能这样纠正。");
		const w = checkedRow(c.work_id,c.revision);
		const msg = getMessage(c.message_id)!;
		const src = { commandId:id,messageId:msg.id,segmentId:c.segment_id,files:msg.meta.attachments as string[],ephemeral:!!c.ephemeral };
		db.prepare("UPDATE one_agent_commands SET fix=?,reply_id=NULL WHERE id=?").run(fix,id);
		if (fix === "separate_task") {
			restore(w,c.rollback_json!);
			associate(id,newWork(msg.content,src),"new");
		} else if (fix === "merge_prev") {
			const prev = checkedRow(c.prev_id!,c.prev_revision);
			withdraw(w);
			associate(id,supplement(prev,msg.content,src),"supplement",snapshot(prev));
		} else {
			if (c.rollback_json) restore(w,c.rollback_json);
			else withdraw(w);
			if (focus(c.segment_id) === w.id) focusOn(c.segment_id,c.prev_id);
			const product = db.prepare("SELECT body FROM one_agent_deliverables WHERE work_id=? AND revision=?").get(w.id,w.revision);
			db.prepare("UPDATE one_agent_commands SET kind='reply',work_id=NULL,revision=NULL WHERE id=?").run(id);
			if (product) answer(command(id),String(product.body));
			else enqueueReply(id);
		}
		// 合并已有 note 证据。拆单/撤项保留真实纠正动作，并排除被它撤回的旧 note。
		if (!c.ephemeral && fix!=="merge_prev") {
			const target = command(id).work_id ?? w.id;
			event(target,"corrected",{kind:"user"},privateRow(target).revision,{commandId:id,fix,text:msg.content.slice(0,500)});
			scheduleReview();
		}
		emitOneAgentEvent("command.corrected",{ commandId:id,fix,oldWorkId:w.id });
		return { ...result(id), corrected:true };
	});
}
export function recoverInbox() {
	if (!homeConfig().agentId) return;
	atomic(() => {
		for (const r of db.prepare("SELECT id FROM one_agent_commands WHERE status='running'").all()) {
			if (!inFlight.has(String(r.id))) answer(command(String(r.id)),"上次短答被中断，请重新发送。",true);
		}
	});
	recoverWork();
	setImmediate(drainReplies);
}
