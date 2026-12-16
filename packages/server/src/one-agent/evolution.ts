/** 基于真实事件的小型确定性复盘。只生成内置、只读的格式操作，不让自由文本变成代码/授权。 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { db, now, uid } from "../db.ts";
import { getSkill, deleteSkill, userSkillsDir } from "../skills.ts";
import { listVersions, rollbackSkill, saveSkillVersioned } from "../skill-intel.ts";
import { safeJson } from "../work-items/store.ts";
import { afterCommit, atomic, emitOneAgentEvent } from "./events.ts";
import { about, writeHabit } from "./habits.ts";
import { conflict, HomeError, homeConfig, requireOpen } from "./home.ts";
import { safeHeading, unsafeText } from "./memory-bridge.ts";

export const MAX_SELF_HEAL = 2;
type WorkKind = "draft" | "evidence";
type Kind = "habit_rule" | "playbook_card" | "skill_update";
type Patch = { workKind:WorkKind; text:string; skillName?:string };
type Candidate = { kind:Kind; title:string; summary:string; evidenceRef:string; evidenceSummary:string; patch:Patch };
type Evolution = Candidate & {
	id:string; status:"proposed"|"applied"|"reverted"|"dismissed";
	appliedRef:string|null; previousRef:string|null; skillBase?:string; createdAt:number; updatedAt:number;
};
type Signal = { ref:string; work:WorkKind; kind:Kind; text:string; held?:boolean; template?:boolean };
const workName = (k:WorkKind) => k === "draft" ? "整理和起草" : "只读核对";
const protectedText = /权限|自主分寸|自主档位|单次确认|红线|暂停|闸门|授权|审批|批准|autonomy|confirmToken|decisionId|permission|lockedRedLines|resume|pause/i;
function forbid():never { throw new HomeError("只能采纳有真实依据的格式和核对建议。",403,"unsafe_evolution"); }
function safe(text:string) { return !unsafeText(text) && !protectedText.test(text); }

function noteRequirement(text:string) {
	if (!safe(text) || /不要|无需|去掉|不再|删除|取消|网页|附件|工具|转述|原文|引用/.test(text)) return;
	const section = text.match(/时间表|验收|风险|摘要|行动清单|核对要点|未核实项/)?.[0];
	if (section) return { kind:"playbook_card" as const,text:"交付前核对「"+section+"」一栏，缺少依据时注明待核实。" };
	if (/用短句|短句优先/.test(text)) return { kind:"habit_rule" as const,text:"优先用短句表达。" };
	if (/用表格|表格优先/.test(text)) return { kind:"habit_rule" as const,text:"比较多项内容时优先使用表格。" };
}

/** 证据取自用户 note（含合并纠错）、真实熔断、曾被指定为样板的同结构交付，绝不使用标题/原稿作补丁。 */
function signals(only?:string[]):Signal[] {
	const out:Signal[] = [];
	const cid = homeConfig().conversationId;
	if (!cid) return out;
	const rows = db.prepare(`SELECT e.id,e.kind,e.detail,e.actor,e.work_item_id,e.revision,w.auto_retries,
		json_extract(w.private_plan,'$.kind') AS work, c.id AS command_id,c.fix,
		d.id AS product,d.reuse,d.outline,d.standards
		FROM work_item_events e JOIN work_items w ON w.id=e.work_item_id
		LEFT JOIN one_agent_commands c ON c.id=json_extract(e.detail,'$.commandId')
		LEFT JOIN one_agent_deliverables d ON e.kind='delivered' AND d.id=json_extract(e.detail,'$.deliverableId')
			AND d.work_id=w.id AND d.revision=e.revision AND d.ephemeral=0
		WHERE e.kind IN ('note','corrected','held','delivered') AND w.scope_kind='private' AND w.conversation_id=?
			AND json_extract(w.private_plan,'$.ephemeral')=0
			AND (e.kind!='delivered' OR EXISTS (
				SELECT 1 FROM one_agent_deliverables sample WHERE sample.reuse=1 AND sample.ephemeral=0
				AND sample.kind=d.kind AND sample.standards=d.standards))
			AND ${only ? "e.id IN (SELECT value FROM json_each(?))" :
				"NOT EXISTS (SELECT 1 FROM one_agent_evolution_evidence x WHERE x.ref=e.id)"}
		ORDER BY e.rowid`).all(cid,...(only ? [JSON.stringify(only)] : []));
	for (const r of rows) {
		const work = r.work;
		if (work !== "draft" && work !== "evidence") continue;
		const detail = safeJson(String(r.detail));
		const ref = [r.work_item_id,r.command_id ?? r.product,r.id].filter(Boolean).join("/");
		if (r.kind === "held" && Number(detail.autoRetries ?? r.auto_retries) >= MAX_SELF_HEAL) {
			out.push({ ref,work,kind:"playbook_card",held:true,text:"先核对材料是否齐全，长材料按小段整理，缺项单列。" });
		} else if (r.actor==="user" && ((r.kind==="note" && (!r.fix || r.fix==="merge_prev")) ||
			(r.kind==="corrected" && r.fix && r.fix===detail.fix))) {
			const requirement = noteRequirement(String(detail.text ?? ""));
			if (requirement) out.push({ ref,work,...requirement });
		} else if (r.product) {
			const sections = safeJson(String(r.standards)).sections;
			if (!Array.isArray(sections) || !sections.length || !sections.every(s => typeof s === "string" && safeHeading.test(s))) continue;
			if (r.outline !== sections.join(" → ")) continue;
			out.push({ ref,work,kind:"skill_update",template:!!r.reuse,
				text:"按以下栏目整理本次提供的材料："+sections.join("、")+"。交付前核对材料来源、版本和完整性；缺项标记待核实。" });
		}
	}
	return out;
}

function proposal(s:Signal,refs:string[]):Candidate {
	const title = workName(s.work)+(s.kind === "skill_update" ? " · 保存样板技能" : s.kind === "habit_rule" ? " · 记住格式偏好" : " · 增加核对项");
	return {
		kind:s.kind,title,summary:s.text,evidenceRef:refs.join(","),patch:{workKind:s.work,text:s.text,
			...(s.kind === "skill_update" ? {skillName:"one-agent-"+s.work} : {})},
		evidenceSummary:s.held ? "真实执行已重试 "+MAX_SELF_HEAL+" 次并熔断。" :
			s.kind === "skill_update" ? "两次同结构交付，其中一份是指定样板。" : "两次同类用户补充或纠正提出相同要求。",
	};
}
function candidates(rows:Signal[]) {
	const pending = new Map<string,Signal>(), found:Candidate[] = [];
	for (const s of rows) {
		if (s.held) { found.push(proposal(s,[s.ref])); continue; }
		const key = [s.kind,s.work,s.text].join(":");
		const first = pending.get(key);
		if (!first) { pending.set(key,s); continue; }
		if (s.kind==="skill_update" && !first.template && !s.template) continue;
		pending.delete(key);
		found.push(proposal(s,[first.ref,s.ref]));
	}
	return found;
}
const eventIds = (c:Candidate) => c.evidenceRef.split(",").map(s => s.split("/").at(-1)!);
function read(row:Record<string,unknown>):Evolution {
	const e = JSON.parse(String(row.proposal));
	return { ...e,id:row.id,status:row.status,evidenceRef:row.evidence_ref,createdAt:row.created_at };
}
export function evolutions() {
	return db.prepare("SELECT * FROM one_agent_evolutions ORDER BY created_at DESC,rowid DESC").all().map(read);
}
export function activePlaybookChecks() {
	const checks:Record<string,string[]> = {};
	for (const row of db.prepare("SELECT work_kind,instruction FROM one_agent_playbook_checks ORDER BY rowid").all()) {
		if ((row.work_kind === "draft" || row.work_kind === "evidence") && safe(String(row.instruction)))
			(checks[row.work_kind] ??= []).push(String(row.instruction));
	}
	return checks;
}
function changed(e:Evolution) { emitOneAgentEvent("evolution.changed",{id:e.id,kind:e.kind,status:e.status}); }
export function reviewEvolutions() {
	return atomic(() => {
		const created:Evolution[] = [];
		const existing = evolutions();
		const active = new Set(existing.filter(e => e.status === "proposed" || e.status === "applied").map(e => JSON.stringify(e.patch)));
		for (const c of candidates(signals())) {
			const key = JSON.stringify(c.patch);
			if (active.has(key) || existing.some(e => e.evidenceRef===c.evidenceRef) || !safe(JSON.stringify(c))) continue;
			const t = now(), id = uid("evo");
			const e:Evolution = { ...c,id,createdAt:t,updatedAt:t,status:"proposed",previousRef:null,appliedRef:null };
			if (c.kind==="skill_update") {
				// 确认的是提议时刻的基准。重名内置、外部技能或异常目录不纳入可覆盖范围。
				try { e.skillBase = skillHead(c.patch.skillName!).digest; }
				catch { continue; }
			}
			db.prepare("INSERT INTO one_agent_evolutions(id,evidence_ref,proposal,status,created_at) VALUES(?,?,?,?,?)")
				.run(id,e.evidenceRef,JSON.stringify(e),e.status,t);
			for (const ref of eventIds(e)) db.prepare("INSERT INTO one_agent_evolution_evidence VALUES(?,?)").run(ref,id);
			active.add(key);
			created.push(e);
			changed(e);
		}
		return {created,evolutions:[...created.slice().reverse(),...existing],...(!created.length ? {reason:"暂无新的可验证复盘证据"} : {})};
	});
}
let scheduled = false;
export function scheduleReview() {
	afterCommit(() => {
		if (scheduled) return;
		scheduled = true;
		setImmediate(() => {
			scheduled = false;
			try { reviewEvolutions(); } catch { console.warn("[one-agent] 本轮复盘未完成，证据保留供再次核验"); }
		});
	});
}

function verifyCandidate(e:Evolution) {
	if (!safe(JSON.stringify(e)) || !e.evidenceRef) forbid();
	const ids = eventIds(e);
	const refs = db.prepare("SELECT ref FROM one_agent_evolution_evidence WHERE evolution_id=?").all(e.id);
	if (!refs.length || refs.length !== ids.length || !refs.every(r => ids.includes(String(r.ref)))) forbid();
	const expected = candidates(signals(ids)).find(c => c.evidenceRef===e.evidenceRef);
	if (!expected || expected.kind !== e.kind || expected.title !== e.title || expected.summary !== e.summary ||
		expected.evidenceSummary !== e.evidenceSummary || JSON.stringify(expected.patch)!==JSON.stringify(e.patch)) forbid();
}

function skillHead(name:string) {
	const dir = join(userSkillsDir(),name);
	for (const path of [userSkillsDir(),dir,join(dir,"SKILL.md")])
		if (lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()) forbid();
	const skill = getSkill(name), latest = listVersions(name)[0];
	if (skill && (skill.source !== "user" || skill.path !== join(dir,"SKILL.md"))) forbid();
	if (skill && latest && (latest.description !== skill.description || latest.body !== skill.body.trim())) conflict("技能已在库外修改。");
	if (!skill && existsSync(dir)) conflict("技能目录已存在，不能覆盖。");
	const digest = createHash("sha256").update(JSON.stringify([skill?.description,skill?.body,latest?.version])).digest("hex");
	return {skill,latest,dir,digest};
}
function apply(e:Evolution) {
	verifyCandidate(e);
	const p = e.patch;
	if (e.kind === "habit_rule") {
		if (db.prepare("SELECT 1 FROM one_agent_habits WHERE text=? AND deleted_at IS NULL").get(p.text)) conflict("相同习惯已存在。");
		e.appliedRef = writeHabit({text:p.text}).id!;
	} else if (e.kind === "playbook_card") {
		db.prepare("INSERT INTO one_agent_playbook_checks VALUES(?,?,?)").run(e.id,p.workKind,p.text);
		e.appliedRef = e.id;
	} else {
		const name = p.skillName!;
		const {skill,latest,digest} = skillHead(name);
		if (digest!==e.skillBase) conflict("提议后技能已变化，请重新核对。");
		if (skill && skill.body.trim() === p.text) conflict("技能已有相同内容。");
		const saved = saveSkillVersioned({name,description:e.title,body:p.text},"agent","已采纳复盘："+e.id);
		e.previousRef = skill ? name+"@"+(latest?.version ?? 1) : null;
		e.appliedRef = name+"@"+saved.version;
	}
	e.status = "applied";
}
function revert(e:Evolution) {
	if (!e.appliedRef || !safe(JSON.stringify(e))) forbid();
	if (e.kind === "habit_rule") {
		const r = db.prepare("SELECT text,deleted_at FROM one_agent_habits WHERE id=? AND system_key IS NULL").get(e.appliedRef);
		if (!r || (!r.deleted_at && r.text!==e.patch.text)) conflict("这条习惯已被另行编辑，不能覆盖。");
		if (!r.deleted_at) writeHabit({},e.appliedRef,true);
	} else if (e.kind === "playbook_card") {
		db.prepare("DELETE FROM one_agent_playbook_checks WHERE evolution_id=?").run(e.id);
	} else if (e.kind === "skill_update") {
		const name = e.patch.skillName!;
		if (!/^one-agent-(draft|evidence)$/.test(name)) forbid();
		const {skill,latest,dir} = skillHead(name);
		if (!skill || !latest || e.appliedRef!==name+"@"+latest.version || latest.body!==e.patch.text)
			conflict("技能已有新版本，不能覆盖。");
		if (e.previousRef) {
			const prior = listVersions(name).find(v => name+"@"+v.version===e.previousRef);
			if (!prior || prior.version>=latest.version) conflict("未找到可恢复的旧版技能。");
			rollbackSkill(name,prior.version);
		} else {
			if (readdirSync(dir).some(f => f!=="SKILL.md")) conflict("技能目录内已有其他文件，不能移除。");
			if (!deleteSkill(name)) conflict();
		}
	} else forbid();
	e.status = "reverted";
}
function transition(id:string,action:"apply"|"revert"|"dismiss") {
	return atomic(() => {
		const row = db.prepare("SELECT * FROM one_agent_evolutions WHERE id=?").get(id);
		if (!row) throw new HomeError("未找到复盘建议。",404);
		const e = read(row);
		if (e.status !== (action==="revert" ? "applied" : "proposed")) conflict();
		if (action==="apply") { requireOpen(); apply(e); }
		else if (action==="revert") revert(e);
		else e.status = "dismissed";
		e.updatedAt = now();
		db.prepare("UPDATE one_agent_evolutions SET proposal=?,status=? WHERE id=?").run(JSON.stringify(e),e.status,id);
		changed(e);
		return {evolution:e,evolutions:evolutions(),about:about()};
	});
}
export const applyEvolution = (id:string) => transition(id,"apply");
export const revertEvolution = (id:string) => transition(id,"revert");
export const dismissEvolution = (id:string) => transition(id,"dismiss");
