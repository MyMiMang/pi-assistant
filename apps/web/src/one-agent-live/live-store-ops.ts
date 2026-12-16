/**
 * 「唯一终身主会话」工作台、成品、习惯、自主复盘与隔离软件改进动作切片（供 live-store.ts 装配）。
 */
import { ApiError } from "../api";
import { useStore } from "../store";
import {
	deleteHabit,
	fetchDeliverableDetail,
	fetchWorkDetail,
	patchAutonomy,
	patchConfig,
	patchHabit,
	postDeliverableTemplate,
	postEvolutionAction,
	postEvolutionReview,
	postHabit,
	postSelfPatchApply,
	postSelfPatchHealthCheck,
	postSelfPatchRollback,
	postSelfPatchVerify,
	postWorkDecide,
	postWorkNote,
	postWorkPause,
	postWorkResume,
	postWorkScreenMode,
	type AutonomyLevel,
	type DeliverableItem,
	type LiveWorkItem,
	type ReportMode,
	type ScreenMode,
} from "./api";
import type { LiveStoreState } from "./live-store";

type SetFn = (partial: Partial<LiveStoreState> | ((s: LiveStoreState) => Partial<LiveStoreState>)) => void;
type GetFn = () => LiveStoreState;
type RunGuard = <T>(busyKey: string | null, fn: () => Promise<T>, fallback: string) => Promise<T | null>;

export function friendlyLiveError(e: unknown, fallback: string): string {
	if (e instanceof ApiError) {
		if (e.status === 409) return e.message || "状态刚刚更新，已帮你刷新到最新版。";
		if (e.status === 404) return e.message || "找不到对应的记录，可能已被更新。";
		if (e.status === 403) return e.message || "这项操作受安全保护限制，无法执行。";
		return e.message || fallback;
	}
	return e instanceof Error && e.message ? e.message : fallback;
}

export function createLiveOps(set: SetFn, get: GetFn, runGuard: RunGuard) {
	return {
		async loadWorkDetail(id: string): Promise<LiveWorkItem | null> {
			try {
				const detail = await fetchWorkDetail(id);
				set((s) => ({ taskDetails: { ...s.taskDetails, [id]: detail } }));
				return detail;
			} catch (e) {
				set({ error: friendlyLiveError(e, "加载事项现场失败。") });
				return null;
			}
		},

		async pauseWork(id: string, reason?: string) {
			const item = get().taskDetails[id] ?? get().tasks.find((t) => t.id === id);
			if (!item) return;
			await runGuard(
				`work:${id}`,
				async () => {
					const updated = await postWorkPause(id, item.revision, reason);
					set((s) => ({ taskDetails: { ...s.taskDetails, [id]: updated }, notice: { text: `已暂停：${updated.title}` } }));
					await Promise.all([get().refreshWork(id), get().refreshLatestTimeline()]);
				},
				"暂停事项失败。",
			);
		},

		async resumeWork(id: string) {
			const item = get().taskDetails[id] ?? get().tasks.find((t) => t.id === id);
			if (!item) return;
			await runGuard(
				`work:${id}`,
				async () => {
					const updated = await postWorkResume(id, item.revision);
					set((s) => ({ taskDetails: { ...s.taskDetails, [id]: updated }, notice: { text: `已恢复：${updated.title}` } }));
					await Promise.all([get().refreshWork(id), get().refreshLatestTimeline()]);
				},
				"恢复事项失败。",
			);
		},

		async noteWork(id: string, text: string): Promise<boolean> {
			const item = get().taskDetails[id] ?? get().tasks.find((t) => t.id === id);
			if (!item || !text.trim()) return false;
			const ok = await runGuard(
				`note:${id}`,
				async () => {
					const updated = await postWorkNote(id, text.trim(), item.revision);
					set((s) => ({ taskDetails: { ...s.taskDetails, [id]: updated }, notice: { text: "已补进这件事的要求。" } }));
					await Promise.all([get().refreshWork(id), get().refreshLatestTimeline()]);
					return true;
				},
				"补充要求失败。",
			);
			return !!ok;
		},

		async decideWork(id: string, decisionId: string, optionId: string, expectedRevision?: number) {
			const item = get().taskDetails[id] ?? get().tasks.find((t) => t.id === id);
			const rev = expectedRevision ?? item?.revision;
			if (rev === undefined) return;
			await runGuard(
				`decide:${decisionId}`,
				async () => {
					const updated = await postWorkDecide(id, decisionId, optionId, rev);
					set((s) => ({
						taskDetails: { ...s.taskDetails, [id]: updated },
						notice: { text: optionId === "confirm" ? `已确认，开始处理：${updated.title}` : `已按你要求先不做：${updated.title}` },
					}));
					await Promise.all([get().refreshWork(id), get().refreshLatestTimeline()]);
				},
				"提交确认失败。",
			);
		},

		async setWorkScreenMode(id: string, mode: ScreenMode) {
			await runGuard(
				`screen:${id}`,
				async () => {
					const updated = await postWorkScreenMode(id, mode);
					set((s) => ({
						taskDetails: { ...s.taskDetails, [id]: updated },
						notice: {
							text:
								mode === "takeover"
									? "已接手这个网页，现在由你操作。"
									: updated.paused
										? "已交回网页控制权；这件事仍保持暂停，不会自动继续。"
										: "已把网页控制权交回给 Pi。",
						},
					}));
					await get().refreshWork(id);
				},
				"切换网页控制权失败。",
			);
		},

		async loadDeliverableDetail(id: string): Promise<DeliverableItem | null> {
			const cached = get().deliverableBodies[id];
			if (cached?.body !== undefined) return cached;
			try {
				const detail = await fetchDeliverableDetail(id);
				set((s) => ({ deliverableBodies: { ...s.deliverableBodies, [id]: detail } }));
				return detail;
			} catch (e) {
				set({ error: friendlyLiveError(e, "读取成品内容失败。") });
				return null;
			}
		},

		async toggleDeliverableTemplate(id: string, reuse: boolean) {
			await runGuard(
				`tpl:${id}`,
				async () => {
					const updated = await postDeliverableTemplate(id, reuse);
					set((s) => ({
						deliverableBodies: { ...s.deliverableBodies, [id]: updated },
						notice: {
							text: reuse ? "已设为同类事的参考结构（只沿用栏目结构，绝不带走旧数据）。" : "已取消沿用这版结构。",
						},
					}));
					await Promise.all([get().refreshWork(), get().refreshAbout()]);
				},
				"更新成品沿用状态失败。",
			);
		},

		async setReportMode(mode: ReportMode) {
			await runGuard(
				"reportMode",
				async () => {
					const config = await patchConfig({ reportMode: mode });
					set({ config, notice: { text: "已更新汇报频率，立刻生效。" } });
					await get().refreshAbout();
				},
				"调整汇报频率失败。",
			);
		},

		async addHabit(text: string): Promise<boolean> {
			const res = await runGuard(
				"habit:add",
				async () => {
					const about = await postHabit(text.trim(), get().about?.habitGen);
					set({ about, notice: { text: "已记住这条习惯，立刻生效。" } });
					return true;
				},
				"保存习惯失败。",
			);
			return !!res;
		},

		async updateHabit(id: string, patch: { text?: string; enabled?: boolean; reportMode?: ReportMode }): Promise<boolean> {
			const res = await runGuard(
				`habit:${id}`,
				async () => {
					const about = await patchHabit(id, { ...patch, expectedHabitGen: get().about?.habitGen });
					set({ about, notice: { text: "已更新这条习惯，立刻生效。" } });
					return true;
				},
				"更新习惯失败。",
			);
			return !!res;
		},

		async removeHabit(id: string) {
			await runGuard(
				`habit:${id}`,
				async () => {
					const about = await deleteHabit(id, get().about?.habitGen);
					set({ about, notice: { text: "已删除这条习惯，不会再自动恢复。" } });
				},
				"删除习惯失败。",
			);
		},

		async setAutonomy(id: string, level: AutonomyLevel) {
			await runGuard(
				`autonomy:${id}`,
				async () => {
					const about = await patchAutonomy(id, level, get().about?.habitGen);
					set({ about, notice: { text: "已更新自主分寸，立刻生效。" } });
				},
				"更新自主分寸失败。",
			);
		},

		async reviewEvolutions() {
			if (get().reviewingEvolutions) return;
			set({ reviewingEvolutions: true, error: null });
			try {
				const res = await postEvolutionReview();
				set({
					reviewingEvolutions: false,
					evolutions: res.evolutions ?? [],
					notice: {
						text:
							(res.created?.length ?? 0) > 0
								? `发现 ${res.created!.length} 条有依据的改进候选，可在下方逐条确认。`
								: res.reason || "暂无新的可验证复盘记录。",
					},
				});
			} catch (e) {
				const notReady = e instanceof ApiError && (e.status === 404 || e.status === 405);
				set({
					reviewingEvolutions: false,
					notice: notReady ? { text: "暂无新的可验证复盘记录。" } : get().notice,
					error: notReady ? null : friendlyLiveError(e, "复盘检查失败，请稍后重试。"),
				});
			}
		},

		async actEvolution(id: string, action: "apply" | "revert" | "dismiss") {
			await runGuard(
				`evo:${id}`,
				async () => {
					const res = await postEvolutionAction(id, action);
					set((s) => ({
						evolutions: res.evolutions ?? s.evolutions,
						about: res.about ?? s.about,
						notice: { text: action === "apply" ? "已采纳这条改进，立刻生效。" : action === "revert" ? "已退回这条改进。" : "已忽略这条候选。" },
					}));
					if (!res.evolutions) await get().refreshEvolutions().catch(() => {});
					if (!res.about) await get().refreshAbout().catch(() => {});
				},
				"处理复盘候选失败。",
			);
		},

		async verifySelfPatch(id: string) {
			await runGuard(
				`patch:${id}`,
				async () => {
					await postSelfPatchVerify(id);
					await get().refreshSelfPatches();
					set({ notice: { text: "已完成隔离副本验证，请查看检验结果。" } });
				},
				"验证改进候选失败。",
			);
		},

		async applySelfPatch(id: string) {
			await runGuard(
				`patch:${id}`,
				async () => {
					await postSelfPatchApply(id);
					await get().refreshSelfPatches();
					set({ notice: { text: "已生成受控候选快照并挂起健康自检。" } });
				},
				"应用改进候选失败。",
			);
		},

		async checkSelfPatchHealth(id: string, healthy: boolean) {
			await runGuard(
				`patch:${id}`,
				async () => {
					await postSelfPatchHealthCheck(id, healthy);
					await get().refreshSelfPatches();
					set({ notice: { text: healthy ? "健康自检通过。" : "自检未通过，已自动回滚到原快照。" } });
				},
				"提交健康自检结果失败。",
			);
		},

		async rollbackSelfPatch(id: string, reason?: string) {
			await runGuard(
				`patch:${id}`,
				async () => {
					await postSelfPatchRollback(id, reason);
					await get().refreshSelfPatches();
					set({ notice: { text: "已一键回滚到原快照。" } });
				},
				"回滚快照失败。",
			);
		},

		async switchToClassicMode() {
			await runGuard(
				"switch-classic",
				async () => {
					const cfg = await patchConfig({ enabled: false });
					set({ config: cfg });
					useStore.getState().set({ oneAgentEnabled: false });
				},
				"切回经典模式失败。",
			);
		},
	};
}
