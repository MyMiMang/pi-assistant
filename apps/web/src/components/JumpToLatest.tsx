import { ArrowDown } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";

export interface TailAnchor {
	id: string | null;
	clientId?: string | null;
	createdAt?: number;
	seq?: number | null;
}

export interface TailMessageLike {
	id: string;
	clientId?: string | null;
	created_at?: number;
	seq?: number | null;
}

export function captureTailAnchor(messages: readonly TailMessageLike[]): TailAnchor {
	const last = messages.length ? messages[messages.length - 1] : undefined;
	return last ? { id: last.id, clientId: last.clientId ?? null, createdAt: last.created_at, seq: last.seq ?? null } : { id: null };
}

/**
 * 按尾端最新消息 ID 统计离开底部后新到达的消息数：
 * 上翻加载更早历史消息只会向列表头部插入，尾端 ID 位置到末尾的距离为 0，绝不误增红点。
 */
export function countNewTailMessages(messages: readonly TailMessageLike[], anchor: TailAnchor): number {
	if (!messages.length) return 0;
	if (!anchor.id) return messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.id === anchor.id || (anchor.clientId && m.clientId === anchor.clientId)) {
			return messages.length - 1 - i;
		}
	}
	// 原锚点不在列表中（例如进入更早的历史窗口或原尾条被删除）：仅计入严格晚于原锚点的尾部新消息。
	let newer = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		const afterSeq = typeof anchor.seq === "number" && typeof m.seq === "number" ? m.seq > anchor.seq : null;
		const afterTime = typeof anchor.createdAt === "number" && typeof m.created_at === "number" ? m.created_at > anchor.createdAt : false;
		if (afterSeq === true || (afterSeq === null && afterTime)) newer++;
		else break;
	}
	return newer;
}

/**
 * 「回到最新」圆按钮：往上翻离底部超过约一屏时出现在消息区底部正中、输入框上方（不压输入框和它上面的运行状态条）。
 * 只读滚动位置、不改 stick 判断（stick 仍由聊天自己的 onScroll 维护）；点了平滑滚到底，在历史窗口里则走 onLatest（重新拉最新一页）。
 * 翻上去期间来了新消息，按钮上显示条数。单聊、群聊共用。
 */
export function JumpToLatest({
	scroller,
	wrap,
	count,
	messages,
	scopeKey,
	extraCount = 0,
	onLatest,
}: {
	scroller: RefObject<HTMLElement | null>;
	wrap: RefObject<HTMLElement | null>;
	count?: number;
	messages?: readonly TailMessageLike[];
	scopeKey?: string;
	extraCount?: number;
	onLatest?: () => void;
}) {
	const [away, setAway] = useState(false);
	const [bottom, setBottom] = useState(96);
	const baseCount = useRef(count ?? 0);
	const anchor = useRef<TailAnchor>(messages ? captureTailAnchor(messages) : { id: null });
	const prevScope = useRef(scopeKey);
	if (prevScope.current !== scopeKey) {
		prevScope.current = scopeKey;
		anchor.current = messages ? captureTailAnchor(messages) : { id: null };
		baseCount.current = count ?? 0;
	}
	useEffect(() => {
		setAway(false);
	}, [scopeKey]);
	useEffect(() => {
		const s = scroller.current;
		if (!s) return;
		// 位置：贴着 .pa-scroll 下沿往上 12px（正常流下自然位于输入框、分支提示条与群状态条之上）。
		const place = () => {
			const host = s.parentElement;
			if (!host) return;
			const w = wrap.current;
			const bottomEdge = Math.min(s.getBoundingClientRect().bottom, w ? w.getBoundingClientRect().top : Infinity);
			setBottom(Math.max(12, Math.round(host.getBoundingClientRect().bottom - bottomEdge + 12)));
		};
		const check = () => {
			const nextAway = s.scrollHeight - s.scrollTop - s.clientHeight > s.clientHeight;
			setAway(nextAway);
			if (nextAway) place();
		};
		check();
		s.addEventListener("scroll", check, { passive: true });
		const ro = new ResizeObserver(check);
		ro.observe(s);
		if (wrap.current) ro.observe(wrap.current);
		return () => { s.removeEventListener("scroll", check); ro.disconnect(); };
	}, [scroller, wrap, scopeKey]);
	useEffect(() => {
		if (away) return;
		if (messages) anchor.current = captureTailAnchor(messages);
		else baseCount.current = count ?? 0;
	}, [away, count, messages]);
	const chaseRef = useRef<(() => void) | null>(null);
	useEffect(() => () => { chaseRef.current?.(); }, [scopeKey]);
	if (!away) return null;
	const fresh = (messages ? countNewTailMessages(messages, anchor.current) : Math.max(0, (count ?? 0) - baseCount.current)) + Math.max(0, extraCount);
	const go = () => {
		if (onLatest) return onLatest();
		const s = scroller.current;
		if (!s) return;
		chaseRef.current?.();
		let stopped = false;
		let lastHeight = s.scrollHeight;
		let stableTicks = 0;
		const deadline = Date.now() + 1800;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			s.removeEventListener("wheel", stop);
			s.removeEventListener("touchstart", stop);
			s.removeEventListener("pointerdown", stop);
			if (chaseRef.current === stop) chaseRef.current = null;
		};
		s.addEventListener("wheel", stop, { passive: true });
		s.addEventListener("touchstart", stop, { passive: true });
		s.addEventListener("pointerdown", stop, { passive: true });
		s.scrollTo({ top: s.scrollHeight, behavior: "smooth" });
		const timer = window.setInterval(() => {
			const cur = scroller.current;
			if (!cur || stopped) return stop();
			const dist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
			if (dist <= 2) {
				setAway(false);
				return stop();
			}
			// 离屏 content-visibility 消息展开或流式输出会边滚边拉高 scrollHeight，需续追到底。
			if (cur.scrollHeight !== lastHeight) {
				lastHeight = cur.scrollHeight;
				stableTicks = 0;
				cur.scrollTo({ top: cur.scrollHeight, behavior: "smooth" });
				return;
			}
			stableTicks++;
			if (stableTicks >= 3 || Date.now() >= deadline) {
				cur.scrollTop = cur.scrollHeight;
				setAway(false);
				stop();
			}
		}, 120);
		chaseRef.current = stop;
	};
	return (
		<button type="button" className="pa-jump-latest" style={{ bottom }} onClick={go} title="回到最新消息" aria-label={fresh ? `回到最新消息，有 ${fresh} 条新消息` : "回到最新消息"} data-testid="jump-latest">
			<ArrowDown className="pa-ic" />
			{fresh > 0 && <span className="pa-jump-latest-n" data-testid="jump-latest-count">{fresh > 99 ? "99+" : fresh}</span>}
		</button>
	);
}
