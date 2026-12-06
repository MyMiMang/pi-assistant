/**
 * 聊天外链默认内置打开偏好与浏览器网址规范化 / 点击分流纯逻辑：
 * - 偏好键 `pia.openLinksInBuiltInBrowser` 保存在当前设备 localStorage，默认开启（true）；
 * - 域名自动补全 `https://`，严禁 `javascript:` / `file:` / `data:` / 含账号密码 URL；
 * - 所有判定函数为纯函数，便于单测验证。
 */
import { useSyncExternalStore } from "react";
import type { PreferenceStorage } from "./composer";

export const OPEN_LINKS_IN_BUILTIN_KEY = "pia.openLinksInBuiltInBrowser";
export const DEFAULT_OPEN_LINKS_IN_BUILTIN = true;
export type LinkOpenMode = "builtin" | "system";

export const LINK_OPEN_MODE_OPTIONS: readonly { value: LinkOpenMode; label: string }[] = [
	{ value: "builtin", label: "优先在右侧内置浏览器打开" },
	{ value: "system", label: "始终在系统默认浏览器打开" },
];

export const BUILTIN_LINK_MIN_WIDTH = 900;

export function normalizeOpenLinksInBuiltIn(raw: string | null | undefined): boolean {
	if (raw === "false" || raw === "0") return false;
	return DEFAULT_OPEN_LINKS_IN_BUILTIN;
}

function browserStorage(): PreferenceStorage | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}

export function loadOpenLinksInBuiltIn(store: PreferenceStorage | null = browserStorage()): boolean {
	try {
		return normalizeOpenLinksInBuiltIn(store?.getItem(OPEN_LINKS_IN_BUILTIN_KEY));
	} catch {
		return DEFAULT_OPEN_LINKS_IN_BUILTIN;
	}
}

export function saveOpenLinksInBuiltIn(next: boolean, store: PreferenceStorage | null = browserStorage()): void {
	try {
		store?.setItem(OPEN_LINKS_IN_BUILTIN_KEY, next ? "true" : "false");
	} catch {
		/* 隐私模式或受限沙箱写失败时保持本次内存状态 */
	}
}

let currentOpenInBuiltIn = loadOpenLinksInBuiltIn();
const linkPrefListeners = new Set<() => void>();
let watchingLinkStorage = false;

export const getOpenLinksInBuiltIn = (): boolean => currentOpenInBuiltIn;

export function setOpenLinksInBuiltIn(next: boolean): void {
	if (next === currentOpenInBuiltIn) return;
	currentOpenInBuiltIn = next;
	saveOpenLinksInBuiltIn(next);
	linkPrefListeners.forEach((fn) => fn());
}

export function subscribeOpenLinksInBuiltIn(listener: () => void): () => void {
	linkPrefListeners.add(listener);
	if (!watchingLinkStorage && typeof addEventListener === "function") {
		watchingLinkStorage = true;
		addEventListener("storage", (event) => {
			if ((event as StorageEvent).key !== OPEN_LINKS_IN_BUILTIN_KEY) return;
			const next = normalizeOpenLinksInBuiltIn((event as StorageEvent).newValue);
			if (next === currentOpenInBuiltIn) return;
			currentOpenInBuiltIn = next;
			linkPrefListeners.forEach((fn) => fn());
		});
	}
	return () => void linkPrefListeners.delete(listener);
}

export function useOpenLinksInBuiltIn(): boolean {
	return useSyncExternalStore(
		subscribeOpenLinksInBuiltIn,
		getOpenLinksInBuiltIn,
		() => DEFAULT_OPEN_LINKS_IN_BUILTIN,
	);
}

/**
 * 规范化用户输入的网址（供右侧「网页」空白状态直接打开）：
 * - 空输入、空白/控制字符、非法协议（javascript:/file:/data: 等）、含内嵌账号密码均返回中文错误；
 * - 未写协议的域名（如 `example.com` / `docs.anthropic.com` / `localhost:3000`）自动补全 `https://`；
 * - `http://` / `https://` 原样保留并校验。
 */
export function normalizeOpenBrowserUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: "请输入要打开的网页地址" };
	if (trimmed.length > 2048) return { ok: false, error: "网页地址过长，请精简后再试" };
	if (/[\s\u0000-\u001f\u007f]/u.test(trimmed)) return { ok: false, error: "网址中不能包含空格或换行" };

	const isHostPort = !/:\/\//.test(trimmed) && /^(?:\[[0-9a-fA-F:]+\]|localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d+(?:[/?#]|$)/.test(trimmed);
	const hasScheme = !isHostPort && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
	if (hasScheme && !/^https?:\/\//i.test(trimmed)) {
		return { ok: false, error: "仅支持 http:// 或 https:// 协议的网页地址" };
	}
	if (!hasScheme && trimmed.startsWith("//")) {
		return { ok: false, error: "请输入完整的 http:// 或 https:// 网址，或直接输入域名" };
	}

	const candidate = hasScheme ? trimmed : `https://${trimmed}`;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		return { ok: false, error: "请输入有效的 HTTP 或 HTTPS 网页地址" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "仅支持 http:// 或 https:// 协议的网页地址" };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "网页地址中不能包含用户名或密码" };
	}
	if (!parsed.hostname || parsed.hostname.startsWith(".") || /^\.+$/.test(parsed.hostname)) {
		return { ok: false, error: "请输入有效的域名或网页地址" };
	}
	if (!hasScheme && !parsed.hostname.includes(".") && parsed.hostname !== "localhost" && !parsed.hostname.startsWith("[")) {
		return { ok: false, error: "请输入完整域名（例如 example.com）或完整 http/https 网址" };
	}
	return { ok: true, url: parsed.href };
}

/** 校验用于系统浏览器直开的 HTTP/HTTPS 地址（排除 about:blank、非法协议及内嵌凭据）。 */
export function validHttpExternalUrl(raw: string | null | undefined, pageOrigin?: string): string | null {
	const trimmed = (raw ?? "").trim();
	if (!trimmed || trimmed.length > 2048 || !/^https?:\/\//i.test(trimmed)) return null;
	if (/[\s\u0000-\u001f\u007f]/u.test(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") return null;
		if (url.username || url.password) return null;
		if (pageOrigin && url.origin === pageOrigin) return null;
		return url.href;
	} catch {
		return null;
	}
}

export interface AnchorLike {
	closest?: (selector: string) => Element | null;
	hasAttribute?: (name: string) => boolean;
}

/** 判断链接是否位于聊天消息正文区内（排除右侧工作区预览与全屏设置页）。 */
export function isChatContentAnchor(anchor: AnchorLike | null | undefined): boolean {
	if (!anchor || typeof anchor.closest !== "function") return false;
	if (anchor.closest('.pa-workspace, [data-testid="settings-dialog"], .pa-settings-page')) return false;
	return Boolean(anchor.closest(".pa-md, .pa-thread-body"));
}

export interface BuiltInLinkDecisionInput {
	href: string | null | undefined;
	pageOrigin: string;
	button?: number;
	detail?: number;
	defaultPrevented?: boolean;
	metaKey?: boolean;
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	selectionInLink?: boolean;
	hasDownloadAttr?: boolean;
	openLinksInBuiltIn: boolean;
	innerWidth: number;
	settingsOpen: boolean;
	activeAgentId: string | null;
	inChatContent: boolean;
}

export type BuiltInLinkDecision =
	| { route: "builtin"; url: string; agentId: string }
	| { route: "system_or_native" };

/** 判断一次外链点击是否满足「默认在右侧内置浏览器打开」的全部严格条件。 */
export function decideChatLinkRouting(input: BuiltInLinkDecisionInput): BuiltInLinkDecision {
	if (input.defaultPrevented) return { route: "system_or_native" };
	if (input.button !== undefined && input.button !== 0) return { route: "system_or_native" };
	if ((input.detail ?? 1) > 1) return { route: "system_or_native" };
	if (input.metaKey || input.ctrlKey || input.shiftKey || input.altKey) return { route: "system_or_native" };
	if (input.selectionInLink || input.hasDownloadAttr) return { route: "system_or_native" };
	if (!input.openLinksInBuiltIn || input.innerWidth < BUILTIN_LINK_MIN_WIDTH || input.settingsOpen) {
		return { route: "system_or_native" };
	}
	if (!input.activeAgentId || !input.inChatContent) return { route: "system_or_native" };
	const url = validHttpExternalUrl(input.href, input.pageOrigin);
	if (!url) return { route: "system_or_native" };
	return { route: "builtin", url, agentId: input.activeAgentId };
}
