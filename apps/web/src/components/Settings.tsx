import { approveDevice, setDeviceOwner, startDevicePair } from "../device-access";
import { Bell, CheckCircle2, Copy, Info, Loader2, QrCode, Smartphone, Trash2, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { copyText } from "../clipboard";
import { useStore } from "../store";
import { AppearanceTab } from "./AppearanceTab";
import { MemorySettings, SkillsTab } from "./SkillsTab";
import { ExtensionsTab } from "./ExtensionsTab";
import { HostControlSettings } from "./HostControl";
import { ChannelsSettings } from "./Channels";
import { EmailSettings } from "./Email";
import { DesktopSettings } from "./DesktopSettings";
import type { Device, PermCheck } from "../types";
import { ModelServicesPanel } from "./ModelServices";
import { SETTINGS_ALIAS, SettingsShell } from "./SettingsShell";
import { Badge, Button, cx, fmtTime, Help, Input, useConfirm } from "./ui";
import { Downloads } from "./Downloads";
import { AppUpdate } from "./AppUpdate";
import { PetSettings } from "./PetSettings";
import { UsageTab } from "./Usage";
import { VoiceSettings } from "./VoiceSettings";
import { ChatSettings } from "./ChatSettings";
import { EgressProxySettings } from "./EgressProxySettings";

export default function Settings() {
	const raw = useStore((s) => s.settings);
	const settings = raw ? (SETTINGS_ALIAS[raw] ?? raw) : raw;
	return (
		<SettingsShell activeKey={settings} onSelect={(k) => useStore.getState().set({ settings: k })} onClose={() => useStore.getState().set({ settings: null })}>
			{settings === "models" && <ModelsTab />}
			{settings === "voice" && <VoiceSettings />}
			{settings === "chat" && <ChatSettings />}
			{settings === "usage" && <UsageTab />}
			{settings === "skills" && <SkillsTab />}
			{settings === "extensions" && (
				<>
					<ExtensionsTab />
					<div className="mt-6 space-y-3"><Downloads group="MCP 服务" /><Downloads group="Pi 扩展包" /></div>
				</>
			)}
			{settings === "memory" && <MemorySettings />}
			{settings === "computer" && (
				<>
					<DesktopSettings />
					<div className="mt-6"><Downloads group="助理电脑" /></div>
				</>
			)}
			{settings === "host" && (
				<>
					<HostControlSettings />
					<div className="mt-6"><Downloads group="操作这台电脑" /></div>
				</>
			)}
			{settings === "egress" && <EgressProxySettings />}
			{settings === "channels" && (
				<>
					<ChannelsSettings />
					<div className="mt-6"><Downloads group="渠道" /></div>
				</>
			)}
			{settings === "email" && <EmailSettings />}
			{settings === "remote" && (
				<>
					<RemoteTab />
					<div className="mt-6"><Downloads group="远程访问" /></div>
				</>
			)}
			{settings === "entry" && <EntryTab />}
			{settings === "appearance" && <AppearanceTab />}
			{settings === "pet" && <PetSettings />}
			{settings === "downloads" && (
				<div className="space-y-4">
					<div className="flex items-center gap-1.5 text-sm text-mut">
						<span>App 用到的组件、模型和安装包，大多数在用到时自动下载并校验。</span>
						<Help>App 用到的组件、模型和安装包。大多数在用到时自动下载，校验后保存在本机数据目录。</Help>
					</div>
					<Downloads empty="暂无需要下载的组件" />
				</div>
			)}
			{settings === "about" && <AboutTab />}
		</SettingsShell>
	);
}

/** 小节标题：详细说明收进「?」里（悬停 / 点按查看），正文保持简洁 */
const H = ({ children, desc }: { children: React.ReactNode; desc?: React.ReactNode }) => (
	<div className="mb-3 flex min-w-0 items-center gap-1.5 font-semibold">
		<span className="min-w-0 truncate">{children}</span>
		{desc && <Help>{desc}</Help>}
	</div>
);

function ModelsTab() {
	return <ModelServicesPanel />;
}

function RemoteTab() {
	const system = useStore((s) => s.system)!;
	const [pair, setPair] = useState<{ url: string; directUrl: string; shortCode: string; qr: string; expiresAt: number; viaEntry: boolean; remote: boolean; preApproved?: boolean } | null>(null);
	const [preApproved, setPreApproved] = useState(false);
	const [pairOwner, setPairOwner] = useState(false);
	const [devices, setDevices] = useState<Device[]>([]);
	const [left, setLeft] = useState(0);
	const [pushState, setPushState] = useState<string>(typeof Notification !== "undefined" ? Notification.permission : "unsupported");
	const [ownerErr, setOwnerErr] = useState("");
	const [confirmDlg, askConfirm] = useConfirm();
	const loadDevices = () => api<Device[]>("/api/devices").then(setDevices);
	useEffect(() => {
		void loadDevices();
		const off = useStore.subscribe((s, p) => s.pendingDevices !== p.pendingDevices && void loadDevices());
		const i = setInterval(() => void loadDevices(), 5000);
		return () => (off(), clearInterval(i));
	}, []);
	useEffect(() => {
		if (!pair) return;
		const i = setInterval(() => setLeft(Math.max(0, Math.round((pair.expiresAt - Date.now()) / 1000))), 1000);
		return () => clearInterval(i);
	}, [pair]);
	const tun = system.tunnel;
	const toggle = (v: boolean) => api("/api/settings", { method: "PUT", json: { remoteEnabled: v } }).then(() => useStore.getState().loadSystem());
	const enablePush = async () => {
		try {
			const perm = await Notification.requestPermission();
			setPushState(perm);
			if (perm !== "granted") return;
			const reg = await navigator.serviceWorker.ready;
			const { publicKey } = await api("/api/push/key");
			const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (publicKey.length % 4)) % 4)), (c) => c.charCodeAt(0));
			const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
			await api("/api/push/subscribe", { method: "POST", json: sub.toJSON() });
			setPushState("subscribed");
		} catch (e) {
			setPushState(`失败：${e instanceof Error ? e.message : e}`);
		}
	};
	return (
		<div className="space-y-6">
			{confirmDlg}
			<div className="grid grid-cols-1 gap-5 lg:grid-cols-2 lg:items-start">
				<div className="space-y-5">
					<section>
						<H desc="开启后，手机在任何网络（4G/5G、外面的 Wi-Fi）下都能连回这台电脑。使用内置加密隧道，无需任何网络设置。">远程访问</H>
						<div className="flex items-center gap-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
							<div className="min-w-0 flex-1 text-sm">
								<div className="flex flex-wrap items-center gap-2">
									状态：
									<Badge tone={tun.state === "online" ? "green" : tun.state === "off" ? "zinc" : tun.state === "starting" || tun.state === "downloading" ? "accent" : tun.state === "cooldown" ? "amber" : "red"}>
										{{ off: "已关闭", downloading: "正在准备隧道组件…", starting: "正在建立隧道…", online: "在线", error: "异常", cooldown: "限流冷却中", missing: "缺少隧道组件" }[tun.state] ?? tun.state}
									</Badge>
									{tun.enabled && <Badge tone={tun.mode === "named" ? "green" : "zinc"}>{tun.mode === "named" ? "固定地址" : "临时地址"}</Badge>}
									{tun.state === "online" && tun.mode === "quick" && <Badge tone={tun.rendezvous.state === "ok" ? "green" : "amber"}>{tun.rendezvous.state === "ok" ? "入口已同步" : "入口未同步"}</Badge>}
								</div>
								{tun.url && <div className="mt-1 truncate text-xs text-zinc-500">{tun.url}</div>}
								{tun.error && <div className={cx("mt-1 text-xs", tun.state === "cooldown" || tun.state === "downloading" ? "text-amber-600" : "text-red-500")}>{tun.error}</div>}
								{tun.enabled && tun.mode === "quick" && tun.named.check && !tun.named.check.ok && (
									<div className="mt-1 text-xs text-zinc-500">
										当前用的是临时地址（会变）。想要固定地址：{tun.named.check.hint}{" "}
										<button className="text-accent underline" onClick={() => useStore.getState().set({ settings: "entry" })}>去设置</button>
									</div>
								)}
								{tun.rendezvous.state === "error" && <div className="mt-1 text-xs text-amber-600">入口域名同步失败（{tun.rendezvous.error}），二维码将使用直连地址。</div>}
							</div>
							{system.local && tun.enabled && (tun.state === "error" || tun.state === "cooldown" || tun.state === "missing") && (
								<Button
									variant="outline"
									onClick={async () => {
										if (tun.state === "cooldown" && !(await askConfirm({ title: "现在正处于 Cloudflare 限流冷却期", body: "立即重试很可能再次被限流、冷却时间会更长。仍然重试？", ok: "仍然重试", danger: true }))) return;
										void api("/api/remote/tunnel/retry", { method: "POST" });
									}}
								>
									重新连接
								</Button>
							)}
							{system.local && (
								<Button variant={tun.enabled ? "outline" : "primary"} onClick={() => toggle(!tun.enabled)}>
									{tun.enabled ? "关闭" : "开启"}
								</Button>
							)}
						</div>
					</section>
					<section>
						<H desc="审批请求、后台任务完成时通知这台设备。iPhone 需先“添加到主屏幕”。">通知</H>
						<Button variant="outline" onClick={enablePush} disabled={pushState === "subscribed" || pushState === "unsupported"}>
							<Bell size={15} /> {pushState === "subscribed" ? "已开启通知" : pushState === "unsupported" ? "此浏览器不支持" : "在这台设备上开启通知"}
						</Button>
						{pushState.startsWith("失败") && <div className="mt-1 text-xs text-red-500">{pushState}</div>}
					</section>
				</div>
				{system.local && (
					<section className="rounded-xl border border-line bg-card p-4">
						<H desc="手机扫码，或在另一台电脑复制链接粘贴连接，再在这里批准。配对链接 5 分钟内有效、只能用一次。">配对新设备</H>
						{pair && left > 0 ? (
							<div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
								<img src={pair.qr} alt="配对二维码" className="h-44 w-44 shrink-0 rounded-lg bg-white p-2" />
								<div className="min-w-0 flex-1 space-y-2 text-sm">
									<div>
										{left} 秒后失效 · {pair.viaEntry ? "通过入口域名" : pair.remote ? "隧道直连" : "仅本机网络（未开启远程访问）"}
										{pair.preApproved && <span className="ml-1 text-amber-600">· 扫码即通过，无需确认</span>}
									</div>
									<div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-800/50" data-testid="pair-short-code-box">
										<div className="text-xs text-zinc-500">配对码（手机主屏 App 里输入，和二维码同时有效、只能用一次）</div>
										<div className="mt-1 flex items-center gap-2">
											<span className="select-all font-mono text-2xl font-semibold tracking-[0.2em]" data-testid="pair-short-code">{pair.shortCode}</span>
											<Button variant="ghost" size="icon" onClick={() => void copyText(pair.shortCode)} aria-label="复制配对码">
												<Copy size={15} />
											</Button>
										</div>
										<div className="mt-1 text-xs text-zinc-500">iPhone「添加到主屏幕」后，主屏 App 和 Safari 不共享登录，打开 App 时输入这个码即可。</div>
									</div>
									<div className="flex gap-2">
										<Input readOnly value={pair.url} />
										<Button variant="outline" onClick={() => void copyText(pair.url)}><Copy size={15} />复制配对链接</Button>
									</div>
									{!pair.remote && <div className="text-xs text-amber-600">提示：先开启远程访问，手机才能在外网扫码连接。</div>}
								</div>
							</div>
						) : (
							<div className="space-y-3">
								<label className="flex items-start gap-2 text-sm">
									<input type="checkbox" className="mt-0.5 accent-[var(--acc)]" checked={preApproved} onChange={(e) => { setPreApproved(e.target.checked); if (!e.target.checked) setPairOwner(false); }} data-testid="pre-approved" />
									<span>
										扫码后无需在电脑上确认
										<span className="block text-xs text-mut2">二维码是一次性钥匙，请勿发给别人。 <Help>适合人不在电脑旁时（比如把二维码截图发给自己的手机）。5 分钟内有效、只能用一次。</Help></span>
									</span>
								</label>
								{preApproved && <label className="ml-6 flex items-start gap-2 text-sm"><input type="checkbox" checked={pairOwner} onChange={e => setPairOwner(e.target.checked)} data-testid="pre-approved-owner" /><span>同时授予完全控制（等同本机）<span className="block text-xs text-mut">可改全部设置，仅为你信任的设备开启。</span></span></label>}
								<Button variant="primary" onClick={async () => { setOwnerErr(""); try { const p = await startDevicePair(preApproved, pairOwner); setPair(p); setLeft(Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000))); } catch (e) { setOwnerErr(String(e)); } }}>
									<QrCode size={16} /> 生成配对二维码
								</Button>
							</div>
						)}
					</section>
				)}
			</div>
			<section>
				<H desc="已配对的设备可以随时访问助理。丢失设备时请立即移除。">已配对设备</H>
				<div className="grid max-h-80 grid-cols-1 gap-2 overflow-y-auto lg:grid-cols-2">
					{devices.length === 0 && <div className="text-sm text-zinc-500 lg:col-span-2">还没有配对的设备</div>}
					{devices.map((d) => (
						<div key={d.id} className="flex flex-wrap items-center gap-3 rounded-lg bg-zinc-50 px-3 py-2 text-sm dark:bg-zinc-800/50">
							<Smartphone size={16} className="text-zinc-400" />
							<div className="min-w-0 flex-1">
								<div className="truncate font-medium">
									{d.name} {d.id === system.deviceId && <Badge tone="accent">本设备</Badge>} {!!d.owner && <Badge tone="accent">完全控制</Badge>} {d.status === "pending" && <Badge tone="amber">待确认</Badge>}
								</div>
								<div className="text-xs text-zinc-500">{d.last_seen_at ? `最近使用 ${fmtTime(d.last_seen_at)}` : `添加于 ${fmtTime(d.created_at)}`}</div>
							</div>
							{system.local && d.status === "pending" && (
								<div className="flex flex-wrap gap-1">{[false, true].map(owner => <Button key={String(owner)} size="sm" variant="outline" onClick={async () => { setOwnerErr(""); try { await approveDevice(d.id, owner); await loadDevices(); } catch (e) { setOwnerErr(String(e)); } }} data-testid={owner ? "device-approve-owner" : "device-approve"}>{owner ? "完全控制批准" : "批准"}</Button>)}</div>
							)}
							{system.local && d.status === "active" && (
								<Button size="sm" variant="ghost" title="完全控制等同在本机操作，可改所有设置、批准新设备" onClick={async () => {
									setOwnerErr("");
									try {
										await setDeviceOwner(d.id, !d.owner);
									} catch (e) {
										setOwnerErr(e instanceof Error ? e.message : String(e));
									}
									void loadDevices();
								}} data-testid="device-owner">
									{d.owner ? "取消完全控制" : "授予完全控制"}
								</Button>
							)}
							{(system.local || d.id === system.deviceId) && (
								<Button
									variant="ghost"
									size="icon"
									onClick={async () => {
										const self = d.id === system.deviceId;
										const ok = await askConfirm({
											title: `移除设备「${d.name}」？`,
											body: self ? "这台设备会立刻退出登录，之后需要重新配对才能访问。" : "这台设备会立刻失去访问权限，如需再使用要重新配对。",
											ok: "移除",
											danger: true,
										});
										if (!ok) return;
										setOwnerErr("");
										try {
											await api(`/api/devices/${d.id}`, { method: "DELETE" });
											await loadDevices();
										} catch (e) {
											setOwnerErr(e instanceof Error ? e.message : String(e));
										}
									}}
									aria-label="移除设备"
									data-testid={`device-remove-${d.id}`}
								>
									<Trash2 size={15} />
								</Button>
							)}
						</div>
					))}
				</div>
				{ownerErr && <div className="mt-1 text-xs text-red-500" data-testid="device-owner-error">{ownerErr}</div>}
			</section>
		</div>
	);
}

type CfStep = { step: string; state: "running" | "ok" | "error"; detail?: string };
function EntryTab() {
	const system = useStore((s) => s.system)!;
	const steps = useStore((s) => s.cloudflareSteps);
	const [st, setSt] = useState<{ configured: boolean; hasToken: boolean; config: { hostname: string; zone: string; subdomain: string; deployedAt: number } | null } | null>(null);
	const [zone, setZone] = useState("");
	const [sub, setSub] = useState("assistant");
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const [confirmDlg, askConfirm] = useConfirm();
	const load = () =>
		api("/api/remote/cloudflare")
			.then((r) => {
				setSt(r);
				if (r.config) (setZone(r.config.zone), setSub(r.config.subdomain));
			})
			.catch(() => setSt(null));
	useEffect(() => {
		void load();
	}, []);
	const deploy = async () => {
		setBusy(true);
		setErr("");
		useStore.setState({ cloudflareSteps: [] });
		try {
			await api("/api/remote/cloudflare/deploy", { method: "POST", json: { zone, subdomain: sub, token: token || undefined } });
			setToken("");
			await load();
			await useStore.getState().loadSystem();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const remove = async () => {
		if (!(await askConfirm({ title: "删除远程入口？", body: "会解绑域名并删除 Worker，本机保存的 Token 也会清除。", ok: "删除", danger: true }))) return;
		await api("/api/remote/cloudflare", { method: "DELETE" });
		await load();
		await useStore.getState().loadSystem();
	};
	if (!system.local) return <p className="text-sm text-zinc-500">远程入口只能在电脑上设置。</p>;
	return (
		<div className="space-y-5">
			{confirmDlg}
			<NamedTunnelSection defaultZone={zone} hasToken={!!st?.hasToken} />
			<div className="border-t border-line" />
			<H desc="备选（没有给 Token 隧道/DNS 权限时用）。用你自己的域名做一个固定网址：手机扫一次码，以后在任何网络下都能打开，电脑的隧道地址变了也会自动找到。部署在你自己的 Cloudflare 账号里，只交换“电脑现在在哪个地址”，不经手任何聊天内容。">入口页（Rendezvous）</H>
			{st?.config && (
				<div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm dark:border-emerald-900 dark:bg-emerald-950/30">
					<CheckCircle2 size={16} className="text-emerald-600" /> 已部署：
					<a className="font-medium text-accent" href={`https://${st.config.hostname}`} target="_blank" rel="noreferrer">
						https://{st.config.hostname}
					</a>
					<span className="text-xs text-zinc-500">{new Date(st.config.deployedAt).toLocaleString()}</span>
					<Button size="sm" variant="ghost" className="ml-auto text-red-600" onClick={remove} data-testid="entry-remove">
						<Trash2 size={14} /> 删除
					</Button>
				</div>
			)}
			<div className="grid gap-3 sm:grid-cols-2">
				<label className="space-y-1">
					<span className="text-xs font-medium text-zinc-500">你的域名（已托管在 Cloudflare）</span>
					<Input placeholder="example.com" value={zone} onChange={(e) => setZone(e.target.value)} />
				</label>
				<label className="space-y-1">
					<span className="text-xs font-medium text-zinc-500">子域名</span>
					<div className="flex items-center gap-1.5">
						<Input value={sub} onChange={(e) => setSub(e.target.value)} />
						<span className="shrink-0 text-xs text-zinc-400">.{zone || "example.com"}</span>
					</div>
				</label>
			</div>
			<label className="block space-y-1">
				<span className="text-xs font-medium text-zinc-500">Cloudflare API Token</span>
				<Input type="password" autoComplete="off" placeholder={st?.hasToken ? "已加密保存在本机，留空则沿用" : "在 Cloudflare 控制台 → 我的个人资料 → API 令牌 创建"} value={token} onChange={(e) => setToken(e.target.value)} />
				<span className="block text-xs leading-relaxed text-zinc-500">
					创建令牌时选择模板「编辑 Cloudflare Workers」，区域资源选你的域名即可。Token 只加密保存在这台电脑，只发给 api.cloudflare.com。
				</span>
			</label>
			<div className="flex items-center gap-2">
				<Button variant="primary" disabled={busy || !zone || !sub || (!token && !st?.hasToken)} onClick={deploy}>
					{busy && <Loader2 size={14} className="animate-spin" />} {st?.config ? "重新部署 / 更新" : "一键部署"}
				</Button>
				{err && <span className="text-sm text-red-600">{err}</span>}
			</div>
			{steps.length > 0 && (
				<ul className="space-y-1 rounded-xl border border-zinc-200 p-3 text-sm dark:border-zinc-800">
					{steps.map((x) => (
						<li key={x.step} className="flex items-start gap-2">
							{x.state === "running" ? <Loader2 size={15} className="mt-0.5 animate-spin text-accent" /> : x.state === "ok" ? <CheckCircle2 size={15} className="mt-0.5 text-emerald-500" /> : <XCircle size={15} className="mt-0.5 text-red-500" />}
							<span>
								{x.step}
								{x.detail && <span className="ml-1.5 break-all text-xs text-zinc-500">{x.detail}</span>}
							</span>
						</li>
					))}
				</ul>
			)}
			<div className="rounded-xl bg-zinc-50 p-3 text-xs leading-relaxed text-zinc-500 dark:bg-zinc-800/50">
				<div className="mb-1 font-medium text-zinc-600 dark:text-zinc-300">Cloudflare 免费套餐额度（个人使用远远够用）</div>
				Workers：每天 10 万次请求、每次 10ms CPU；KV：每天 10 万次读取、1000 次写入、1 GB 存储；静态资源（PWA 外壳）请求免费且不限量；自定义域名与 HTTPS 证书免费。平时每次打开只读 1 次 KV，地址变化时才写 1 次。
				<div className="mt-2 font-medium text-zinc-600 dark:text-zinc-300">没有域名？</div>
				也能用：「远程访问与设备」里打开远程访问会得到一个临时链接（*.trycloudflare.com），每次电脑重启地址会变，需要重新扫码；或者只在同一 Wi‑Fi 下使用。
			</div>
		</div>
	);
}

type NamedInfo = { config: { zone: string; subdomain: string; hostname: string; tunnelId: string; tunnelName: string; createdAt: number } | null; mode: string; zone: string | null; subdomain: string; hasToken: boolean };
/** 固定地址（命名隧道）：推荐方式。地址永远不变，二维码直接指向它，不需要 Rendezvous，也不受临时隧道 429 限流影响。 */
function NamedTunnelSection({ defaultZone, hasToken }: { defaultZone: string; hasToken: boolean }) {
	const steps = useStore((s) => s.tunnelSteps);
	const [info, setInfo] = useState<NamedInfo | null>(null);
	const [zone, setZone] = useState("");
	const [sub, setSub] = useState("pi");
	const [token, setToken] = useState("");
	const [check, setCheck] = useState<PermCheck | null>(null);
	const [busy, setBusy] = useState<"" | "check" | "setup" | "remove">("");
	const [err, setErr] = useState("");
	const [confirmDlg, askConfirm] = useConfirm();
	const load = () =>
		api<NamedInfo>("/api/remote/named").then((r) => {
			setInfo(r);
			setZone((z) => z || r.config?.zone || r.zone || defaultZone || "");
			setSub(r.config?.subdomain || r.subdomain || "pi");
		});
	useEffect(() => {
		void load();
	}, [defaultZone]);
	const run = async (kind: "check" | "setup" | "remove", fn: () => Promise<unknown>) => {
		setBusy(kind);
		setErr("");
		try {
			await fn();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy("");
		}
	};
	const doCheck = () => run("check", async () => setCheck(await api<PermCheck>("/api/remote/named/check", { method: "POST", json: { zone, token: token || undefined } })));
	const doSetup = () =>
		run("setup", async () => {
			useStore.setState({ tunnelSteps: [] });
			await api("/api/remote/named", { method: "POST", json: { zone, subdomain: sub, token: token || undefined } });
			setToken("");
			setCheck(null);
			await load();
		});
	const doRemove = async () => {
		if (!(await askConfirm({ title: "删除固定地址？", body: "会删除 Cloudflare 里的隧道和这条 DNS 记录，之后改用临时地址。已配对的手机需要重新扫码。", ok: "删除", danger: true }))) return;
		void run("remove", async () => (await api("/api/remote/named", { method: "DELETE" }), await load()));
	};
	const tokenKnown = hasToken || info?.hasToken;
	const perm = (ok: boolean | null, label: string) => (
		<li className="flex items-center gap-2">
			{ok === true ? <CheckCircle2 size={14} className="text-emerald-500" /> : ok === false ? <XCircle size={14} className="text-red-500" /> : <Info size={14} className="text-zinc-400" />}
			{label}
		</li>
	);
	return (
		<section className="space-y-4" data-testid="named-tunnel">
			{confirmDlg}
			<H desc="推荐。在你自己的 Cloudflare 账号里建一条专属隧道，手机访问地址永远不变（例如 https://pi.example.com），扫一次码长期可用；不需要上面的临时链接，也不会遇到临时隧道的 429 限流。只要你开启了远程访问并且 Token 权限足够，会自动优先使用。">
				固定地址（推荐）
			</H>
			{info?.config ? (
				<div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm dark:border-emerald-900 dark:bg-emerald-950/30">
					<CheckCircle2 size={16} className="text-emerald-600" /> 已设置：
					<a className="font-medium text-accent" href={`https://${info.config.hostname}`} target="_blank" rel="noreferrer">
						https://{info.config.hostname}
					</a>
					<span className="text-xs text-zinc-500">隧道 {info.config.tunnelName}</span>
					<Button size="sm" variant="ghost" className="ml-auto text-red-600" disabled={!!busy} onClick={doRemove} data-testid="named-remove">
						{busy === "remove" ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} 删除
					</Button>
				</div>
			) : (
				<>
					<div className="grid gap-3 sm:grid-cols-2">
						<label className="space-y-1">
							<span className="text-xs font-medium text-zinc-500">你的域名（已托管在 Cloudflare）</span>
							<Input placeholder="example.com" value={zone} onChange={(e) => setZone(e.target.value)} />
						</label>
						<label className="space-y-1">
							<span className="text-xs font-medium text-zinc-500">子域名</span>
							<div className="flex items-center gap-1.5">
								<Input value={sub} onChange={(e) => setSub(e.target.value)} />
								<span className="shrink-0 text-xs text-zinc-400">.{zone || "example.com"}</span>
							</div>
						</label>
					</div>
					<label className="block space-y-1">
						<span className="text-xs font-medium text-zinc-500">Cloudflare API Token</span>
						<Input type="password" autoComplete="off" placeholder={tokenKnown ? "已加密保存在本机（与远程入口共用），留空则沿用" : "在 Cloudflare 控制台 → 我的个人资料 → API 令牌 创建"} value={token} onChange={(e) => setToken(e.target.value)} />
					</label>
					<div className="rounded-xl bg-zinc-50 p-3 text-xs leading-relaxed text-zinc-600 dark:bg-zinc-800/50 dark:text-zinc-300">
						<div className="mb-1 font-medium">Token 需要这些权限（可以在已有 Token 上「编辑」添加，Token 字符串不变）：</div>
						<ul className="space-y-0.5">
							{perm(check ? check.tunnelEdit ?? (check.tunnelRead ? null : false) : null, "账户 › Cloudflare Tunnel › 编辑（Account › Cloudflare Tunnel › Edit）")}
							{perm(check ? check.dnsRead : null, "区域 › DNS › 编辑（Zone › DNS › Edit）—— 区域资源选你的域名")}
							{perm(check ? check.zoneRead : null, "区域 › 区域 › 读取（Zone › Zone › Read）——「编辑 Cloudflare Workers」模板已包含")}
						</ul>
						<div className="mt-1.5 text-zinc-500">注意：「编辑 Cloudflare Workers」模板默认不含前两项。检查权限时会临时创建并立即删除一个测试隧道。</div>
					</div>
					{check && <div className={cx("text-sm", check.ok ? "text-emerald-600" : "text-amber-600")}>{check.ok ? "权限齐全，可以创建固定地址。" : check.hint}</div>}
					<div className="flex flex-wrap items-center gap-2">
						<Button variant="outline" disabled={!!busy || !zone || (!token && !tokenKnown)} onClick={doCheck}>
							{busy === "check" && <Loader2 size={14} className="animate-spin" />} 检查权限
						</Button>
						<Button variant="primary" disabled={!!busy || !zone || !sub || (!token && !tokenKnown)} onClick={doSetup}>
							{busy === "setup" && <Loader2 size={14} className="animate-spin" />} 创建固定地址
						</Button>
					</div>
				</>
			)}
			{err && <div className="text-sm text-red-600">{err}</div>}
			{steps.length > 0 && !info?.config && (
				<ul className="space-y-1 rounded-xl border border-zinc-200 p-3 text-sm dark:border-zinc-800">
					{steps.map((x) => (
						<li key={x.step} className="flex items-start gap-2">
							{x.state === "running" ? <Loader2 size={15} className="mt-0.5 animate-spin text-accent" /> : x.state === "ok" ? <CheckCircle2 size={15} className="mt-0.5 text-emerald-500" /> : <XCircle size={15} className="mt-0.5 text-red-500" />}
							<span>
								{x.step}
								{x.detail && <span className="ml-1.5 break-all text-xs text-zinc-500">{x.detail}</span>}
							</span>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

export function AboutTab() {
	const system = useStore((s) => s.system);
	useEffect(() => {
		void useStore.getState().loadSystem(true).catch(() => {});
	}, []);
	if (!system) return null;
	const setSandbox = (v: string) => api("/api/settings", { method: "PUT", json: { sandbox: v } }).then(() => useStore.getState().loadSystem());
	const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (
		<div className="flex gap-4 border-b border-zinc-100 py-2 text-sm dark:border-zinc-800">
			<div className="w-28 shrink-0 text-zinc-500">{k}</div>
			<div className="min-w-0 flex-1 break-all">{v}</div>
		</div>
	);
	return (
		<div className="space-y-6">
			<AppUpdate />
			<section>
				<H>系统</H>
				<Row k="Pi 版本" v={<span className={system.pi.compatible ? "" : "text-amber-600"}>{system.pi.message}</span>} />
				<Row k="服务 ID" v={<code className="text-xs">{system.serverId}</code>} />
				<Row k="凭据存储" v={{ "macos-keychain": "macOS 钥匙串 + AES-256-GCM", "windows-dpapi": "Windows DPAPI + AES-256-GCM", file: "本地密钥文件 + AES-256-GCM" }[system.credentialBackend] ?? system.credentialBackend} />
				<Row k="工作区" v={<code className="text-xs">{system.workspaceRoot}</code>} />
				{system.mock && <Row k="开发模式" v={<Badge tone="amber">Mock 模型已启用</Badge>} />}
			</section>
			<section>
				<H desc="工作区模式：助理在专属目录里工作，危险操作靠审批兜底。Docker 模式：在容器里运行命令，隔离更强（需要安装 Docker）。">沙箱</H>
				<div className="flex flex-wrap gap-2">
					<Button variant={system.sandbox.preference !== "docker" ? "primary" : "outline"} onClick={() => setSandbox("workspace")}>
						工作区目录
					</Button>
					<Button variant={system.sandbox.preference === "docker" ? "primary" : "outline"} disabled={!system.sandbox.dockerAvailable} onClick={() => setSandbox("docker")}>
						Docker 容器{system.sandbox.dockerAvailable ? "" : "（未检测到 Docker）"}
					</Button>
				</div>
				<div className="mt-1 text-xs text-zinc-500">当前生效：{system.sandbox.mode === "docker" ? "Docker 容器" : "工作区目录"}（新对话轮次生效）</div>
			</section>
		</div>
	);
}
