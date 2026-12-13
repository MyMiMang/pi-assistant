import { useEffect, useMemo, useRef, useSyncExternalStore, type CompositionEvent as ReactCompositionEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { getTargetEpoch } from "./api";
import { getComposerDraft, setComposerDraft } from "./composerDrafts";
import { draftSignature, newClientId, type ReplyRef } from "./replies";
import { clearReplyDraft, getReplyDraft, setReplyDraft } from "./replyDrafts";
import type { Attachment } from "./types";

/**
 * 输入栏按钮里的文字标签：聊天区窄时只留图标，文字信息改由按钮的 title / aria-label 提供。
 * 判断依据是**容器宽度**而不是视口宽度 —— 三个输入栏的 .pa-composer 上都加了 @container，
 * 所以大屏被左右两栏挤压时同样会 compact；max-sm 只在没有容器祖先时兜底。
 */
export const COMPOSER_LABEL = "max-sm:hidden @max-[660px]:hidden";

// ------------------------------------------------------------------ 发送快捷键偏好
/**
 * 发送快捷键：两种，按**设备**保存在 localStorage（和主题 / 语言一样，不进服务端），
 * 单聊 / 群聊 / 子代理共用同一份偏好，刷新后保持。见 docs/design/chat-send-shortcut.md。
 */
export type SendShortcut = "enter" | "shift-enter";
export const SEND_SHORTCUT_KEY = "pia.chat.sendShortcut";
/**
 * 默认 Enter 发送、Shift+Enter 换行。
 * 历史：beta.19 起为了绕开中文输入法回车确认误发送，改成了 Shift+Enter 发送；用户 2026-10-16
 * 明确要求「能修的话改回 Enter 发送」——误发由 IME guard 兜住，不再改快捷键默认值。
 * 用户显式选过 Shift+Enter 时一律保留（读到的值优先，缺省才用默认）。
 */
export const DEFAULT_SEND_SHORTCUT: SendShortcut = "enter";
/** 发送按钮 title / 输入栏提示 / 设置页选项共用的文案（一处定义，三处显示）。 */
const SEND_HINT_ENTER = "Enter 发送，Shift+Enter 换行";
const SEND_HINT_SHIFT_ENTER = "Shift+Enter 发送，Enter 换行";
export const SEND_SHORTCUT_OPTIONS: readonly { value: SendShortcut; label: string }[] = [
	{ value: "enter", label: SEND_HINT_ENTER },
	{ value: "shift-enter", label: SEND_HINT_SHIFT_ENTER },
];
/** 设置页 key：导航 data-tab / 深链 `?settings=chat` / 组件接入用（主整合 owner 在 Settings.tsx 接入）。 */
export const CHAT_SETTINGS_KEY = "chat";

/** 当前偏好对应的提示文案。 */
export function sendHint(shortcut: SendShortcut): string {
	return shortcut === "enter" ? SEND_HINT_ENTER : SEND_HINT_SHIFT_ENTER;
}
/** aria-keyshortcuts 用的按键名（只写真正会发送的那个组合）。 */
export function sendKeyshortcuts(shortcut: SendShortcut): string {
	return shortcut === "enter" ? "Enter" : "Shift+Enter";
}

const isShortcut = (v: unknown): v is SendShortcut => v === "enter" || v === "shift-enter";
/** 未知 / 缺省（含旧版本没有这个设置）→ 默认 Enter 发送；显式的 shift-enter 原样保留。 */
export function normalizeSendShortcut(v: string | null | undefined): SendShortcut {
	return isShortcut(v) ? v : DEFAULT_SEND_SHORTCUT;
}

/** localStorage 子集（可注入假实现，方便单测）。 */
export interface PreferenceStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}
function storage(): PreferenceStorage | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null; // 隐私模式 / 沙箱里读 localStorage 会抛
	}
}
export function loadSendShortcut(store: PreferenceStorage | null = storage()): SendShortcut {
	try {
		return normalizeSendShortcut(store?.getItem(SEND_SHORTCUT_KEY));
	} catch {
		return DEFAULT_SEND_SHORTCUT;
	}
}
/** 写偏好（store 可注入；写失败不抛，隐私模式等场景不影响本次会话） */
export function saveSendShortcut(next: SendShortcut, store: PreferenceStorage | null = storage()): void {
	try {
		store?.setItem(SEND_SHORTCUT_KEY, next);
	} catch {
		/* 存不下也不影响本次会话 */
	}
}

// 进程内单点状态：三个输入栏订阅同一份值，改一次全部同步；另开标签页通过 storage 事件同步。
let current: SendShortcut = loadSendShortcut();
const listeners = new Set<() => void>();
let watchingStorage = false;
export function getSendShortcut(): SendShortcut {
	return current;
}
export function setSendShortcut(next: SendShortcut) {
	if (next === current) return;
	current = next;
	saveSendShortcut(next);
	listeners.forEach((l) => l());
}
export function subscribeSendShortcut(listener: () => void): () => void {
	listeners.add(listener);
	if (!watchingStorage && typeof addEventListener === "function") {
		watchingStorage = true;
		addEventListener("storage", (e) => {
			// 另一个标签页 / 窗口改了同一个偏好：只同步值，不回写（避免抖动）
			if ((e as StorageEvent).key !== SEND_SHORTCUT_KEY) return;
			const next = normalizeSendShortcut((e as StorageEvent).newValue);
			if (next === current) return;
			current = next;
			listeners.forEach((l) => l());
		});
	}
	return () => void listeners.delete(listener);
}
/** 当前设备的发送快捷键（响应式：设置页改完，三个输入栏的提示 / 行为立刻跟着变）。 */
export function useSendShortcut(): SendShortcut {
	return useSyncExternalStore(subscribeSendShortcut, getSendShortcut, () => DEFAULT_SEND_SHORTCUT);
}

// ------------------------------------------------------------------ 输入法（IME）防误发
/**
 * WebKit（Safari / WKWebView）在回车确认候选时**先**触发 compositionend，**再**派发那次回车的
 * keydown —— keydown 时 isComposing 已经是 false，光看布尔量会误发。这个窗口只做兜底：
 * 组合结束到确认回车本来就在同一个事件循环里（亚毫秒级），所以窗开得小，且最多只吞一次回车，
 * 不用长 timeout 让之后所有回车都失效。时间比较只用同一个时钟的 event.timeStamp，不跨 clock。
 */
export const IME_CONFIRM_WINDOW_MS = 120;

export interface CompositionGuard {
	/** compositionstart */
	compositionStart(): void;
	/** compositionend（传事件 timeStamp，缺省用本地时钟） */
	compositionEnd(timeStamp?: number): void;
	/**
	 * keydown 判定命中「正在组合」且按的就是**回车**时调用：这次回车由浏览器自己确认，
	 * 后面跟的 compositionend 不再粘它。方向键 / 退格这类组合中的按键不能 ack：
	 * 它们不结束组合，若也 ack 了，WebKit 上“鼠标/回车确认”的兼容路径就失效了。
	 */
	noteConfirmKey(): void;
	/** 这次 Enter keydown 是不是「输入法确认选字」（true = 不要发送，交给浏览器处理） */
	isConfirmEnter(timeStamp?: number): boolean;
	composing(): boolean;
	/** 切会话 / 卸载：清干净，避免把上一次组合的状态带到下一次 */
	reset(): void;
}
const validTs = (v: number | undefined): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

export function createCompositionGuard(now: () => number = () => performance.now()): CompositionGuard {
	let composing = false;
	// 组合期间是否已经见过 keydown（Chrome / Firefox：keydown 在 compositionend 之前，会带回车确认）
	let ackedByKeyDown = false;
	// 最近一次 compositionend。两个时钟各记一份，比较时只用同源的那一对
	let endEventTs: number | null = null;
	let endLocalTs: number | null = null;
	const clear = () => {
		endEventTs = null;
		endLocalTs = null;
	};
	return {
		compositionStart() {
			composing = true;
			ackedByKeyDown = false;
			clear();
		},
		compositionEnd(timeStamp) {
			composing = false;
			if (ackedByKeyDown) {
				// 确认回车已经在组合中见过：这次 compositionend 不粘任何后续回车
				ackedByKeyDown = false;
				clear();
				return;
			}
			endEventTs = validTs(timeStamp);
			endLocalTs = now();
		},
		noteConfirmKey() {
			if (composing) ackedByKeyDown = true;
		},
		isConfirmEnter(timeStamp) {
			if (endEventTs === null && endLocalTs === null) return false;
			const evTs = validTs(timeStamp);
			// 只用同一个时钟：两个事件都有 timeStamp 就用事件钟，否则两个都用本地钟
			const delta = evTs !== null && endEventTs !== null ? evTs - endEventTs : now() - (endLocalTs ?? now());
			clear();
			// 确认回车紧跟在 compositionend 之后（同刻也算），只吞这一次
			return Math.abs(delta) <= IME_CONFIRM_WINDOW_MS;
		},
		composing: () => composing,
		reset() {
			composing = false;
			ackedByKeyDown = false;
			clear();
		},
	};
}

export type ComposerKeyAction = "send" | "block" | "native";
/** 判定只需要这些字段（纯数据，方便单测；由 toComposerKeyEvent 从 React 事件里取）。 */
export interface ComposerKeyEvent {
	key: string;
	shiftKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	metaKey: boolean;
	repeat: boolean;
	isComposing: boolean;
	keyCode: number;
	defaultPrevented: boolean;
	timeStamp: number;
}
export function toComposerKeyEvent(e: ReactKeyboardEvent<HTMLTextAreaElement>): ComposerKeyEvent {
	const n = e.nativeEvent;
	return {
		key: e.key,
		shiftKey: e.shiftKey,
		ctrlKey: e.ctrlKey,
		altKey: e.altKey,
		metaKey: e.metaKey,
		repeat: e.repeat,
		isComposing: !!n.isComposing,
		keyCode: n.keyCode,
		defaultPrevented: e.defaultPrevented,
		timeStamp: n.timeStamp,
	};
}

export interface ImeKeyLike {
	key?: string;
	shiftKey?: boolean;
	ctrlKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
	repeat?: boolean;
	defaultPrevented?: boolean;
	isComposing?: boolean;
	keyCode?: number;
	timeStamp?: number;
	nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/** 统一判定输入法组合态（兼容 Chromium isComposing 与 Safari/WKWebView keyCode === 229）。 */
export function isImeComposing(e: ImeKeyLike, guard?: CompositionGuard): boolean {
	return !!guard?.composing() || !!e.nativeEvent?.isComposing || !!e.isComposing || e.nativeEvent?.keyCode === 229 || e.keyCode === 229;
}

/** 单行输入框回车提交判定：组合态（含 WebKit compositionend 后紧随的确认回车）绝不误提交。 */
export function shouldSubmitImeEnter(e: ImeKeyLike, guard: CompositionGuard): boolean {
	if (isImeComposing(e, guard)) {
		if (e.key === "Enter") guard.noteConfirmKey();
		return false;
	}
	if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented || e.repeat) return false;
	if (e.key !== "Enter") return false;
	if (guard.isConfirmEnter(e.timeStamp)) return false;
	return true;
}

export interface ImeEnterHandlers<T extends HTMLElement = HTMLInputElement> {
	onKeyDown: (e: ReactKeyboardEvent<T>) => void;
	onCompositionStart: () => void;
	onCompositionEnd: (e: ReactCompositionEvent<T>) => void;
}

/** 单行输入框回车提交共用 Hook：与主聊天输入框共享同一套 CompositionGuard 边界逻辑。 */
export function useImeEnter<T extends HTMLElement = HTMLInputElement>(
	onEnter: () => void,
	opts?: { preventDefault?: boolean; resetKey?: string | number | boolean | null },
): ImeEnterHandlers<T> {
	const guardRef = useRef<CompositionGuard | null>(null);
	if (!guardRef.current) guardRef.current = createCompositionGuard();
	const enterRef = useRef(onEnter);
	enterRef.current = onEnter;
	const preventDefault = opts?.preventDefault !== false;
	useEffect(() => {
		guardRef.current?.reset();
	}, [opts?.resetKey]);
	return useMemo<ImeEnterHandlers<T>>(
		() => ({
			onKeyDown: (e) => {
				const guard = guardRef.current;
				if (!guard) return;
				const ev: ImeKeyLike = {
					key: e.key,
					shiftKey: e.shiftKey,
					ctrlKey: e.ctrlKey,
					altKey: e.altKey,
					metaKey: e.metaKey,
					repeat: e.repeat,
					defaultPrevented: e.defaultPrevented,
					isComposing: !!e.nativeEvent?.isComposing,
					keyCode: e.nativeEvent?.keyCode,
					timeStamp: e.timeStamp,
				};
				if (!shouldSubmitImeEnter(ev, guard)) return;
				if (preventDefault) e.preventDefault();
				enterRef.current();
			},
			onCompositionStart: () => guardRef.current?.compositionStart(),
			onCompositionEnd: (e) => guardRef.current?.compositionEnd(e.timeStamp),
		}),
		[preventDefault],
	);
}

/**
 * 输入栏按键的统一判定（单聊 / 群聊 / 子代理共用一处，避免三个页面各写一套条件）：
 *   - "send"   ：按偏好确实要发送 → 调用方 preventDefault 后发送
 *   - "block"  ：按住不放的自动重复 → 只 preventDefault，不连发
 *   - "native" ：交给浏览器原生处理（组合中 / 功能键组合 / 已被别人处理 / 非发送组合）
 *
 * 页面自己的按键处理（Esc 取消引用、@ 候选上下键、技能菜单等）必须排在调用它之前。
 */
export function decideComposerKey(e: ComposerKeyEvent, shortcut: SendShortcut, guard: CompositionGuard): ComposerKeyAction {
	// 1) 选字中：交给浏览器原生处理，绝不 preventDefault（否则会打断候选 / 丢掉这次选字）
	if (isImeComposing(e, guard)) {
		if (e.key === "Enter") guard.noteConfirmKey();
		return "native";
	}
	// 2) 功能键组合不抢（Ctrl / Alt / Meta；Mac 上 Cmd+… 保持原生）
	if (e.ctrlKey || e.altKey || e.metaKey) return "native";
	// 3) 已经被别人处理（弹窗 / 菜单 / @ 候选）就别插手
	if (e.defaultPrevented) return "native";
	if (e.key !== "Enter") return "native";
	// 4) WebKit：compositionend 刚结束 → 这次回车是确认选字，不是发送（只吞一次）
	if (guard.isConfirmEnter(e.timeStamp)) return "native";
	// 5) 偏好：Enter 发送，或 Shift+Enter 发送（另一个组合留给浏览器换行）
	if (shortcut === "enter" ? e.shiftKey : !e.shiftKey) return "native";
	// 6) 按住不放：只发一次（否则自动重复会连发，或把空草稿刷成换行）
	if (e.repeat) return "block";
	return "send";
}

export interface ComposerKeyHandlers {
	onKeyDown: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
	onCompositionStart: () => void;
	onCompositionEnd: (e: ReactCompositionEvent<HTMLTextAreaElement>) => void;
}
export interface ComposerKeys {
	shortcut: SendShortcut;
	/** 发送按钮 title / 输入栏提示文案 */
	hint: string;
	/** aria-keyshortcuts */
	keyshortcuts: string;
	handlers: ComposerKeyHandlers;
}
/**
 * 三个输入栏的统一按键入口：
 *   const keys = useComposerKeys(send, ownKeyDown, resetKey);
 *   <textarea {...keys.handlers} title={keys.hint} aria-keyshortcuts={keys.keyshortcuts} />
 * ownKeyDown 是页面自己的判断（Esc / @ 候选…），返回 true 表示已处理；
 * resetKey 变化（切会话 / 切助理）时清掉组合状态，不把上一次的输入法状态带过来。
 */
export function useComposerKeys(onSend: () => void, ownKeyDown?: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean, resetKey?: string | null): ComposerKeys {
	const shortcut = useSendShortcut();
	const guardRef = useRef<CompositionGuard | null>(null);
	if (!guardRef.current) guardRef.current = createCompositionGuard();
	const sendRef = useRef(onSend);
	sendRef.current = onSend;
	const ownRef = useRef(ownKeyDown);
	ownRef.current = ownKeyDown;
	useEffect(() => {
		guardRef.current?.reset();
	}, [resetKey]);
	const handlers = useMemo<ComposerKeyHandlers>(
		() => ({
			onKeyDown: (e) => {
				const guard = guardRef.current;
				if (!guard) return;
				const ev = toComposerKeyEvent(e);
				// 输入法优先于页面快捷键（包括 @ 选人），不阻止浏览器原生选词。
				if (isImeComposing(ev, guard)) {
					if (ev.key === "Enter") guard.noteConfirmKey();
					return;
				}
				if (ev.key === "Enter" && guard.isConfirmEnter(ev.timeStamp)) return;
				if (ownRef.current?.(e)) return;
				const action = decideComposerKey(toComposerKeyEvent(e), shortcut, guard);
				if (action === "block") e.preventDefault();
				else if (action === "send") {
					e.preventDefault();
					sendRef.current();
				}
			},
			onCompositionStart: () => guardRef.current?.compositionStart(),
			onCompositionEnd: (e) => guardRef.current?.compositionEnd(e.timeStamp),
		}),
		[shortcut],
	);
	return { shortcut, hint: sendHint(shortcut), keyshortcuts: sendKeyshortcuts(shortcut), handlers };
}

export interface SerialSendQueue {
	enqueue(run: () => Promise<void>): Promise<void>;
}

/** 严格 FIFO 串行请求链：空闲时同步启动首条，在途期间排队等待前一条落定后再启动下一条。 */
export function createSerialSendQueue(): SerialSendQueue {
	let tail: Promise<void> | null = null;
	return {
		enqueue(run) {
			const exec = () => {
				try { return Promise.resolve(run()); }
				catch (e) { return Promise.reject(e); }
			};
			const p = tail ? tail.then(exec, exec) : exec();
			const settled = p.then(
				() => { if (tail === settled) tail = null; },
				() => { if (tail === settled) tail = null; },
			);
			tail = settled;
			return p;
		},
	};
}

export interface QueuedSendDraft<Extra = undefined> {
	text: string;
	files: Attachment[];
	quote: ReplyRef | null;
	extra: Extra;
	clientId: string;
	sig: string;
}

/** 单聊 / 群聊输入栏共用的非阻塞 FIFO 发送编排：同步清空草稿与引用、同 tick 防重发、失败仅在当前草稿为空时安全回滚。 */
export function useQueuedComposerSend<Extra = undefined>({
	draftKey, replyKey, files, uploading, setFiles, clearFiles, extra, onRestoreExtra, onClearExtra, onSubmit, onError,
}: {
	draftKey: string;
	replyKey: string;
	files: Attachment[];
	uploading: number;
	setFiles: (files: Attachment[]) => void;
	clearFiles: () => void;
	extra?: Extra;
	onRestoreExtra?: (extra: Extra) => void;
	onClearExtra?: () => void;
	onSubmit: (draft: QueuedSendDraft<Extra>) => { post: () => Promise<void>; rollbackOptimistic: () => void };
	onError: (msg: string) => void;
}) {
	const clientRef = useRef<{ sig: string; id: string } | null>(null);
	const queueRef = useRef<SerialSendQueue | null>(null);
	if (!queueRef.current) queueRef.current = createSerialSendQueue();
	const scopeRef = useRef(0);
	const propFiles = useRef(files);
	const liveFiles = useRef(files);
	if (propFiles.current !== files) { propFiles.current = files; liveFiles.current = files; }
	const propExtra = useRef(extra as Extra);
	const liveExtra = useRef(extra as Extra);
	if (propExtra.current !== extra) { propExtra.current = extra as Extra; liveExtra.current = extra as Extra; }
	const uploadingRef = useRef(uploading);
	uploadingRef.current = uploading;

	useEffect(() => {
		scopeRef.current++;
		clientRef.current = null;
		// 附件草稿已按 draftKey 分桶持久化（attachmentDrafts.ts）：切换对话只取消在途上传，不再清空已完成附件。
		liveFiles.current = propFiles.current;
		return () => { scopeRef.current++; };
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draftKey, replyKey]);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const onReset = () => { scopeRef.current++; clientRef.current = null; };
		window.addEventListener("pia-target-reset", onReset);
		return () => window.removeEventListener("pia-target-reset", onReset);
	}, []);

	return () => {
		const latestText = getComposerDraft(draftKey);
		const latestFiles = liveFiles.current;
		const latestQuote = getReplyDraft(replyKey);
		const latestExtra = liveExtra.current;
		if (uploadingRef.current > 0 || (!latestText.trim() && !latestFiles.length)) return;
		const sig = draftSignature({ text: latestText, attachmentIds: latestFiles.map((f) => f.fileId), replyToId: latestQuote?.messageId });
		if (!clientRef.current || clientRef.current.sig !== sig) clientRef.current = { sig, id: newClientId() };
		const clientId = clientRef.current.id;
		const sendScope = scopeRef.current;
		const sendEpoch = getTargetEpoch();
		clientRef.current = null;
		const { post, rollbackOptimistic } = onSubmit({ text: latestText, files: latestFiles, quote: latestQuote, extra: latestExtra, clientId, sig });
		setComposerDraft(draftKey, "");
		liveFiles.current = [];
		clearFiles();
		if (latestQuote) clearReplyDraft(replyKey);
		liveExtra.current = (Array.isArray(latestExtra) ? [] : undefined) as Extra;
		onClearExtra?.();
		onError("");
		void queueRef.current!.enqueue(async () => {
			if (scopeRef.current !== sendScope || getTargetEpoch() !== sendEpoch) {
				rollbackOptimistic();
				return;
			}
			try {
				await post();
			} catch (e) {
				rollbackOptimistic();
				if (scopeRef.current !== sendScope || getTargetEpoch() !== sendEpoch) return;
				onError((e as Error).message);
				if (!getComposerDraft(draftKey) && !liveFiles.current.length) {
					setComposerDraft(draftKey, latestText);
					if (latestFiles.length) { liveFiles.current = latestFiles; setFiles(latestFiles); }
					if (onRestoreExtra) { liveExtra.current = latestExtra; onRestoreExtra(latestExtra); }
					clientRef.current = { sig, id: clientId };
				}
				if (latestQuote && !getReplyDraft(replyKey)) setReplyDraft(replyKey, latestQuote);
			}
		});
	};
}
