/** 子代理终态通知的持久单 owner 仲裁。 */
import { db, now, uid } from "./db.ts";

// 子代理终态唤醒的单 owner claim：notify 与 task_wait 两条路径共抢一个持久 owner，
// 抢到的人投递，另一条路径让位；投递失败释放，另一条路径补位。
db.exec(`CREATE TABLE IF NOT EXISTS subagent_wake_claims (
 wake_key TEXT PRIMARY KEY, subagent_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT,
 generation INTEGER NOT NULL, owner TEXT NOT NULL, owner_ref TEXT, status TEXT NOT NULL,
 instance TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subagent_wake_claims_sub ON subagent_wake_claims(subagent_id, agent_id, status);
`);

// ---------------------------------------------------------------- 终态唤醒单 owner claim
/**
 * subagent notify（`deliverSubagentEvents`）与 task_wait 终态唤醒是两条独立路径，过去各自只做一次
 * check-then-act：notify 判定「没有等待」后就异步投递，等待随后才登记/触发，于是同一次子代理终态会被
 * 唤醒两次（多花一次模型回合）。这里用一条**持久**的 claim 做单一 owner：
 *  - key 维度 = 子代理 + 助理 + 对话 + 终态代际（`subagents.finished_at`），跨对话 / 跨代际互不干扰；
 *  - 谁先原子抢到谁负责投递，另一条路径让位；
 *  - 投递成功记 `delivered`（这一代终态只唤醒一次）；投递失败 `release`，另一条路径补位（终态不丢）；
 *  - 进程重启后 instance 变化，旧 instance 的 claim 视为过期可接管；另有 TTL 兜底。
 * 不承诺崩溃窗口内的 exactly-once（崩溃前可能已经投递过一次），但正常并发下只唤醒一次模型。
 */
export const WAKE_CLAIM_TTL_MS = 30 * 60_000;
const INSTANCE = uid("inst");
export type WakeOwner = "notify" | "wait";
export type WakeClaimResult = "won" | "owned" | "delivered" | "yield";
interface WakeClaimRow { wake_key: string; owner: string; owner_ref: string | null; status: string; instance: string; updated_at: number }

export const wakeClaimKey = (subagentId: string, agentId: string, conversationId: string | null, generation: number) => `${subagentId}|${agentId}|${conversationId ?? ""}|${generation}`;
/** 从 claim key 取回代际（id 里不含 `|`）；用于补投时沿用登记当时的代际，不因后来续聊而错位。 */
export const generationFromWakeKey = (key: string): number => {
	const i = key.lastIndexOf("|");
	return i < 0 ? 0 : Number(key.slice(i + 1)) || 0;
};
const getWakeClaim = (key: string) => db.prepare("SELECT * FROM subagent_wake_claims WHERE wake_key = ?").get(key) as WakeClaimRow | undefined;

/** 当前子代理的终态代际：每次结束（含续聊后再次结束）都是新的一代；未结束为 0。 */
export function subagentWakeGeneration(subagentId: string): number {
	const r = db.prepare("SELECT finished_at FROM subagents WHERE id = ?").get(subagentId) as { finished_at: number | null } | undefined;
	return r?.finished_at ?? 0;
}

/**
 * 原子抢 / 续 claim。`won` / `owned` = 由你投递；`delivered` = 已由（任一机制）投递过，别重复唤醒；
 * `yield` = 另一机制持有，先让位（它失败会 release，下一 tick 再抢）。
 */
export function claimSubagentWake(subagentId: string, agentId: string, conversationId: string | null, generation: number, owner: WakeOwner, ownerRef: string, t = now()): WakeClaimResult {
	const key = wakeClaimKey(subagentId, agentId, conversationId, generation);
	const inserted = db.prepare("INSERT OR IGNORE INTO subagent_wake_claims(wake_key, subagent_id, agent_id, conversation_id, generation, owner, owner_ref, status, instance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,'claimed',?,?,?)").run(key, subagentId, agentId, conversationId, generation, owner, ownerRef, INSTANCE, t, t).changes;
	const row = getWakeClaim(key);
	if (!row) return "yield";
	if (row.status === "delivered") return "delivered";
	if (inserted) return "won";
	if (row.owner === owner) {
		db.prepare("UPDATE subagent_wake_claims SET owner_ref = ?, instance = ?, updated_at = ? WHERE wake_key = ?").run(ownerRef, INSTANCE, t, key);
		return "owned";
	}
	// 别的 owner：跨 instance（崩溃重启）或超时未落地 → 接管；同 instance 的并发 → 让位
	if (row.instance !== INSTANCE || t - row.updated_at > WAKE_CLAIM_TTL_MS) {
		const n = db.prepare("UPDATE subagent_wake_claims SET owner = ?, owner_ref = ?, status = 'claimed', instance = ?, updated_at = ? WHERE wake_key = ? AND status = 'claimed' AND instance = ? AND updated_at = ?").run(owner, ownerRef, INSTANCE, t, key, row.instance, row.updated_at).changes;
		if (n) return "won";
		const again = getWakeClaim(key);
		if (again?.status === "delivered") return "delivered";
		if (again?.owner === owner) return "owned";
	}
	return "yield";
}
export function markSubagentWakeDelivered(key: string, owner: WakeOwner, t = now()) {
	db.prepare("UPDATE subagent_wake_claims SET status = 'delivered', updated_at = ? WHERE wake_key = ? AND owner = ?").run(t, key, owner);
}
export function releaseSubagentWake(key: string, owner: WakeOwner) {
	db.prepare("DELETE FROM subagent_wake_claims WHERE wake_key = ? AND owner = ? AND status = 'claimed'").run(key, owner);
}

/** 登记一次等待（同一个会话对同一个目标只留一条 waiting，避免重复等待重复唤醒）。 */
