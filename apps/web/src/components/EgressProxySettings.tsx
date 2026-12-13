/**
 * 设置 › 连接 › 「固定代理」独立工作台页面：
 * - 统一管理多条独享固定代理 IP（HTTP / HTTPS / SOCKS5），配置一次即可在 Claude Code 与反重力（含多账号）选用；
 * - 附清晰纯 IP 防泄露提醒（避免连代理前触发本地 DNS 解析）、隐私隐去 IP 开关、节点增删改/体检/锁定与行内删除确认。
 */
import { CheckCircle2, Eye, EyeOff, Info, Plus, RefreshCw, Shield } from "lucide-react";
import { useId, useState } from "react";
import {
	deleteProxyNode,
	friendlyEgressError,
	lockProxyNode,
	maskIpAddress,
	probeProxyNode,
	type EgressChannel,
	type EgressSnapshot,
	type PoolProbeResult,
	type PublicProxyNode,
} from "../egress-api";
import { useEgressPoolSync } from "./EgressChannelSection";
import { EgressProxyNodeCard } from "./EgressProxyNodeCard";
import { EgressProxyNodeForm } from "./EgressProxyNodeForm";
import { Badge, Button } from "./ui";

/** 只读工具出口绑定总览：仅复用 /api/egress 既有快照数据，绝不新增请求或自动发起网络体检。 */
function EgressBindingsOverview({ snapshot, hideIp }: { snapshot: EgressSnapshot; hideIp: boolean }) {
	const proxyById = new Map(snapshot.proxies.map((p) => [p.id, p]));
	const activeSet = new Set(snapshot.activeProxyIds ?? []);
	const rows: Array<{ key: EgressChannel; name: string }> = [
		{ key: "claude", name: "Claude Code" },
		{ key: "antigravity", name: "Antigravity（反重力）" },
	];
	return (
		<section className="space-y-2.5 rounded-2xl border border-line bg-card p-4" data-testid="egress-bindings-overview">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-xs font-semibold text-fg">当前工具出口绑定总览</span>
				<span className="text-[11px] text-mut2">仅展示已保存绑定与最近体检记录，不会自动探测网络</span>
			</div>
			<div className="grid gap-2.5 sm:grid-cols-2">
				{rows.map(({ key, name }) => {
					const binding = snapshot.bindings?.[key];
					const enabled = Boolean(binding?.enabled);
					const proxyId = binding?.proxyId ?? null;
					const node = proxyId ? proxyById.get(proxyId) ?? null : null;
					const probe = proxyId ? snapshot.probes?.[proxyId] ?? null : null;
					const bridgeRunning = Boolean(proxyId && activeSet.has(proxyId));
					const probeOk = probe ? (key === "claude" ? probe.claudeOk : probe.antigravityOk) : null;
					const lockedIpText = node?.lockedIp ? (hideIp ? maskIpAddress(node.lockedIp) : node.lockedIp) : null;
					const hostDisplay = node ? `${hideIp ? maskIpAddress(node.host) : node.host}:${node.port}` : "";
					const accountCount = key === "antigravity" ? Object.keys(snapshot.bindings?.antigravity?.accountProxyIds ?? {}).length : 0;
					return (
						<div key={key} className="space-y-1.5 rounded-xl border border-line bg-bg/60 p-3" data-testid={`egress-overview-${key}`}>
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-semibold text-fg">{name}</span>
								<Badge tone={enabled && node ? "green" : enabled ? "amber" : "zinc"}>
									{enabled ? (node ? "已启用" : "待选代理") : "未启用"}
								</Badge>
								{bridgeRunning && <Badge tone="green">代理桥运行中</Badge>}
								{enabled && probeOk === false && <Badge tone="red">拦截风险</Badge>}
							</div>
							<div className="space-y-0.5 text-[11.5px] text-mut">
								<div className="truncate">
									绑定代理：{node ? `${node.name || node.host}（${hostDisplay}）` : proxyId ? "所选代理已删除" : "未指定"}
								</div>
								<div>
									出口锁定：{!binding?.lockExitIp ? "未开启" : lockedIpText ? `已锁定 ${lockedIpText}` : "已开启 · 待锁定出口 IP"}
								</div>
								<div>
									最近状态：{!probe ? "尚未体检" : probeOk ? `体检通过${probe.country ? ` · ${probe.country}` : ""}` : `存在拦截风险${probe.blockReasons?.length ? `（${probe.blockReasons[0]}）` : ""}`}
								</div>
								{accountCount > 0 && <div className="text-mut2">另有 {accountCount} 个账号单独绑定代理</div>}
							</div>
						</div>
					);
				})}
			</div>
		</section>
	);
}

export function EgressProxySettings() {
	const [notice, setNotice] = useState("");
	const [hideIp, setHideIp] = useState(false);
	const [formMode, setFormMode] = useState<"closed" | "create" | PublicProxyNode>("closed");
	const [busyNode, setBusyNode] = useState<{ id: string; op: "probe" | "lock" | "delete" } | null>(null);
	const [nodeErrors, setNodeErrors] = useState<Record<string, string>>({});

	const hideSwitchId = useId();
	const { snapshot, setSnapshot, loading, loadErr, mountedRef, load } = useEgressPoolSync({});

	const setNodeErr = (id: string, msg: string) => {
		setNodeErrors((cur) => (msg ? { ...cur, [id]: msg } : Object.fromEntries(Object.entries(cur).filter(([k]) => k !== id))));
	};

	const handleProbeNode = async (node: PublicProxyNode) => {
		if (busyNode) return;
		setBusyNode({ id: node.id, op: "probe" });
		setNodeErr(node.id, "");
		setNotice("");
		try {
			const res = await probeProxyNode(node.id);
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? { ...cur, probes: { ...cur.probes, [node.id]: res.result } } : cur));
			setNotice(res.result.ok
				? `「${node.name || node.host}」体检通过，Claude 与 Google 均可达。`
				: `「${node.name || node.host}」已完成体检，请留意拦截或受限提示。`);
			void load();
		} catch (e) {
			if (mountedRef.current) setNodeErr(node.id, friendlyEgressError(e, "probeProxy"));
		} finally {
			if (mountedRef.current) setBusyNode(null);
		}
	};

	const handleLockNode = async (node: PublicProxyNode, probe: PoolProbeResult | null) => {
		if (busyNode) return;
		setBusyNode({ id: node.id, op: "lock" });
		setNodeErr(node.id, "");
		setNotice("");
		try {
			const req = probe?.exitIp
				? { ip: probe.exitIp, country: probe.country, region: probe.region, timezone: probe.timezone }
				: { ip: null };
			const res = await lockProxyNode(node.id, req);
			if (!mountedRef.current) return;
			setSnapshot((cur) => (cur ? {
				...cur,
				proxies: cur.proxies.map((p) => (p.id === node.id ? res.proxy : p)),
			} : cur));
			setNotice(req.ip ? `已锁定「${node.name || node.host}」出口 IP，发生漂移时将自动熔断。` : `已解除「${node.name || node.host}」的出口 IP 锁定。`);
			void load();
		} catch (e) {
			if (mountedRef.current) setNodeErr(node.id, friendlyEgressError(e, "lockProxy"));
		} finally {
			if (mountedRef.current) setBusyNode(null);
		}
	};

	const handleDeleteNode = async (node: PublicProxyNode): Promise<boolean> => {
		if (busyNode) return false;
		setBusyNode({ id: node.id, op: "delete" });
		setNodeErr(node.id, "");
		setNotice("");
		try {
			await deleteProxyNode(node.id);
			if (!mountedRef.current) return true;
			setSnapshot((cur) => (cur ? { ...cur, proxies: cur.proxies.filter((p) => p.id !== node.id) } : cur));
			if (typeof formMode === "object" && formMode.id === node.id) setFormMode("closed");
			setNotice(`已删除固定代理「${node.name || node.host}」。`);
			void load();
			return true;
		} catch (e) {
			if (mountedRef.current) setNodeErr(node.id, friendlyEgressError(e, "deleteProxy"));
			return false;
		} finally {
			if (mountedRef.current) setBusyNode(null);
		}
	};

	const proxies = snapshot?.proxies ?? [];
	const activeSet = new Set(snapshot?.activeProxyIds ?? []);

	return (
		<div className="space-y-4 text-xs" data-testid="egress-proxy-settings">
			<div className="space-y-3 rounded-2xl border border-line bg-card p-4">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0 flex-1 space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<Shield size={16} className="shrink-0 text-accent" aria-hidden="true" />
							<span className="text-sm font-semibold text-fg">统一专属固定代理池</span>
							<Badge tone="zinc">{proxies.length} 条</Badge>
						</div>
						<p className="text-xs leading-relaxed text-mut">
							支持添加多条独享固定代理 IP（HTTP / HTTPS / SOCKS5），配一次后可在 Claude Code 与反重力（含多账号）里直接下拉选用。
						</p>
					</div>

					<div className="flex flex-wrap items-center gap-2">
						<label
							htmlFor={hideSwitchId}
							className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line px-2.5 text-xs text-mut hover:text-fg"
						>
							{hideIp ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
							<span>隐去 IP</span>
							<input
								id={hideSwitchId}
								type="checkbox"
								role="switch"
								className="pa-switch scale-90"
								checked={hideIp}
								onChange={(e) => setHideIp(e.target.checked)}
								data-testid="egress-hide-ip"
							/>
						</label>
						<Button type="button" size="sm" variant="outline" disabled={loading || Boolean(busyNode)} onClick={() => void load()} data-testid="egress-refresh">
							<RefreshCw size={13} aria-hidden="true" /> 刷新
						</Button>
						<Button type="button" size="sm" variant="primary" disabled={Boolean(busyNode)} onClick={() => setFormMode("create")} data-testid="egress-add-proxy">
							<Plus size={14} aria-hidden="true" /> 新增固定代理
						</Button>
					</div>
				</div>

				<div className="flex items-start gap-2 rounded-xl border border-sky-500/25 bg-sky-500/5 px-3 py-2 text-[11.5px] text-sky-900 dark:text-sky-200">
					<Info size={14} className="mt-0.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
					<span>建议填纯 IP 地址，避免连接代理前触发本地 DNS 解析。密码仅加密保存在本机，永不回显。</span>
				</div>
			</div>

			{snapshot && <EgressBindingsOverview snapshot={snapshot} hideIp={hideIp} />}

			{notice && (
				<div role="status" className="flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" data-testid="egress-pool-notice">
					<CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
					<span className="min-w-0 [overflow-wrap:anywhere]">{notice}</span>
				</div>
			)}

			{loadErr && (
				<div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400" data-testid="egress-pool-error">
					<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{loadErr}</span>
					<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button>
				</div>
			)}

			{formMode !== "closed" && (
				<EgressProxyNodeForm
					editingNode={formMode === "create" ? null : formMode}
					hideIp={hideIp}
					disabled={Boolean(busyNode)}
					onCancel={() => setFormMode("closed")}
					onSaved={async (proxy, isEdit) => {
						setFormMode("closed");
						setNotice(isEdit
							? `已更新固定代理「${proxy.name || proxy.host}」。`
							: `已添加固定代理「${proxy.name || proxy.host}」，现在可在 Claude Code 与反重力里下拉选用。`);
						await load();
					}}
				/>
			)}

			{loading && !snapshot ? (
				<div role="status" className="rounded-2xl border border-line bg-card p-6 text-center text-mut">
					正在读取固定代理池…
				</div>
			) : proxies.length === 0 ? (
				<div className="space-y-3 rounded-2xl border border-dashed border-line bg-card p-6 text-center" data-testid="egress-pool-empty">
					<div className="space-y-1">
						<div className="text-sm font-semibold text-fg">还没有添加固定代理 IP</div>
						<p className="mx-auto max-w-md text-xs leading-relaxed text-mut">
							添加一条独享 SOCKS5 / HTTP / HTTPS 代理后，即可一键体检出口地区并给 Claude Code 与反重力多账号选用。
						</p>
					</div>
					{formMode === "closed" && (
						<Button type="button" size="sm" variant="primary" onClick={() => setFormMode("create")} data-testid="egress-empty-add">
							<Plus size={14} aria-hidden="true" /> 添加第一条固定代理
						</Button>
					)}
				</div>
			) : (
				<div className="grid grid-cols-1 gap-3 xl:grid-cols-2" data-testid="egress-proxy-list">
					{proxies.map((node) => (
						<EgressProxyNodeCard
							key={node.id}
							node={node}
							probe={snapshot?.probes?.[node.id] ?? null}
							active={activeSet.has(node.id)}
							hideIp={hideIp}
							busy={Boolean(busyNode)}
							probing={busyNode?.id === node.id && busyNode.op === "probe"}
							locking={busyNode?.id === node.id && busyNode.op === "lock"}
							deleting={busyNode?.id === node.id && busyNode.op === "delete"}
							error={nodeErrors[node.id] ?? ""}
							onProbe={() => handleProbeNode(node)}
							onLock={(probe) => handleLockNode(node, probe)}
							onUnlock={() => handleLockNode(node, null)}
							onEdit={() => setFormMode(node)}
							onDelete={() => handleDeleteNode(node)}
						/>
					))}
				</div>
			)}
		</div>
	);
}
