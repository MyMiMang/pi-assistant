/**
 * 右侧「网页」工作区编排与协调模块：
 * - 统一 key 生成规则 `browser:${room ? `room:${room.id}` : current ?? "none"}`；
 * - 对接 POST /api/agents/:id/browser/open；
 * - 响应 WS `browser.opened` 自动弹出/聚焦右侧「网页」标签（尊重手动收起与 <768 窄屏）；
 * - 承接聊天链接点击的内置浏览器打开、加载态提示与失败改用系统浏览器兜底。
 */
import type { BrowserState } from "@pi-assistant/shared";
import { create } from "zustand";
import { ApiError, api, getTargetEpoch } from "./api";
import { decideChatLinkRouting, isChatContentAnchor, validHttpExternalUrl } from "./browser-links";
import { openUrlInSystemBrowser } from "./externalLinks";
import type { Room } from "./types";
import { workspaceScope } from "./workspace-state";

export const AGENT_AUTO_OPEN_MIN_WIDTH = 768;

export interface BrowserOpenedEvent {
	type: "browser.opened";
	agentId: string;
	pageId: string;
	url: string;
	source: "user" | "agent";
}

export interface BrowserOpenResponse extends BrowserState {
	ok: true;
	pageId: string;
}

export interface BrowserLaunchTarget {
	seq: number;
	agentId?: string;
	pageId?: string | null;
	snapshot?: BrowserState | null;
	openingUrl?: string | null;
	openError?: { url: string; message: string } | null;
}

export const browserWorkspaceKey = (sel: { room: string | null; current: string | null }): string =>
	`browser:${sel.room ? `room:${sel.room}` : sel.current ?? "none"}`;

export function activeRoomMemberIds(room: Room | undefined): string[] {
	return room ? room.members.filter((m) => !m.left && !m.deleted).map((m) => m.agentId) : [];
}

export function resolveBrowserWorkspaceAgents(state: {
	room: string | null;
	rooms: Room[];
	current: string | null;
}): { key: string; agentIds: string[]; defaultAgentId: string | null } {
	const key = browserWorkspaceKey(state);
	if (state.room) {
		const room = state.rooms.find((r) => r.id === state.room);
		const agentIds = activeRoomMemberIds(room);
		const defaultAgentId = room?.managerId && agentIds.includes(room.managerId) ? room.managerId : (agentIds[0] ?? null);
		return { key, agentIds, defaultAgentId };
	}
	return { key, agentIds: state.current ? [state.current] : [], defaultAgentId: state.current ?? null };
}

export function friendlyBrowserOpenError(err: unknown): string {
	if (err instanceof ApiError && err.message) return err.message;
	const msg = err instanceof Error ? err.message : String(err ?? "");
	if (/abort/i.test(msg)) return "请求已取消";
	if (/network|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
		return "无法连接内置浏览器服务，请稍后重试或改用系统浏览器打开";
	}
	return msg && !msg.includes("\n") && msg.length <= 120 ? msg : "无法在内置浏览器中打开该网页，请稍后重试";
}

export async function openAgentBrowserUrl(
	agentId: string,
	url: string,
	newTab?: boolean,
): Promise<BrowserOpenResponse> {
	return api<BrowserOpenResponse>(`/api/agents/${agentId}/browser/open`, {
		method: "POST",
		json: newTab === undefined ? { url } : { url, newTab },
	});
}

let nextSeq = 0;
export const useBrowserLaunchStore = create<{ targets: Record<string, BrowserLaunchTarget> }>(() => ({
	targets: {},
}));

export function updateBrowserLaunchTarget(key: string, patch: Omit<BrowserLaunchTarget, "seq">): number {
	const seq = ++nextSeq;
	useBrowserLaunchStore.setState((s) => ({
		targets: {
			...s.targets,
			[key]: { ...s.targets[key], ...patch, seq },
		},
	}));
	return seq;
}

export function clearBrowserLaunchStatus(key: string): void {
	const existing = useBrowserLaunchStore.getState().targets[key];
	if (!existing || (!existing.openingUrl && !existing.openError)) return;
	useBrowserLaunchStore.setState((s) => ({
		targets: {
			...s.targets,
			[key]: { ...existing, openingUrl: null, openError: null, seq: ++nextSeq },
		},
	}));
}

export interface BrowserWorkspaceHost {
	getStoreState: () => {
		current: string | null;
		room: string | null;
		rooms: Room[];
		convs: Record<string, { current?: string | null }>;
		settings: string | null;
	};
	getCollapsed: () => boolean;
	openBrowserTab: (key: string, agentIds: string[]) => boolean;
	openUrl?: (agentId: string, url: string, newTab?: boolean) => Promise<BrowserOpenResponse>;
	getInnerWidth?: () => number;
	getTargetEpoch?: () => number;
}

let host: BrowserWorkspaceHost | null = null;
export function bindBrowserWorkspaceHost(next: BrowserWorkspaceHost | null): void {
	host = next;
}

export type BrowserOpenedDecision =
	| { shouldOpen: false }
	| { shouldOpen: true; key: string; agentIds: string[]; agentId: string; pageId: string };

/** 纯逻辑判断 `browser.opened` 是否应自动弹出右侧「网页」并聚焦目标页。 */
export function decideBrowserOpenedAction(input: {
	event: Partial<BrowserOpenedEvent> | null | undefined;
	current: string | null;
	room: Room | undefined;
	collapsed: boolean;
	innerWidth: number;
}): BrowserOpenedDecision {
	const ev = input.event;
	if (!ev || ev.source !== "agent" || !ev.agentId || !ev.pageId) return { shouldOpen: false };
	if (input.innerWidth < AGENT_AUTO_OPEN_MIN_WIDTH) return { shouldOpen: false };
	if (input.collapsed) return { shouldOpen: false };

	const key = browserWorkspaceKey({ room: input.room?.id ?? null, current: input.current });
	if (input.room) {
		const agentIds = activeRoomMemberIds(input.room);
		if (!agentIds.includes(ev.agentId)) return { shouldOpen: false };
		return { shouldOpen: true, key, agentIds, agentId: ev.agentId, pageId: ev.pageId };
	}
	if (!input.current || input.current !== ev.agentId) return { shouldOpen: false };
	return { shouldOpen: true, key, agentIds: [input.current], agentId: input.current, pageId: ev.pageId };
}

export function handleBrowserOpenedEvent(
	event: Partial<BrowserOpenedEvent> | null | undefined,
	overrideHost?: BrowserWorkspaceHost,
): boolean {
	const h = overrideHost ?? host;
	if (!h) return false;
	const s = h.getStoreState();
	const room = s.room ? s.rooms.find((r) => r.id === s.room) : undefined;
	const innerWidth = h.getInnerWidth ? h.getInnerWidth() : (typeof window !== "undefined" ? window.innerWidth : 1280);
	const decision = decideBrowserOpenedAction({
		event,
		current: s.current,
		room,
		collapsed: h.getCollapsed(),
		innerWidth,
	});
	if (!decision.shouldOpen) return false;
	const opened = h.openBrowserTab(decision.key, decision.agentIds);
	if (!opened) return false;
	updateBrowserLaunchTarget(decision.key, {
		agentId: decision.agentId,
		pageId: decision.pageId,
		openingUrl: null,
		openError: null,
	});
	return true;
}

export function shouldOpenChatLinkInBuiltIn(input: {
	anchor: Element;
	url: string;
	pageOrigin: string;
	openLinksInBuiltIn: boolean;
	overrideHost?: BrowserWorkspaceHost;
}): boolean {
	const h = input.overrideHost ?? host;
	if (!h) return false;
	const s = h.getStoreState();
	const { defaultAgentId } = resolveBrowserWorkspaceAgents(s);
	const innerWidth = h.getInnerWidth ? h.getInnerWidth() : (typeof window !== "undefined" ? window.innerWidth : 0);
	const decision = decideChatLinkRouting({
		href: input.url,
		pageOrigin: input.pageOrigin,
		openLinksInBuiltIn: input.openLinksInBuiltIn,
		innerWidth,
		settingsOpen: !!s.settings,
		activeAgentId: defaultAgentId,
		inChatContent: isChatContentAnchor(input.anchor),
	});
	return decision.route === "builtin";
}

export async function openUrlInBuiltInBrowser(
	rawUrl: string,
	overrideHost?: BrowserWorkspaceHost,
): Promise<boolean> {
	const h = overrideHost ?? host;
	const cleanUrl = validHttpExternalUrl(rawUrl);
	if (!h || !cleanUrl) return false;

	const s = h.getStoreState();
	const { key, agentIds, defaultAgentId } = resolveBrowserWorkspaceAgents(s);
	if (!defaultAgentId || !agentIds.length) return false;

	const scope = workspaceScope(s);
	const epoch = h.getTargetEpoch ? h.getTargetEpoch() : getTargetEpoch();
	const opened = h.openBrowserTab(key, agentIds);
	if (!opened) return false;

	const seq = updateBrowserLaunchTarget(key, {
		agentId: defaultAgentId,
		openingUrl: cleanUrl,
		openError: null,
	});
	const doOpen = h.openUrl ?? openAgentBrowserUrl;
	try {
		const res = await doOpen(defaultAgentId, cleanUrl, true);
		const curEpoch = h.getTargetEpoch ? h.getTargetEpoch() : getTargetEpoch();
		const curScope = workspaceScope(h.getStoreState());
		if (curEpoch !== epoch || curScope !== scope || useBrowserLaunchStore.getState().targets[key]?.seq !== seq) {
			return false;
		}
		updateBrowserLaunchTarget(key, {
			agentId: defaultAgentId,
			pageId: res.pageId,
			snapshot: { pages: res.pages, current: res.current, mode: res.mode, paused: res.paused },
			openingUrl: null,
			openError: null,
		});
		return true;
	} catch (err) {
		const curEpoch = h.getTargetEpoch ? h.getTargetEpoch() : getTargetEpoch();
		const curScope = workspaceScope(h.getStoreState());
		if (curEpoch !== epoch || curScope !== scope || useBrowserLaunchStore.getState().targets[key]?.seq !== seq) {
			return false;
		}
		updateBrowserLaunchTarget(key, {
			agentId: defaultAgentId,
			openingUrl: null,
			openError: { url: cleanUrl, message: friendlyBrowserOpenError(err) },
		});
		return false;
	}
}

export function openSystemBrowserFallback(url: string): void {
	void openUrlInSystemBrowser(url);
}
