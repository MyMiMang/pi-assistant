/** 私人上下文只存做法和资源绑定。进度/暂停/代次/执行仍以任务账本为准。 */
import { sameBrowserIdentity, type BrowserIdentity } from "@pi-assistant/shared";
import { existingBrowserPages } from "../browser.ts";
import { db } from "../db.ts";
import { itemRow, type WorkItemRow } from "../work-items/store.ts";
import { atomic, emitOneAgentEvent } from "./events.ts";
import { scheduleReview } from "./evolution.ts";
import { advanceHabits, styleRules } from "./habits.ts";
import { conflict, flag, homeConfig, HomeError } from "./home.ts";

export interface Plan {
	kind: "draft" | "evidence"; segmentId: string; ephemeral: boolean; commandId: string;
	files: string[]; parentId?: string; page?: BrowserIdentity; resources: string[];
	template?: string; projectKey?: string; cards: string[]; evidence?: string[]; outline?: string; checked?: boolean;
}
export const canChange = (w:WorkItemRow) => w.status!=="paused" && w.status!=="cancelled";
export function planOf(row: WorkItemRow): Plan { return JSON.parse(row.private_plan!); }
export function privateRow(id: string, expected?: unknown) {
	const row = itemRow(id);
	if (row?.scope_kind !== "private" || row.conversation_id !== homeConfig().conversationId || !row.private_plan)
		throw new HomeError("找不到这件私人事项。",404);
	if (expected !== undefined && expected !== row.revision) conflict();
	return row;
}
export function checkedRow(id: string, revision: unknown) {
	if (!Number.isSafeInteger(revision)) conflict("请带上当前事项版本。");
	return privateRow(id,revision);
}
export function boundPage(p: Pick<Plan,"page">) {
	if (!p.page) return;
	const aid = homeConfig().agentId!, registry = existingBrowserPages(aid);
	try {
		const record = registry?.get(p.page.pageId);
		if (registry && record?.agentId === aid && sameBrowserIdentity(p.page,record.identity)) return { registry, record };
	} catch { /* 页面已关，不能转绑到另一页 */ }
}
export async function screenMode(id: string, mode: unknown) {
	if (mode !== "watch" && mode !== "takeover") throw new HomeError("未知的页面操作。");
	const row = privateRow(id), p = planOf(row), live = boundPage(p);
	if (!live || row.status === "cancelled") conflict("这件事没有可操作的实时页面。","not_live");
	const { registry, record } = live;
	try {
		if (mode === "takeover") await registry.takeover(record.page);
		else await registry.giveBack(record.page,record.control.generation);
	} catch { conflict("页面状态已变化，请刷新后重试。","page_changed"); }
	if (boundPage(p)?.record !== record) conflict();
	// 页面控制权和事项暂停锁相互独立，交还绝不调用 resume。
	atomic(() => {
		// 只有真实完成了控制权交接才记录；不能声称已撤回用户可能进行的操作。
		if (mode === "takeover") {
			const effect = "已交接页面控制权，无法代为撤销接管期间的操作。";
			db.prepare(`UPDATE one_agent_commands SET external_effects=json_insert(external_effects,'$[#]',?)
				WHERE id=? AND instr(external_effects,?)=0`).run(effect,p.commandId,effect);
		}
		emitOneAgentEvent("screen.changed",{ workId:id, mode });
	});
	return workView(id);
}

export function workView(id: string, full = true) {
	const row = privateRow(id), p = planOf(row);
	const live = row.status !== "cancelled" && boundPage(p);
	const steps = db.prepare(`SELECT kind,detail,created_at AS createdAt,revision FROM work_item_events
		WHERE work_item_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(id,full ? 100 : 8)
		.reverse().map(r => ({ ...r, ...JSON.parse(String(r.detail)), detail:undefined }));
	const running = Number(db.prepare("SELECT count(*) AS n FROM work_item_runs WHERE work_item_id=? AND status='running' AND revision=?").get(id,row.revision)!.n);
	const product = db.prepare("SELECT id,outline,substr(body,1,600) AS preview FROM one_agent_deliverables WHERE work_id=? AND revision=?").get(id,row.revision);
	return {
		id, title:row.title, status:row.status, revision:row.revision, running, paused:row.status === "paused", scopeKind:"private",
		requirement:full ? row.requirement : undefined, createdAt:row.created_at, updatedAt:row.updated_at,
		progress:row.latest_progress, blocker:row.blocker, autoRetries:row.auto_retries, verification:row.verification,
		sceneKind:live ? "live_page" : p.kind, browserPageId:live ? live.record.identity.pageId : undefined,
		screenMode:live ? live.record.control.state === "agent" ? "watch" : "takeover" : undefined,
		agentId:row.owner_agent_id, cards:p.cards, rules:[row.done_criteria,styleRules(p.ephemeral)].filter(Boolean), steps,
		draftPreview:p.kind === "draft" ? product?.preview ?? p.outline : undefined, outline:product?.outline ?? p.outline,
		evidence:p.evidence, pendingDecision:row.needs_user ? JSON.parse(row.needs_user) : null,
		deliverableId:product?.id ?? null, ephemeral:p.ephemeral,
	};
}
export function deliverable(id: string) {
	const row = db.prepare("SELECT * FROM one_agent_deliverables WHERE id=?").get(id);
	if (!row) throw new HomeError("成品不存在。",404);
	return { id, workId:String(row.work_id), revision:Number(row.revision), title:String(row.title), kind:String(row.kind),
		body:String(row.body), outline:String(row.outline), parentId:row.parent_id, createdAt:row.created_at,
		reuse:!!row.reuse, ephemeral:!!row.ephemeral, standards:JSON.parse(String(row.standards)) };
}
export function deliverables(limit = 100, full = true) {
	return db.prepare("SELECT id FROM one_agent_deliverables ORDER BY created_at DESC,rowid DESC LIMIT ?").all(limit).map(r => {
		const result = deliverable(String(r.id));
		return full ? result : { ...result, body:undefined, preview:result.body.slice(0,200) };
	});
}
export function template(id: string, value: unknown) {
	return atomic(() => {
		const d = deliverable(id), reuse = flag(value);
		if (reuse && (d.ephemeral || homeConfig().ephemeralMode)) conflict("临时聊天不能设置长期样板。","temporary");
		if (reuse) db.prepare("UPDATE one_agent_deliverables SET reuse=0 WHERE kind=?").run(d.kind);
		db.prepare("UPDATE one_agent_deliverables SET reuse=? WHERE id=?").run(+reuse,id);
		advanceHabits();
		if (reuse) scheduleReview();
		emitOneAgentEvent("template.changed",{ deliverableId:id,reuse });
		return deliverable(id);
	});
}
/** 旧任务仅 SELECT，无 getDetail 的额外动作，更不调用旧 scheduler。 */
export function workList() {
	const tasks = db.prepare(`SELECT id FROM work_items WHERE scope_kind='private' AND status NOT IN ('done','cancelled')
		ORDER BY updated_at DESC,rowid DESC`).all().map(r => workView(String(r.id),false));
	const legacyTasks = db.prepare(`SELECT * FROM (
		SELECT id,title,status,updated_at AS updatedAt,'work_item' AS source FROM work_items
			WHERE scope_kind='room' AND status NOT IN ('done','cancelled')
		UNION ALL SELECT id,COALESCE(NULLIF(title,''),substr(task,1,100)),status,last_activity_at,'subagent' FROM subagents
			WHERE work_run_id IS NULL AND status IN ('queued','running','stalled','waiting_user'))
		ORDER BY updatedAt DESC LIMIT 100`).all().map(r => ({ ...r, readOnly:true }));
	return { tasks, running:tasks.reduce((n,t) => n+t.running,0), legacyTasks, deliverables:deliverables(20,false) };
}
