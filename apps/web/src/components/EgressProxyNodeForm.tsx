/**
 * 固定代理节点新增 / 编辑表单（内联卡片，不使用弹窗）：
 * - 支持快捷粘贴拆填（socks5://user:pass@ip:port 或 ip:port:user:pass），绝不回显或泄漏密码；
 * - 支持备注名、协议（SOCKS5/HTTP/HTTPS）、纯 IP 建议、端口、账号/密码（留空不覆盖，编辑支持清除密码）、强制 IPv4；
 * - 支持「草稿体检」（POST /api/egress/probe-draft）即时检验出口与双平台可达性，再点击保存。
 */
import { Loader2, Sparkles, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import {
	createProxyNode,
	friendlyEgressError,
	isValidProxyHost,
	parseProxyQuickFill,
	probeProxyDraft,
	proxyDraftFromNode,
	updateProxyNode,
	validateProxyDraft,
	type EgressProtocol,
	type PoolProbeResult,
	type ProxyNodeDraft,
	type PublicProxyNode,
} from "../egress-api";
import { EgressPoolProbeSummary } from "./EgressPoolProbeSummary";
import { Button, Input, Select } from "./ui";

const PROTOCOL_OPTIONS = [
	{ value: "socks5", label: "SOCKS5（推荐，远程解析域名）" },
	{ value: "http", label: "HTTP" },
	{ value: "https", label: "HTTPS" },
];

export interface EgressProxyNodeFormProps {
	editingNode: PublicProxyNode | null;
	hideIp: boolean;
	disabled?: boolean;
	onCancel: () => void;
	onSaved: (proxy: PublicProxyNode, isEdit: boolean) => void | Promise<unknown>;
}

export function EgressProxyNodeForm({
	editingNode,
	hideIp,
	disabled = false,
	onCancel,
	onSaved,
}: EgressProxyNodeFormProps) {
	const [draft, setDraft] = useState<ProxyNodeDraft>(() => proxyDraftFromNode(editingNode));
	const [quickRaw, setQuickRaw] = useState("");
	const [quickErr, setQuickErr] = useState("");
	const [quickMsg, setQuickMsg] = useState("");
	const [probing, setProbing] = useState(false);
	const [saving, setSaving] = useState(false);
	const [err, setErr] = useState("");
	const [draftProbe, setDraftProbe] = useState<PoolProbeResult | null>(null);

	const titleId = useId();
	const quickId = useId();
	const nameId = useId();
	const hostId = useId();
	const portId = useId();
	const userId = useId();
	const passId = useId();
	const ipv4Id = useId();

	useEffect(() => {
		setDraft(proxyDraftFromNode(editingNode));
		setQuickRaw("");
		setQuickErr("");
		setQuickMsg("");
		setErr("");
		setDraftProbe(null);
	}, [editingNode]);

	const busy = disabled || probing || saving;
	const isEdit = Boolean(editingNode);

	const patchDraft = (patch: Partial<ProxyNodeDraft>) => {
		setErr("");
		setDraft((cur) => ({ ...cur, ...patch }));
	};

	const applyQuickFill = (explicit: boolean) => {
		const raw = quickRaw.trim();
		if (!raw) {
			if (explicit) setQuickErr("请先粘贴代理地址后再识别。");
			return;
		}
		const parsed = parseProxyQuickFill(raw);
		setQuickRaw("");
		if (!parsed.ok) {
			setQuickMsg("");
			setQuickErr(parsed.error);
			return;
		}
		setQuickErr("");
		const p = parsed.proxy;
		patchDraft({
			protocol: p.protocol,
			host: p.host,
			portStr: String(p.port),
			username: p.username ?? "",
			...(p.password !== undefined ? { password: p.password, clearPassword: false } : {}),
		});
		setQuickMsg(p.password !== undefined
			? "已自动识别填入下方表单，密码已放入密文框，可先「草稿体检」或直接保存。"
			: "已自动填入下方表单，可先「草稿体检」或直接保存。");
	};

	const handleProbeDraft = async () => {
		if (busy) return;
		setErr("");
		const host = draft.host.trim();
		const port = draft.portStr.trim() ? Number(draft.portStr.trim()) : 0;
		if (!host || !isValidProxyHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
			setErr("请先填写有效的代理 IP/主机与端口（1–65535），再进行草稿体检。");
			return;
		}
		setProbing(true);
		try {
			const res = await probeProxyDraft({
				...(editingNode ? { proxyId: editingNode.id } : {}),
				protocol: draft.protocol,
				host,
				port,
				username: draft.username.trim(),
				...(draft.clearPassword ? { clearPassword: true } : draft.password ? { password: draft.password } : {}),
				forceIpv4: draft.forceIpv4,
				lockedIp: editingNode?.lockedIp ?? null,
			});
			setDraftProbe(res.result);
		} catch (e) {
			setErr(friendlyEgressError(e, "probeProxy"));
		} finally {
			setProbing(false);
		}
	};

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		const validated = validateProxyDraft(draft);
		if (!validated.ok) {
			setErr(validated.error);
			return;
		}
		setSaving(true);
		setErr("");
		try {
			const res = editingNode
				? await updateProxyNode(editingNode.id, validated.payload)
				: await createProxyNode(validated.payload);
			await Promise.resolve(onSaved(res.proxy, isEdit));
		} catch (e2) {
			setErr(friendlyEgressError(e2, isEdit ? "updateProxy" : "createProxy"));
		} finally {
			setSaving(false);
		}
	};

	return (
		<form
			aria-labelledby={titleId}
			onSubmit={(e) => void handleSubmit(e)}
			className="space-y-3 rounded-2xl border border-accent/40 bg-card p-4 text-xs shadow-sm"
			data-testid="egress-proxy-form"
		>
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
				<h2 id={titleId} className="text-sm font-semibold text-fg">
					{isEdit ? `编辑固定代理：${editingNode?.name || editingNode?.host}` : "新增固定代理节点"}
				</h2>
				<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel} aria-label="取消编辑" data-testid="egress-form-cancel">
					<X size={14} aria-hidden="true" /> 取消
				</Button>
			</div>

			<div className="space-y-1.5 rounded-xl border border-line bg-hover/25 p-3">
				<label htmlFor={quickId} className="block text-[11.5px] font-medium text-fg">
					快捷粘贴代理（支持一键识别拆填）
				</label>
				<div className="flex flex-wrap gap-1.5">
					<Input
						id={quickId}
						value={quickRaw}
						disabled={busy}
						onChange={(e) => {
							setQuickRaw(e.target.value);
							if (quickErr) setQuickErr("");
						}}
						onBlur={(e) => {
							if ((e.relatedTarget as HTMLElement | null)?.dataset?.testid === "egress-form-quick-apply") return;
							if (quickRaw.trim()) applyQuickFill(false);
						}}
						autoComplete="off"
						spellCheck={false}
						placeholder="socks5://user:pass@ip:port 或 ip:port:user:pass"
						className="!h-8 min-w-[200px] flex-1 font-mono !text-xs"
						data-testid="egress-form-quick-input"
					/>
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={busy || !quickRaw.trim()}
						onClick={() => applyQuickFill(true)}
						data-testid="egress-form-quick-apply"
					>
						<Sparkles size={12} aria-hidden="true" /> 自动识别填入
					</Button>
				</div>
				{quickErr && <div role="alert" className="text-[11px] text-red-600 dark:text-red-400" data-testid="egress-form-quick-error">{quickErr}</div>}
				{quickMsg && <div role="status" className="text-[11px] text-emerald-600 dark:text-emerald-400">{quickMsg}</div>}
			</div>

			<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
				<div className="space-y-1">
					<label htmlFor={nameId} className="block text-[11.5px] font-medium text-mut">备注名（可选）</label>
					<Input
						id={nameId}
						value={draft.name}
						disabled={busy}
						onChange={(e) => patchDraft({ name: e.target.value })}
						placeholder="例如：日本独享住宅 IP"
						className="!h-8 !text-xs"
						data-testid="egress-form-name"
					/>
				</div>

				<div className="space-y-1">
					<span className="block text-[11.5px] font-medium text-mut">代理协议</span>
					<Select
						value={draft.protocol}
						ariaLabel="代理协议"
						testId="egress-form-protocol"
						disabled={busy}
						className="!h-8 w-full !text-xs"
						options={PROTOCOL_OPTIONS}
						onChange={(v) => patchDraft({ protocol: v as EgressProtocol })}
					/>
				</div>

				<div className="space-y-1">
					<label htmlFor={hostId} className="block text-[11.5px] font-medium text-mut">代理地址（建议填纯 IP）</label>
					<Input
						id={hostId}
						value={draft.host}
						disabled={busy}
						onChange={(e) => patchDraft({ host: e.target.value })}
						placeholder="例如 203.0.113.10（避免本地 DNS 解析）"
						className="!h-8 font-mono !text-xs"
						data-testid="egress-form-host"
					/>
				</div>

				<div className="space-y-1">
					<label htmlFor={portId} className="block text-[11.5px] font-medium text-mut">端口</label>
					<Input
						id={portId}
						type="number"
						min={1}
						max={65535}
						value={draft.portStr}
						disabled={busy}
						onChange={(e) => patchDraft({ portStr: e.target.value })}
						placeholder="1–65535，例如 1080"
						className="!h-8 font-mono !text-xs"
						data-testid="egress-form-port"
					/>
				</div>

				<div className="space-y-1">
					<label htmlFor={userId} className="block text-[11.5px] font-medium text-mut">用户名（可选）</label>
					<Input
						id={userId}
						value={draft.username}
						disabled={busy}
						onChange={(e) => patchDraft({ username: e.target.value })}
						autoComplete="off"
						placeholder="无认证可留空"
						className="!h-8 !text-xs"
						data-testid="egress-form-username"
					/>
				</div>

				<div className="space-y-1">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<label htmlFor={passId} className="text-[11.5px] font-medium text-mut">密码（可选，加密保存且永不回显）</label>
						{draft.hasPassword && (
							draft.clearPassword ? (
								<button
									type="button"
									disabled={busy}
									onClick={() => patchDraft({ clearPassword: false })}
									className="text-[11px] text-accent hover:underline"
									data-testid="egress-form-undo-clear-password"
								>
									撤销清除密码
								</button>
							) : (
								<button
									type="button"
									disabled={busy}
									onClick={() => patchDraft({ clearPassword: true, password: "" })}
									className="text-[11px] text-red-600 hover:underline dark:text-red-400"
									data-testid="egress-form-clear-password"
								>
									清除已存密码
								</button>
							)
						)}
					</div>
					<Input
						id={passId}
						type="password"
						autoComplete="new-password"
						value={draft.password}
						disabled={busy || draft.clearPassword}
						onChange={(e) => patchDraft({ password: e.target.value })}
						placeholder={draft.clearPassword ? "保存后将清除已存密码" : draft.hasPassword ? "已加密保存，留空保持不变" : "无认证可留空"}
						className="!h-8 !text-xs"
						data-testid="egress-form-password"
					/>
				</div>
			</div>

			<label htmlFor={ipv4Id} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-hover/20 p-2.5">
				<input
					id={ipv4Id}
					type="checkbox"
					role="switch"
					className="pa-switch mt-0.5 shrink-0"
					checked={draft.forceIpv4}
					disabled={busy}
					onChange={(e) => patchDraft({ forceIpv4: e.target.checked })}
					data-testid="egress-form-force-ipv4"
				/>
				<span className="min-w-0">
					<span className="block font-medium text-fg">强制仅走 IPv4</span>
					<span className="block text-[11px] text-mut">避免双栈代理意外切换到 IPv6 出口导致账号风控</span>
				</span>
			</label>

			{isEdit && editingNode?.lockedIp && (
				<p className="text-[11px] text-mut">提示：若修改了协议、地址或端口，保存后会自动清除旧的锁定出口 IP，请重新体检锁定。</p>
			)}

			{draftProbe && (
				<EgressPoolProbeSummary scope="pool" result={draftProbe} lockedIp={editingNode?.lockedIp ?? null} hideIp={hideIp} compact testId="egress-form-probe-result" />
			)}

			{err && (
				<div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" data-testid="egress-form-error">
					{err}
				</div>
			)}

			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void handleProbeDraft()} data-testid="egress-form-probe-draft">
					{probing ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Sparkles size={13} aria-hidden="true" />}
					{probing ? "草稿体检中…" : "草稿体检"}
				</Button>
				<Button type="submit" size="sm" variant="primary" disabled={busy} data-testid="egress-form-save">
					{saving ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
					{saving ? "保存中…" : isEdit ? "保存修改" : "保存节点"}
				</Button>
			</div>
		</form>
	);
}
