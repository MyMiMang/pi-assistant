/**
 * 「唯一终身主会话」前端接口契约与纯辅助函数：
 * 完整封装 /api/one-agent/*（里程碑 A/B/C）及主入口附件上传，零演示态依赖。
 */
import { api } from "../api";
import { upload, type UploadProgress } from "../upload";
import type { Attachment } from "../types";

export type ReportMode = "default" | "digest" | "minimal";
export type AutonomyLevel = "auto" | "brief" | "ask";
export type SceneKind = "live_page" | "draft" | "evidence";
export type CorrectFix = "separate_task" | "merge_prev" | "draft_only";
export type ScreenMode = "watch" | "takeover";
export type SendMode = "auto" | "new" | "supplement" | "revise_deliverable";

export interface OneAgentConfig {
	enabled: boolean;
	agentId: string | null;
	conversationId: string | null;
	reportMode: ReportMode;
	mergedProgressCount: number;
	ephemeralMode: boolean;
	habitGen: number;
	activeSegmentId: string | null;
	lastEventSeq: number;
}

export interface PendingDecisionOption {
	id: string;
	label: string;
}

export interface PendingDecision {
	decisionId: string;
	expectedRevision: number;
	workId: string;
	question: string;
	options: PendingDecisionOption[];
	messageId?: string;
}

export interface OneAgentCommandRef {
	id: string;
	kind: string;
	workId: string | null;
	fix: string | null;
	revision: number | null;
	status?: string;
	ephemeral?: boolean;
	availableFixes?: CorrectFix[];
}

export interface TimelineMessage {
	id: string;
	seq?: number | null;
	role: "user" | "assistant" | "system";
	content: string;
	text?: string;
	createdAt: number;
	created_at?: number;
	day: string;
	meta?: Record<string, unknown>;
	command?: OneAgentCommandRef | null;
	workItem?: { id: string; title: string; status: string; revision: number } | null;
	pendingDecision?: PendingDecision | null;
	deliverable?: { id: string; title: string } | null;
}

export interface TimelineResponse {
	messages: TimelineMessage[];
	hasMore: boolean;
	nextBeforeSeq: number | null;
}

export interface WorkStep {
	kind: string;
	createdAt: number;
	revision?: number;
	label?: string;
	reason?: string;
	root?: string;
	text?: string;
	merged?: boolean;
	optionId?: string;
	deliverableId?: string;
}

export interface LiveWorkItem {
	id: string;
	title: string;
	status: "pending" | "active" | "blocked" | "paused" | "done" | "cancelled" | string;
	revision: number;
	running: number;
	paused: boolean;
	scopeKind: "private";
	requirement?: string;
	createdAt: number;
	updatedAt: number;
	progress: string | null;
	blocker: string | null;
	autoRetries: number;
	verification: string | null;
	sceneKind: SceneKind;
	browserPageId?: string;
	screenMode?: ScreenMode;
	agentId: string;
	cards: string[];
	rules: string[];
	steps: WorkStep[];
	draftPreview?: string;
	outline?: string;
	evidence?: string[];
	pendingDecision?: PendingDecision | null;
	deliverableId?: string | null;
	ephemeral: boolean;
}

export interface LegacyTaskItem {
	id: string;
	title: string;
	status: string;
	updatedAt: number;
	source: "work_item" | "subagent" | string;
	readOnly: true;
}

export interface DeliverableItem {
	id: string;
	workId: string;
	revision: number;
	title: string;
	kind: string;
	body?: string;
	preview?: string;
	outline: string;
	parentId: string | null;
	createdAt: number;
	reuse: boolean;
	ephemeral: boolean;
	standards?: { sections?: string[]; checks?: string[] } | string[];
}

export interface WorkListResponse {
	tasks: LiveWorkItem[];
	running: number;
	legacyTasks: LegacyTaskItem[];
	deliverables: DeliverableItem[];
}

export interface HabitItem {
	id: string;
	text: string;
	enabled: boolean;
	systemKey: string | null;
	generation: number;
	updatedAt: number;
	reportMode?: ReportMode;
	mergedProgressCount?: number;
}

export interface AutonomyItem {
	id: string;
	label: string;
	level: AutonomyLevel;
}

export interface MemoryStatus {
	providerId?: string;
	projectBanksCount?: number;
	tombstoneCount?: number;
	fallbackTimeoutMs?: number;
	backend?: string;
	healthy?: boolean;
	degraded?: boolean;
	fallbackActive?: boolean;
	summary?: string;
	timeoutMs?: number;
}

export interface AboutMeData {
	habits: HabitItem[];
	habitGen: number;
	reportMode: ReportMode;
	mergedProgressCount: number;
	autonomy: AutonomyItem[];
	reusedDeliverables: { id: string; title: string }[];
	singleConfirmItems: string[];
	lockedRedLines: string[];
	memoryStatus?: MemoryStatus | null;
}

export interface EvolutionItem {
	id: string;
	kind?: "habit_rule" | "playbook_card" | "skill_update" | string;
	title?: string;
	summary?: string;
	proposal?: string | Record<string, unknown>;
	evidenceSummary?: string;
	evidence?: string | string[];
	evidenceRef?: string;
	appliedRef?: string | null;
	previousRef?: string | null;
	status: "proposed" | "applied" | "reverted" | "dismissed" | string;
	createdAt?: number;
	updatedAt?: number;
}

export interface GuardianStatus {
	healthy: boolean;
	activeSnapshotRef: string | null;
	lastCheckAt: number | null;
	lastRollbackReason: string | null;
}

export interface SelfPatchVerificationStep {
	name: string;
	exitCode: number;
	log: string;
}

export interface SelfPatchVerificationReport {
	ok: boolean;
	exitCode: number;
	baseHead: string;
	patchSha256: string;
	steps: SelfPatchVerificationStep[];
	verifiedAt: number;
}

export interface SelfPatchItem {
	id: string;
	title?: string;
	problem?: string;
	diagnosis?: string;
	targetFiles?: string[];
	patchDiff?: string;
	proposal?: string | Record<string, unknown>;
	status: "proposed" | "verified" | "rejected" | "applied_staged" | "applied" | "rolled_back" | string;
	healthCheckStatus?: "pending_health_check" | "healthy" | "failed_auto_rolled_back" | "rolled_back" | null;
	verificationReport?: SelfPatchVerificationReport | null;
	lastRollbackReason?: string | null;
	healthDetail?: string;
	verifyLog?: string;
	verifySummary?: string;
	snapshotRef?: string | null;
	rollbackReason?: string | null;
	createdAt?: number;
	updatedAt?: number;
}

export interface OneAgentBootstrap {
	config: OneAgentConfig;
	timeline: TimelineResponse;
	tasks: LiveWorkItem[];
	running: number;
	legacyTasks: LegacyTaskItem[];
	deliverables: DeliverableItem[];
	about: AboutMeData;
	evolutions: EvolutionItem[];
	selfPatches: SelfPatchItem[];
	memoryStatus?: MemoryStatus | null;
	lastEventSeq: number;
}

export interface OneAgentEventItem {
	type: "one_agent.event";
	seq?: number;
	eventSeq?: number;
	kind: string;
	payload?: Record<string, unknown>;
}

export interface EventsAfterResponse {
	events: OneAgentEventItem[];
	hasMore: boolean;
	nextSeq: number;
	lastEventSeq: number;
}

export interface SendMessagePayload {
	text: string;
	clientId: string;
	attachments?: string[];
	mode?: SendMode;
	targetWorkId?: string;
	targetDeliverableId?: string;
	expectedRevision?: number;
	ephemeral?: boolean;
}

export interface SendMessageResponse {
	command: OneAgentCommandRef;
	userMessage: TimelineMessage;
	immediateReply?: TimelineMessage;
	workItem?: LiveWorkItem;
	deliverable?: DeliverableItem;
	lastEventSeq: number;
	externalEffects: string[];
}

export interface CorrectResponse extends SendMessageResponse {
	corrected?: boolean;
}

export interface EvolutionsResponse {
	evolutions: EvolutionItem[];
	activePlaybookChecks?: Record<string, string[]>;
}

export interface EvolutionReviewResponse {
	created?: EvolutionItem[];
	evolutions: EvolutionItem[];
	reason?: string;
}

export interface EvolutionActionResponse {
	evolution?: EvolutionItem;
	evolutions?: EvolutionItem[];
	about?: AboutMeData;
}

export interface SelfPatchesResponse {
	selfPatches: SelfPatchItem[];
	immutableCoreRules?: string[];
	guardianStatus?: GuardianStatus;
}

const BASE = "/api/one-agent";

export const fetchConfig = () => api<OneAgentConfig>(`${BASE}/config`);
export const patchConfig = (patch: { enabled?: boolean; reportMode?: ReportMode; ephemeralMode?: boolean }) =>
	api<OneAgentConfig>(`${BASE}/config`, { method: "PATCH", json: patch });
export const fetchBootstrap = () => api<OneAgentBootstrap>(`${BASE}/bootstrap`);
export const fetchTimeline = (opts?: { beforeSeq?: number; limit?: number }) => {
	const q = new URLSearchParams();
	if (opts?.beforeSeq !== undefined) q.set("beforeSeq", String(opts.beforeSeq));
	if (opts?.limit !== undefined) q.set("limit", String(opts.limit));
	const qs = q.toString();
	return api<TimelineResponse>(`${BASE}/timeline${qs ? `?${qs}` : ""}`);
};
export const fetchEventsAfter = (afterSeq: number) => api<EventsAfterResponse>(`${BASE}/events?afterSeq=${encodeURIComponent(String(afterSeq))}`);

export const postMessage = (payload: SendMessagePayload) => api<SendMessageResponse>(`${BASE}/messages`, { method: "POST", json: payload });
export const postTurnPage = (clientId?: string) => api<{ segmentId: string; config: OneAgentConfig }>(`${BASE}/turn-page`, { method: "POST", json: clientId ? { clientId } : {} });
export const postCorrectCommand = (commandId: string, fix: CorrectFix) =>
	api<CorrectResponse>(`${BASE}/commands/${encodeURIComponent(commandId)}/correct`, { method: "POST", json: { fix } });

export const fetchWorkList = () => api<WorkListResponse>(`${BASE}/work`);
export const fetchWorkDetail = (id: string) => api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}`);
export const postWorkPause = (id: string, expectedRevision: number, reason?: string) =>
	api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}/pause`, { method: "POST", json: { expectedRevision, ...(reason ? { reason } : {}) } });
export const postWorkResume = (id: string, expectedRevision: number) =>
	api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}/resume`, { method: "POST", json: { expectedRevision } });
export const postWorkNote = (id: string, text: string, expectedRevision: number) =>
	api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}/note`, { method: "POST", json: { text, expectedRevision } });
export const postWorkDecide = (id: string, decisionId: string, optionId: string, expectedRevision: number) =>
	api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}/decide`, { method: "POST", json: { decisionId, optionId, expectedRevision } });
export const postWorkScreenMode = (id: string, mode: ScreenMode) =>
	api<LiveWorkItem>(`${BASE}/work/${encodeURIComponent(id)}/screen-mode`, { method: "POST", json: { mode } });

export const fetchDeliverables = () => api<{ deliverables: DeliverableItem[] }>(`${BASE}/deliverables`);
export const fetchDeliverableDetail = (id: string) => api<DeliverableItem>(`${BASE}/deliverables/${encodeURIComponent(id)}`);
export const postDeliverableTemplate = (id: string, reuse: boolean) =>
	api<DeliverableItem>(`${BASE}/deliverables/${encodeURIComponent(id)}/template`, { method: "POST", json: { reuse } });

export const fetchAbout = () => api<AboutMeData>(`${BASE}/about`);
export const postHabit = (text: string, expectedHabitGen?: number) =>
	api<AboutMeData & { id?: string; habit?: HabitItem | null }>(`${BASE}/habits`, { method: "POST", json: { text, ...(expectedHabitGen !== undefined ? { expectedHabitGen } : {}) } });
export const patchHabit = (id: string, patch: { text?: string; enabled?: boolean; reportMode?: ReportMode; expectedHabitGen?: number }) =>
	api<AboutMeData & { id?: string; habit?: HabitItem | null }>(`${BASE}/habits/${encodeURIComponent(id)}`, { method: "PATCH", json: patch });
export const deleteHabit = (id: string, expectedHabitGen?: number) =>
	api<AboutMeData>(`${BASE}/habits/${encodeURIComponent(id)}`, { method: "DELETE", json: expectedHabitGen !== undefined ? { expectedHabitGen } : {} });
export const patchAutonomy = (id: string, level: AutonomyLevel, expectedHabitGen?: number) =>
	api<AboutMeData>(`${BASE}/autonomy/${encodeURIComponent(id)}`, { method: "PATCH", json: { level, ...(expectedHabitGen !== undefined ? { expectedHabitGen } : {}) } });

export const fetchEvolutions = () => api<EvolutionsResponse>(`${BASE}/evolutions`);
export const postEvolutionReview = () => api<EvolutionReviewResponse>(`${BASE}/evolutions/review`, { method: "POST", json: {} });
export const postEvolutionAction = (id: string, action: "apply" | "revert" | "dismiss") =>
	api<EvolutionActionResponse>(`${BASE}/evolutions/${encodeURIComponent(id)}/${action}`, { method: "POST", json: {} });

export const fetchSelfPatches = () => api<SelfPatchesResponse>(`${BASE}/self-patches`);
export const postSelfPatchPropose = (payload: { title: string; problem: string; diagnosis: string; targetFiles: string[]; patchDiff: string }) =>
	api<SelfPatchItem>(`${BASE}/self-patches/propose`, { method: "POST", json: payload });
export const postSelfPatchVerify = (id: string) => api<SelfPatchItem>(`${BASE}/self-patches/${encodeURIComponent(id)}/verify`, { method: "POST", json: {} });
export const postSelfPatchApply = (id: string) => api<SelfPatchItem>(`${BASE}/self-patches/${encodeURIComponent(id)}/apply`, { method: "POST", json: { confirmToken: true } });
export const postSelfPatchHealthCheck = (id: string, healthy: boolean, detail?: string) =>
	api<SelfPatchItem>(`${BASE}/self-patches/${encodeURIComponent(id)}/health-check`, { method: "POST", json: { healthy, ...(detail ? { detail } : {}) } });
export const postSelfPatchRollback = (id: string, reason?: string) =>
	api<SelfPatchItem>(`${BASE}/self-patches/${encodeURIComponent(id)}/rollback`, { method: "POST", json: reason ? { reason } : {} });

export const uploadOneAgentFile = (agentId: string, file: File, onProgress?: UploadProgress, signal?: AbortSignal): Promise<Attachment> =>
	upload(agentId, file, onProgress, signal);

/** 纯函数：优先信任后端 availableFixes；后端未返回时按同一运行段与当前版本安全推算可展示纠错按钮。 */
export function computeAvailableFixes(
	msg: TimelineMessage,
	allMessages: readonly TimelineMessage[],
	tasksById: Record<string, LiveWorkItem>,
): CorrectFix[] {
	const cmd = msg.command;
	if (!cmd) return [];
	if (Array.isArray(cmd.availableFixes)) return cmd.availableFixes;
	if (cmd.fix || !cmd.workId) return [];
	if (cmd.kind !== "new" && cmd.kind !== "supplement" && cmd.kind !== "revise_deliverable") return [];
	const live = tasksById[cmd.workId];
	const status = live?.status ?? msg.workItem?.status;
	const curRev = live?.revision ?? msg.workItem?.revision;
	if (status === "paused" || status === "cancelled" || status === "done") return [];
	if (typeof curRev === "number" && typeof cmd.revision === "number" && curRev !== cmd.revision) return [];
	// 仅对该事项最近一次关联的收件展示纠错，避免历史消息误触旧版本
	const myIdx = allMessages.findIndex((m) => m.id === msg.id);
	if (myIdx >= 0) {
		for (let i = myIdx + 1; i < allMessages.length; i++) {
			const later = allMessages[i];
			if (later.command?.workId === cmd.workId) return [];
		}
	}
	const out: CorrectFix[] = [];
	if (cmd.kind === "supplement") {
		out.push("separate_task");
	} else if (cmd.kind === "new" && myIdx > 0) {
		const segId = msg.meta?.segmentId;
		for (let i = myIdx - 1; i >= 0; i--) {
			const prev = allMessages[i];
			if (prev.role === "system" && prev.meta?.kind === "turn_page") break;
			if (segId && prev.meta?.segmentId && prev.meta.segmentId !== segId) break;
			const prevWorkId = prev.command?.workId;
			if (prevWorkId && prevWorkId !== cmd.workId) {
				const prevTask = tasksById[prevWorkId];
				const prevStatus = prevTask?.status ?? prev.workItem?.status;
				if (prevStatus && prevStatus !== "paused" && prevStatus !== "cancelled") {
					out.push("merge_prev");
				}
				break;
			}
		}
	}
	out.push("draft_only");
	return out;
}

/** 自然日标签格式化（今天 / 昨天 / M月D日 / YYYY年M月D日）。 */
export function formatDayHeading(day: string, nowDate: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const today = `${nowDate.getFullYear()}-${pad(nowDate.getMonth() + 1)}-${pad(nowDate.getDate())}`;
	const y = new Date(nowDate.getTime() - 86_400_000);
	const yesterday = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
	if (day === today) return "今天";
	if (day === yesterday) return "昨天";
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) return day;
	const year = Number(m[1]), month = Number(m[2]), date = Number(m[3]);
	return year === nowDate.getFullYear() ? `${month}月${date}日` : `${year}年${month}月${date}日`;
}
