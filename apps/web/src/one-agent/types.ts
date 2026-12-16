/**
 * 下一代 Pi Assistant（v4 终稿定版：唯一终身主会话 + 按事隔离）统一状态类型。
 * 底层保留完整的控制版本防误恢复（rev）、并行隔离、显式模型锁定、轻纠错与单次授权边界，
 * 界面层零工程黑话，仅呈现自然大白话。
 */

export type TaskStatus = "running" | "waiting_decision" | "paused" | "done" | "unverified" | "failed";

/** 现场视图按事项真实类型呈现，绝不强行每件事塞实时画面 */
export type SceneKind = "live_page" | "draft" | "evidence";

export interface DecisionOption {
	id: string;
	label: string;
	tone: "primary" | "neutral";
}

export interface TaskDecision {
	id: string;
	note: string;
	singleUseNote: string;
	options: DecisionOption[];
	resolvedOptionId?: string;
	resolvedLabel?: string;
	resolvedAt?: string;
}

export type ApproachScope = "once" | "always";

export interface QuickChoiceItem {
	id: string;
	taskId: string;
	projectKey: string;
	lead: string;
	summary: string;
	altLabel: string;
	altDetail: string;
	changed?: {
		chosenLabel: string;
		scope: ApproachScope;
		at: string;
		habitId?: string;
	};
}

export interface HelperInfo {
	id: string;
	name: string;
	role: string;
	kind: "owner" | "reinforcement";
	status: "working" | "waiting" | "paused" | "done";
	currentStep: string;
	model: string;
	autoReleaseNote?: string;
}

export interface SceneStep {
	id: string;
	label: string;
	status: "done" | "active" | "paused" | "waiting";
	detail: string;
	resultTag?: string;
}

export interface LiveMetricRow {
	label: string;
	before: string;
	after: string;
	ok?: boolean;
}

export interface SceneScreen {
	title: string;
	location: string;
	controlMode: "watch" | "takeover";
	activeView: number;
	views: Array<{
		label: string;
		caption: string;
		lines: string[];
		metrics?: LiveMetricRow[];
	}>;
	lastControlNote?: string;
}

export interface SceneDraft {
	title: string;
	updatedNote: string;
	viewMode: "outline" | "full";
	outline: string[];
	fullText: string;
}

export interface EvidenceEntry {
	time?: string;
	label: string;
	detail: string;
	verified?: boolean;
}

export interface SceneEvidence {
	title: string;
	readonlyBadge: string;
	caption: string;
	findings: EvidenceEntry[];
	safetyNotes: string[];
}

export interface TaskFact {
	id: string;
	time: string;
	text: string;
}

export interface TaskItem {
	id: string;
	projectKey: string;
	projectName: string;
	title: string;
	shortTitle: string;
	sceneKind: SceneKind;
	status: TaskStatus;
	rev: number;
	pauseLocked: boolean;
	pauseNote?: string;
	latestChange: string;
	conclusion: string;
	constraints: string[];
	nextStep: string;
	verification: string;
	updatedAt: string;
	isParallelHelper: boolean;
	parallelNote?: string;
	model: string;
	modelLocked: boolean;
	decision?: TaskDecision;
	agents: HelperInfo[];
	steps: SceneStep[];
	screen?: SceneScreen;
	draftPreview?: SceneDraft;
	evidence?: SceneEvidence;
	history: TaskFact[];
	autoScript?: "canvas-speed" | "canvas-batch" | "launch-outline";
	autoStage?: number;
	deliverableId?: string;
}

export interface ProjectGroup {
	projectKey: string;
	projectName: string;
	summary: string;
	ownerId: string;
	ownerName: string;
	defaultModel: string;
	rules: string[];
	pitfalls: string[];
}

/** 独立留存的已交付成品（不依赖临时执行记录） */
export interface DeliverableItem {
	id: string;
	title: string;
	category: string;
	deliveredAt: string;
	summary: string;
	contentLines: string[];
	reuseAsTemplate: boolean;
	reuseScopeNote: string;
	sourceTaskId?: string;
}

export type ReportMode = "default" | "digest" | "minimal";

export interface ImprovementRecord {
	id: string;
	created: boolean;
	active: boolean;
	mode: ReportMode;
	mergedProgressCount: number;
	triggerText: string;
	whyText: string;
	beforeSample: string;
	afterSample: string;
	minimalSample: string;
	updatedAt: string;
	revertedAt?: string;
}

export type HabitKind = "system" | "preference";

export interface UserHabit {
	id: string;
	kind: HabitKind;
	title: string;
	detail: string;
	source: string;
	enabled: boolean;
	fresh?: boolean;
	effectNote?: string;
}

export type AutonomyLevel = "auto" | "brief" | "ask";

export interface AutonomyItem {
	id: string;
	title: string;
	desc: string;
	level: AutonomyLevel;
}

export interface AboutMeState {
	habits: UserHabit[];
	autonomy: AutonomyItem[];
	unreadHabitId: string | null;
}

export interface PauseClarification {
	id: string;
	taskIds: string[];
	resolvedLabel?: string;
}

/** 原消息/系统归类旁「便宜的纠错出口」 */
export interface RoutingCorrection {
	id: string;
	kind: "created_new" | "merged_into";
	userText: string;
	taskId: string;
	previousTaskId?: string;
	addedConstraint?: string;
	addedHistoryId?: string;
	addedStepId?: string;
	previousLatestChange?: string;
	hadExternalEffect?: boolean;
	externalEffectNote?: string;
	resolvedLabel?: string;
}

export type RoutingFixChoice = "separate_task" | "merge_prev" | "draft_only";

export interface ChatMessage {
	id: string;
	kind?: "message" | "date_divider" | "turn_page";
	role: "user" | "pi" | "system";
	time: string;
	text: string;
	introSecondLine?: string;
	quickChoiceId?: string;
	taskRefs?: string[];
	deliverableRef?: string;
	decisionRef?: { taskId: string; decisionId: string };
	improvementRef?: boolean;
	habitLinkId?: string;
	clarifyPause?: PauseClarification;
	routingCorrection?: RoutingCorrection;
	targetLabel?: string;
	directBadge?: string;
	ephemeralTag?: boolean;
}

export type PrimaryView = "chat" | "work" | "about";

export type PanelRoute =
	| null
	| { kind: "list"; focusDeliverableId?: string }
	| { kind: "scene"; taskId: string; returnToList?: boolean };

export type ThemeMode = "light" | "dark";
export type DensityMode = "comfortable" | "compact";
export type SendShortcut = "enter" | "shift-enter";

export interface ToastNotice {
	id: string;
	text: string;
	actionLabel?: string;
	actionKind?: "open-about" | "open-work";
}

export interface OneAgentState {
	clockMin: number;
	seq: number;
	/** 唯一终身主会话时间线 */
	messages: ChatMessage[];
	/** 单份输入草稿（切视图/开关设置绝不丢失） */
	draft: string;
	/** 只聊这一次：轻量开关，不记进「关于我」 */
	ephemeralMode: boolean;
	/** 显式补充目标任务 */
	supplementTaskId: string | null;
	/** 显式续改已交付成品 */
	continueDeliverableId: string | null;
	/** 最近一次在聊天里提及/新开的任务（供「补进上一件事」使用，翻篇清空） */
	lastActiveTaskId: string | null;
	tasks: Record<string, TaskItem>;
	taskOrder: string[];
	projects: Record<string, ProjectGroup>;
	projectOrder: string[];
	deliverables: DeliverableItem[];
	quickChoices: Record<string, QuickChoiceItem>;
	improvement: ImprovementRecord;
	about: AboutMeState;
	lastNotice: ToastNotice | null;
	appliedEvents: Record<string, true>;
}

export type OneAgentAction =
	| { type: "RESET" }
	| { type: "DISMISS_NOTICE" }
	| { type: "CLEAR_ABOUT_UNREAD" }
	| { type: "SET_DRAFT"; text: string }
	| { type: "SET_EPHEMERAL_MODE"; enabled: boolean }
	| { type: "TURN_PAGE" }
	| { type: "SET_SUPPLEMENT"; taskId: string | null }
	| { type: "CONTINUE_DELIVERABLE"; deliverableId: string | null }
	| { type: "TOGGLE_DELIVERABLE_TEMPLATE"; deliverableId: string }
	| { type: "SEND_MESSAGE"; text: string; preserveDraft?: boolean; eventId?: string }
	| { type: "APPLY_ROUTING_CORRECTION"; correctionId: string; fix: RoutingFixChoice; eventId?: string }
	| { type: "TOGGLE_PAUSE_TASK"; taskId: string; pause: boolean; fromScene?: boolean; eventId?: string }
	| { type: "ADD_SCENE_NOTE"; taskId: string; text: string; eventId?: string }
	| { type: "SET_SCREEN_MODE"; taskId: string; mode: "watch" | "takeover" }
	| { type: "SET_SCREEN_VIEW"; taskId: string; viewIndex: number }
	| { type: "SET_DRAFT_VIEW_MODE"; taskId: string; viewMode: "outline" | "full" }
	| { type: "CHANGE_APPROACH"; choiceId: string; scope: ApproachScope; customText?: string; eventId?: string }
	| { type: "RESOLVE_DECISION"; taskId: string; decisionId: string; optionId: string; eventId?: string }
	| { type: "RESOLVE_PAUSE_CLARIFY"; clarifyId: string; choice: "all" | "none" | string; eventId?: string }
	| { type: "ADVANCE_TASK"; taskId: string; eventId?: string }
	| { type: "SET_IMPROVEMENT_MODE"; mode: ReportMode; eventId?: string }
	| { type: "REVERT_IMPROVEMENT"; eventId?: string }
	| { type: "REAPPLY_IMPROVEMENT"; eventId?: string }
	| { type: "ADD_HABIT"; title: string; detail?: string; kind?: HabitKind }
	| { type: "UPDATE_HABIT"; id: string; title: string; detail: string }
	| { type: "TOGGLE_HABIT"; id: string }
	| { type: "DELETE_HABIT"; id: string }
	| { type: "SET_AUTONOMY_LEVEL"; id: string; level: AutonomyLevel };
