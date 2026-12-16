/**
 * 「关于我」复盘与隔离软件改进候选纯逻辑辅助函数：
 * 独立于 React 组件，便于直接单测覆盖全部状态映射、验证摘要提取与去黑话展示。
 */
import type { EvolutionItem, SelfPatchItem } from "./api";

export type SelfPatchAction = "verify" | "apply" | "mark_healthy" | "rollback";

export interface SelfPatchPresentation {
	label: string;
	cls: string;
	actions: SelfPatchAction[];
}

export function readableProposal(raw: string | Record<string, unknown> | undefined): string {
	if (!raw) return "";
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			return String(parsed.summary ?? parsed.text ?? parsed.title ?? parsed.rule ?? raw);
		} catch {
			return raw;
		}
	}
	return String(raw.summary ?? raw.text ?? raw.title ?? raw.rule ?? "");
}

/** 优先读取后端 evidenceSummary，其次兼容旧 evidence 数组/字符串，最后回落到人类可读兜底文案。 */
export function readableEvidence(ev: Pick<EvolutionItem, "evidenceSummary" | "evidence" | "evidenceRef">): string {
	if (typeof ev.evidenceSummary === "string" && ev.evidenceSummary.trim()) return ev.evidenceSummary.trim();
	if (Array.isArray(ev.evidence)) {
		const joined = ev.evidence.map((item) => String(item ?? "").trim()).filter(Boolean).join("；");
		if (joined) return joined;
	}
	if (typeof ev.evidence === "string" && ev.evidence.trim()) return ev.evidence.trim();
	return ev.evidenceRef ? "已关联近期真实对话与执行依据。" : "已关联近期真实记录。";
}

/** 根据后端真实 status 与 healthCheckStatus 计算状态标签、色调与可执行动作集合。 */
export function describeSelfPatchState(patch: Pick<SelfPatchItem, "status" | "healthCheckStatus">): SelfPatchPresentation {
	if (patch.status === "proposed") {
		return { label: "待验证", cls: "oa-status-muted", actions: ["verify"] };
	}
	if (patch.status === "verified") {
		return { label: "验证通过，待你确认", cls: "oa-status-warn", actions: ["apply"] };
	}
	if (patch.status === "rejected") {
		return { label: "验证未通过", cls: "oa-status-danger", actions: [] };
	}
	if (patch.status === "applied_staged" || patch.status === "applied") {
		if (patch.healthCheckStatus === "healthy") {
			return { label: "已通过自检", cls: "oa-status-done", actions: ["rollback"] };
		}
		return { label: "已暂存，待健康自检", cls: "oa-status-warn", actions: ["mark_healthy", "rollback"] };
	}
	if (patch.status === "rolled_back") {
		if (patch.healthCheckStatus === "failed_auto_rolled_back") {
			return { label: "自检未通过，已自动回滚", cls: "oa-status-danger", actions: [] };
		}
		return { label: "已手动回滚", cls: "oa-status-muted", actions: [] };
	}
	return { label: "待处理", cls: "oa-status-muted", actions: [] };
}

function humanStepName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return "检查步骤";
	if (trimmed.startsWith("git apply")) return "补丁应用检查";
	if (trimmed.startsWith("git worktree")) return "隔离副本准备";
	if (trimmed.startsWith("git rev-parse")) return "基准版本核对";
	if (trimmed.startsWith("git diff")) return "改动范围核对";
	if (trimmed.startsWith("git ls-files")) return "新增文件核对";
	return trimmed;
}

function extractLastLogSnippet(log: string): string {
	const lines = log
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (!lines.length) return "";
	const tail = lines.slice(-2).join(" | ");
	return tail.length > 180 ? `${tail.slice(0, 177)}…` : tail;
}

/** 从 verificationReport 提取简洁人类可读验证摘要（步骤通过数、失败步骤名与最后一段日志），兼容 verifyLog。 */
export function formatVerificationSummary(
	patch: Pick<SelfPatchItem, "verificationReport" | "verifySummary" | "verifyLog">,
): string {
	const report = patch.verificationReport;
	if (report) {
		const steps = Array.isArray(report.steps) ? report.steps : [];
		const passed = steps.filter((s) => s.exitCode === 0).length;
		const failed = steps.find((s) => s.exitCode !== 0);
		let lastLogStep = failed && typeof failed.log === "string" && failed.log.trim() ? failed : undefined;
		if (!lastLogStep) {
			for (let i = steps.length - 1; i >= 0; i--) {
				const st = steps[i];
				if (typeof st.log === "string" && st.log.trim()) {
					lastLogStep = st;
					break;
				}
			}
		}
		const tail = lastLogStep ? extractLastLogSnippet(lastLogStep.log) : "";
		const head = report.ok
			? steps.length > 0
				? `隔离副本验证通过（${passed}/${steps.length} 项检查通过）`
				: "隔离副本验证通过"
			: failed
				? `验证未通过（已通过 ${passed}/${steps.length} 项，失败步骤：${humanStepName(failed.name)}）`
				: "隔离副本验证未通过";
		return tail ? `${head} · ${tail}` : head;
	}
	if (typeof patch.verifySummary === "string" && patch.verifySummary.trim()) return patch.verifySummary.trim();
	if (typeof patch.verifyLog === "string" && patch.verifyLog.trim()) return extractLastLogSnippet(patch.verifyLog);
	return "";
}

/** 优先读取后端 lastRollbackReason，兼容旧 rollbackReason。 */
export function readableRollbackReason(patch: Pick<SelfPatchItem, "lastRollbackReason" | "rollbackReason">): string {
	if (typeof patch.lastRollbackReason === "string" && patch.lastRollbackReason.trim()) return patch.lastRollbackReason.trim();
	if (typeof patch.rollbackReason === "string" && patch.rollbackReason.trim()) return patch.rollbackReason.trim();
	return "";
}
