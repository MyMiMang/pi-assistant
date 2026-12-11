import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { BrowserPageInfo, BrowserState } from "@pi-assistant/shared";
import { api, getTargetEpoch } from "../api";
import { normalizeOpenBrowserUrl, validHttpExternalUrl } from "../browser-links";
import { useBrowserView } from "../browser-view";
import {
	clearBrowserLaunchStatus,
	friendlyBrowserOpenError,
	openAgentBrowserUrl,
	useBrowserLaunchStore,
} from "../browser-workspace";
import { isImeComposing } from "../composer";
import { openUrlInSystemBrowser } from "../externalLinks";
import { useStore } from "../store";
import { useWorkspace } from "../workspace";
import { Button, ErrorBox, Input, Select, useConfirm } from "./ui";

export function BrowserWorkspace({ agentIds, workspaceKey }: { agentIds: string[]; workspaceKey: string }) {
	const visible = useWorkspace(s => s.active === workspaceKey && !s.collapsed);
	const launchTarget = useBrowserLaunchStore(s => s.targets[workspaceKey]);
	const [agentId, setAgentId] = useState(() => {
		const initial = useBrowserLaunchStore.getState().targets[workspaceKey]?.agentId;
		return initial && (agentIds.includes(initial) || !agentIds.length) ? initial : (agentIds[0] ?? "");
	});
	const [state, setState] = useState<BrowserState | null>(() => useBrowserLaunchStore.getState().targets[workspaceKey]?.snapshot ?? null);
	const [pageId, setPageId] = useState<string | null>(() => useBrowserLaunchStore.getState().targets[workspaceKey]?.pageId ?? null);
	const [address, setAddress] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [text, setText] = useState("");
	const [emptyUrl, setEmptyUrl] = useState("");
	const [emptyErr, setEmptyErr] = useState("");
	const [emptyRetryUrl, setEmptyRetryUrl] = useState<string | null>(null);
	const [openingEmpty, setOpeningEmpty] = useState(false);

	const canvas = useRef<HTMLCanvasElement>(null), [confirmDialog, confirm] = useConfirm();
	const emptyInputRef = useRef<HTMLInputElement>(null);
	const [selectionRequest, requestSelection] = useState(0);
	const view = useBrowserView(agentId, pageId, visible, canvas, selectionRequest, state);
	const online = !!pageId && view.connected;
	const screen = useRef<HTMLDivElement>(null);
	const pushState = useRef(view.state); pushState.current = view.state;
	const stateOpSeqRef = useRef(0);
	const launchSeqRef = useRef(0);
	const mountedRef = useRef(true);
	useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
	const agents = useStore(s => s.agents);
	const emptyUrlId = useId(), emptyErrId = useId(), emptyHintId = useId();

	useEffect(() => {
		if (!launchTarget || launchTarget.seq === launchSeqRef.current) return;
		launchSeqRef.current = launchTarget.seq;
		stateOpSeqRef.current++;
		if (launchTarget.agentId && launchTarget.agentId !== agentId) {
			setAgentId(launchTarget.agentId);
			if (!launchTarget.snapshot) setState(null);
		}
		if (launchTarget.snapshot) setState(launchTarget.snapshot);
		if (launchTarget.pageId) {
			setPageId(launchTarget.pageId);
			requestSelection(x => x + 1);
			setError("");
		}
	}, [launchTarget, agentId]);

	useEffect(() => {
		if (!visible || !agentId) return;
		let live = true, loading = false;
		const load = async () => {
			if (loading || (online && document.visibilityState !== "visible")) return;
			loading = true;
			const push = pushState.current;
			const opSeq = stateOpSeqRef.current;
			try {
				const result = await api<BrowserState>(`/api/agents/${agentId}/browser/state`);
				if (!live || push !== pushState.current || opSeq !== stateOpSeqRef.current) return;
				setState(result);
				setPageId(previous => previous && result.pages.some(p => p.pageId === previous) ? previous : result.current);
			} catch (e) { if (live) setError(String((e as Error).message)); }
			finally { loading = false; }
		};
		if (!online) void load();
		const timer = setInterval(load, online ? 15_000 : 1500);
		return () => { live = false; clearInterval(timer); };
	}, [visible, agentId, online]);

	useEffect(() => { if (view.state) setState(view.state); }, [view.state]);
	const page = state?.pages.find(p => p.pageId === pageId);
	useEffect(() => { setAddress(page?.url ?? ""); }, [page?.url]);

	const operation = async (action: () => Promise<void>) => {
		setBusy(true); setError("");
		try { await action(); } catch (e) { setError(String((e as Error).message)); } finally { setBusy(false); }
	};
	const send = (type: string, extra: Record<string, unknown> = {}) => page ? view.send(type, page, extra) : Promise.reject(new Error("请先选择已打开的网页"));
	const enabled = !!page && page.control === "user" && !state?.paused && view.connected && view.hasDrawn && !busy;
	useLayoutEffect(() => { view.setWheelEnabled(enabled); }, [enabled, view.setWheelEnabled]);
	useEffect(() => {
		const element = screen.current;
		if (!element) return;
		const wheel = (event: WheelEvent) => {
			if (!enabled) return;
			event.preventDefault();
			view.wheel(event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1));
		};
		element.addEventListener("wheel", wheel, { passive: false });
		return () => element.removeEventListener("wheel", wheel);
	}, [enabled, view.wheel]);

	const input = (extra: Record<string, unknown>) => { if (enabled) void operation(() => send("input", extra)); };
	const choose = (id: string) => { setPageId(id); requestSelection(x => x + 1); setError(""); };
	const systemUrl = validHttpExternalUrl(page?.url);

	const handleEmptyOpen = async () => {
		if (openingEmpty) return;
		const normalized = normalizeOpenBrowserUrl(emptyUrl);
		if (!normalized.ok) {
			setEmptyErr(normalized.error);
			setEmptyRetryUrl(null);
			emptyInputRef.current?.focus();
			return;
		}
		if (!agentId) {
			setEmptyErr("当前会话没有可用的助理实例");
			setEmptyRetryUrl(normalized.url);
			return;
		}
		setOpeningEmpty(true);
		setEmptyErr("");
		setEmptyRetryUrl(null);
		setError("");
		clearBrowserLaunchStatus(workspaceKey);
		const epoch = getTargetEpoch();
		const targetAgent = agentId;
		stateOpSeqRef.current++;
		try {
			const res = await openAgentBrowserUrl(targetAgent, normalized.url);
			if (!mountedRef.current || epoch !== getTargetEpoch()) return;
			stateOpSeqRef.current++;
			setState({ pages: res.pages, current: res.current, mode: res.mode, paused: res.paused });
			setPageId(res.pageId);
			requestSelection(x => x + 1);
			setEmptyUrl("");
			setEmptyErr("");
		} catch (e) {
			if (!mountedRef.current || epoch !== getTargetEpoch()) return;
			setEmptyErr(friendlyBrowserOpenError(e));
			setEmptyRetryUrl(normalized.url);
		} finally {
			if (mountedRef.current) setOpeningEmpty(false);
		}
	};

	const selectorIds = agentId && !agentIds.includes(agentId) ? [...agentIds, agentId] : agentIds;
	const controlText = state?.paused ? "操作已暂停" : page?.control === "user" ? "由你操作" : page?.control === "draining" ? "未获得控制权，网页保持锁定" : page?.control === "reading" ? "正在重读网页" : "由助理操作";

	return <div className="pa-browser-workspace" data-testid="workspace-browser-content">
		<div className="pa-browser-toolbar">
			{selectorIds.length > 1 && <Select value={agentId} onChange={id => { setAgentId(id); setPageId(null); setState(null); clearBrowserLaunchStatus(workspaceKey); }} options={selectorIds.map(id => ({ value: id, label: agents.find(a => a.id === id)?.name ?? "群成员" }))} />}
			{state && state.pages.length > 0 && <Select testId="browser-page-select" value={pageId ?? ""} onChange={choose} options={state.pages.map(p => ({ value: p.pageId, label: `${p.isolated ? "独立环境 · " : ""}${p.title || p.url || "空白页"}` }))} />}
			<span className="text-xs text-mut" role="status" data-testid="browser-control-status">{page ? `${view.connected ? "已连接" : "未连接"} · ${controlText}` : "尚未打开网页"}</span>
		</div>
		{page && <>
			<form className="pa-browser-toolbar" onSubmit={event => { event.preventDefault(); input({ kind: "navigate", url: address }); }}>
				<button type="button" className="pa-icon-btn ghost" aria-label="网页后退" disabled={!enabled} onClick={() => input({ kind: "navigate", url: "back" })}><ArrowLeft size={16} /></button>
				<button type="button" className="pa-icon-btn ghost" aria-label="网页前进" disabled={!enabled} onClick={() => input({ kind: "navigate", url: "forward" })}><ArrowRight size={16} /></button>
				<button type="button" className="pa-icon-btn ghost" aria-label="刷新网页" disabled={!enabled} onClick={() => input({ kind: "navigate", url: "reload" })}><RefreshCw size={16} /></button>
				<Input aria-label="网页地址" value={address} disabled={!enabled} onChange={e => setAddress(e.target.value)} className="min-w-0 flex-1" />
				<Button type="submit" disabled={!enabled}>打开</Button>
			</form>
			<div className="pa-browser-toolbar">
				{page.control === "agent" && <Button type="button" data-testid="browser-takeover" disabled={!view.connected || busy} onClick={() => void operation(() => send("takeover"))}>接管网页</Button>}
				{page.control === "draining" && <Button type="button" disabled={!view.connected || busy} onClick={() => void operation(() => send("recover"))}>核实后恢复接管</Button>}
				{page.control === "user" && <Button type="button" data-testid="browser-give-back" disabled={!view.connected || busy} onClick={() => void operation(() => send("give-back"))}>交还助理</Button>}
				<Button type="button" data-testid="browser-open-system" disabled={!systemUrl} onClick={() => systemUrl && void openUrlInSystemBrowser(systemUrl)}>
					<ExternalLink size={14} aria-hidden="true" /> 在系统浏览器中打开
				</Button>
				<Button type="button" disabled={busy} onClick={() => view.reconnect()}>重新连接</Button>
				<Button type="button" disabled={!enabled} onClick={async () => { if (await confirm({ title: "关闭这个网页？", body: "未保存的网页内容可能丢失；关闭工作区标签则只停止查看。", danger: true })) void operation(() => send("close-page")); }}>关闭网页</Button>
			</div>
		</>}
		{launchTarget?.openingUrl && (
			<div className="mx-2 mt-2 flex items-center gap-2 rounded-lg border border-line bg-hover/40 px-3 py-2 text-xs text-fg" role="status" data-testid="browser-opening-banner">
				<Loader2 size={14} className="shrink-0 animate-spin text-accent" aria-hidden="true" />
				<span className="min-w-0 flex-1 truncate">正在内置浏览器中打开：{launchTarget.openingUrl}</span>
			</div>
		)}
		{launchTarget?.openError && (
			<div className="mx-2 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" role="alert" data-testid="browser-open-error">
				<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{launchTarget.openError.message}</span>
				<div className="flex shrink-0 flex-wrap items-center gap-1.5">
					<Button type="button" size="sm" variant="outline" data-testid="browser-open-system-fallback" onClick={() => void openUrlInSystemBrowser(launchTarget.openError!.url)}>
						改用系统浏览器打开
					</Button>
					<Button type="button" size="sm" variant="ghost" onClick={() => clearBrowserLaunchStatus(workspaceKey)}>
						关闭
					</Button>
				</div>
			</div>
		)}
		{(error || view.error || page?.error) && <div className="p-2"><ErrorBox text={error || view.error || page?.error || ""} /></div>}
		{!page && (
			<div className="flex flex-1 flex-col justify-center p-6 text-sm text-mut" data-testid="workspace-browser-empty">
				<div className="mx-auto w-full max-w-md space-y-3">
					<div className="space-y-1">
						<p className="font-medium text-fg">还没有打开网页</p>
						<p className="text-xs text-mut">输入网址直接在右侧打开并操作，或让助理打开需要的网页后再来查看与接管。查看空白页不会启动电脑或另开浏览器。</p>
					</div>
					<form
						className="space-y-2"
						noValidate
						onSubmit={event => {
							event.preventDefault();
							void handleEmptyOpen();
						}}
					>
						<label htmlFor={emptyUrlId} className="block text-xs font-medium text-fg">
							输入网址打开
						</label>
						<div className="flex flex-wrap gap-2">
							<Input
								ref={emptyInputRef}
								id={emptyUrlId}
								name="url"
								type="url"
								inputMode="url"
								autoComplete="url"
								autoCapitalize="none"
								autoCorrect="off"
								spellCheck={false}
								enterKeyHint="go"
								aria-invalid={emptyErr ? true : undefined}
								aria-describedby={emptyErr ? emptyErrId : emptyHintId}
								placeholder="例如 example.com 或 https://docs.anthropic.com"
								value={emptyUrl}
								disabled={openingEmpty || !agentId}
								onChange={e => {
									setEmptyUrl(e.target.value);
									if (emptyErr) {
										setEmptyErr("");
										setEmptyRetryUrl(null);
									}
								}}
								className="min-w-0 flex-1 font-mono text-xs"
								data-testid="browser-empty-url"
							/>
							<Button type="submit" variant="primary" disabled={openingEmpty || !agentId} data-testid="browser-empty-open-btn">
								{openingEmpty ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
								{openingEmpty ? "打开中…" : "打开网页"}
							</Button>
						</div>
						<p id={emptyHintId} className="text-xs text-mut2">
							直接填域名时默认补全 https://；打开后状态为「由你操作」，可直接点击或输入。
						</p>
						{emptyErr && (
							<div id={emptyErrId} role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" data-testid="browser-empty-error">
								<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{emptyErr}</span>
								{emptyRetryUrl && (
									<Button type="button" size="sm" variant="outline" onClick={() => void openUrlInSystemBrowser(emptyRetryUrl)}>
										改用系统浏览器打开
									</Button>
								)}
							</div>
						)}
					</form>
				</div>
			</div>
		)}
		<div ref={screen} className="pa-browser-screen" hidden={!page}>
			<canvas ref={canvas} data-testid="browser-canvas" tabIndex={enabled ? 0 : -1} aria-label="当前网页画面" aria-disabled={!enabled}
				onClick={event => { const box = event.currentTarget.getBoundingClientRect(); event.currentTarget.focus(); input({ kind: "click", x: (event.clientX - box.left) * event.currentTarget.width / box.width, y: (event.clientY - box.top) * event.currentTarget.height / box.height }); }}
				onKeyDown={event => {
					if (!enabled || isImeComposing(event)) return;
					event.preventDefault(); event.stopPropagation();
					const key = event.key === " " ? "Space" : event.key;
					input({ kind: "key", key: `${event.ctrlKey ? "Control+" : ""}${event.metaKey ? "Meta+" : ""}${event.altKey ? "Alt+" : ""}${event.shiftKey ? "Shift+" : ""}${key}` });
				}} />
		</div>
		{page && <form className="pa-browser-toolbar" onSubmit={event => { event.preventDefault(); if (text && enabled) void operation(async () => { await send("input", { kind: "text", text }); setText(""); }); }}>
			<Input aria-label="输入到网页当前光标处" placeholder="中文或长文字：先点击网页输入框，再在这里输入" value={text} disabled={!enabled} onChange={e => setText(e.target.value)} className="min-w-0 flex-1" />
			<Button type="submit" disabled={!enabled || !text}>输入</Button>
		</form>}
		{page && <p className="px-3 py-2 text-xs text-mut">接管会等待已发出的操作结束；网站已经提交的请求可能继续。收起或断线保留网页和控制权，完成后请明确交还。上传和下载请让助理使用现有文件工具。</p>}
		{confirmDialog}
	</div>;
}

export type BrowserPageHandle = BrowserPageInfo;
