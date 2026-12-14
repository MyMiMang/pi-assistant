/**
 * 消息引用的 UI 组件：可见「复制」「引用」按钮、右键 / 长按辅助入口、引用条、已发送引用块、跳转高亮。
 *
 * 交互约束（见 docs/design/message-replies-ui.md）：
 * - 可见按钮是主入口（桌面 + 手机），右键 / 长按只是辅助；命中链接 / 图片 / 输入框不拦截原生菜单。
 * - 长按移动（滚动 / 选择）自动取消，不阻正常文字选择与复制粘贴。
 * - 引用条 Esc 只取消引用（由调用方在 textarea 处理），不清空已输入文字。
 */
import { Check, Copy, GitBranch, Quote, RotateCcw, Undo2, X } from "lucide-react";
import { canRecall } from "../recall-api";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { copyText, selectionBeforeRightClick } from "../clipboard";
import { fmtClock, fmtFullTime } from "../clock";
import { attachmentLabel, copyTextOf, isQuotable, type QuotedBlock, type ReplyRef } from "../replies";
import type { LocateResult } from "../replies-api";
import type { Message } from "../types";
import { ContextMenu, copyItem, type MenuItem } from "./ContextMenu";
import { cx } from "./ui";

/** 右键命中这些元素时不接管，保留浏览器原生菜单（链接、图片下载 / 复制不受影响）。 */
export function shouldUseNativeContextMenu(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (!el || typeof el.closest !== "function") return true;
	return !!el.closest("a, img, input, textarea, select, video, audio, [contenteditable='true']");
}

/** 复制按钮（整条消息 / 单个代码块共用）；点完短暂显示「已复制」/「复制失败」。 */
export function CopyButton({ text, title = "复制这条消息", testId = "copy-btn", className }: { text: string; title?: string; testId?: string; className?: string }) {
	const [done, setDone] = useState<null | boolean>(null);
	useEffect(() => {
		if (done === null) return;
		const t = window.setTimeout(() => setDone(null), 1500);
		return () => clearTimeout(t);
	}, [done]);
	return (
		<button type="button" className={cx("pa-quote-btn", className)} onClick={() => void copyText(text).then(setDone)} title={title} aria-label={title} data-testid={testId}>
			{done ? <Check className="pa-ic" /> : <Copy className="pa-ic" />}
			<span className="pa-quote-btn-txt">{done === null ? "复制" : done ? "已复制" : "复制失败"}</span>
		</button>
	);
}

/** 每条消息底部的一行：发送时间（每条都有）+「复制」「引用」文字常显（不只 hover）；「另开新对话」只出现在用户消息上。 */
export function MessageActions({ m, onQuote, onFork, side = "left", copyText }: { m: Message; onQuote?: (m: Message) => void; onFork?: (m: Message) => void; side?: "left" | "right"; copyText?: string }) {
	const quoteOk = !!onQuote && isQuotable(m);
	const forkOk = !!onFork && m.role === "user" && !m.meta?.optimistic;
	const text = isQuotable(m) ? (copyText ?? copyTextOf(m)) : "";
	if (!quoteOk && !forkOk && !text && !m.created_at) return null;
	return (
		<div className={cx("pa-msg-actions", side)} data-testid="msg-actions">
			{Number.isFinite(m.created_at) && m.created_at > 0 && <time className="pa-msg-time" title={fmtFullTime(m.created_at)} data-testid="msg-time">{fmtClock(m.created_at)}</time>}
			{m.meta?.optimistic && <span className="text-mut2" role="status">发送中</span>}
			{text && <CopyButton text={text} />}
			{quoteOk && (
				<button type="button" className="pa-quote-btn" onClick={() => onQuote!(m)} title="引用这条消息" aria-label="引用这条消息" data-testid="quote-btn">
					<Quote className="pa-ic" />
					<span className="pa-quote-btn-txt">引用</span>
				</button>
			)}
			{forkOk && (
				<button type="button" className="pa-quote-btn" onClick={() => onFork!(m)} title="从这条消息另开新对话（原文放回输入框，不会自动发送）" aria-label="从这条消息另开新对话" data-testid="fork-btn">
					<GitBranch className="pa-ic" />
					<span className="pa-quote-btn-txt">另开新对话</span>
				</button>
			)}
		</div>
	);
}

/** 输入框上方的引用条：作者 / 目标 + 1–2 行摘录 + 附件名 + 取消。 */
export function ReplyBar({ reply, quoteLabel, mentionLabel, unavailable, onCancel, onJump, jump }: { reply: ReplyRef; quoteLabel: string | null; mentionLabel: string | null; unavailable?: boolean; onCancel: () => void; onJump: (messageId: string) => void; jump?: { s: "loading" | "notfound" | "error"; retry: () => void } | null }) {
	return (
		<div className="pa-quote-bar" data-testid="quote-bar">
			<Quote className="pa-ic pa-quote-bar-ic" />
			<div className="pa-quote-main">
				<div className="pa-quote-head">
					<b>{quoteLabel ?? "引用"}</b>
					{mentionLabel && <span className="pa-quote-mention">{mentionLabel}</span>}
				</div>
				{reply.hasText && (
					<button type="button" className="pa-quote-excerpt" onClick={() => onJump(reply.messageId)} title="跳到原消息" data-testid="quote-jump">
						{reply.excerpt}
					</button>
				)}
				{reply.attachments.length > 0 && (
					<button type="button" className="pa-quote-file" onClick={() => onJump(reply.messageId)} title="跳到原消息" data-testid="quote-file">
						{reply.attachments.map(attachmentLabel).join("、")}
					</button>
				)}
				{unavailable && (
					<div className="pa-quote-warn" data-testid="quote-unavailable">
						该助理已不在群里，请用 @ 指定回复对象
					</div>
				)}
				{jump && (
					<div className="pa-quote-jump" data-testid="quote-jump-state" data-state={jump.s}>
						{jump.s === "loading" ? "正在定位原消息…" : jump.s === "notfound" ? "原消息不在当前会话或已删除" : "定位失败"}
						{jump.s !== "loading" && (
							<button type="button" className="pa-quote-retry" onClick={jump.retry} data-testid="quote-jump-retry">
								<RotateCcw className="pa-ic" /> 重试
							</button>
						)}
					</div>
				)}
			</div>
			<button type="button" className="pa-icon-btn ghost shrink-0" aria-label="取消引用" title="取消引用" onClick={onCancel} data-testid="quote-cancel">
				<X className="pa-ic" />
			</button>
		</div>
	);
}

/** 已发送消息里展示的引用块（点它跳回原消息）。 */
export function QuotedMessage({ block, onJump, mine }: { block: QuotedBlock; onJump: (messageId: string) => void; mine?: boolean }) {
	return (
		<button type="button" className={cx("pa-quoted", mine && "mine")} onClick={() => block.messageId && onJump(block.messageId)} data-testid="quoted-block">
			<span className="pa-quoted-author">
				{block.authorName}
				{block.edited && <span className="pa-quoted-tag">已编辑</span>}
			</span>
			{block.unavailable ? <span className="pa-quoted-excerpt">原消息已删除</span> : block.excerpt && <span className="pa-quoted-excerpt">{block.excerpt}{block.truncated ? "…" : ""}</span>}
			{block.attachments.map((a) => (
				<span key={a.name} className="pa-quoted-file">
					{attachmentLabel(a)}
				</span>
			))}
		</button>
	);
}

/** 跳转提示：从已发送引用块跳转、没有 draft 引用条时单独显示 loading / 失败 + 重试。 */
export function JumpHint({ s, onRetry }: { s: "loading" | "notfound" | "error"; onRetry: () => void }) {
	return (
		<div className="pa-jump-hint" role="status" data-testid="quote-jump-state" data-state={s}>
			{s === "loading" ? "正在定位原消息…" : s === "notfound" ? "原消息不在当前会话或已删除" : "定位失败"}
			{s !== "loading" && (
				<button type="button" className="pa-quote-retry" onClick={onRetry} data-testid="quote-jump-retry">
					<RotateCcw className="pa-ic" /> 重试
				</button>
			)}
		</div>
	);
}

/** 历史窗口（hasNewer）中发消息成功后的就地反馈状态管理（单聊 / 群聊共用）。 */
export function useHistorySendFeedback(inHistoryWindow: boolean, scopeKey: string, returnLatest: () => Promise<boolean>) {
	const [state, setState] = useState<null | "sent" | "loading" | "error">(null);
	const scopeRef = useRef(scopeKey);
	scopeRef.current = scopeKey;
	useEffect(() => {
		setState(null);
	}, [scopeKey]);
	useEffect(() => {
		if (!inHistoryWindow) setState(null);
	}, [inHistoryWindow]);
	const viewLatest = useCallback(async () => {
		const startedScope = scopeRef.current;
		setState("loading");
		const ok = await returnLatest();
		if (scopeRef.current !== startedScope) return;
		if (ok) setState(null);
		else setState("error");
	}, [returnLatest]);
	return {
		state: inHistoryWindow ? state : null,
		markSent: useCallback(() => setState("sent"), []),
		dismiss: useCallback(() => setState(null), []),
		viewLatest,
	};
}

/** 历史窗口（hasNewer）中发消息成功后的就地反馈：不跨 gap 拼接、不抢走当前阅读位置，提供一键查看最新与失败重试。 */
export function HistorySendNotice({ state, onViewLatest, onDismiss }: { state: "sent" | "loading" | "error"; onViewLatest: () => void; onDismiss: () => void }) {
	return (
		<div className={cx("mb-2 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs", state === "error" ? "border-red-500/35 bg-red-500/10 text-red-600 dark:text-red-400" : "border-line bg-hover text-mut")} role={state === "error" ? "alert" : "status"} data-testid="history-send-notice" data-state={state}>
			<span className="min-w-0 flex-1">{state === "error" ? "加载最新消息失败，原历史记录已保留，可重试。" : state === "loading" ? "正在回到最新消息…" : "已发送到最新对话（当前仍在查看历史记录）"}</span>
			<button type="button" className="shrink-0 font-medium text-accent hover:underline disabled:opacity-50" disabled={state === "loading"} onClick={onViewLatest} data-testid="history-send-view-latest">
				{state === "error" ? "重试查看最新" : "查看最新"}
			</button>
			<button type="button" className="shrink-0 text-mut2 hover:text-fg" aria-label="关闭提示" onClick={onDismiss}>×</button>
		</div>
	);
}

/**
 * 手机长按辅助入口：阈值触发；移动 > 10px（滚动 / 选择）、多指、长按瞬间已有非折叠选区都不触发。
 * 不调用 preventDefault，所以不打断正常文字选择 / 复制粘贴。
 */
export function useLongPress(onLongPress: () => void, opts?: { delay?: number; move?: number }) {
	const timer = useRef<number | undefined>(undefined);
	const start = useRef<{ x: number; y: number } | null>(null);
	const cancel = () => {
		if (timer.current !== undefined) (clearTimeout(timer.current), (timer.current = undefined));
		start.current = null;
	};
	useEffect(() => () => cancel(), []);
	const props = {
		onPointerDown: (e: React.PointerEvent) => {
			if (e.pointerType === "mouse" || e.button !== 0) return;
			if (shouldUseNativeContextMenu(e.target)) return;
			start.current = { x: e.clientX, y: e.clientY };
			timer.current = window.setTimeout(() => {
				timer.current = undefined;
				if (!start.current) return;
				const sel = window.getSelection();
				if (sel && !sel.isCollapsed) return; // 正在选字：让位给系统选择
				onLongPress();
			}, opts?.delay ?? 500);
		},
		onPointerMove: (e: React.PointerEvent) => {
			if (!start.current) return;
			if (Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > (opts?.move ?? 10)) cancel();
		},
		onPointerUp: cancel,
		onPointerCancel: cancel,
		onPointerLeave: cancel,
	};
	return props;
}

/** 找当前滚动区里某个 mid 的锚点。 */
function findMid(root: HTMLElement | null, mid: string): HTMLElement | null {
	if (!root) return null;
	return Array.from(root.querySelectorAll<HTMLElement>("[data-mid]")).find((el) => el.dataset.mid === mid) ?? null;
}

function flash(root: HTMLElement | null, mid: string) {
	const el = findMid(root, mid);
	if (!el) return false;
	el.scrollIntoView({ block: "center", behavior: "smooth" });
	el.classList.remove("pa-msg-flash");
	void el.offsetWidth; // 重启动画
	el.classList.add("pa-msg-flash");
	window.setTimeout(() => el.classList.remove("pa-msg-flash"), 2400);
	return true;
}

export interface JumpState {
	mid: string;
	s: "loading" | "notfound" | "error";
}

/**
 * 跳回原消息：已加载直接滚 + 高亮；未加载先向后端确认目标存在 / 同容器，
 * 再用服务端返回的**有界上下文窗口**替换当前列表（onWindow），然后定位。
 *
 * 不再插入一个和当前列表之间还留着空洞的孤立窗口，也不为跳一条而把沿途上千条加载进 DOM：
 * 上下文窗口本身连续无洞，窗口外可前后按需分页（UI 提供「加载较新消息 / 回到最新」）。
 */
export type JumpOutcome = "ok" | "notfound" | "error" | "cancelled";

export function useMessageJump(
	scroller: RefObject<HTMLElement | null>,
	locate: (mid: string) => Promise<LocateResult>,
	onWindow: (r: LocateResult) => void,
	scope: string,
	stick: RefObject<boolean>,
	ensureVisible?: (mid: string, located?: Message) => boolean | void,
) {
	const [jumpState, setJumpState] = useState<JumpState | null>(null);
	const generation = useRef(0);
	const readingHistory = useRef(false);
	const handlers = useRef({ locate, onWindow, ensureVisible });
	handlers.current = { locate, onWindow, ensureVisible };
	useLayoutEffect(() => {
		readingHistory.current = false;
		setJumpState(null);
		return () => { generation.current++; };
	}, [scope]);
	const nextFrames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
	const run = useCallback(async (mid: string, search = false): Promise<JumpOutcome> => {
		const gen = ++generation.current;
		setJumpState(null);
		if (handlers.current.ensureVisible?.(mid)) {
			await nextFrames();
			if (gen !== generation.current) return "cancelled";
		}
		if (!search && flash(scroller.current, mid)) return "ok";
		if (!search) setJumpState({ mid, s: "loading" });
		const r = await handlers.current.locate(mid);
		if (gen !== generation.current) return "cancelled";
		if (!r.message) {
			const s = r.retryable ? "error" : "notfound";
			if (!search) setJumpState({ mid, s });
			return s;
		}
		if (search) readingHistory.current = true;
		stick.current = false;
		const unfiltered = !!handlers.current.ensureVisible?.(mid, r.message);
		if (unfiltered) {
			await nextFrames();
			if (gen !== generation.current) return "cancelled";
		}
		if (!findMid(scroller.current, mid)) handlers.current.onWindow(r);
		await nextFrames();
		if (gen !== generation.current) return "cancelled";
		const ok = flash(scroller.current, mid);
		if (!search) setJumpState(ok ? null : { mid, s: "notfound" });
		return ok ? "ok" : "notfound";
	}, [scroller, stick]);
	const jump = useCallback((mid: string) => void run(mid), [run]);
	const retry = useCallback(() => jumpState && void run(jumpState.mid), [jumpState, run]);
	const clear = useCallback(() => { generation.current++; setJumpState(null); }, []);
	const latest = useCallback(() => { clear(); readingHistory.current = false; stick.current = true; }, [clear, stick]);
	const searchJump = useCallback((mid: string) => run(mid, true), [run]);
	return { jump, retry, jumpState, clear, latest, readingHistory, searchJump };
}

export const CHAT_STICK_THRESHOLD = 120;

/**
 * 聊天滚动区贴底守恒与主动上滚即释放：
 * - 输入栏已回归正常 flex 文档流，不再写 paddingBottom；当输入区增高或流式正文变长导致 .pa-scroll 尺寸变化时，
 *   仅在用户原本贴底（stick）时补偿滚到底保持最后一条消息可见，阅读历史（!stick）保持原阅读锚点不跳底。
 * - 保留 120px 自动贴底阈值；用户主动向上滚轮（deltaY < 0）或触屏向下拖动时立刻释放 stick，防止流式输出吸回底部。
 */
export function useChatScrollStick(
	scroller: RefObject<HTMLElement | null>,
	stick: RefObject<boolean>,
	readingHistory?: RefObject<boolean>,
	attachKey?: string,
) {
	const upGuard = useRef(false);
	const lastTop = useRef(0);
	const touchY = useRef<number | null>(null);

	const handleScroll = useCallback((el: HTMLElement) => {
		// 被全屏工作区 / 设置页 / 抽屉遮罩设为 inert 时忽略后台合成 scroll，避免误改 stick 状态
		if (el.closest("[inert]")) return;
		const top = el.scrollTop;
		const dist = el.scrollHeight - top - el.clientHeight;
		const movedUp = top < lastTop.current - 1;
		lastTop.current = top;
		if (readingHistory?.current) {
			stick.current = false;
			return;
		}
		if (movedUp || upGuard.current) {
			if (dist <= 4) {
				upGuard.current = false;
				stick.current = true;
			} else {
				stick.current = false;
			}
			return;
		}
		stick.current = dist < CHAT_STICK_THRESHOLD;
	}, [stick, readingHistory]);

	const pinToBottom = useCallback(() => {
		const s = scroller.current;
		if (!s || !stick.current) return;
		s.scrollTop = s.scrollHeight;
		lastTop.current = s.scrollTop;
		upGuard.current = false;
	}, [scroller, stick]);

	useLayoutEffect(() => {
		upGuard.current = false;
		touchY.current = null;
		const s = scroller.current;
		if (!s) return;
		lastTop.current = s.scrollTop;
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0) { upGuard.current = true; stick.current = false; }
			else if (e.deltaY > 0) upGuard.current = false;
		};
		const onTouchStart = (e: TouchEvent) => { touchY.current = e.touches[0]?.clientY ?? null; };
		const onTouchMove = (e: TouchEvent) => {
			const y = e.touches[0]?.clientY;
			if (y == null || touchY.current == null) return;
			if (y - touchY.current > 4) { upGuard.current = true; stick.current = false; touchY.current = y; }
			else if (y - touchY.current < -4) { upGuard.current = false; touchY.current = y; }
		};
		const onTouchEnd = () => { touchY.current = null; };
		const ro = new ResizeObserver(() => {
			if (stick.current) {
				s.scrollTop = s.scrollHeight;
				lastTop.current = s.scrollTop;
			}
		});
		ro.observe(s);
		const body = s.firstElementChild;
		if (body) ro.observe(body);
		s.addEventListener("wheel", onWheel, { passive: true });
		s.addEventListener("touchstart", onTouchStart, { passive: true });
		s.addEventListener("touchmove", onTouchMove, { passive: true });
		s.addEventListener("touchend", onTouchEnd, { passive: true });
		return () => {
			ro.disconnect();
			s.removeEventListener("wheel", onWheel);
			s.removeEventListener("touchstart", onTouchStart);
			s.removeEventListener("touchmove", onTouchMove);
			s.removeEventListener("touchend", onTouchEnd);
		};
	}, [scroller, stick, attachKey]);

	return { handleScroll, pinToBottom };
}

/** 兼容旧调用签名（输入栏已回归正常流，不再覆写 paddingBottom，仅保留贴底补偿）。 */
export function useComposerInset(
	scroller: React.RefObject<HTMLDivElement | null>,
	_wrap: React.RefObject<HTMLDivElement | null>,
	stick: React.RefObject<boolean>,
	readingHistory?: React.RefObject<boolean>,
	attachKey?: string,
) {
	return useChatScrollStick(scroller, stick, readingHistory, attachKey);
}

export interface MessageInteraction {
	onContextMenu: (e: React.MouseEvent) => void;
	onPointerDown: (e: React.PointerEvent) => void;
	onPointerMove: (e: React.PointerEvent) => void;
	onPointerUp: () => void;
	onPointerCancel: () => void;
	onPointerLeave: () => void;
}

/**
 * 一个聊天区共用一个右键菜单 + 长按控制器（避免每条消息一个 hook）。
 * 返回：interactionOf(m) 给消息元素展开；menuEl 挂到聊天区里。
 */
export function useReplyContext(onQuote: (m: Message) => void, onFork?: (m: Message) => void, canFork?: (m: Message) => boolean, onRecall?: (m: Message) => void, scopeKey?: string) {
	const [menu, setMenu] = useState<{ m: Message; x: number; y: number; sel: string } | null>(null);
	const lp = useRef<{ timer?: number; start?: { x: number; y: number } }>({});
	const cancel = () => {
		if (lp.current.timer !== undefined) (clearTimeout(lp.current.timer), (lp.current.timer = undefined));
		lp.current.start = undefined;
	};
	useEffect(() => () => cancel(), []);
	useEffect(() => {
		cancel();
		setMenu(null);
	}, [scopeKey]);
	const close = useCallback(() => setMenu(null), []);
	const interactionCache = useRef(new WeakMap<Message, MessageInteraction>());
	const interactionOf = useCallback((m: Message): MessageInteraction => {
		const cached = interactionCache.current.get(m);
		if (cached) return cached;
		const next: MessageInteraction = {
			onContextMenu: (e) => {
				if (shouldUseNativeContextMenu(e.target)) return; // 链接 / 图片 / 输入框走原生菜单
				e.preventDefault();
				setMenu({ m, x: e.clientX, y: e.clientY, sel: selectionBeforeRightClick(e.currentTarget as Element) });
			},
			onPointerDown: (e) => {
				if (e.pointerType === "mouse" || e.button !== 0) return;
				if (shouldUseNativeContextMenu(e.target)) return;
				lp.current.start = { x: e.clientX, y: e.clientY };
				lp.current.timer = window.setTimeout(() => {
					lp.current.timer = undefined;
					if (!lp.current.start) return;
					const sel = window.getSelection();
					if (sel && !sel.isCollapsed) return; // 正在选字：让位给系统选择
					setMenu({ m, x: e.clientX, y: e.clientY, sel: "" });
				}, 500);
			},
			onPointerMove: (e) => {
				const s = lp.current.start;
				if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) cancel(); // 滚动 / 滑动选择
			},
			onPointerUp: cancel,
			onPointerCancel: cancel,
			onPointerLeave: cancel,
		};
		interactionCache.current.set(m, next);
		return next;
	}, []);
	const items: (MenuItem | null)[] = !menu
		? []
		: [
				copyItem(menu.sel, isQuotable(menu.m) ? copyTextOf(menu.m) : ""),
				isQuotable(menu.m) ? { key: "quote", label: "引用", icon: <Quote className="pa-ic" />, run: () => onQuote(menu.m) } : null,
				onRecall && canRecall(menu.m) ? { key: "recall", label: "撤回", icon: <Undo2 className="pa-ic" />, run: () => onRecall(menu.m) } : null,
				onFork && canFork?.(menu.m) ? { key: "fork", label: "另开新对话", icon: <GitBranch className="pa-ic" />, run: () => onFork(menu.m) } : null,
			];
	const menuEl = <ContextMenu at={menu} items={items.filter((x): x is MenuItem => !!x)} onClose={close} testId="reply-menu" />;
	return { interactionOf, menuEl };
}

