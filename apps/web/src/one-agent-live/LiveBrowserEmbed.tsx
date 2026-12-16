/**
 * 实时内置浏览器嵌入视图（仅在 sceneKind === "live_page" 时渲染）：
 * - 直接复用 ../browser-view 的 useBrowserView 与 <canvas>
 * - 页级接手/交回走 /api/one-agent/work/:id/screen-mode，明确提示交回绝不解除事项暂停
 */
import { Hand, RefreshCw, Undo2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBrowserView } from "../browser-view";
import { isImeComposing } from "../composer";
import type { ScreenMode } from "./api";

interface LiveBrowserEmbedProps {
	agentId: string;
	pageId: string;
	screenMode: ScreenMode;
	paused: boolean;
	switching: boolean;
	onSwitchMode: (mode: ScreenMode) => void;
}

export function LiveBrowserEmbed({ agentId, pageId, screenMode, paused, switching, onSwitchMode }: LiveBrowserEmbedProps) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const screenRef = useRef<HTMLDivElement>(null);
	const view = useBrowserView(agentId, pageId, true, canvasRef);
	const [inputErr, setInputErr] = useState("");
	const [text, setText] = useState("");
	const [sendingInput, setSendingInput] = useState(false);

	const page = view.state?.pages.find((p) => p.pageId === pageId);
	const isTakeover = screenMode === "takeover" || page?.control === "user";
	const canOperate = !!page && isTakeover && !paused && view.connected && view.hasDrawn && !sendingInput;

	useLayoutEffect(() => {
		view.setWheelEnabled(canOperate);
	}, [canOperate, view.setWheelEnabled]);

	useEffect(() => {
		const el = screenRef.current;
		if (!el) return;
		const onWheel = (ev: WheelEvent) => {
			if (!canOperate) return;
			ev.preventDefault();
			view.wheel(ev.deltaY * (ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? el.clientHeight : 1));
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [canOperate, view.wheel]);

	const sendInput = async (extra: Record<string, unknown>) => {
		if (!page || !canOperate) return;
		setSendingInput(true);
		setInputErr("");
		try {
			await view.send("input", page, extra);
		} catch (e) {
			setInputErr((e as Error).message || "网页操作未能送达，请重试。");
		} finally {
			setSendingInput(false);
		}
	};

	const statusText = paused
		? "事项已暂停（画面保持只看）"
		: isTakeover
			? "由你接手操作"
			: view.connected
				? "由 Pi 操作 · 实时画面"
				: "正在连接实时画面…";

	return (
		<div className={`oa-screen-card${isTakeover ? " is-takeover" : ""}`} data-testid="oa-live-browser-embed">
			<div className="oa-screen-bar">
				<span className="oa-screen-loc oa-trunc">{page?.title || page?.url || "已绑定的内置浏览器页面"}</span>
				<span className={`oa-screen-mode${isTakeover ? " is-takeover" : ""}`}>{statusText}</span>
			</div>

			<div className="oa-screen-body">
				<div className="oa-live-browser-bar">
					{isTakeover ? (
						<button
							type="button"
							className="oa-btn-primary oa-btn-xs"
							disabled={switching}
							onClick={() => onSwitchMode("watch")}
							data-testid="oa-live-give-back"
						>
							<Undo2 size={13} aria-hidden="true" />
							<span>交回给 Pi</span>
						</button>
					) : (
						<button
							type="button"
							className="oa-btn-secondary oa-btn-xs"
							disabled={switching}
							onClick={() => onSwitchMode("takeover")}
							data-testid="oa-live-takeover"
						>
							<Hand size={13} aria-hidden="true" />
							<span>接手这个网页</span>
						</button>
					)}
					<button type="button" className="oa-btn-ghost oa-btn-xs" onClick={() => view.reconnect()} data-testid="oa-live-browser-reconnect">
						<RefreshCw size={12} aria-hidden="true" />
						<span>重连画面</span>
					</button>
				</div>

				{(view.error || inputErr) && (
					<div className="oa-live-err" role="alert">
						<span>{inputErr || view.error}</span>
					</div>
				)}

				<div ref={screenRef} className="oa-live-browser-screen">
					<canvas
						ref={canvasRef}
						data-testid="oa-live-browser-canvas"
						tabIndex={canOperate ? 0 : -1}
						aria-label="当前绑定网页的实时画面"
						aria-disabled={!canOperate}
						onClick={(ev) => {
							if (!canOperate) return;
							const rect = ev.currentTarget.getBoundingClientRect();
							ev.currentTarget.focus();
							void sendInput({
								kind: "click",
								x: ((ev.clientX - rect.left) * ev.currentTarget.width) / rect.width,
								y: ((ev.clientY - rect.top) * ev.currentTarget.height) / rect.height,
							});
						}}
						onKeyDown={(ev) => {
							if (!canOperate || isImeComposing(ev)) return;
							ev.preventDefault();
							ev.stopPropagation();
							const key = ev.key === " " ? "Space" : ev.key;
							void sendInput({
								kind: "key",
								key: `${ev.ctrlKey ? "Control+" : ""}${ev.metaKey ? "Meta+" : ""}${ev.altKey ? "Alt+" : ""}${ev.shiftKey ? "Shift+" : ""}${key}`,
							});
						}}
					/>
				</div>

				{isTakeover && (
					<form
						className="oa-change-custom"
						onSubmit={(ev) => {
							ev.preventDefault();
							if (text && canOperate) {
								const val = text;
								setText("");
								void sendInput({ kind: "text", text: val });
							}
						}}
					>
						<input
							type="text"
							className="oa-input-sm"
							aria-label="输入文字到网页"
							placeholder="中文或长文字：先点网页输入框，再在这里发送"
							disabled={!canOperate}
							value={text}
							onChange={(e) => setText(e.target.value)}
						/>
						<button type="submit" className="oa-btn-secondary oa-btn-xs" disabled={!canOperate || !text}>
							输入
						</button>
					</form>
				)}

				<p className="oa-handback-note">
					{paused
						? "交回网页控制权只释放页面操作，绝不会自动解除这件事的暂停状态。"
						: "接手后由你直接点击和输入；交回网页控制权只释放页面，绝不自动解除任何暂停锁。"}
				</p>
			</div>
		</div>
	);
}
