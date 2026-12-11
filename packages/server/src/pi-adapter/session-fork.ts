/** 会话分支、历史投影与消息正文读取。 */
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";

/** Follow retained archives only when the requested entry is absent. */
function archiveContaining(file: string, id: string, opts?: { cwd: string; sessionDir: string }): { file: string; sm: SessionManager } | null {
 const seen = new Set<string>();
 for (let hop = 0; hop <= 16 && !seen.has(file) && existsSync(file); hop++) {
  seen.add(file);
  try {
   const sm = opts ? SessionManager.open(file, opts.sessionDir, opts.cwd) : SessionManager.open(file);
   if (sm.getEntry(id)) return { file, sm };
   const parent = sm.getHeader()?.parentSession;
   if (!parent) return null;
   file = parent;
  } catch { return null; }
 }
 return null;
}
// ---------------------------------------------------------------- 会话分支（fork）

/** 一个可分支的锚点：app 消息对应的 Pi entry 及其分支点（该 entry 的父 entry）。 */
export interface ForkPoint {
	entryId: string;
	/** 分支点：新会话覆盖到这条 entry 为止（不包含锚点消息本身） */
	parentId: string | null;
	role: string;
	/** 锚点 user 消息的正文（官方 `fork(entryId)` 的 `selectedText`，放回新对话输入框，不自动发送） */
	text: string;
}

/**
 * 只读源会话文件，把某个 entry id 解析成分支锚点；文件/entry 不存在返回 null（调用方 fail-closed）。
 * 语义与官方 `getUserMessagesForForking()` + `fork(entryId)` 对齐：锚点是 user 消息，分支点是它的 parentId。
 */
export function resolveForkPoint(sessionFile: string, entryId: string): ForkPoint | null {
	const archive = archiveContaining(sessionFile, entryId);
	if (!archive) return null;
	const { sm } = archive;
	const entry = sm.getEntry(entryId) as { type?: string; id?: string; parentId?: string | null; message?: unknown } | undefined;
	if (!entry || entry.type !== "message" || !entry.message) return null;
	const role = String((entry.message as { role?: string }).role ?? "");
	return { entryId, parentId: entry.parentId ?? null, role, text: role === "user" ? messageText(entry.message) : "" };
}

export interface ForkBranch {
	/** 新会话文件；null = 分支点在首条消息之前：按官方语义只记父关系，首条消息落盘时才写文件 */
	sessionFile: string | null;
	/** 分支路径上 message entry 的 id，用于把新会话前缀投影成 app 消息行 */
	entryIds: string[];
	/** 新会话的父会话文件（Pi 会话头 parentSession） */
	parentSession: string;
}

/**
 * 用 Pi 公开 API 从源会话另开一条分支：`SessionManager.createBranchedSession(leafId)` 只读源文件、
 * 另写一个新会话文件（头带 `parentSession`），内容是根到 `parentLeafId` 这一条路径。
 * 不碰 AgentSession、不调用模型、不重放工具。
 */
export function forkSessionAt(sourceFile: string, parentLeafId: string | null, opts: { cwd: string; sessionDir: string }): ForkBranch {
	if (!existsSync(sourceFile)) throw new Error("源会话文件不存在");
	if (!parentLeafId) return { sessionFile: null, entryIds: [], parentSession: sourceFile };
	const archive = archiveContaining(sourceFile, parentLeafId, opts);
	if (!archive) throw new Error("分支点不在源会话里");
	const { sm } = archive;
	if (!sm.getEntry(parentLeafId)) throw new Error("分支点不在源会话里");
	const entryIds = sm.getBranch(parentLeafId).flatMap((e) => (e.type === "message" ? [e.id] : []));
	const file = sm.createBranchedSession(parentLeafId);
	if (!file) throw new Error("无法创建分支会话");
	return { sessionFile: file, entryIds, parentSession: archive.file };
}

/**
 * 只读一个落库会话文件的原始消息（含被 context_edit 略去、但仍在原始历史里的失败轮次）。
 * 用于自动续跑前的副作用核验：不建会话、不碰模型 / 凭据，读不到返回 null。
 * 消息形状即公开的 Pi `AgentMessage`（message-types.md）。
 */
export function readSessionFileMessages(file: string): unknown[] | null {
	try {
		// 文件不在（被清理 / 路径失效）时 SessionManager.open 会给出空分支，不能据此当作「没有未配平的调用」：
		// 核验的前提是读得到真实历史，读不到一律返回 null，由调用方按不安全处理。
		if (!existsSync(file)) return null;
		const sm = SessionManager.open(file);
		return sm.getBranch().flatMap((e) => (e.type === "message" ? [e.message] : []));
	} catch {
		return null;
	}
}

/** 当前会话（含原始历史）的消息，供续跑前核验副作用。 */
export function branchMessagesOf(session: AgentSession): unknown[] {
	return session.sessionManager.getBranch().flatMap((e) => (e.type === "message" ? [e.message] : []));
}

export function lastAssistantText(session: AgentSession): string {
	return session.getLastAssistantText() ?? "";
}

/** 从 Pi 的 AgentMessage 中取纯文本。 */
export function messageText(message: unknown): string {
	const m = message as { content?: unknown };
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) return m.content.map((b: { type: string; text?: string }) => (b.type === "text" ? (b.text ?? "") : "")).join("");
	return "";
}
