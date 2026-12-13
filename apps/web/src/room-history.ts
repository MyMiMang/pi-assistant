import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { api, getTargetEpoch } from "./api";
import type { Message } from "./types";

/** 群聊首屏 / 每次向上加载的条数（与单聊一致）。 */
export const ROOM_PAGE = 50;

const roomGen: Record<string, number> = {};
const roomAborters: Record<string, AbortController | undefined> = {};
const roomInflight = new Map<string, Promise<Message[] | null>>();
const roomSelectInflight = new Map<string, Promise<void>>();
let activeRoomId: string | null = null;

function beginRoomRequest(roomId: string): { gen: number; epoch: number; signal: AbortSignal } {
	if (activeRoomId && activeRoomId !== roomId) {
		roomAborters[activeRoomId]?.abort();
		delete roomAborters[activeRoomId];
	}
	activeRoomId = roomId;
	roomAborters[roomId]?.abort();
	const ctl = new AbortController();
	roomAborters[roomId] = ctl;
	return { gen: (roomGen[roomId] = (roomGen[roomId] ?? 0) + 1), epoch: getTargetEpoch(), signal: ctl.signal };
}

export function isRoomLoading(roomId: string): boolean {
	const key = `${getTargetEpoch()}:${roomId}`;
	return roomSelectInflight.has(key) || roomInflight.has(key);
}

export function invalidateRoomRequests(): void {
	activeRoomId = null;
	roomInflight.clear();
	roomSelectInflight.clear();
	for (const id of Object.keys(roomGen)) {
		roomAborters[id]?.abort();
		delete roomAborters[id];
		roomGen[id]++;
	}
}

/** 切群单飞去重：同目标并发 selectRoom 仅触发一次消息拉取与一次收尾应用。 */
export function runRoomSelect(roomId: string, onStart: () => void, onMessages: (msgs: Message[]) => void): Promise<void> {
	const epoch = getTargetEpoch();
	const key = `${epoch}:${roomId}`;
	const existing = roomSelectInflight.get(key);
	if (existing) {
		onStart();
		return existing;
	}
	const req = fetchRoomLatest(roomId, { dedupe: true });
	onStart();
	const run = (async () => {
		const msgs = await req;
		if (!msgs || epoch !== getTargetEpoch()) return;
		onMessages(msgs);
	})().finally(() => {
		if (roomSelectInflight.get(key) === run) roomSelectInflight.delete(key);
	});
	roomSelectInflight.set(key, run);
	return run;
}

/** 拉取群聊最新一页（支持同目标并发去重、切群中止与代次隔离）。 */
export function fetchRoomLatest(roomId: string, opts?: { dedupe?: boolean }): Promise<Message[] | null> {
	const key = `${getTargetEpoch()}:${roomId}`;
	if (opts?.dedupe) {
		const existing = roomInflight.get(key);
		if (existing) return existing;
	}
	const req = beginRoomRequest(roomId);
	const promise = api<Message[]>(`/api/rooms/${roomId}/messages?limit=${ROOM_PAGE}&compact=1`, { signal: req.signal })
		.then((msgs) => {
			if (req.epoch !== getTargetEpoch() || roomGen[roomId] !== req.gen) return null;
			return msgs;
		})
		.catch((e) => {
			if (req.epoch !== getTargetEpoch() || roomGen[roomId] !== req.gen || req.signal.aborted) return null;
			throw e;
		})
		.finally(() => {
			if (roomInflight.get(key) === promise) roomInflight.delete(key);
		});
	roomInflight.set(key, promise);
	return promise;
}

/** 群聊历史窗口向更新方向分页，带 AbortController 与代次校验。 */
export async function fetchRoomNewer(roomId: string, afterSeq: number): Promise<Message[] | null> {
	const req = beginRoomRequest(roomId);
	try {
		const newer = await api<Message[]>(`/api/rooms/${roomId}/messages?after=${afterSeq}&limit=${ROOM_PAGE}&compact=1`, { signal: req.signal });
		if (req.epoch !== getTargetEpoch() || roomGen[roomId] !== req.gen) return null;
		return newer;
	} catch (e) {
		if (req.epoch !== getTargetEpoch() || roomGen[roomId] !== req.gen || req.signal.aborted) return null;
		throw e;
	}
}

export type OlderLoadState = "idle" | "loading" | "end" | "error";

/**
 * 群聊向前分页控制：带 AbortController、请求代次与目标代次保护，
 * 切群、回最新、切电脑或连翻时丢弃旧响应，避免旧群历史污染当前群消息列表。
 */
export function useRoomOlderLoader(
	roomId: string,
	scroller: RefObject<HTMLDivElement | null>,
	stick: RefObject<boolean>,
	getFirst: (rid: string) => Message | undefined,
	onLoaded: (rid: string, more: Message[]) => void,
) {
	const [older, setOlder] = useState<OlderLoadState>("idle");
	const genRef = useRef(0);
	const abortRef = useRef<AbortController | null>(null);
	const roomRef = useRef(roomId);
	const loadingRef = useRef(false);
	const hooksRef = useRef({ getFirst, onLoaded });
	roomRef.current = roomId;
	hooksRef.current = { getFirst, onLoaded };

	const cancel = useCallback(() => {
		abortRef.current?.abort();
		abortRef.current = null;
		genRef.current++;
		loadingRef.current = false;
	}, []);

	const resetOlder = useCallback((next: OlderLoadState = "idle") => {
		cancel();
		setOlder(next);
	}, [cancel]);

	useEffect(() => {
		resetOlder("idle");
		if (typeof window === "undefined") return cancel;
		const onReset = () => resetOlder("idle");
		window.addEventListener("pia-target-reset", onReset);
		return () => {
			window.removeEventListener("pia-target-reset", onReset);
			cancel();
		};
	}, [roomId, cancel, resetOlder]);

	const loadOlder = useCallback(async () => {
		const curRoom = roomRef.current;
		const first = hooksRef.current.getFirst(curRoom);
		if (!first?.seq || loadingRef.current || older === "end") return;
		cancel();
		const gen = genRef.current;
		const epoch = getTargetEpoch();
		const ctl = new AbortController();
		abortRef.current = ctl;
		loadingRef.current = true;
		setOlder("loading");
		const el = scroller.current;
		const h = el?.scrollHeight ?? 0;
		try {
			const more = await api<Message[]>(`/api/rooms/${curRoom}/messages?before=${first.seq}&limit=${ROOM_PAGE}&compact=1`, { signal: ctl.signal });
			if (gen !== genRef.current || roomRef.current !== curRoom || epoch !== getTargetEpoch()) return;
			loadingRef.current = false;
			stick.current = false;
			hooksRef.current.onLoaded(curRoom, more);
			setOlder(more.length < ROOM_PAGE ? "end" : "idle");
			requestAnimationFrame(() => {
				if (el && scroller.current === el && roomRef.current === curRoom) el.scrollTop = el.scrollHeight - h;
			});
		} catch {
			if (gen !== genRef.current || roomRef.current !== curRoom || epoch !== getTargetEpoch() || ctl.signal.aborted) return;
			loadingRef.current = false;
			setOlder("error");
		}
	}, [older, scroller, stick, cancel]);

	return { older, setOlder, resetOlder, loadOlder };
}
