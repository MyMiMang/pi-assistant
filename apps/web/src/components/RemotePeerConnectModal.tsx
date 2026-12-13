import { useEffect, useId, useRef, useState } from "react";
import { localApi } from "../api";
import { type PairPoll, type PairResult, type RemotePeer, useRemotePeers } from "../remote-peers";
import { Button, ErrorBox, Input, Modal } from "./ui";

export function RemotePeerConnectModal() {
	const { connectModalOpen, prefillPeerId, peers, closeConnectModal } = useRemotePeers();
	const peer = (peers ?? []).find(p => p.id === prefillPeerId);
	return <Modal open={connectModalOpen} onClose={closeConnectModal} title="连接另一台电脑" testId="remote-peer-connect">
		{connectModalOpen && <ConnectForm key={prefillPeerId ?? "new"} peer={peer} />}
	</Modal>;
}
function ConnectForm({ peer }: { peer?: RemotePeer }) {
	const id = useId();
	const [manual, setManual] = useState(false);
	const [pairUrl, setPairUrl] = useState("");
	const [url, setUrl] = useState(peer?.baseUrl ?? "");
	const [code, setCode] = useState("");
	const [name, setName] = useState(peer?.name ?? "");
	const [pending, setPending] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const alive = useRef(true);
	const cancelling = useRef(false);
	const pendingRef = useRef<string | null>(null);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			if (pendingRef.current) void localApi(`/api/remote-peers/pair/${encodeURIComponent(pendingRef.current)}`, { method: "DELETE" }).catch(() => {});
		};
	}, []);
	const finish = async (p: RemotePeer) => {
		pendingRef.current = null;
		await useRemotePeers.getState().loadPeers();
		if (!alive.current || cancelling.current) return;
		const state = useRemotePeers.getState();
		if (!(state.peers ?? []).some(peer => peer.id === p.id)) throw new Error("配对成功，但电脑列表暂未更新，请重试连接。");
		state.closeConnectModal();
		if (state.activePeerId === p.id) state.retry(); else state.switchToPeer(p.id);
	};
	useEffect(() => {
		if (!pending) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			try {
				const r = await localApi<PairPoll>(`/api/remote-peers/pair/${encodeURIComponent(pending)}`);
				if (stopped || cancelling.current) return;
				if (r.status === "active") { await finish(r.peer); return; }
				if (r.status !== "pending") {
					pendingRef.current = null; setPending(null);
					setError(r.status === "rejected" ? "对方拒绝了连接请求，请与对方确认后重新配对。" : "配对已超时，请在对方电脑上生成新的配对链接。"); return;
				}
				setError("");
			} catch { if (!stopped) setError("暂时无法查询批准结果，正在重试；也可以取消后重新连接。"); }
			if (!stopped) timer = setTimeout(poll, 1500);
		};
		timer = setTimeout(poll, 1500);
		return () => { stopped = true; clearTimeout(timer); };
	}, [pending]);
	const submit = async () => {
		setBusy(true); setError(""); cancelling.current = false;
		try {
			const r = await localApi<PairResult>("/api/remote-peers/pair", { method: "POST", json: { ...(manual ? { url: url.trim(), code: code.trim() } : { pairUrl: pairUrl.trim() }), name: name.trim() || undefined, clientName: "Pi 桌面端" } });
			if (!alive.current) {
				if (r.status === "pending") await localApi(`/api/remote-peers/pair/${encodeURIComponent(r.pendingId)}`, { method: "DELETE" });
				return;
			}
			if (r.status === "active") await finish(r.peer);
			else { pendingRef.current = r.pendingId; setPending(r.pendingId); }
		} catch (e) { if (alive.current) setError(e instanceof Error ? e.message : "连接失败，请检查地址和配对码"); }
		finally { if (alive.current) setBusy(false); }
	};
	const cancel = async () => {
		if (!pending) return;
		setBusy(true); cancelling.current = true; setPending(null);
		try { await localApi(`/api/remote-peers/pair/${encodeURIComponent(pending)}`, { method: "DELETE" }); pendingRef.current = null; useRemotePeers.getState().closeConnectModal(); }
		catch { cancelling.current = false; pendingRef.current = pending; setPending(pending); setError("取消失败，请重试；关闭窗口也会尝试取消请求。"); }
		finally { if (alive.current) setBusy(false); }
	};
	return <div className="space-y-4 p-5">
		{pending ? <><p role="status" className="text-sm">正在等待对方电脑批准，请在另一台电脑上选择允许连接。</p><Button disabled={busy} onClick={() => void cancel()}>取消连接</Button></> : <>
			<p id={`${id}-hint`} className="text-sm text-mut">在另一台电脑打开 设置 › 远程访问与设备，生成二维码后点复制链接粘贴到这里。</p>
			{manual ? <>
				<label className="block space-y-1 text-sm" htmlFor={`${id}-url`}>电脑地址<Input id={`${id}-url`} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://…" autoComplete="off" /></label>
				<label className="block space-y-1 text-sm" htmlFor={`${id}-code`}>8 位配对码<Input id={`${id}-code`} value={code} onChange={e => setCode(e.target.value)} maxLength={8} autoComplete="off" /></label>
			</> : <label className="block space-y-1 text-sm" htmlFor={`${id}-link`}>配对链接<Input id={`${id}-link`} aria-describedby={`${id}-hint`} value={pairUrl} onChange={e => setPairUrl(e.target.value)} placeholder="粘贴完整配对链接" autoComplete="off" /></label>}
			<Button variant="ghost" size="sm" onClick={() => setManual(!manual)}>{manual ? "改用配对链接" : "手动输入地址 + 8 位配对码"}</Button>
			<label className="block space-y-1 text-sm" htmlFor={`${id}-name`}>电脑备注名（可选）<Input id={`${id}-name`} value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder="例如：家里的电脑" /></label>
			<Button variant="primary" disabled={busy || (manual ? !url.trim() || code.trim().length !== 8 : !pairUrl.trim())} onClick={() => void submit()}>{busy ? "正在连接…" : "连接电脑"}</Button>
		</>}
		{error && <ErrorBox text={error} />}
	</div>;
}
