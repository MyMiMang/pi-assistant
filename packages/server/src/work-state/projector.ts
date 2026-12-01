import { db } from "../db.ts";
import { estimateUnifiedTokens } from "../pi-adapter/budget-meter.ts";

export const WORK_STATE_TOKENS = 1200;
const statuses = { active: "进行中", proposed: "待确认" } as const;
type Project = { id: string; title: string; status: string; updated_at: number };
type Progress = { done: number; total: number };
const inline = (text: string) => text.replace(/\s+/gu, " ").trim();
// 用户填写的标题和方案不能关闭投影块或伪造另一个块。
const safe = (text: string) => text.replace(/<\/?(?:turn_context|active_projects|runtime_handles|memory|state_delta)\b/giu, m => "＜" + m.slice(1));
const block = (tag: string, lines: string[]) => lines.length ? `<${tag}>\n${lines.join("\n")}\n</${tag}>` : "";

function runtimeHandles(conversationId: string | null): string {
	if (!conversationId) return "";
	const specs = [
		["subagents", "status IN ('running','stalled')", "last_activity_at", "帮手"],
		["task_waits", "status = 'waiting'", "updated_at", "等待"],
		["bg_jobs", "status = 'running'", "started_at", "后台作业"],
	] as const;
	const lines: string[] = [];
	for (const [table, filter, order, label] of specs) {
		if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) continue;
		const rows = db.prepare(`SELECT id, COUNT(*) OVER () AS total FROM ${table} WHERE conversation_id = ? AND ${filter} ORDER BY ${order} DESC, id LIMIT 3`).all(conversationId) as { id: string; total: number }[];
		if (rows.length) lines.push(`- ${label} ${rows[0].total} 项：${rows.map(r => inline(safe(r.id)).slice(0, 64)).join("、")}${rows[0].total > rows.length ? " 等" : ""}`);
	}
	return block("runtime_handles", lines);
}

/** 一份详细计划，其余只保留索引；条目过多时按最近更新保留。 */
export function projectWorkState<P extends Project>(o: {
	conversationId: string | null;
	projects: P[];
	progress: (project: P) => Progress;
	detail: (project: P) => string;
	guidance?: string;
	notes?: string[];
}): string {
	const handles = runtimeHandles(o.conversationId);
	const projects = o.projects.filter(p => p.status === "active" || p.status === "proposed")
		.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
	const focus = projects.find(p => p.status === "active") ?? projects[0];
	const render = (lines: string[]) => [block("active_projects", lines), handles].filter(Boolean).join("\n");
	const fits = (lines: string[]) => estimateUnifiedTokens(render(lines)) <= WORK_STATE_TOKENS;
	const index = (p: P) => {
		const { done, total } = o.progress(p);
		return `- [${p.id}] ${inline(safe(p.title)).slice(0, 64)}（${statuses[p.status as keyof typeof statuses]} · 进度 ${done}/${total} · 更新于 ${new Date(p.updated_at).toISOString().slice(0, 10)}）`;
	};
	const head = focus ? ["主聚焦项目：", index(focus)] : [];
	if (o.guidance && fits([...head, o.guidance])) head.push(o.guidance);
	const tail: string[] = [];
	for (const p of projects) {
		if (p === focus) continue;
		const line = index(p);
		if (!fits([...head, ...tail, line])) break;
		tail.push(line);
	}
	if (tail.length < projects.length - 1) {
		const omitted = `另有 ${projects.length - 1 - tail.length} 个打开的项目未展示。`;
		if (fits([...head, ...tail, omitted])) tail.push(omitted);
	}
	if (focus) {
		const detail = safe(o.detail(focus));
		if (fits([...head, detail, ...tail])) head.push(detail);
		else {
			const clipped = "…（细节见项目方案和进度）";
			let lo = 0, hi = Math.min(detail.length, WORK_STATE_TOKENS * 4);
			while (lo < hi) {
				const mid = Math.ceil((lo + hi) / 2);
				if (fits([...head, detail.slice(0, mid) + clipped, ...tail])) lo = mid;
				else hi = mid - 1;
			}
			if (lo) head.push(detail.slice(0, lo).trimEnd() + clipped);
		}
	}
	for (const note of o.notes ?? []) {
		if (note && fits([...head, ...tail, safe(note)])) tail.push(safe(note));
	}
	return render([...head, ...tail]);
}
