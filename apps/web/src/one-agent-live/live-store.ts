/**
 * 「唯一终身主会话」实时状态仓库核心：
 * - 首屏拉取 /api/one-agent/bootstrap 一致快照
 * - 订阅 WS one_agent.event，通过 afterSeq 去重并自动追平
 * - 幂等 clientId、草稿保护、409 冲突自动刷新；工作台与关于我操作委托给 live-store-ops.ts
 */
import { create } from "zustand";
import { ApiError } from "../api";
import { newClientId } from "../replies";
import { useStore } from "../store";
import type { OneAgentWsEvent } from "./ws-bridge";
import type { Attachment } from "../types";
import {
	fetchAbout,
	fetchBootstrap,
	fetchConfig,
	fetchEventsAfter,
	fetchEvolutions,
	fetchSelfPatches,
	fetchTimeline,
	fetchWorkDetail,
	fetchWorkList,
	patchConfig,
	postCorrectCommand,
	postMessage,
	postTurnPage,
	type AboutMeData,
	type AutonomyLevel,
	type CorrectFix,
	type DeliverableItem,
	type EvolutionItem,
	type GuardianStatus,
	type LegacyTaskItem,
	type LiveWorkItem,
	type MemoryStatus,
	type OneAgentConfig,
	type ReportMode,
	type ScreenMode,
	type SelfPatchItem,
	type SendMode,
	type TimelineMessage,
} from "./api";
import { createLiveOps, friendlyLiveError } from "./live-store-ops";

export interface LiveNotice {
	text: string;
	tone?: "info" | "warn";
	actionLabel?: string;
	actionKind?: "open_work" | "open_about" | "open_scene";
	targetId?: string;
}

export interface LiveStoreState {
	loading: boolean;
	ready: boolean;
	error: string | null;
	notice: LiveNotice | null;
	config: OneAgentConfig | null;
	messages: TimelineMessage[];
	hasMoreTimeline: boolean;
	nextBeforeSeq: number | null;
	loadingOlder: boolean;
	tasks: LiveWorkItem[];
	taskDetails: Record<string, LiveWorkItem>;
	running: number;
	legacyTasks: LegacyTaskItem[];
	deliverables: DeliverableItem[];
	deliverableBodies: Record<string, DeliverableItem>;
	about: AboutMeData | null;
	evolutions: EvolutionItem[];
	activePlaybookChecks: Record<string, string[]>;
	reviewingEvolutions: boolean;
	selfPatches: SelfPatchItem[];
	immutableCoreRules: string[];
	guardianStatus: GuardianStatus | null;
	memoryStatus: MemoryStatus | null;
	lastEventSeq: number;
	draft: string;
	composerAttachments: Attachment[];
	supplementWorkId: string | null;
	reviseDeliverableId: string | null;
	sending: boolean;
	busyIds: Record<string, boolean>;
	pendingClientKey: { sig: string; clientId: string } | null;
	externalEffectsByCmd: Record<string, string[]>;
	aboutUnread: boolean;

	reset: () => void;
	dismissNotice: () => void;
	clearError: () => void;
	clearAboutUnread: () => void;
	setDraft: (text: string) => void;
	addAttachment: (att: Attachment) => void;
	removeAttachment: (fileId: string) => void;
	setSupplementWork: (workId: string | null) => void;
	setReviseDeliverable: (deliverableId: string | null) => void;

	bootstrap: () => Promise<void>;
	loadOlderTimeline: () => Promise<void>;
	syncEventsAfter: () => Promise<void>;
	handleWsEvent: (ev: OneAgentWsEvent) => void;
	refreshLatestTimeline: () => Promise<void>;
	refreshWork: (detailId?: string | null) => Promise<void>;
	refreshAbout: () => Promise<void>;
	refreshEvolutions: () => Promise<void>;
	refreshSelfPatches: () => Promise<void>;

	sendMessage: (overrideText?: string) => Promise<boolean>;
	turnPage: () => Promise<void>;
	toggleEphemeral: () => Promise<void>;
	correctCommand: (commandId: string, fix: CorrectFix) => Promise<void>;

	loadWorkDetail: (id: string) => Promise<LiveWorkItem | null>;
	pauseWork: (id: string, reason?: string) => Promise<void>;
	resumeWork: (id: string) => Promise<void>;
	noteWork: (id: string, text: string) => Promise<boolean>;
	decideWork: (id: string, decisionId: string, optionId: string, expectedRevision?: number) => Promise<void>;
	setWorkScreenMode: (id: string, mode: ScreenMode) => Promise<void>;
	loadDeliverableDetail: (id: string) => Promise<DeliverableItem | null>;
	toggleDeliverableTemplate: (id: string, reuse: boolean) => Promise<void>;
	setReportMode: (mode: ReportMode) => Promise<void>;
	addHabit: (text: string) => Promise<boolean>;
	updateHabit: (id: string, patch: { text?: string; enabled?: boolean; reportMode?: ReportMode }) => Promise<boolean>;
	removeHabit: (id: string) => Promise<void>;
	setAutonomy: (id: string, level: AutonomyLevel) => Promise<void>;
	reviewEvolutions: () => Promise<void>;
	actEvolution: (id: string, action: "apply" | "revert" | "dismiss") => Promise<void>;
	verifySelfPatch: (id: string) => Promise<void>;
	applySelfPatch: (id: string) => Promise<void>;
	checkSelfPatchHealth: (id: string, healthy: boolean) => Promise<void>;
	rollbackSelfPatch: (id: string, reason?: string) => Promise<void>;
	switchToClassicMode: () => Promise<void>;
}

const INITIAL_DATA = {
	loading: false,
	ready: false,
	error: null as string | null,
	notice: null as LiveNotice | null,
	config: null as OneAgentConfig | null,
	messages: [] as TimelineMessage[],
	hasMoreTimeline: false,
	nextBeforeSeq: null as number | null,
	loadingOlder: false,
	tasks: [] as LiveWorkItem[],
	taskDetails: {} as Record<string, LiveWorkItem>,
	running: 0,
	legacyTasks: [] as LegacyTaskItem[],
	deliverables: [] as DeliverableItem[],
	deliverableBodies: {} as Record<string, DeliverableItem>,
	about: null as AboutMeData | null,
	evolutions: [] as EvolutionItem[],
	activePlaybookChecks: {} as Record<string, string[]>,
	reviewingEvolutions: false,
	selfPatches: [] as SelfPatchItem[],
	immutableCoreRules: [] as string[],
	guardianStatus: null as GuardianStatus | null,
	memoryStatus: null as MemoryStatus | null,
	lastEventSeq: 0,
	draft: "",
	composerAttachments: [] as Attachment[],
	supplementWorkId: null as string | null,
	reviseDeliverableId: null as string | null,
	sending: false,
	busyIds: {} as Record<string, boolean>,
	pendingClientKey: null as { sig: string; clientId: string } | null,
	externalEffectsByCmd: {} as Record<string, string[]>,
	aboutUnread: false,
};

/** 合并两批时间线消息，按 id 去重并保持时间/序号升序。 */
export function mergeTimelineMessages(existing: readonly TimelineMessage[], incoming: readonly TimelineMessage[]): TimelineMessage[] {
	const byId = new Map<string, TimelineMessage>();
	for (const m of existing) byId.set(m.id, m);
	for (const m of incoming) byId.set(m.id, m);
	return [...byId.values()].sort((a, b) => {
		const sa = typeof a.seq === "number" ? a.seq : null;
		const sb = typeof b.seq === "number" ? b.seq : null;
		if (sa !== null && sb !== null && sa !== sb) return sa - sb;
		return (a.createdAt ?? a.created_at ?? 0) - (b.createdAt ?? b.created_at ?? 0);
	});
}

const pendingRefresh = { timeline: false, work: false, about: false, evolutions: false, patches: false, config: false, workIds: new Set<string>() };
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let syncingEvents = false;

function scheduleRefresh(store: () => LiveStoreState, kind: string, payload?: Record<string, unknown>) {
	const workId = typeof payload?.workId === "string" ? payload.workId : null;
	if (workId) pendingRefresh.workIds.add(workId);
	if (kind === "timeline.appended" || kind.startsWith("command.") || kind === "segment.opened") {
		pendingRefresh.timeline = true;
		if (kind !== "segment.opened") pendingRefresh.work = true;
	}
	if (kind.startsWith("work.") || kind === "screen.changed") {
		pendingRefresh.work = true;
		pendingRefresh.timeline = true;
		if (kind === "work.delivered" || kind === "work.progress") pendingRefresh.about = true;
	}
	if (kind === "template.changed" || kind === "about.changed") {
		pendingRefresh.about = true;
		pendingRefresh.work = true;
	}
	if (kind === "evolution.changed") {
		pendingRefresh.evolutions = true;
		pendingRefresh.about = true;
	}
	if (kind.startsWith("self_patch.")) pendingRefresh.patches = true;
	if (kind === "config.changed") pendingRefresh.config = true;

	if (flushTimer) return;
	flushTimer = setTimeout(() => {
		flushTimer = null;
		const st = store();
		const jobs: Promise<unknown>[] = [];
		const wids = [...pendingRefresh.workIds];
		pendingRefresh.workIds.clear();
		if (pendingRefresh.config) {
			pendingRefresh.config = false;
			jobs.push(fetchConfig().then((config) => useOneAgentLive.setState({ config })).catch(() => {}));
		}
		if (pendingRefresh.timeline) {
			pendingRefresh.timeline = false;
			jobs.push(st.refreshLatestTimeline().catch(() => {}));
		}
		if (pendingRefresh.work) {
			pendingRefresh.work = false;
			const openId = wids.find((id) => !!st.taskDetails[id]) ?? null;
			jobs.push(st.refreshWork(openId).catch(() => {}));
		}
		if (pendingRefresh.about) {
			pendingRefresh.about = false;
			jobs.push(st.refreshAbout().catch(() => {}));
		}
		if (pendingRefresh.evolutions) {
			pendingRefresh.evolutions = false;
			jobs.push(st.refreshEvolutions().catch(() => {}));
		}
		if (pendingRefresh.patches) {
			pendingRefresh.patches = false;
			jobs.push(st.refreshSelfPatches().catch(() => {}));
		}
		void Promise.all(jobs);
	}, 60);
}

export const useOneAgentLive = create<LiveStoreState>((set, get) => {
	const setBusy = (key: string, busy: boolean) =>
		set((s) => {
			const next = { ...s.busyIds };
			if (busy) next[key] = true;
			else delete next[key];
			return { busyIds: next };
		});

	const runGuard = async <T>(busyKey: string | null, fn: () => Promise<T>, fallback: string): Promise<T | null> => {
		if (busyKey && get().busyIds[busyKey]) return null;
		if (busyKey) setBusy(busyKey, true);
		try {
			return await fn();
		} catch (e) {
			const msg = friendlyLiveError(e, fallback);
			if (e instanceof ApiError && e.status === 409) {
				void get().bootstrap().catch(() => {});
				set({ notice: { text: msg, tone: "warn" } });
			} else {
				set({ error: msg });
			}
			return null;
		} finally {
			if (busyKey) setBusy(busyKey, false);
		}
	};

	return {
		...INITIAL_DATA,
		...createLiveOps(set, get, runGuard),

		reset: () => {
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			pendingRefresh.timeline = pendingRefresh.work = pendingRefresh.about = pendingRefresh.evolutions = pendingRefresh.patches = pendingRefresh.config = false;
			pendingRefresh.workIds.clear();
			set({ ...INITIAL_DATA });
		},
		dismissNotice: () => set({ notice: null }),
		clearError: () => set({ error: null }),
		clearAboutUnread: () => set({ aboutUnread: false }),
		setDraft: (draft) => set({ draft }),
		addAttachment: (att) =>
			set((s) => ({
				composerAttachments: s.composerAttachments.some((x) => x.fileId === att.fileId) ? s.composerAttachments : [...s.composerAttachments, att],
			})),
		removeAttachment: (fileId) => set((s) => ({ composerAttachments: s.composerAttachments.filter((x) => x.fileId !== fileId) })),
		setSupplementWork: (workId) => set({ supplementWorkId: workId, reviseDeliverableId: null }),
		setReviseDeliverable: (deliverableId) => set({ reviseDeliverableId: deliverableId, supplementWorkId: null }),

		async bootstrap() {
			set((s) => ({ loading: !s.ready, error: null }));
			try {
				const snap = await fetchBootstrap();
				const details: Record<string, LiveWorkItem> = { ...get().taskDetails };
				for (const t of snap.tasks) {
					if (details[t.id]) details[t.id] = { ...details[t.id], ...t };
				}
				set({
					loading: false,
					ready: true,
					error: null,
					config: snap.config,
					messages: snap.timeline.messages,
					hasMoreTimeline: snap.timeline.hasMore,
					nextBeforeSeq: snap.timeline.nextBeforeSeq,
					tasks: snap.tasks,
					taskDetails: details,
					running: snap.running,
					legacyTasks: snap.legacyTasks ?? [],
					deliverables: snap.deliverables ?? [],
					about: snap.about,
					evolutions: snap.evolutions ?? [],
					selfPatches: snap.selfPatches ?? [],
					memoryStatus: snap.memoryStatus ?? snap.about?.memoryStatus ?? null,
					lastEventSeq: Math.max(get().lastEventSeq, snap.lastEventSeq ?? snap.config.lastEventSeq ?? 0),
				});
				useStore.setState({ oneAgentEnabled: snap.config.enabled });
			} catch (e) {
				set({ loading: false, error: friendlyLiveError(e, "加载主会话失败，请稍后重试。") });
			}
		},

		async loadOlderTimeline() {
			const { loadingOlder, hasMoreTimeline, nextBeforeSeq } = get();
			if (loadingOlder || !hasMoreTimeline || nextBeforeSeq === null) return;
			set({ loadingOlder: true });
			try {
				const page = await fetchTimeline({ beforeSeq: nextBeforeSeq, limit: 50 });
				set((s) => ({
					loadingOlder: false,
					messages: mergeTimelineMessages(page.messages, s.messages),
					hasMoreTimeline: page.hasMore,
					nextBeforeSeq: page.nextBeforeSeq,
				}));
			} catch (e) {
				set({ loadingOlder: false, error: friendlyLiveError(e, "加载更早记录失败。") });
			}
		},

		async refreshLatestTimeline() {
			const page = await fetchTimeline({ limit: 50 });
			set((s) => ({
				messages: mergeTimelineMessages(s.messages, page.messages),
				hasMoreTimeline: s.messages.length > 50 ? s.hasMoreTimeline : page.hasMore,
				nextBeforeSeq: s.messages.length > 50 ? s.nextBeforeSeq : page.nextBeforeSeq,
			}));
		},

		async refreshWork(detailId) {
			const w = await fetchWorkList();
			let detail: LiveWorkItem | null = null;
			if (detailId) detail = await fetchWorkDetail(detailId).catch(() => null);
			set((s) => {
				const nextDetails = { ...s.taskDetails };
				for (const item of w.tasks) {
					if (nextDetails[item.id]) nextDetails[item.id] = { ...nextDetails[item.id], ...item };
				}
				if (detail) nextDetails[detail.id] = detail;
				return {
					tasks: w.tasks,
					running: w.running,
					legacyTasks: w.legacyTasks ?? [],
					deliverables: w.deliverables ?? [],
					taskDetails: nextDetails,
				};
			});
		},

		async refreshAbout() {
			const about = await fetchAbout();
			set({ about, memoryStatus: about.memoryStatus ?? get().memoryStatus });
		},

		async refreshEvolutions() {
			const r = await fetchEvolutions();
			set({ evolutions: r.evolutions ?? [], activePlaybookChecks: r.activePlaybookChecks ?? {} });
		},

		async refreshSelfPatches() {
			const r = await fetchSelfPatches();
			set({ selfPatches: r.selfPatches ?? [], immutableCoreRules: r.immutableCoreRules ?? [], guardianStatus: r.guardianStatus ?? null });
		},

		async syncEventsAfter() {
			if (syncingEvents) return;
			syncingEvents = true;
			try {
				let cursor = get().lastEventSeq;
				let rounds = 0;
				let touched = false;
				while (rounds < 10) {
					rounds++;
					const batch = await fetchEventsAfter(cursor);
					for (const ev of batch.events) {
						const seq = Number(ev.eventSeq ?? ev.seq ?? 0);
						if (seq > cursor) cursor = seq;
						scheduleRefresh(get, ev.kind, ev.payload);
						touched = true;
					}
					const nextSeq = Math.max(cursor, batch.nextSeq ?? cursor);
					if (nextSeq > get().lastEventSeq) set({ lastEventSeq: nextSeq });
					cursor = nextSeq;
					if (!batch.hasMore) break;
				}
				if (!touched && !get().ready) await get().bootstrap();
			} catch {
				void get().bootstrap().catch(() => {});
			} finally {
				syncingEvents = false;
			}
		},

		handleWsEvent(ev) {
			const seq = Number(ev.eventSeq ?? ev.seq ?? 0);
			const cur = get().lastEventSeq;
			if (seq > 0 && seq <= cur) return;
			if (seq > cur + 1 && cur > 0) {
				void get().syncEventsAfter();
				return;
			}
			if (seq > cur) set({ lastEventSeq: seq });
			if (ev.kind === "about.changed" || ev.kind === "evolution.changed") set({ aboutUnread: true });
			scheduleRefresh(get, ev.kind, ev.payload);
		},

		async sendMessage(overrideText) {
			const s = get();
			const raw = overrideText !== undefined ? overrideText : s.draft;
			const atts = overrideText !== undefined ? [] : s.composerAttachments;
			if ((!raw.trim() && !atts.length) || s.sending) return false;

			const targetWork = s.supplementWorkId ? (s.taskDetails[s.supplementWorkId] ?? s.tasks.find((t) => t.id === s.supplementWorkId)) : null;
			const targetDeliv = s.reviseDeliverableId ? (s.deliverableBodies[s.reviseDeliverableId] ?? s.deliverables.find((d) => d.id === s.reviseDeliverableId)) : null;
			const mode: SendMode = targetDeliv ? "revise_deliverable" : targetWork ? "supplement" : "auto";
			const attachmentIds = atts.map((a) => a.fileId);
			const sig = JSON.stringify([raw, attachmentIds, mode, targetWork?.id ?? null, targetDeliv?.id ?? null, targetWork?.revision ?? targetDeliv?.revision ?? null]);
			const clientId = s.pendingClientKey?.sig === sig ? s.pendingClientKey.clientId : newClientId();
			const backup = { draft: s.draft, atts: s.composerAttachments, supp: s.supplementWorkId, revise: s.reviseDeliverableId };

			set({
				sending: true,
				error: null,
				pendingClientKey: null,
				...(overrideText === undefined ? { draft: "", composerAttachments: [], supplementWorkId: null, reviseDeliverableId: null } : {}),
			});

			try {
				const res = await postMessage({
					text: raw,
					clientId,
					...(attachmentIds.length ? { attachments: attachmentIds } : {}),
					mode,
					...(targetWork ? { targetWorkId: targetWork.id, expectedRevision: targetWork.revision } : {}),
					...(targetDeliv ? { targetDeliverableId: targetDeliv.id, expectedRevision: targetDeliv.revision } : {}),
				});
				set((prev) => ({ sending: false, lastEventSeq: Math.max(prev.lastEventSeq, res.lastEventSeq ?? prev.lastEventSeq) }));
				await Promise.all([get().refreshLatestTimeline(), get().refreshWork(res.workItem?.id ?? null)]);
				return true;
			} catch (e) {
				const msg = friendlyLiveError(e, "发送失败，请重试。");
				set((prev) => {
					const restoreDraft = overrideText === undefined && !prev.draft && !prev.composerAttachments.length;
					return {
						sending: false,
						error: e instanceof ApiError && e.status === 409 ? null : msg,
						notice: e instanceof ApiError && e.status === 409 ? { text: msg, tone: "warn" } : prev.notice,
						...(restoreDraft
							? { draft: backup.draft, composerAttachments: backup.atts, supplementWorkId: backup.supp, reviseDeliverableId: backup.revise, pendingClientKey: { sig, clientId } }
							: {}),
					};
				});
				if (e instanceof ApiError && e.status === 409) void get().bootstrap().catch(() => {});
				return false;
			}
		},

		async turnPage() {
			await runGuard(
				"turn-page",
				async () => {
					const res = await postTurnPage(newClientId());
					set({ config: res.config, supplementWorkId: null, reviseDeliverableId: null, notice: { text: "已翻篇，后台事项继续推进，历史记录完整保留。" } });
					await get().refreshLatestTimeline();
				},
				"翻篇失败，请稍后重试。",
			);
		},

		async toggleEphemeral() {
			const cur = !!get().config?.ephemeralMode;
			await runGuard(
				"ephemeral",
				async () => {
					const config = await patchConfig({ ephemeralMode: !cur });
					set({
						config,
						notice: { text: config.ephemeralMode ? "已开启「只聊这一次」，不会记入关于我。" : "已结束临时聊天，恢复正常记忆与习惯。" },
					});
					await get().refreshLatestTimeline();
				},
				"切换临时聊天失败。",
			);
		},

		async correctCommand(commandId, fix) {
			await runGuard(
				`correct:${commandId}`,
				async () => {
					const res = await postCorrectCommand(commandId, fix);
					if (res.corrected === false) {
						set((s) => ({
							externalEffectsByCmd: { ...s.externalEffectsByCmd, [commandId]: res.externalEffects ?? [] },
							notice: { text: res.externalEffects?.[0] ?? "这项操作已经生效，无法一键撤回。", tone: "warn" },
						}));
					} else {
						const label = fix === "separate_task" ? "已拆成独立的一件事" : fix === "merge_prev" ? "已补进上一件事" : "已改为只出文字稿";
						set({ notice: { text: label } });
					}
					await Promise.all([get().refreshLatestTimeline(), get().refreshWork()]);
				},
				"纠正归类失败，请稍后重试。",
			);
		},
	};
});

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", () => {
		useOneAgentLive.getState().reset();
	});
}
