import { roomUserSince } from "./proactive-room.ts";
/** 主动性等级、时间窗口、预算和提醒投递策略。 */
import { createHash } from "node:crypto";
import { bus } from "./bus.ts";
import { currentConversation } from "./conversations.ts";
import { db, getSetting, now, setSetting, uid } from "./db.ts";
import { insertMessage } from "./messages.ts";
import { bindMirrors } from "./mirror.ts";
import { notify } from "./push.ts";
import { type AutonomyMode, type AutonomyRule } from "./proactive-rules.ts";
export type Level = "off" | "low" | "normal" | "high";
export const LEVELS: Record<Exclude<Level, "off">, { cadenceMin: number; budget: number; minImportance: number; label: string }> = {
	low: { cadenceMin: 240, budget: 2, minImportance: 3, label: "低：每 4 小时看一次，每天最多 2 条，只说重要的" },
	normal: { cadenceMin: 120, budget: 4, minImportance: 2, label: "中：每 2 小时看一次，每天最多 4 条" },
	high: { cadenceMin: 60, budget: 8, minImportance: 1, label: "高：每小时看一次，每天最多 8 条" },
};
export const TZ = "Asia/Shanghai";
export interface ProactiveCfg {
	/** 覆盖等级默认的巡检间隔（分钟，≥30） */
	cadenceMin?: number | null;
	/** 覆盖等级默认的每日推送条数 */
	budget?: number | null;
	quiet: { start: string; end: string } | null;
	weekdaysOnly: boolean;
	/** 每日简报时间 "08:30"，null = 不要 */
	dailyBrief: string | null;
	/** auto = 你最近在哪儿聊就发哪儿；app = 只用 App 推送；或某个渠道 id */
	deliver: string;
	/** 14 天内不再提的类别：kind → 截止时间 */
	muted: Record<string, number>;
	/** 主动做事模式（每个助理一份）：auto 自动（默认，没存过的助理也是）/ trial 试运行 / off 不做事只提醒；主动等级 off 的助理不受影响 */
	autonomy: AutonomyMode;
	/** 「可以放心做的事」：对上规则的事可以直接做（扩大授权） */
	rules: AutonomyRule[];
}
export const DEFAULT_CFG: ProactiveCfg = { quiet: { start: "22:00", end: "08:00" }, weekdaysOnly: true, dailyBrief: null, deliver: "auto", muted: {}, autonomy: "auto", rules: [] };

export interface AgentLite {
	id: string;
	name: string;
	proactivity: string | null;
	proactive_cfg: string | null;
}
export interface ItemRow {
	id: string;
	agent_id: string;
	kind: string;
	title: string;
	body: string;
	importance: number;
	dedupe_key: string;
	status: "new" | "held" | "delivered" | "dismissed" | "done";
	reason: string | null;
	conversation_id: string | null;
	delivered_via: string | null;
	delivered_at: number | null;
	deliver_after: number | null;
	source_run: string | null;
	created_at: number;
	updated_at: number;
}

export const agentOf = (id: string) => db.prepare("SELECT id, name, proactivity, proactive_cfg FROM agents WHERE id = ?").get(id) as AgentLite | undefined;
export const defaultLevel = () => getSetting<Level>("proactive.defaultLevel", "low");
export const setDefaultLevel = (l: Level) => (assertLevel(l), setSetting("proactive.defaultLevel", l));
export const assertLevel = (l: string) => {
	if (!["off", "low", "normal", "high"].includes(l)) throw new Error("主动等级应为 off / low / normal / high");
};
export const levelOf = (a: AgentLite): Level => (a.proactivity as Level) || defaultLevel();
export const cfgOf = (a: AgentLite): ProactiveCfg => ({ ...DEFAULT_CFG, ...(a.proactive_cfg ? JSON.parse(a.proactive_cfg) : {}) });
/** 助理的免打扰时段：主动跟进和定时任务共用这一份（null = 关闭）。 */
export const agentQuiet = (agentId: string): ProactiveCfg["quiet"] => {
	const a = agentOf(agentId);
	return a ? cfgOf(a).quiet : null;
};
/** 巡检只给可回到的本人普通对话作推进目标，隐藏群会话由群调度负责。 */
// ---------------------------------------------------------------- 时间
export function parts(t: number) {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
	return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: p.weekday as string };
}
const tzOffset = (t: number) => {
	const p = parts(t);
	return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - Math.floor(t / 60_000) * 60_000;
};
/** 本地日期 + 时刻 → 时间戳 */
export const at = (y: number, mo: number, d: number, h: number, mi: number) => {
	const guess = Date.UTC(y, mo - 1, d, h, mi);
	return guess - tzOffset(guess);
};
export const hm = (s: string) => {
	const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
	if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`时间格式应为 HH:MM：${s}`);
	return [+m[1], +m[2]] as const;
};
export const dayKey = (t: number) => {
	const p = parts(t);
	return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
};
export const dayStart = (t: number) => {
	const p = parts(t);
	return at(p.y, p.mo, p.d, 0, 0);
};
export const fmt = (t: number) => {
	const p = parts(t);
	const today = dayKey(now()) === dayKey(t) ? "今天" : dayKey(now() + 86400_000) === dayKey(t) ? "明天" : `${p.mo}月${p.d}日`;
	return `${today} ${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
};
export function inQuiet(t: number, q: ProactiveCfg["quiet"]) {
	if (!q) return false;
	const p = parts(t);
	const m = p.h * 60 + p.mi;
	const [sh, sm] = hm(q.start);
	const [eh, em] = hm(q.end);
	const s = sh * 60 + sm;
	const e = eh * 60 + em;
	return s <= e ? m >= s && m < e : m >= s || m < e;
}
export const isWeekend = (t: number) => ["Sat", "Sun"].includes(parts(t).wd);
/** 免打扰结束的时间 */
export function quietEnd(t: number, q: ProactiveCfg["quiet"]) {
	let x = t;
	for (let i = 0; i < 24 * 60 && inQuiet(x, q); i++) x += 60_000;
	return x;
}
/** "17:00" / "+2h" / "+90m" / "+1d" / "明天 9:00" / "今天 17:00" / ISO */
export function parseWhen(s: string, from = now()): number {
	const v = s.trim();
	let t: number;
	const rel = /^\+(\d+(?:\.\d+)?)\s*(m|min|h|d)$/i.exec(v);
	const day = /^(今天|明天|后天)?\s*(\d{1,2}:\d{2})$/.exec(v);
	if (rel) t = from + +rel[1] * { m: 60_000, min: 60_000, h: 3600_000, d: 86400_000 }[rel[2].toLowerCase() as "m"];
	else if (day) {
		const p = parts(from);
		const [h, mi] = hm(day[2]);
		t = at(p.y, p.mo, p.d, h, mi) + ({ 今天: 0, 明天: 1, 后天: 2 }[day[1] as "今天"] ?? 0) * 86400_000;
		if (!day[1] && t <= from) t += 86400_000;
	} else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(v)) {
		const [d, tm] = v.split(/[T ]/);
		const [y, mo, dd] = d.split("-").map(Number);
		const [h, mi] = tm.split(":").map(Number);
		t = at(y, mo, dd, h, mi);
	} else {
		t = Date.parse(v);
		if (Number.isNaN(t)) throw new Error(`看不懂的时间：${s}（可以用 "17:00"、"+2h"、"明天 9:00" 或 ISO 时间）`);
	}
	if (t < from + 5 * 60_000 - 1000) throw new Error("至少要在 5 分钟之后");
	if (t > from + 30 * 86400_000) throw new Error("最多 30 天之内；更远的事请用定时任务");
	return t;
}

// ---------------------------------------------------------------- 状态
export const deliveredToday = (agentId: string, t = now()) =>
	// 只算真正推送出去的提醒；“在对话里推进”不是一条推送，不占用户的通知预算（否则已明确的事会被预算当成暂停）
	(db.prepare("SELECT COUNT(*) AS n FROM proactive_items WHERE agent_id = ? AND delivered_at >= ? AND kind != 'brief' AND COALESCE(delivered_via, '') NOT LIKE 'advance-%'").get(agentId, dayStart(t)) as { n: number }).n;
/** 最近 7 天被忽略 ≥3 次、且没有一次被标记有用 → 自动降一级 */
export function throttled(agentId: string, t = now()) {
	const r = db.prepare("SELECT SUM(status = 'dismissed') AS d, SUM(status = 'done') AS ok FROM proactive_items WHERE agent_id = ? AND delivered_at >= ?").get(agentId, t - 7 * 86400_000) as { d: number | null; ok: number | null };
	return (r.d ?? 0) >= 3 && (r.ok ?? 0) === 0;
}
export function effective(a: AgentLite, t = now()) {
	const level = levelOf(a);
	const cfg = cfgOf(a);
	if (level === "off") return { level, cfg, cadenceMin: 0, budget: 0, minImportance: 9, throttled: false };
	const down = throttled(a.id, t);
	const eff: Exclude<Level, "off"> = down ? (level === "high" ? "normal" : "low") : level;
	const base = LEVELS[eff];
	return {
		level,
		effectiveLevel: eff,
		cfg,
		cadenceMin: Math.max(30, cfg.cadenceMin ?? base.cadenceMin) * (down && level === "low" ? 2 : 1),
		budget: Math.max(0, cfg.budget ?? base.budget),
		minImportance: base.minImportance,
		throttled: down,
	};
}
/** 上次巡检（跟进、简报也算看过一次，重新计间隔） */
export const lastRun = (agentId: string) => (db.prepare("SELECT MAX(started_at) AS t FROM proactive_runs WHERE agent_id = ?").get(agentId) as { t: number | null }).t;
export const running = (agentId: string) => !!db.prepare("SELECT 1 FROM proactive_runs WHERE agent_id = ? AND status = 'running'").get(agentId);
export const changed = (agentId: string) => bus.emit({ type: "proactive.changed", agentId });

/** Failed heartbeat runs cannot wake themselves forever. A new user message or successful run resets the streak. */
export function heartbeatBackoff(agentId: string): number {
 const runs = db.prepare("SELECT status, started_at FROM proactive_runs WHERE agent_id=? AND reason='heartbeat' ORDER BY started_at DESC LIMIT 8").all(agentId) as { status: string; started_at: number }[];
 const lastUser = (db.prepare("SELECT MAX(m.created_at) AS t FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.agent_id=? AND m.role='user' AND COALESCE(c.hidden,0)=0").get(agentId) as { t: number | null }).t ?? 0;
 let failures = 0;
 for (const r of runs) {
  if (lastUser > r.started_at || roomUserSince(agentId, r.started_at + 1) || !["failed", "lost", "timeout"].includes(r.status)) break;
  failures++;
 }
 return 2 ** Math.min(failures, 3);
}

export function nextHeartbeat(agentId: string, t = now()): number | null {
	const a = agentOf(agentId);
	if (!a) return null;
	const e = effective(a, t);
	if (e.level === "off") return null;
	let x = Math.max(t, (lastRun(agentId) ?? 0) + Math.max(FALLBACK_MIN_MS, e.cadenceMin * 60_000) * heartbeatBackoff(agentId));
	for (let i = 0; i < 14 * 24 * 4; i++) {
		if (!inQuiet(x, e.cfg.quiet) && !(e.cfg.weekdaysOnly && isWeekend(x))) return x;
		x += 15 * 60_000;
	}
	return null;
}

// ---------------------------------------------------------------- 提醒：放进收件箱 / 推送
export interface SurfaceInput {
	kind: string;
	title: string;
	body: string;
	importance: number;
	dedupeKey?: string;
	conversationId?: string | null;
	sourceRun?: string | null;
}
const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, "");
export interface SurfaceDecision {
	status: "delivered" | "inbox" | "held" | "rejected";
	reason?: string;
	id: string;
	key: string;
	deliverNow: boolean;
}
/**
 * 主动消息的准入判断（去重 / 免打扰 / 预算 / 静音 / 相关对话归属），只做判断与落库，不投递。
 * `surface` 用它 + 投递；`advanceConversation` 用它 + 在相关对话里推进。
 */
/**
 * `forAdvance`：推进（执行已明确授权的事）与“提醒推送”分开算——
 * 每日推送条数 / 最小重要度 / 免打扰只约束「要不要打扰用户」，不把已经明确的事当成暂停；
 * 执行准入仍然由系统把关：off、按 conversation 去重、用户暂时关掉的类别、并发/排队上限，一个都不放宽。
 */
export function evaluateSurface(agentId: string, i: SurfaceInput, t = now(), opts: { forAdvance?: boolean; scope?: string } = {}): SurfaceDecision {
	const reject = (reason: string): SurfaceDecision => ({ status: "rejected", reason, id: "", key: "", deliverNow: false });
	const a = agentOf(agentId);
	if (!a) return reject("助理不存在");
	const e = effective(a, t);
	if (e.level === "off") return reject("这个助理的主动提醒已关闭");
	const title = i.title.trim().slice(0, 60);
	const body = i.body.trim().slice(0, 600);
	if (!title) return reject("标题不能为空");
	// 相关对话绑定：指定了对话就必须属于这个助理且不是隐藏的巡检对话，避免主动消息投到别的对话
	if (i.conversationId && !db.prepare("SELECT 1 FROM conversations WHERE id = ? AND agent_id = ? AND COALESCE(hidden,0) = 0").get(i.conversationId, agentId)) return reject("指定的对话不属于这个助理");
	const rawKey = i.dedupeKey?.trim() || `${i.kind}:${createHash("sha1").update(norm(title)).digest("hex").slice(0, 16)}`;
	// 提醒与执行、不同对话分别去重，不能因说过一条提醒就吞掉真正的推进。
	const key = (opts.forAdvance ? `advance:${opts.scope ?? i.conversationId}:${rawKey}` : rawKey).slice(0, 200);
	const dup = db.prepare("SELECT status, created_at FROM proactive_items WHERE agent_id = ? AND dedupe_key = ? ORDER BY created_at DESC LIMIT 1").get(agentId, key) as { status: string; created_at: number } | undefined;
	if (dup?.status === "dismissed") return reject("用户之前忽略过这件事，不再提");
	if (dup && t - dup.created_at < 3 * 86400_000) return reject("这件事最近已经说过了");
	if ((e.cfg.muted[i.kind] ?? 0) > t) return reject("用户暂时不想收到这一类提醒");
	const importance = Math.min(3, Math.max(1, Math.round(i.importance)));
	const id = uid("pi");
	let status: ItemRow["status"] = "new";
	let reason: string | null = null;
	let after: number | null = null;
	const brief = i.kind === "brief";
	if (!brief && opts.forAdvance) reason = "主动推进（不占每日推送预算）";
	else if (!brief && importance < e.minImportance) reason = "不够重要，只放进收件箱";
	else if (!brief && deliveredToday(agentId, t) >= e.budget) reason = `今天已推送 ${e.budget} 条，达到上限`;
	else if (!brief && inQuiet(t, e.cfg.quiet)) (status = "held"), (after = quietEnd(t, e.cfg.quiet)), (reason = "免打扰时段，结束后再推送");
	db.prepare("INSERT INTO proactive_items(id, agent_id, kind, title, body, importance, dedupe_key, status, reason, conversation_id, deliver_after, source_run, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
		id, agentId, i.kind, title, body, importance, key, status, reason, i.conversationId ?? null, after, i.sourceRun ?? null, t, t,
	);
	if (i.sourceRun) db.prepare("UPDATE proactive_runs SET surfaced = surfaced + 1 WHERE id = ?").run(i.sourceRun);
	if (status === "new" && !reason) return { status: "delivered", id, key, deliverNow: true };
	return { status: status === "held" ? "held" : "inbox", reason: reason ?? undefined, id, key, deliverNow: false };
}
export function surface(agentId: string, i: SurfaceInput, t = now()): { status: "delivered" | "inbox" | "held" | "rejected"; reason?: string; id?: string } {
	const d = evaluateSurface(agentId, i, t);
	if (d.deliverNow) deliver(d.id, t);
	changed(agentId);
	return { status: d.status, reason: d.reason, id: d.id || undefined };
}

/** 助理先开口的消息写到哪个对话：提醒自带的对话 → 用户最近 24 小时在渠道里比在 App 里聊得更近 → 那个渠道对话 → 当前对话 */
function targetConversation(agentId: string, it: { conversation_id: string | null }, t = now()): string {
	if (it.conversation_id && db.prepare("SELECT 1 FROM conversations WHERE id = ? AND COALESCE(hidden,0) = 0").get(it.conversation_id)) return it.conversation_id;
	const p = db
		.prepare("SELECT p.conversation_id, p.last_at FROM channel_peers p JOIN channels c ON c.id = p.channel_id JOIN conversations v ON v.id = p.conversation_id WHERE c.agent_id = ? AND c.enabled = 1 AND p.allowed = 1 AND p.is_group = 0 ORDER BY p.last_at DESC LIMIT 1")
		.get(agentId) as { conversation_id: string; last_at: number | null } | undefined;
	const lastApp = (db.prepare("SELECT MAX(m.created_at) AS t FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.agent_id = ? AND m.role = 'user' AND json_extract(m.meta, '$.channel') IS NULL AND COALESCE(c.hidden,0) = 0").get(agentId) as { t: number | null }).t ?? 0;
	if (p && (p.last_at ?? 0) > t - 24 * 3600_000 && (p.last_at ?? 0) > lastApp) return p.conversation_id;
	return currentConversation(agentId);
}

/** 这个助理“先开口”的消息镜像到哪些渠道（主动提醒、定时任务结果共用）：auto = 所有已连接渠道的单聊 / app = 只在 App / 渠道 id */
export function mirrorPref(agentId: string) {
	const a = agentOf(agentId);
	return a ? cfgOf(a).deliver || "auto" : "app";
}

/**
 * 推送一条提醒。原则：Pi Assistant 是唯一事实来源 ——
 * ① 先写进助理的 Pi Assistant 对话（并 Web Push）；② 再按偏好把副本镜像到飞书 / 钉钉 / 企业微信 / 微信（bindMirrors + 出站镜像）。
 * 微信窗口外发不出去时只有微信那份排队补发，App 里的消息已经在了。
 */
export function deliver(id: string, t = now()) {
	const it = db.prepare("SELECT * FROM proactive_items WHERE id = ?").get(id) as ItemRow | undefined;
	if (!it) return;
	const a = agentOf(it.agent_id)!;
	const conv = targetConversation(it.agent_id, it, t);
	const content = `💡 **${it.title}**\n\n${it.body}`.trim();
	const pref = mirrorPref(it.agent_id);
	const mirrors = bindMirrors(it.agent_id, conv, pref);
	insertMessage({ agentId: it.agent_id, conversationId: conv, role: "assistant", content, status: "done", meta: { proactive: { id: it.id, kind: it.kind }, ...(pref === "app" ? { noMirror: true } : {}) } });
	notify({ title: `${a.name}：${it.title}`, body: it.body, tag: `pro-${it.id}`, url: `/?agent=${it.agent_id}` });
	const via = ["app", ...new Set(mirrors.map((m) => `channel:${m.channel_id}`))].join(",");
	db.prepare("UPDATE proactive_items SET status = 'delivered', delivered_via = ?, delivered_at = ?, deliver_after = NULL, updated_at = ? WHERE id = ?").run(via, t, t, id);
}

/** 兜底巡检的最低间隔：没有变化信号时，有未闭环事项也不会比这更频繁（低频有界）。 */
export const FALLBACK_MIN_MS = 4 * 3600_000;

export function listItems(opts: { agentId?: string; all?: boolean } = {}) {
	const where: string[] = [];
	const args: (string | number)[] = [];
	if (opts.agentId) where.push("agent_id = ?"), args.push(opts.agentId);
	if (!opts.all) where.push("status IN ('new','held','delivered') AND created_at >= ?"), args.push(now() - 7 * 86400_000);
	return db.prepare(`SELECT * FROM proactive_items ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 200`).all(...args) as unknown as ItemRow[];
}
export const unseenCount = () => (db.prepare("SELECT COUNT(*) AS n FROM proactive_items WHERE status IN ('new','held','delivered') AND created_at >= ?").get(now() - 7 * 86400_000) as { n: number }).n;

/** 收件箱操作：dismiss 忽略（mute=true：14 天内不再提这一类）/ done 有用、已处理 / snooze 稍后再提醒 */
export function actOnItem(id: string, action: "dismiss" | "done" | "snooze", opts: { mute?: boolean; until?: number } = {}) {
	const it = db.prepare("SELECT * FROM proactive_items WHERE id = ?").get(id) as ItemRow | undefined;
	if (!it) throw new Error("提醒不存在");
	const t = now();
	if (action === "snooze") {
		const until = opts.until ?? t + 3 * 3600_000;
		db.prepare("UPDATE proactive_items SET status = 'held', deliver_after = ?, reason = ?, updated_at = ? WHERE id = ?").run(until, `稍后提醒：${fmt(until)}`, t, id);
	} else db.prepare("UPDATE proactive_items SET status = ?, updated_at = ? WHERE id = ?").run(action === "done" ? "done" : "dismissed", t, id);
	if (action === "dismiss" && opts.mute) {
		const a = agentOf(it.agent_id)!;
		const cfg = cfgOf(a);
		cfg.muted = { ...cfg.muted, [it.kind]: t + 14 * 86400_000 };
		db.prepare("UPDATE agents SET proactive_cfg = ? WHERE id = ?").run(JSON.stringify(cfg), it.agent_id);
	}
	changed(it.agent_id);
}
