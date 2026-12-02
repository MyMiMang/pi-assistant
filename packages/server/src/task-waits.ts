/**
 * 任务等待（DESIGN §25「可靠 + 省无效 token 的任务调度」）：
 *
 * 模型不再用 sleep / 轮询去盯任务，而是调用 task_wait 登记一次**持久等待**，然后**由模型自己结束这一轮**。
 * 这是合作式结束、不是强制 yield：工具只写一条记录并返回一句提示，不阻塞、不中断模型；Pi 的 prompt 循环
 * 只有等模型停止输出后才会自然结束、会话变空闲（不是常驻模型循环，也不会无限 hang）。模型是否照做由
 * mock 集成测试证明（会话确实 settle、等待期零模型调用），不能拿之后的 waker triggerTurn 当 yield 证据。
 * 之后由本模块在「事件到点 / 内部任务或子代理结束 / 外部 provider（GitHub Actions run）状态变化」时，
 * 做**一次**结构化增量唤醒（runtime.nudge）。等待期间只在程序里检查，不调用模型。
 *
 * 唤醒投递的可靠性：`fired`（已判定有结果）与 `delivered`（已把唤醒交给 runtime）分开持久化。waker 失败
 * 会有限重试并留痕，重启后继续补投；**不承诺 exactly-once**，崩溃窗口内可能重复投递，唤醒词带等待 id
 * 作为幂等线索，模型据此避免重复已完成的操作。
 *
 * 复用现有链路，不新造大调度框架：
 *  - 状态落 SQLite（后台任务现在就是帮手，在 subagents 表；这里只加一张 task_waits 记录「在等什么」）；
 *  - 事件来源：bus 的 `subagent.updated` 快速通道；
 *  - 兜底：cron 式的本地 timer（tickWaits），事件丢了也能到点/按间隔重查；
 *  - 唤醒：复用 runtime().nudge()（和 followup / routine 同一套隐藏触发）。
 *
 * 安全约束：provider 检查只允许内置的、参数经过校验的**固定端点**（GitHub Actions REST API），
 * **不保存也不执行任何用户提供的 shell / eval 回调**。
 */
import { bus } from "./bus.ts";
import { db, now, uid } from "./db.ts";
import { parseWhen } from "./proactive.ts";
import { subagentEventGuidance } from "./subagent-supervision.ts";
import { isSafeRepo, runGithubRun, type GithubRunRef, type ProviderState, type WaitProviderRunner } from "./task-wait-github.ts";
import { claimSubagentWake, generationFromWakeKey, markSubagentWakeDelivered, releaseSubagentWake, subagentWakeGeneration, wakeClaimKey } from "./task-wait-wake-claims.ts";
export { isSafeRepo, runGithubRun, type GithubRunRef, type ProviderState, type WaitProviderRunner } from "./task-wait-github.ts";
export { claimSubagentWake, markSubagentWakeDelivered, releaseSubagentWake, subagentWakeGeneration, wakeClaimKey, WAKE_CLAIM_TTL_MS, type WakeOwner, type WakeClaimResult } from "./task-wait-wake-claims.ts";

export type WaitTargetKind = "task" | "subagent" | "github_run" | "due";
export type WaitStatus = "waiting" | "fired" | "cancelled";

export interface TaskWait {
	id: string;
	agent_id: string;
	conversation_id: string | null;
	target_kind: WaitTargetKind;
	target_ref: string | null;
	reason: string;
	status: WaitStatus;
	check_interval_ms: number;
	next_check_at: number | null;
	due_at: number | null;
	last_checked_at: number | null;
	check_count: number;
	last_state: string | null;
	last_error: string | null;
	fired_reason: string | null;
	outcome: string | null;
	/** 唤醒投递状态：waiting 时为 null；fired 后 pending → delivered / failed */
	delivery_status: "pending" | "delivered" | "failed" | null;
	delivery_attempts: number;
	delivered_at: number | null;
	last_delivery_error: string | null;
	next_delivery_at: number | null;
	/** 终态唤醒的单一 owner claim key（仅子代理等待会写；见 claimSubagentWake） */
	wake_key: string | null;
	created_at: number;
	updated_at: number;
}

export interface RegisterWaitInput {
	taskId?: string;
	subagentId?: string;
	githubRun?: { repo: string; runId?: number; branch?: string };
	/** 纯时间等待，或其它等待的兜底截止时间（时间戳） */
	dueAt?: number;
	/** 兜底检查间隔（毫秒，默认 5 分钟，最小 1 分钟） */
	checkIntervalMs?: number;
	reason: string;
}

export const WAIT_MIN_INTERVAL_MS = 60_000;
export const WAIT_DEFAULT_INTERVAL_MS = 5 * 60_000;
/** 各类等待的兜底截止时间（超过就唤醒，不再干等） */
const DEFAULT_DUE_MS: Record<WaitTargetKind, number> = {
	task: 6 * 3600_000,
	subagent: 2 * 3600_000,
	github_run: 30 * 60_000,
	due: 0,
};

const SUBAGENT_TERMINAL = new Set(["done", "failed", "stopped", "timeout", "lost"]);

db.exec(`CREATE TABLE IF NOT EXISTS task_waits (
 id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_id TEXT,
 target_kind TEXT NOT NULL, target_ref TEXT, reason TEXT NOT NULL, status TEXT NOT NULL,
 check_interval_ms INTEGER NOT NULL, next_check_at INTEGER, due_at INTEGER,
 last_checked_at INTEGER, check_count INTEGER NOT NULL DEFAULT 0,
 last_state TEXT, last_error TEXT, fired_reason TEXT, outcome TEXT,
 delivery_status TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER,
 last_delivery_error TEXT, next_delivery_at INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_waits_agent ON task_waits(agent_id, created_at);
CREATE INDEX IF NOT EXISTS task_waits_due ON task_waits(status, next_check_at);
`);

/** 缺列迁移（新列只追加，不动老数据） */
{
	const cols = (db.prepare("PRAGMA table_info(task_waits)").all() as { name: string }[]).map((c) => c.name);
	const added = new Set<string>();
	for (const [name, ddl] of [
		["outcome", "TEXT"],
		["last_error", "TEXT"],
		["delivery_status", "TEXT"],
		["delivery_attempts", "INTEGER NOT NULL DEFAULT 0"],
		["delivered_at", "INTEGER"],
		["last_delivery_error", "TEXT"],
		["next_delivery_at", "INTEGER"],
		["wake_key", "TEXT"],
	] as const) if (!cols.includes(name)) { db.exec(`ALTER TABLE task_waits ADD COLUMN ${name} ${ddl}`); added.add(name); }
	// 升级前的 fired 行没有投递记录：旧实现只在内存里投递过一次，无从判断是否送达。
	// 保守地视为已送达，避免升级瞬间把所有历史 fired 重新唤醒一遍（新的 fired 行才会写 pending）。
	if (added.has("delivery_status")) db.prepare("UPDATE task_waits SET delivery_status = 'delivered', delivered_at = COALESCE(delivered_at, updated_at) WHERE status = 'fired' AND delivery_status IS NULL").run();
}

// 索引依赖新增列，必须在旧表补列后创建。
db.exec("CREATE INDEX IF NOT EXISTS task_waits_delivery ON task_waits(status, delivery_status, next_delivery_at)");

let providerRunner: WaitProviderRunner = runGithubRun;
export function setWaitProviderRunner(fn: WaitProviderRunner) { providerRunner = fn; }
export function resetWaitProviderRunner() { providerRunner = runGithubRun; }

// ---------------------------------------------------------------- 唤醒（由 runtime 注入，测试注入假实现）
export interface WaitWake { wait: TaskWait; prompt: string; outcome: ProviderState & { at: number } }
export type WaitWaker = (w: WaitWake) => void | Promise<void>;
let waker: WaitWaker | null = null;
export function setWaitWaker(fn: WaitWaker | null) { waker = fn; }
/**
 * 等待被「子代理完成通知」抢先送达时，把这条等待的目的留到下一轮注入（不重复唤醒，也不丢目的）。
 * 由 runtime 接到 `runtime(agent, conv).inject()`（`deliverAs:"nextTurn"`）。
 */
export type WaitNoteInjector = (agentId: string, conversationId: string | null, text: string) => void | Promise<void>;
let noteInjector: WaitNoteInjector | null = null;
export function setWaitNoteInjector(fn: WaitNoteInjector | null) { noteInjector = fn; }
/** 本进程已经派发过的唤醒（防止 tick 与 bus 事件并发重复唤醒；真正去重仍以 DB 的 fired 状态为准） */
const waking = new Set<string>();

const changed = (agentId: string) => bus.emit({ type: "task-waits.changed", agentId });
export const listWaits = (agentId?: string, opts: { status?: WaitStatus; offset?: number; limit?: number } = {}) => {
	const offset = opts.offset ?? 0, limit = opts.limit ?? 100;
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("等待列表范围无效");
	const where: string[] = [];
	const args: (string | number)[] = [];
	if (agentId) (where.push("agent_id = ?"), args.push(agentId));
	if (opts.status) (where.push("status = ?"), args.push(opts.status));
	return db.prepare(`SELECT * FROM task_waits ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as unknown as TaskWait[];
};
export const getWait = (id: string) => db.prepare("SELECT * FROM task_waits WHERE id = ?").get(id) as TaskWait | undefined;
export const waitView = (w: TaskWait) => ({ id: w.id, kind: w.target_kind, ref: w.target_ref, status: w.status, reason: w.reason,
	dueAt: w.due_at, lastCheckedAt: w.last_checked_at, checkCount: w.check_count, firedReason: w.fired_reason, outcome: w.outcome });

/**
 * 跨机制去重：这个子代理的终态唤醒是否已由一条 task_wait 负责（复用 task_waits 的持久投递状态）。
 *  - `none`：没有等待（或等待已取消 / 投递彻底失败）→ 走子代理自身的自动 notify。
 *  - `pending`：等待已登记或正在投递 → notify 让位，等它送达后再收尾，避免「终态唤醒两次」。
 *  - `delivered`：等待已送达 → notify 只收尾（标记事件已投递），不再唤醒。
 * 只看 waiting / fired：取消掉的等待不再拥有唤醒，交回 notify，保证不丢也不重。
 */
export function subagentWakeOwner(subagentId: string, agentId: string, conversationId: string | null, generation?: number): "none" | "pending" | "delivered" {
	// 只认「同一助理 + 同一对话 + 同一目标」的等待：别的对话（或没有对话）登记的等待不拥有这条终态唤醒，
	// 否则会把本该发到子代理所属对话的 notify 吞掉。conversation_id 可为 NULL，两边都 COALESCE 后比较。
	// 传了 generation（终态代际）时只看「为这一代负责」的已送达等待：上一代残留的 delivered 等待
	// 不能吞掉续聊后新一代终态的通知。
	const rows = db
		.prepare("SELECT status, delivery_status, wake_key FROM task_waits WHERE target_kind = 'subagent' AND target_ref = ? AND agent_id = ? AND COALESCE(conversation_id,'') = COALESCE(?,'') AND status IN ('waiting','fired')")
		.all(subagentId, agentId, conversationId) as { status: string; delivery_status: string | null; wake_key: string | null }[];
	const curKey = generation === undefined ? null : wakeClaimKey(subagentId, agentId, conversationId, generation);
	let pending = false;
	for (const r of rows) {
		if (r.status === "fired" && r.delivery_status === "delivered") {
			// wake_key 为空的已送达等待是升级前 / 测试构造的旧数据：按旧行为视为拥有，不因缺少代际信息而吞掉通知
			if (curKey === null || r.wake_key === null || r.wake_key === curKey) return "delivered";
			continue;
		}
		// waiting 一定还没投递；fired 里 pending / 还没写过投递状态（旧数据）都算待投递；failed 不再拥有唤醒
		if (r.status === "waiting" || r.delivery_status === null || r.delivery_status === "pending") {
			if (curKey === null || r.wake_key === null || r.wake_key === curKey) pending = true;
		}
	}
	return pending ? "pending" : "none";
}

export function registerWait(agentId: string, conversationId: string | null, input: RegisterWaitInput): TaskWait {
	const reason = (input.reason ?? "").trim();
	if (!reason) throw new Error("请说明在等什么、唤醒后要做什么");
	const targets: WaitTargetKind[] = [];
	// 后台任务现在就是帮手（决策 0014），task_id 和 subagent_id 等的是同一张表
	if (input.taskId || input.subagentId) targets.push("subagent");
	if (input.githubRun) targets.push("github_run");
	if (targets.length > 1 || (input.taskId && input.subagentId)) throw new Error("一次只等一件事：task_id / subagent_id / github_run 只能给一个");
	if (!targets.length && input.dueAt === undefined) throw new Error("请指定要等的东西（task_id / subagent_id / github_run）或到点时间");
	if (input.githubRun && !isSafeRepo(input.githubRun.repo)) throw new Error("仓库格式应为 owner/repo");
	const kind: WaitTargetKind = targets[0] ?? "due";
	const ref = kind === "subagent" ? (input.subagentId ?? input.taskId)! : kind === "github_run" ? JSON.stringify({ repo: input.githubRun!.repo, runId: input.githubRun!.runId ?? null, branch: input.githubRun!.branch ?? null }) : null;
	const interval = Math.max(WAIT_MIN_INTERVAL_MS, Math.round(input.checkIntervalMs ?? WAIT_DEFAULT_INTERVAL_MS));
	const t = now();
	const dueAt = input.dueAt ?? t + DEFAULT_DUE_MS[kind];
	// 去重：同一会话 + 同一目标已有 waiting → 复用（更新原因/截止）
	const dup = db.prepare("SELECT * FROM task_waits WHERE status = 'waiting' AND agent_id = ? AND COALESCE(conversation_id,'') = ? AND target_kind = ? AND COALESCE(target_ref,'') = ? ORDER BY created_at DESC LIMIT 1").get(agentId, conversationId ?? "", kind, ref ?? "") as TaskWait | undefined;
	const nextCheck = kind === "due" ? dueAt : kind === "github_run" ? Math.min(dueAt, t + interval) : t;
	if (dup) {
		db.prepare("UPDATE task_waits SET reason = ?, due_at = ?, check_interval_ms = ?, next_check_at = ?, updated_at = ? WHERE id = ?").run(reason, dueAt, interval, nextCheck, t, dup.id);
		changed(agentId);
		return getWait(dup.id)!;
	}
	const id = uid("tw");
	db.prepare(
		"INSERT INTO task_waits(id, agent_id, conversation_id, target_kind, target_ref, reason, status, check_interval_ms, next_check_at, due_at, check_count, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)",
	).run(id, agentId, conversationId, kind, ref, reason.slice(0, 2000), "waiting", interval, Math.min(dueAt, t + interval), dueAt, t, t);
	changed(agentId);
	return getWait(id)!;
}

export function cancelWait(id: string, reason = "已取消"): boolean {
	const r = db.prepare("UPDATE task_waits SET status = 'cancelled', fired_reason = ?, updated_at = ? WHERE id = ? AND status = 'waiting'").run(reason, now(), id);
	if (r.changes) { const w = getWait(id); if (w) changed(w.agent_id); }
	return r.changes > 0;
}
/** 任务被取消 / 会话被停止：连带取消它的等待，不再唤醒。 */
export function cancelWaitsForTask(taskId: string, reason = "任务已取消"): number {
	return Number(db.prepare("UPDATE task_waits SET status = 'cancelled', fired_reason = ?, updated_at = ? WHERE status = 'waiting' AND target_kind = 'subagent' AND target_ref = ?").run(reason, now(), taskId).changes);
}
export function cancelWaitsForConversation(conversationId: string, reason = "用户停止了任务"): number {
	return Number(db.prepare("UPDATE task_waits SET status = 'cancelled', fired_reason = ?, updated_at = ? WHERE status = 'waiting' AND conversation_id = ?").run(reason, now(), conversationId).changes);
}

// ---------------------------------------------------------------- 状态读取
type Outcome = ProviderState & { at: number };
function subagentOutcome(id: string): Outcome | null {
	const r = db.prepare("SELECT status, result_summary, error_reason FROM subagents WHERE id = ?").get(id) as { status: string; result_summary: string | null; error_reason: string | null } | undefined;
	if (!r) return { state: "unknown", detail: `帮手 ${id} 不存在`, at: now() };
	if (!SUBAGENT_TERMINAL.has(r.status)) return null;
	if (r.status === "done") return { state: "completed", detail: (r.result_summary ?? "").slice(0, 1500) || "帮手完成", at: now() };
	return { state: "unknown", conclusion: r.status, detail: r.error_reason ?? `帮手已结束（${r.status}）`, at: now() };
}
function githubRef(w: TaskWait): GithubRunRef | null {
	try { const r = JSON.parse(w.target_ref ?? "{}") as { repo?: string; runId?: number | null; branch?: string | null }; return r.repo ? { repo: r.repo, runId: r.runId ?? undefined, branch: r.branch ?? undefined } : null; } catch { return null; }
}

/** 现在这个等待对应目标的即时状态：null = 还没结束（继续等）。 */
export async function currentOutcome(w: TaskWait): Promise<Outcome | null> {
	if (w.target_kind === "subagent") return subagentOutcome(w.target_ref!);
	if (w.target_kind === "github_run") {
		const ref = githubRef(w);
		if (!ref) return { state: "unknown", detail: "等待记录里的 GitHub run 参数无效", at: now() };
		const r = await providerRunner(ref);
		return { ...r, at: now() };
	}
	return null;
}

/** 更新「最后检查」信息（等待未变化时也留痕，供用户查询）。 */
function markChecked(id: string, lastState: string | null, error: string | null, nextCheckAt: number, t = now()) {
	db.prepare("UPDATE task_waits SET last_checked_at = ?, check_count = check_count + 1, last_state = ?, last_error = ?, next_check_at = ?, updated_at = ? WHERE id = ?").run(t, lastState, error, nextCheckAt, t, id);
}

/** 触发一次唤醒：原子地只从 waiting 转 fired 一次（重复事件 / tick 并发只会有一个 changes=1）。
 *  转为 fired 后异步投递；投递结果单独记 delivery_status，失败由 tick 重试，不把失败当已送达。 */
export function fireWait(id: string, reason: string, outcome: Outcome): boolean {
	const w0 = getWait(id);
	if (!w0 || w0.status !== "waiting") return false;
	// 子代理终态：先原子抢单一 owner（notify 与等待二选一），避免并发双唤醒。
	let claimKey: string | null = null;
	if (w0.target_kind === "subagent" && w0.target_ref) {
		const gen = subagentWakeGeneration(w0.target_ref);
		claimKey = wakeClaimKey(w0.target_ref, w0.agent_id, w0.conversation_id, gen);
		const c = claimSubagentWake(w0.target_ref, w0.agent_id, w0.conversation_id, gen, "wait", id);
		// 已由 notify 送达：这次不唤醒，但把等待目的转入下一轮
		if (c === "delivered") { resolveWaitCoveredByNotify(w0, reason, claimKey); return false; }
		// 另一机制正在投递：先让位，它失败会 release，下一 tick 再抢
		if (c === "yield") return false;
	}
	const t = now();
	const n = db.prepare("UPDATE task_waits SET status = 'fired', fired_reason = ?, outcome = ?, last_checked_at = ?, updated_at = ?, delivery_status = 'pending', delivery_attempts = 0, next_delivery_at = ?, wake_key = ? WHERE id = ? AND status = 'waiting'").run(reason, JSON.stringify(outcome), outcome.at, t, t, claimKey, id).changes;
	if (!n) { if (claimKey) releaseSubagentWake(claimKey, "wait"); return false; }
	const w = getWait(id);
	if (!w) return false;
	changed(w.agent_id);
	void dispatchWake(id);
	return true;
}

/** 唤醒投递最多尝试几次；超过后记为 failed 并保留 fired 记录等待人工处理，不再无限重试。 */
export const MAX_DELIVERY_ATTEMPTS = 5;

function parseOutcome(w: TaskWait): Outcome {
	try { return w.outcome ? (JSON.parse(w.outcome) as Outcome) : { state: "unknown", detail: "（无结果信息）", at: now() }; }
	catch { return { state: "unknown", detail: "（结果信息无法解析）", at: now() }; }
}
function markDelivered(id: string, attempts: number) {
	const t = now();
	db.prepare("UPDATE task_waits SET delivery_status = 'delivered', delivery_attempts = ?, delivered_at = ?, last_delivery_error = NULL, updated_at = ? WHERE id = ?").run(attempts, t, t, id);
}
function markDeliveryFailed(id: string, agentId: string, attempts: number, err: unknown, claimKey: string | null = null) {
	const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
	const t = now();
	if (attempts >= MAX_DELIVERY_ATTEMPTS) {
		db.prepare("UPDATE task_waits SET delivery_status = 'failed', delivery_attempts = ?, last_delivery_error = ?, updated_at = ? WHERE id = ?").run(attempts, msg, t, id);
		// 彻底放弃：释放 claim，让 notify 补位（终态不丢）
		if (claimKey) releaseSubagentWake(claimKey, "wait");
		console.warn(`[task-waits] 唤醒投递连续失败 ${attempts} 次，已保留 fired 记录待处理（等待 ${id}）：${msg}`);
	} else {
		// 退避重试，由下次 tick 补投；claim 继续持有，避免与 notify 并发双投
		db.prepare("UPDATE task_waits SET delivery_status = 'pending', delivery_attempts = ?, last_delivery_error = ?, next_delivery_at = ?, updated_at = ? WHERE id = ?").run(attempts, msg, t + Math.min(5 * 60_000, 30_000 * 2 ** (attempts - 1)), t, id);
	}
	changed(agentId);
}

/** 终态唤醒已由子代理完成通知送达：这条等待不再唤醒模型（避免双回合），但把「当初登记的目的」留到下一轮注入。 */
function resolveWaitCoveredByNotify(w: TaskWait, reason: string, claimKey: string | null = null) {
	const t = now();
	db.prepare("UPDATE task_waits SET status = 'fired', fired_reason = ?, delivery_status = 'delivered', delivered_at = ?, last_delivery_error = NULL, wake_key = COALESCE(?, wake_key), updated_at = ? WHERE id = ? AND status IN ('waiting','fired')").run(`已完成（已由帮手完成通知送达，未重复唤醒）：${reason}`, t, claimKey, t, w.id);
	changed(w.agent_id);
	if (!noteInjector) return;
	const text = `（系统通知：等待目的转入下一轮）你登记的等待 ${w.id} 等的是帮手 ${w.target_ref}。它的完成通知已经由系统送达，这次不再重复唤醒你；你当初登记的目的是：${w.reason}。如果这件事还没做，请按这个目的继续。`;
	try { void Promise.resolve(noteInjector(w.agent_id, w.conversation_id, text)).catch(() => {}); } catch { /* 注入失败不影响去重 */ }
}

/** 真正把一次已 fired 的唤醒交给 runtime；成功/失败分别落库（可在重启后由 tick 补投）。 */
export function dispatchWake(id: string): Promise<void> {
	const w = getWait(id);
	if (!w || w.status !== "fired" || w.delivery_status === "delivered" || w.delivery_status === "failed") return Promise.resolve();
	if (waking.has(id)) return Promise.resolve();
	if (!waker) return Promise.resolve(); // 没装 waker（如仅查状态的进程）：保持 pending，交给能投递的进程 / 下次 tick
	// 子代理终态：复核 claim（重启 / 补投时可能已被 notify 接管或送达）。沿用登记当时的代际（wake_key）。
	let claimKey: string | null = null;
	if (w.target_kind === "subagent" && w.target_ref) {
		const gen = w.wake_key ? generationFromWakeKey(w.wake_key) : subagentWakeGeneration(w.target_ref);
		claimKey = wakeClaimKey(w.target_ref, w.agent_id, w.conversation_id, gen);
		const c = claimSubagentWake(w.target_ref, w.agent_id, w.conversation_id, gen, "wait", id);
		if (c === "delivered") { resolveWaitCoveredByNotify(w, w.fired_reason ?? "有结果了", claimKey); return Promise.resolve(); }
		if (c === "yield") return Promise.resolve();
	}
	waking.add(id);
	const attempt = (w.delivery_attempts ?? 0) + 1;
	let result: void | Promise<void>;
	try {
		const outcome = parseOutcome(w);
		result = waker({ wait: w, prompt: wakePrompt(w, w.fired_reason ?? "有结果了", outcome), outcome });
	} catch (e) {
		result = Promise.reject(e);
	}
	return Promise.resolve(result)
		.then(() => { markDelivered(id, attempt); if (claimKey) markSubagentWakeDelivered(claimKey, "wait"); })
		.catch((e) => markDeliveryFailed(id, w.agent_id, attempt, e, claimKey))
		.finally(() => waking.delete(id));
}

/** 结构化增量唤醒词：只在这一个目标的结果之外加一句说明，不重载会话历史
 *  （这是发在**已有会话**里的一条用户不可见消息，会话历史照常存在，只是不再叠加一份重复历史）。 */
export function wakePrompt(w: TaskWait, reason: string, o: Outcome): string {
	const target = w.target_kind === "subagent" ? `帮手 ${w.target_ref}` : w.target_kind === "github_run" ? `GitHub Actions（${w.target_ref}）` : `到点`;
	const lines = [
		"（系统通知：你之前登记的任务等待有结果了）",
		`- 等待 id：${w.id}（同一 id 可能因重试/重启补投重复送达，请以它为准去重，不要重复已完成的操作）`,
		`- 在等：${target}`,
		`- 状态：${reason}`,
		`- 结果：${o.detail ?? o.conclusion ?? "（无更多信息）"}`,
		...(o.url ? [`- 链接：${o.url}`] : []),
		`- 你当初登记的目的：${w.reason}`,
		w.target_kind === "subagent"
			? subagentEventGuidance(o.state === "completed" ? "done" : o.conclusion ?? "unknown")
			: "请根据上面的增量信息核验并推进原授权内的剩余工作，不要只汇报后等用户再催；不要重复已完成的操作，真正受阻才提出具体问题。信息不明确时先核实；需继续等外部结果时重新登记持久等待，不空转。用户停止/取消及预算/权限限制仍优先。",
	];
	return lines.join("\n");
}

// ---------------------------------------------------------------- 手动查询 / 刷新（用户问“现在怎么样了”）
/** 立即检查一次这个等待，并返回最新状态（用户查询要及时，不等下一个 tick）。 */
export async function refreshWait(id: string): Promise<{ wait: TaskWait; outcome: Outcome | null; fired: boolean }> {
	const w = getWait(id);
	if (!w) throw new Error("等待记录不存在");
	if (w.status !== "waiting") return { wait: w, outcome: w.outcome ? (JSON.parse(w.outcome) as Outcome) : null, fired: false };
	let outcome: Outcome | null = null;
	let error: string | null = null;
	try { outcome = await currentOutcome(w); } catch (e) { error = e instanceof Error ? e.message : String(e); }
	const t = now();
	if (outcome && outcome.state !== "pending") {
		const fired = fireWait(id, outcome.state === "completed" ? "已完成" : `已结束（${outcome.conclusion ?? outcome.state}）`, outcome);
		return { wait: getWait(id)!, outcome, fired };
	}
	markChecked(id, outcome ? outcome.state : error ? "error" : "pending", error, t + w.check_interval_ms, t);
	return { wait: getWait(id)!, outcome, fired: false };
}

// ---------------------------------------------------------------- 调度
/** 每个 tick 最多做多少次 provider 检查，避免外部接口被高频打（等待未变化时只是程序检查，不花模型 token）。 */
const MAX_PROVIDER_CHECKS_PER_TICK = 5;
let ticking = false;

export async function tickWaits(at = now()): Promise<string[]> {
	if (ticking) return [];
	ticking = true;
	const fired: string[] = [];
	try {
		// 0) 补投递：已 fired 但唤醒没送达的（waker 失败重试 / 进程崩溃后恢复），按退避时间重投
		const undelivered = db.prepare("SELECT id FROM task_waits WHERE status = 'fired' AND delivery_status = 'pending' AND (next_delivery_at IS NULL OR next_delivery_at <= ?)").all(at) as unknown as { id: string }[];
		for (const r of undelivered) void dispatchWake(r.id);
		const waiting = db.prepare("SELECT * FROM task_waits WHERE status = 'waiting' ORDER BY COALESCE(next_check_at, due_at, created_at)").all() as unknown as TaskWait[];
		let providerChecks = 0;
		for (const w of waiting) {
			// 1) 到截止时间：无论何种目标都唤醒（兜底，防止事件永久丢失）
			if (w.due_at !== null && w.due_at <= at) {
				let o: Outcome | null = null;
				try { o = await currentOutcome(w); } catch { o = null; }
				const reason = w.target_kind === "due" ? "到点了" : o && o.state === "completed" ? "已完成（已在截止时间前完成）" : o && o.state === "unknown" ? `已结束（${o.conclusion ?? "未知"}）` : "等待超时，需要你确认一下";
				const outcome: Outcome = w.target_kind === "due" ? { state: "completed", detail: "约定的时间到了", at } : o ?? { state: "unknown", detail: "等待超时，事件或检查都没拿到结果", at };
				if (fireWait(w.id, reason, outcome)) fired.push(w.id);
				continue;
			}
			const dueCheck = w.next_check_at === null || w.next_check_at <= at;
			if (!dueCheck) continue;
			// 2) 任务 / 子代理：事件丢了就在这里兜底重查
			if (w.target_kind === "subagent") {
				const o = subagentOutcome(w.target_ref!);
				if (o && o.state !== "pending") {
					const reason = o.state === "completed" ? "已完成" : `已结束（${o.conclusion ?? "未知"}）`;
					if (fireWait(w.id, reason, o)) fired.push(w.id);
				} else markChecked(w.id, o ? o.state : "pending", null, at + w.check_interval_ms, at);
				continue;
			}
			// 3) 外部 provider：按间隔检查，状态变化才唤醒
			if (w.target_kind === "github_run") {
				if (providerChecks >= MAX_PROVIDER_CHECKS_PER_TICK) continue;
				providerChecks++;
				try {
					const o = await currentOutcome(w);
					if (o && o.state === "completed") {
						if (fireWait(w.id, "已完成", o)) fired.push(w.id);
					} else if (o && o.state === "unknown") {
						if (fireWait(w.id, `无法确认状态（${o.detail ?? "未知"}）`, o)) fired.push(w.id);
					} else markChecked(w.id, "pending", null, at + w.check_interval_ms, at);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					markChecked(w.id, "error", msg, at + w.check_interval_ms, at);
				}
			}
		}
	} finally {
		ticking = false;
	}
	return fired;
}

// ---------------------------------------------------------------- 事件快速通道
bus.on((e) => {
	const ev = e as unknown as { type: string; subagent?: { id: string; status: string; kind?: string | null } };
	// 后台任务被用户停止：连带取消等它的等待，不再唤醒（和以前取消后台任务一样；其它终态才唤醒）
	if (ev.type === "subagent.updated" && ev.subagent?.kind === "task" && ev.subagent.status === "stopped") {
		cancelWaitsForTask(ev.subagent.id, "任务已取消");
		return;
	}
	if (ev.type === "subagent.updated" && ev.subagent && SUBAGENT_TERMINAL.has(ev.subagent.status)) {
		for (const w of listWaits(undefined, { status: "waiting" })) {
			if (w.target_kind !== "subagent" || w.target_ref !== ev.subagent.id) continue;
			const o = subagentOutcome(ev.subagent.id);
			if (o) fireWait(w.id, o.state === "completed" ? "已完成" : `已结束（${o.conclusion ?? "未知"}）`, o);
		}
	}
});

// ---------------------------------------------------------------- 启动
let timer: NodeJS.Timeout | null = null;
/** 重启后：waiting 立刻重查一次；已 fired 但未送达的唤醒也立刻重试补投。 */
export function resumeWaits(): number {
	const t = now();
	const recheck = Number(db.prepare("UPDATE task_waits SET next_check_at = ? WHERE status = 'waiting' AND target_kind != 'due'").run(t).changes);
	const redeliver = Number(db.prepare("UPDATE task_waits SET next_delivery_at = ? WHERE status = 'fired' AND delivery_status = 'pending'").run(t).changes);
	return recheck + redeliver;
}
export function startWaitScheduler() {
	if (timer) return;
	// 重启恢复：status='waiting' 的记录都还在，先重置检查时间，第一次 tick 会把早已到点 / 早已结束的等待唤醒
	resumeWaits();
	void tickWaits().catch(console.error);
	timer = setInterval(() => void tickWaits().catch((e) => console.warn("[task-waits]", e)), 20_000);
	timer.unref();
}
export function stopWaitScheduler() {
	if (timer) clearInterval(timer);
	timer = null;
}

// 便于上层工具做参数解析
export const parseDue = (s: string, from = now()) => parseWhen(s, from);
