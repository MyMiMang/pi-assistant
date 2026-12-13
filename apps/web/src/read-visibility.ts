import { api, getTargetEpoch } from "./api";

export interface ReadVisibilityState {
	visibilityState: DocumentVisibilityState | string;
	settings: string | null;
	subagent: string | null;
	workspaceCoversChat: boolean;
	current: string | null;
	room: string | null;
	hasNewer: boolean;
}

export interface ReadStoreSnapshot {
	settings: string | null;
	subagent: string | null;
	current: string | null;
	room: string | null;
	roomWindow: Record<string, { hasNewer: boolean } | null>;
	msgState: Record<string, { window: { hasNewer: boolean } | null } | undefined>;
}

export type ReadTarget = { kind: "agent"; id: string } | { kind: "room"; id: string };

/**
 * 拆分「当前选中对象」与「实际可阅读会话」：
 * 仅当标签页可见、未打开全屏设置、无帮手详情遮挡、右侧工作区未全屏覆盖主聊天、
 * 且当前目标不处于历史窗口（hasNewer）时，才认为用户实际正在阅读该单聊或群聊。
 */
export function isConversationReadable(target: ReadTarget, s: ReadVisibilityState): boolean {
	if (s.visibilityState !== "visible") return false;
	if (s.settings || s.subagent || s.workspaceCoversChat || s.hasNewer) return false;
	return target.kind === "room" ? s.room === target.id : !s.room && s.current === target.id;
}

let workspaceCoverCheck: () => boolean = () => false;

/** 由 workspace.ts 注册：避免 store.ts 反向 import workspace.ts 形成循环依赖。 */
export function registerWorkspaceCoverCheck(fn: () => boolean): void {
	workspaceCoverCheck = fn;
}

export function isWorkspaceCoveringChat(): boolean {
	return workspaceCoverCheck();
}

export function isTargetReadableInStore(s: ReadStoreSnapshot, target: ReadTarget, hasNewerOverride?: boolean): boolean {
	return isConversationReadable(target, {
		visibilityState: typeof document !== "undefined" ? document.visibilityState : "visible",
		settings: s.settings,
		subagent: s.subagent,
		workspaceCoversChat: isWorkspaceCoveringChat(),
		current: s.current,
		room: s.room,
		hasNewer: hasNewerOverride ?? (target.kind === "room" ? !!s.roomWindow[target.id]?.hasNewer : !!s.msgState[target.id]?.window?.hasNewer),
	});
}

let readTimer: number | undefined;

export function cancelScheduledRead(): void {
	clearTimeout(readTimer);
}

export function scheduleTargetRead(target: ReadTarget, getSnapshot: () => ReadStoreSnapshot): void {
	const epoch = getTargetEpoch();
	clearTimeout(readTimer);
	readTimer = window.setTimeout(() => {
		if (epoch !== getTargetEpoch() || !isTargetReadableInStore(getSnapshot(), target)) return;
		void api(target.kind === "room" ? `/api/rooms/${target.id}/read` : `/api/agents/${target.id}/read`, { method: "POST" }).catch(() => {});
	}, 400);
}
