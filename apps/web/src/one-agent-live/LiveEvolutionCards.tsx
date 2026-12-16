/**
 * 「关于我」去虚留实的真实自主复盘与隔离软件改进候选区：
 * - 提供「复盘最近记录」按钮，无新证据绝不硬造占位卡片
 * - 仅当 evolutions.length > 0 时渲染真实复盘候选（采纳 / 退回 / 忽略）
 * - 仅当 selfPatches.length > 0 时才渲染软件改进候选（隔离验证 / 显式确认应用 / 健康自检 / 一键回滚）
 */
import { Check, Loader2, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useConfirm } from "../components/ui";
import type { EvolutionItem, GuardianStatus, SelfPatchItem } from "./api";
import {
	describeSelfPatchState,
	formatVerificationSummary,
	readableEvidence,
	readableProposal,
	readableRollbackReason,
} from "./evolution-helpers";
import { useOneAgentLive } from "./live-store";

const EVO_STATUS_TEXT: Record<string, { label: string; cls: string }> = {
	proposed: { label: "待你决定", cls: "oa-status-warn" },
	applied: { label: "已采纳生效", cls: "oa-status-done" },
	reverted: { label: "已退回", cls: "oa-status-muted" },
	dismissed: { label: "已忽略", cls: "oa-status-muted" },
};

interface LiveEvolutionCardsProps {
	evolutions: EvolutionItem[];
	reviewingEvolutions: boolean;
	selfPatches: SelfPatchItem[];
	immutableCoreRules: string[];
	guardianStatus: GuardianStatus | null;
	busyIds: Record<string, boolean>;
}

export function LiveEvolutionCards({
	evolutions,
	reviewingEvolutions,
	selfPatches,
	immutableCoreRules,
	guardianStatus,
	busyIds,
}: LiveEvolutionCardsProps) {
	const [confirmDialog, confirm] = useConfirm();

	const handleApplyPatch = async (patch: SelfPatchItem) => {
		const ok = await confirm({
			title: "应用这项软件改进候选？",
			body: "系统会先保存原状态快照，应用后立刻做健康自检；若异常会自动秒回滚，绝不破坏运行中的主程序。",
			ok: "确认应用",
		});
		if (ok) void useOneAgentLive.getState().applySelfPatch(patch.id);
	};

	return (
		<>
			{/* 真实自主复盘与做法升级区 */}
			<section className="oa-about-sec" data-testid="oa-live-evolutions">
				<div className="oa-about-sec-head">
					<div>
						<h2 className="oa-about-h2">做法复盘与升级</h2>
						<p className="oa-prose-muted">只根据你最近真实的纠正、交付与停顿记录提炼候选，没有新依据绝不空造。</p>
					</div>
					<button
						type="button"
						className="oa-btn-secondary oa-btn-sm"
						disabled={reviewingEvolutions}
						onClick={() => void useOneAgentLive.getState().reviewEvolutions()}
						data-testid="oa-live-review-evolutions"
					>
						{reviewingEvolutions ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
						<span>{reviewingEvolutions ? "复盘中…" : "复盘最近记录"}</span>
					</button>
				</div>

				{evolutions.length > 0 && (
					<div className="oa-stack">
						{evolutions.map((ev) => {
							const st = EVO_STATUS_TEXT[ev.status] ?? { label: "待查看", cls: "oa-status-muted" };
							const busy = !!busyIds[`evo:${ev.id}`];
							const title = ev.title || readableProposal(ev.proposal) || "做法改进建议";
							const summary = ev.summary || (ev.title ? readableProposal(ev.proposal) : "");
							const evidence = readableEvidence(ev);
							return (
								<article key={ev.id} className="oa-live-evo-card" data-testid={`oa-live-evo-${ev.id}`}>
									<div className="oa-habit-top-line">
										<span className="oa-habit-title">{title}</span>
										<span className={`oa-status ${st.cls}`} data-testid={`oa-live-evo-status-${ev.id}`}>
											{st.label}
										</span>
									</div>
									{summary && <p className="oa-prose-sm">{summary}</p>}
									{evidence && <p className="oa-prose-muted">依据：{evidence}</p>}
									<div className="oa-deliv-actions">
										{ev.status === "proposed" && (
											<>
												<button
													type="button"
													className="oa-btn-primary oa-btn-xs"
													disabled={busy}
													onClick={() => void useOneAgentLive.getState().actEvolution(ev.id, "apply")}
													data-testid={`oa-live-evo-apply-${ev.id}`}
												>
													<Check size={12} aria-hidden="true" />
													<span>采纳</span>
												</button>
												<button
													type="button"
													className="oa-btn-ghost oa-btn-xs"
													disabled={busy}
													onClick={() => void useOneAgentLive.getState().actEvolution(ev.id, "dismiss")}
													data-testid={`oa-live-evo-dismiss-${ev.id}`}
												>
													<X size={12} aria-hidden="true" />
													<span>忽略</span>
												</button>
											</>
										)}
										{ev.status === "applied" && (
											<button
												type="button"
												className="oa-btn-secondary oa-btn-xs"
												disabled={busy}
												onClick={() => void useOneAgentLive.getState().actEvolution(ev.id, "revert")}
												data-testid={`oa-live-evo-revert-${ev.id}`}
											>
												<RotateCcw size={12} aria-hidden="true" />
												<span>退回原样</span>
											</button>
										)}
									</div>
								</article>
							);
						})}
					</div>
				)}
			</section>

			{/* 真实隔离软件改进候选区：无记录完全不占位 */}
			{selfPatches.length > 0 && (
				<section className="oa-about-sec" data-testid="oa-live-self-patches">
					<div className="oa-about-sec-head">
						<div>
							<h2 className="oa-about-h2">软件改进候选</h2>
							<p className="oa-prose-muted">仅在隔离副本里通过全部检查后才可应用，安全核与权限底线受硬锁保护，必须你亲手确认并支持一键回滚。</p>
						</div>
						{guardianStatus && (
							<span className={`oa-status ${guardianStatus.healthy ? "oa-status-done" : "oa-status-danger"}`}>
								{guardianStatus.healthy ? <ShieldCheck size={12} aria-hidden="true" /> : <ShieldAlert size={12} aria-hidden="true" />}
								<span>{guardianStatus.healthy ? "监护正常" : "需关注"}</span>
							</span>
						)}
					</div>

					{immutableCoreRules.length > 0 && (
						<div className="oa-sub-group" data-testid="oa-live-core-protection">
							<p className="oa-prose-muted">
								底层已硬锁保护权限审批、凭据密钥、暂停闸门、监护回滚与核心依赖等 {immutableCoreRules.length} 项关键范围，触碰即自动拒绝。
							</p>
							<details className="oa-live-details" data-testid="oa-live-core-rules-details">
								<summary className="oa-live-details-summary">查看受保护范围明细（{immutableCoreRules.length} 项）</summary>
								<ul className="oa-plain-list oa-live-details-list">
									{immutableCoreRules.map((rule, i) => (
										<li key={i}>{rule}</li>
									))}
								</ul>
							</details>
						</div>
					)}

					<div className="oa-stack">
						{selfPatches.map((p) => {
							const st = describeSelfPatchState(p);
							const busy = !!busyIds[`patch:${p.id}`];
							const title = p.title || readableProposal(p.proposal) || "改进候选";
							const verifySummary = formatVerificationSummary(p);
							const rollbackReason = readableRollbackReason(p);
							return (
								<article key={p.id} className="oa-live-patch-card" data-testid={`oa-live-patch-${p.id}`}>
									<div className="oa-habit-top-line">
										<span className="oa-habit-title">{title}</span>
										<span className={`oa-status ${st.cls}`} data-testid={`oa-live-patch-status-${p.id}`}>
											{st.label}
										</span>
									</div>
									{p.problem && <p className="oa-prose-sm">发现的问题：{p.problem}</p>}
									{p.diagnosis && <p className="oa-prose-muted">原因分析：{p.diagnosis}</p>}
									{verifySummary && <p className="oa-prose-muted">验证记录：{verifySummary}</p>}
									{p.healthDetail && <p className="oa-prose-muted">自检记录：{p.healthDetail}</p>}
									{rollbackReason && <p className="oa-prose-muted">回滚说明：{rollbackReason}</p>}
									{st.actions.length > 0 && (
										<div className="oa-deliv-actions">
											{st.actions.includes("verify") && (
												<button
													type="button"
													className="oa-btn-secondary oa-btn-xs"
													disabled={busy}
													onClick={() => void useOneAgentLive.getState().verifySelfPatch(p.id)}
													data-testid={`oa-live-patch-verify-${p.id}`}
												>
													<span>在隔离副本验证</span>
												</button>
											)}
											{st.actions.includes("apply") && (
												<button
													type="button"
													className="oa-btn-primary oa-btn-xs"
													disabled={busy}
													onClick={() => void handleApplyPatch(p)}
													data-testid={`oa-live-patch-apply-${p.id}`}
												>
													<span>应用候选</span>
												</button>
											)}
											{st.actions.includes("mark_healthy") && (
												<button
													type="button"
													className="oa-btn-secondary oa-btn-xs"
													disabled={busy}
													onClick={() => void useOneAgentLive.getState().checkSelfPatchHealth(p.id, true)}
													data-testid={`oa-live-patch-health-${p.id}`}
												>
													<span>标记自检通过</span>
												</button>
											)}
											{st.actions.includes("rollback") && (
												<button
													type="button"
													className="oa-btn-danger oa-btn-xs"
													disabled={busy}
													onClick={() => void useOneAgentLive.getState().rollbackSelfPatch(p.id, "用户手动回滚")}
													data-testid={`oa-live-patch-rollback-${p.id}`}
												>
													<RotateCcw size={12} aria-hidden="true" />
													<span>一键回滚</span>
												</button>
											)}
										</div>
									)}
								</article>
							);
						})}
					</div>
				</section>
			)}
			{confirmDialog}
		</>
	);
}
