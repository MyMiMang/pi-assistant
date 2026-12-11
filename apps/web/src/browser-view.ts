import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { sameBrowserIdentity, type BrowserFrame, type BrowserPageInfo, type BrowserState } from "@pi-assistant/shared";
import { api, wsUrl } from "./api";
import { createBrowserFrameState, decodeBrowserFrame, drawBrowserFrame, parseBinaryBrowserFrame } from "./browser-frame";
import { createBrowserWheel } from "./browser-wheel";

type Lane = ReturnType<typeof createBrowserWheel>;
type Connection = {
	lane: Lane;
	send(type: string, page: BrowserPageInfo, extra: Record<string, unknown>): Promise<void>;
	observe(state: BrowserState): void;
};

/** 查看连接与 Page 分离；输入共享一条串行通道；绘制后立即 ACK，复用服务端同表面确认滑窗。 */
export function useBrowserView(agentId: string, pageId: string | null, visible: boolean, canvas: React.RefObject<HTMLCanvasElement | null>, selectionRequest = 0, observedState: BrowserState | null = null) {
	const [connected, setConnected] = useState(false), [error, setError] = useState("");
	const [state, setState] = useState<BrowserState | null>(null), [hasDrawn, setHasDrawn] = useState(false);
	const drawnRef = useRef(false);
	const markDrawn = (next: boolean) => {
		if (drawnRef.current === next) return;
		drawnRef.current = next;
		setHasDrawn(next);
	};
	const connection = useRef<Connection | null>(null), wheelEnabled = useRef(false);
	const [attempt, retry] = useState(0);
	const selected = useRef(selectionRequest);
	useLayoutEffect(() => { if (observedState) connection.current?.observe(observedState); }, [observedState]);
	useLayoutEffect(() => {
		setConnected(false); setError(""); markDrawn(false); setState(null);
		if (!visible || !pageId) return;
		let live = true, ws: WebSocket | undefined, drawing = 0, ready = false;
		let latestState = observedState;
		let ackTimer: ReturnType<typeof setTimeout> | undefined;
		const frames = createBrowserFrameState();
		let pending: { id: string; resolve(): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> } | null = null;
		const available = () => lane.setReady(live && ready && !!frames.drawn);
		const invalidate = () => {
			drawing++; frames.clear(); clearTimeout(ackTimer);
			lane.setReady(false); lane.clear(); markDrawn(false);
		};
		const fail = (reason: Error) => {
			if (!live) return;
			ready = false; invalidate(); setConnected(false); setError(reason.message);
			const operation = pending; pending = null;
			if (operation) { clearTimeout(operation.timer); operation.reject(reason); }
			if (ws) { ws.onclose = ws.onerror = null; ws.close(); }
		};
		const rawSend = (type: string, page: BrowserPageInfo, extra: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
			const confirmed = frames.drawn, current = latestState?.pages.find(p => p.pageId === pageId);
			if (!live || ws?.readyState !== WebSocket.OPEN || pending || !confirmed || !sameBrowserIdentity(confirmed, page))
				return reject(new Error("画面尚未确认或已变化，请等待当前画面"));
			if (current && (!sameBrowserIdentity(current, page) || current.controlGeneration !== page.controlGeneration))
				return reject(new Error("控制权已变化，旧操作已取消"));
			if (type === "input" && (latestState?.paused || current?.control !== "user"))
				return reject(new Error("当前不能操作网页"));
			const id = crypto.randomUUID();
			pending = { id, resolve, reject, timer: setTimeout(() => fail(new Error("操作结果尚未确认，连接已停止，请核实网页后再操作")), 40_000) };
			try { ws.send(JSON.stringify({ ...page, ...extra, type, seq: confirmed.seq, requestId: id })); }
			catch (cause) { fail(new Error(String(cause))); }
		});
		const lane = createBrowserWheel(
			deltaY => {
				const page = latestState?.pages.find(p => p.pageId === pageId);
				return page ? rawSend("input", page, { kind: "wheel", deltaY }) : Promise.reject(new Error("网页已关闭"));
			},
			reason => { if (live) setError(reason.message); },
		);
		const observe = (next: BrowserState) => {
			const previous = latestState?.pages.find(p => p.pageId === pageId), page = next.pages.find(p => p.pageId === pageId);
			latestState = next;
			if (!page || !frames.matches(page)) invalidate();
			if (next.paused || page?.control !== "user" || (previous && previous.controlGeneration !== page?.controlGeneration)) lane.clear();
			lane.setEnabled(wheelEnabled.current && !next.paused && page?.control === "user" && !!frames.drawn);
		};
		const ack = (frame: BrowserFrame) => {
			if (!live || ws?.readyState !== WebSocket.OPEN) return;
			// ACK 独立于输入 pending；同表面已有确认帧时保持输入可用。
			clearTimeout(ackTimer);
			ackTimer = setTimeout(() => fail(new Error("网页画面确认超时，请重新连接；未发出的操作已取消")), 15_000);
			ws.send(JSON.stringify({ ...frame, data: undefined, type: "ack" }));
		};
		connection.current = {
			lane, observe,
			send: (type, page, extra) => {
				if (!frames.drawn || !sameBrowserIdentity(frames.drawn, page)) { lane.clear(); return Promise.reject(new Error("请等待当前网页画面确认")); }
				return lane.run(() => rawSend(type, page, extra));
			},
		};
		void api<{ ticket: string }>(`/api/agents/${agentId}/browser/ticket`, { method: "POST", json: { pageId } }).then(({ ticket }) => {
			if (!live) return;
			const url = new URL(wsUrl("/browser/ws"));
			url.searchParams.set("ticket", ticket);
			url.searchParams.set("binary", "1");
			ws = new WebSocket(url);
			ws.binaryType = "arraybuffer";
			const processFrame = (incoming: BrowserFrame, payload: string | Uint8Array) => {
				if (frames.receive(incoming)) { clearTimeout(ackTimer); lane.setReady(false); lane.clear(); markDrawn(false); }
				const version = ++drawing;
				void decodeBrowserFrame(payload).then(decoded => {
					if (!drawBrowserFrame(canvas.current, decoded, incoming, live && version === drawing)) return;
					frames.display(incoming); ack(incoming);
				}).catch(reason => { if (live && version === drawing) fail(reason); });
			};
			ws.onmessage = (event) => {
				if (!live) return;
				if (event.data instanceof ArrayBuffer) {
					const parsed = parseBinaryBrowserFrame(event.data);
					if (!parsed) return void fail(new Error("网页画面数据异常，请重新连接"));
					processFrame(parsed.frame, parsed.jpeg);
					return;
				}
				const message = JSON.parse(event.data);
				if (message.type === "ready") {
					ready = true; setConnected(true); available();
				} else if (message.type === "state") { observe(message); setState(message); }
				else if (message.type === "frame") {
					const incoming = message as BrowserFrame;
					processFrame(incoming, incoming.data);
				} else if (message.type === "drawn") {
					const confirmed = frames.confirm(message);
					if (confirmed) {
						clearTimeout(ackTimer); markDrawn(true);
						if (latestState) observe(latestState);
						available();
						if (ready && selectionRequest !== selected.current) {
							selected.current = selectionRequest;
							const page = latestState?.pages.find(p => p.pageId === pageId);
							if (page) void lane.run(() => rawSend("select", page, {})).catch(reason => { if (live) setError(reason.message); });
						}
					}
				} else if (message.type === "error") fail(new Error(message.error));
				else if (message.type === "result" && pending && pending.id === message.requestId) {
					const operation = pending; pending = null; clearTimeout(operation.timer);
					if (message.error) { lane.clear(); operation.reject(new Error(message.error)); }
					else operation.resolve();
				}
			};
			ws.onclose = () => fail(new Error("查看连接已断开，网页和控制权保持原状。请重新连接；未确认的操作不要重复提交。"));
			ws.onerror = () => fail(new Error("网页连接失败，请重新连接"));
		}).catch(reason => { if (live) fail(reason); });
		return () => {
			live = false; drawing++; ready = false; clearTimeout(ackTimer); connection.current = null; frames.clear();
			lane.setReady(false); lane.clear(); ws?.close();
			const operation = pending; pending = null;
			if (operation) { clearTimeout(operation.timer); operation.reject(new Error("查看已关闭，操作结果未确认；请重新读取网页")); }
		};
		// observedState 通过 observe 更新，不因同页状态推送重建连接。
	}, [agentId, pageId, visible, attempt, canvas, selectionRequest]);
	const send = useCallback((type: string, page: BrowserPageInfo, extra: Record<string, unknown> = {}) =>
		connection.current?.send(type, page, extra) ?? Promise.reject(new Error("查看连接尚未准备好")), []);
	// enabled 是 UI 的完整输入门槛；失权/暂停/普通操作期间同步丢弃未发滚轮。
	const setWheelEnabled = useCallback((enabled: boolean) => { wheelEnabled.current = enabled; connection.current?.lane.setEnabled(enabled); }, []);
	const wheel = useCallback((deltaY: number) => connection.current?.lane.wheel(deltaY), []);
	const reconnect = useCallback(() => { connection.current?.lane.clear(); retry(x => x + 1); }, []);
	return { connected: connected && visible, error, state, hasDrawn: visible && hasDrawn, send, setWheelEnabled, wheel, reconnect };
}
