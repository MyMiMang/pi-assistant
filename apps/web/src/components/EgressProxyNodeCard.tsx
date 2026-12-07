/**
 * 固定代理节点列表单项卡片（在「固定代理」设置页使用）：
 * - 展示备注名、协议与脱敏地址（绝不回显密码）、仅 IPv4 / 运行中 / 正在使用渠道标签；
 * - 展示锁定出口 IP 与最近体检摘要（延迟、出口 IP、Claude/Google 可达性、阻断原因）；
 * - 支持一键体检、锁定/解除出口 IP、编辑、以及行内二次确认删除（绝不用 window.confirm，409 拦截原样展示中文提示）。
 */
import { Edit3, Loader2, Lock, RefreshCw, Trash2, Unlock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
	formatLockedLocationSummary,
	formatProxyEndpoint,
	formatUsedByBadge,
	maskIpAddress,
	normalizeIpForCompare,
	type PoolProbeResult,
	type PublicProxyNode,
} from "../egress-api";
import { EgressPoolProbeSummary } from "./EgressPoolProbeSummary";
import { Badge, Button, cx } from "./ui";

export interface EgressProxyNodeCardProps {
	node: PublicProxyNode;
	probe: PoolProbeResult | null;
	active: boolean;
	hideIp: boolean;
	busy: boolean;
	probing: boolean;
	locking: boolean;
	deleting: boolean;
	error?: string;
	onProbe: () => void | Promise<unknown>;
	onLock: (probe: PoolProbeResult) => void | Promise<unknown>;
	onUnlock: () => void | Promise<unknown>;
	onEdit: () => void;
	onDelete: () => Promise<boolean>;
}

export function EgressProxyNodeCard({
	node,
	probe,
	active,
	hideIp,
	busy,
	probing,
	locking,
	deleting,
	error = "",
	onProbe,
	onLock,
	onUnlock,
	onEdit,
	onDelete,
}: EgressProxyNodeCardProps) {
	const [confirmDelete, setConfirmDelete] = useState(false);
	const cardRef = useRef<HTMLElement>(null);
	const prevConfirmRef = useRef(false);

	useEffect(() => {
		const prev = prevConfirmRef.current;
		prevConfirmRef.current = confirmDelete;
		if (!prev && confirmDelete) {
			cardRef.current?.querySelector<HTMLButtonElement>(`[data-testid="egress-node-delete-cancel-${node.id}"]`)?.focus();
		} else if (prev && !confirmDelete) {
			cardRef.current?.querySelector<HTMLButtonElement>(`[data-testid="egress-node-delete-${node.id}"]`)?.focus();
		}
	}, [confirmDelete, node.id]);

	const displayTitle = node.name.trim() || formatProxyEndpoint(node, hideIp);
	const lockedDisplay = node.lockedIp ? (hideIp ? maskIpAddress(node.lockedIp) : node.lockedIp) : null;
	const lockedMeta = formatLockedLocationSummary(node);
	const isLockedToProbe = Boolean(
		node.lockedIp && probe?.exitIp && normalizeIpForCompare(node.lockedIp) === normalizeIpForCompare(probe.exitIp),
	);

	return (
		<article
			ref={cardRef}
			className={cx("space-y-3 rounded-2xl border bg-card p-4 text-xs", active ? "border-emerald-500/40" : "border-line")}
			data-testid={`egress-node-card-${node.id}`}
		>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<h3 className="text-sm font-semibold text-fg [overflow-wrap:anywhere]">{displayTitle}</h3>
						{active && <Badge tone="green">代理运行中</Badge>}
						{node.forceIpv4 && <Badge tone="zinc">仅 IPv4</Badge>}
						{(node.username || node.hasPassword) && <Badge tone="zinc">已设认证</Badge>}
					</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-mut">
						<span className="font-mono [overflow-wrap:anywhere]">{formatProxyEndpoint(node, hideIp)}</span>
						{node.username && <span>账号：{node.username}</span>}
						<span>
							出口锁定：
							{lockedDisplay
								? `${lockedDisplay}${lockedMeta ? `（${lockedMeta}）` : ""}`
								: "未锁定"}
						</span>
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					<Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-[11px]" disabled={busy} onClick={() => void onProbe()} data-testid={`egress-node-probe-${node.id}`}>
						{probing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />}
						{probing ? "体检中…" : "一键体检"}
					</Button>
					{probe?.exitIp && !isLockedToProbe && (
						<Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-[11px]" disabled={busy} onClick={() => void onLock(probe)} data-testid={`egress-node-lock-${node.id}`}>
							{locking ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Lock size={12} aria-hidden="true" />}
							{node.lockedIp ? "锁定此新 IP" : "锁定出口 IP"}
						</Button>
					)}
					{node.lockedIp && (
						<Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={() => void onUnlock()} data-testid={`egress-node-unlock-${node.id}`}>
							<Unlock size={12} aria-hidden="true" /> 解锁
						</Button>
					)}
					<Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={onEdit} data-testid={`egress-node-edit-${node.id}`}>
						<Edit3 size={12} aria-hidden="true" /> 编辑
					</Button>
					{!confirmDelete && (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-7 px-2 text-[11px] text-red-600 hover:bg-red-500/10 hover:text-red-600 dark:text-red-400"
							disabled={busy}
							onClick={() => setConfirmDelete(true)}
							data-testid={`egress-node-delete-${node.id}`}
						>
							<Trash2 size={12} aria-hidden="true" /> 删除
						</Button>
					)}
				</div>
			</div>

			{node.usedBy.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5 text-[11px]">
					<span className="text-mut">绑定用途：</span>
					{node.usedBy.map((u, i) => (
						<Badge key={`${u.channel}-${u.scope}-${u.subject ?? i}`} tone={u.enabled ? "sky" : "zinc"}>
							{formatUsedByBadge(u)}
							{u.subject ? ` · ${u.subject}` : ""}
						</Badge>
					))}
				</div>
			)}

			<EgressPoolProbeSummary
				scope="pool"
				result={probe}
				lockedIp={node.lockedIp}
				lockEnabled={Boolean(node.lockedIp)}
				hideIp={hideIp}
				compact
				testId={`egress-node-probe-summary-${node.id}`}
			/>

			{confirmDelete && (
				<div
					role="group"
					aria-label="确认删除固定代理节点"
					className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2"
					data-testid={`egress-node-delete-confirm-bar-${node.id}`}
				>
					<span className="text-[11.5px] text-fg">
						确定删除固定代理「{displayTitle}」？若正在被已启用渠道使用将被安全拦截。
					</span>
					<div className="flex items-center gap-1.5">
						<Button
							type="button"
							size="sm"
							variant="danger"
							className="h-7 px-2.5 text-[11px]"
							disabled={busy}
							onClick={() => {
								void onDelete().finally(() => setConfirmDelete(false));
							}}
							data-testid={`egress-node-delete-confirm-${node.id}`}
						>
							{deleting ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : null}
							{deleting ? "删除中…" : "确认删除"}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-7 px-2.5 text-[11px]"
							disabled={busy}
							onClick={() => setConfirmDelete(false)}
							data-testid={`egress-node-delete-cancel-${node.id}`}
						>
							取消
						</Button>
					</div>
				</div>
			)}

			{error && (
				<div
					role="alert"
					className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11.5px] text-red-600 dark:text-red-400 [overflow-wrap:anywhere]"
					data-testid={`egress-node-error-${node.id}`}
				>
					{error}
				</div>
			)}
		</article>
	);
}
