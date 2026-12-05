import { Monitor, Smartphone } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { approveDevice, devicePlatformLabel } from "../device-access";
import { useStore } from "../store";
import { Button, ErrorBox, Modal } from "./ui";

/** 对方申请连接：只有明确选择完全控制才传 owner:true。 */
export default function DeviceApproval() {
	const { pendingDevices, set } = useStore();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const d = pendingDevices[0];
	const close = () => { set({ pendingDevices: useStore.getState().pendingDevices.filter(x => x.id !== d.id) }); setError(""); };
	if (!d) return null;
	const act = async (owner: boolean | null) => {
		setBusy(true); setError("");
		try {
			if (owner === null) await api(`/api/devices/${encodeURIComponent(d.id)}/reject`, { method: "POST" });
			else await approveDevice(d.id, owner);
			close();
		} catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); }
		finally { setBusy(false); }
	};
	const platform = devicePlatformLabel(d.platform);
	return <Modal open onClose={() => !busy && close()} title="新设备请求连接">
		<div className="space-y-4 p-5 text-center">
			{platform === "手机端" ? <Smartphone size={40} className="mx-auto text-accent" /> : <Monitor size={40} className="mx-auto text-accent" />}
			<div><div className="break-words font-semibold">{d.name}</div><div className="text-sm text-mut">{platform} · {d.platform}</div></div>
			<p className="text-sm text-mut">日常使用可访问助理和对话。完全控制等同在这台电脑本地操作，可改全部设置。只批准你信任的设备。</p>
			{error && <ErrorBox text={error} />}
			<div className="flex flex-wrap justify-center gap-2">
				<Button disabled={busy} variant="outline" onClick={() => void act(null)}>拒绝</Button>
				<Button disabled={busy} variant="primary" onClick={() => void act(false)}>允许（日常使用）</Button>
				<Button disabled={busy} variant="outline" onClick={() => void act(true)}>允许并授予完全控制</Button>
			</div>
		</div>
	</Modal>;
}
