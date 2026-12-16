/**
 * v4 终稿初始场景：
 * - 唯一终身主会话时间线：顶部保留 1 条昨天的简短往来（关联「上周产品周报终稿」成品）+ 清爽「今天」日期分割线 + 今天的两件事
 * - 两件事按真实类型呈现：画布导出为 `live_page`（真可接手操作），远程桌面排查为 `evidence`（只读排查依据，绝无假接手按钮）
 */
import { createInitialAbout, createInitialDeliverables, createInitialProjects } from "./scenario-meta";
import type { OneAgentState, QuickChoiceItem, TaskItem } from "./types";

export {
	LEGACY_ARCHIVES,
	LOCKED_RED_LINES,
	SAMPLE_PROMPTS,
	SINGLE_CONFIRM_ITEMS,
	type LegacyArchiveItem,
	type SamplePrompt,
} from "./scenario-meta";

export function formatClock(totalMinutes: number): string {
	const wrapped = ((totalMinutes % 1440) + 1440) % 1440;
	const hh = String(Math.floor(wrapped / 60)).padStart(2, "0");
	const mm = String(wrapped % 60).padStart(2, "0");
	return `${hh}:${mm}`;
}

export function createInitialState(): OneAgentState {
	const quickChoices: Record<string, QuickChoiceItem> = {
		"qc-canvas": {
			id: "qc-canvas",
			taskId: "task-canvas",
			projectKey: "canvas",
			lead: "画布导出",
			summary: "我记得你不喜欢打临时补丁，所以直接从根上重做了导出流程（常规导出已经从 12 秒降到 4 秒，正在最后核对透明背景）。",
			altLabel: "改成保守小改，不动底层流程",
			altDetail: "不动原来的导出主流程，只加一层大图分段保护和超时重试。",
		},
	};

	const tasks: Record<string, TaskItem> = {
		"task-canvas": {
			id: "task-canvas",
			projectKey: "canvas",
			projectName: "画布",
			title: "画布导出变快点",
			shortTitle: "导出变快点",
			sceneKind: "live_page",
			status: "running",
			rev: 1,
			pauseLocked: false,
			latestChange: "常规导出已快 3 倍，正在核对透明背景",
			conclusion: "常规导出已经从 12 秒降到 4 秒，正在最后核对透明背景和高清细节，确认没问题就交付。",
			constraints: ["透明背景和高清图不能发灰模糊", "从根上理顺导出流程，不打临时补丁"],
			nextStep: "核对完透明背景就自动通知你。",
			verification: "已测过 4 组常规和高清样图，最后 1 组透明背景核对中。",
			updatedAt: "10:02",
			isParallelHelper: false,
			model: "Claude Sonnet 4",
			modelLocked: false,
			autoScript: "canvas-speed",
			autoStage: 0,
			agents: [
				{
					id: "ag-canvas-owner",
					name: "画布开发",
					role: "负责画布导出与画面核对",
					kind: "owner",
					status: "working",
					currentStep: "正在核对最后 1 组透明背景导出效果",
					model: "Claude Sonnet 4",
				},
			],
			steps: [
				{ id: "st-c1", label: "找到变慢的原因", status: "done", detail: "原来导出大图时把所有画面计算全挤在一起排队，导致卡顿。", resultTag: "定位完成" },
				{ id: "st-c2", label: "从根上重做导出流程", status: "done", detail: "把计算拆开提前缓存，常规导出从 12 秒降到 4 秒。", resultTag: "快了 3 倍" },
				{ id: "st-c3", label: "核对透明背景与高清细节", status: "active", detail: "正在比对带透明阴影的样图，确认边缘干净不发灰。", resultTag: "最后一步" },
			],
			screen: {
				title: "导出速度与画面对比",
				location: "画布测试副本",
				controlMode: "watch",
				activeView: 0,
				views: [
					{
						label: "导出速度对比",
						caption: "同一批画布样图 · 改动前后实测",
						lines: ["改动位置：独立测试副本，未动你手头的正式文件", "常规导出已从 12 秒降到 4 秒，内存占用也少了一半"],
						metrics: [
							{ label: "普通画布", before: "3.9 秒", after: "1.1 秒", ok: true },
							{ label: "高清多图层画布", before: "12.4 秒", after: "3.8 秒", ok: true },
							{ label: "带透明阴影的画布", before: "13.1 秒", after: "核对中（约 4 秒）", ok: false },
						],
					},
					{
						label: "透明背景放大核对",
						caption: "逐张核对半透明边缘，确保不发灰、不锯齿",
						lines: ["样图：玻璃卡片阴影透明底（2 倍清晰度）", "透明区域检查通过，正在过最后一张苹果浏览器色彩核对"],
					},
				],
			},
			history: [
				{ id: "h-c1", time: "10:01", text: "按你的习惯直接从根上重做导出流程，不打临时补丁。" },
				{ id: "h-c2", time: "10:02", text: "常规导出从 12 秒降到 4 秒，正在最后核对透明背景。" },
			],
		},

		"task-remote": {
			id: "task-remote",
			projectKey: "remote",
			projectName: "远程桌面",
			title: "远程桌面老断线",
			shortTitle: "远程桌面断线",
			sceneKind: "evidence",
			status: "waiting_decision",
			rev: 1,
			pauseLocked: false,
			latestChange: "等你点头能不能只读看记录",
			conclusion: "完全没动你的电脑配置。要分清是合盖休眠断的还是切网断的，需要只读看一眼昨天的断线记录。",
			constraints: ["只查原因，绝不改电脑配置"],
			nextStep: "等你点头能不能只读看一眼昨天的断线记录。",
			verification: "尚未查看本机记录，零配置改动。",
			updatedAt: "10:02",
			isParallelHelper: false,
			model: "GPT-5.4",
			modelLocked: false,
			decision: {
				id: "dec-remote-log",
				singleUseNote: "这次同意只针对这一次远程排查，绝不沿用给下一件事。",
				note: "不看记录也能按现象分析个大概，但没法完全确定根因。",
				options: [
					{ id: "allow-readonly", label: "可以，只看一下", tone: "primary" },
					{ id: "clues-only", label: "别看，先按现象猜", tone: "neutral" },
				],
			},
			agents: [
				{
					id: "ag-remote-owner",
					name: "网络排查",
					role: "只读查找断线原因（不动配置）",
					kind: "owner",
					status: "waiting",
					currentStep: "等你点头能不能只读看昨天的断线记录",
					model: "GPT-5.4",
				},
			],
			steps: [
				{ id: "st-r1", label: "先锁住「不改电脑配置」", status: "done", detail: "所有修改系统设置的通道都保持关闭，只允许查看。" },
				{ id: "st-r2", label: "整理最近 3 次断线时间", status: "done", detail: "08:14、09:03、09:47 三次掉线，都发生在合盖唤醒后不久。" },
				{ id: "st-r3", label: "等你点头能不能只读看记录", status: "waiting", detail: "在你同意前，不会去翻电脑里的记录文件。" },
			],
			evidence: {
				title: "断线排查依据与发现",
				readonlyBadge: "只读查看 · 未修改本机配置",
				caption: "目前已按掉线时间整理线索，等你点头后才会只读查看昨天的系统连接记录。",
				findings: [
					{ time: "08:14", label: "第 1 次断线", detail: "合盖唤醒后约 1 分半掉线，重连后恢复正常。" },
					{ time: "09:03", label: "第 2 次断线", detail: "再次发生在合盖唤醒后约 1 分半，规律高度一致。" },
					{ time: "09:47", label: "第 3 次断线", detail: "合盖唤醒后短时间内断开，尚未翻看本机系统连接记录。" },
				],
				safetyNotes: [
					"本次全程只读排查，绝不改动你的网络、电源或系统配置。",
					"同意只对这一次远程排查有效，不会沿用给下一件事。",
				],
			},
			history: [
				{ id: "h-r1", time: "10:01", text: "已锁住「不动电脑配置」，先整理最近 3 次掉线时间点。" },
				{ id: "h-r2", time: "10:02", text: "问你是否方便只读看一眼昨天的断线记录。" },
			],
		},
	};

	return {
		clockMin: 10 * 60 + 2,
		seq: 20,
		messages: [
			{ id: "div-yesterday", kind: "date_divider", role: "system", time: "", text: "昨天" },
			{
				id: "m-y1",
				role: "user",
				time: "18:10",
				text: "帮我把上周产品周报收个尾，重点写结果和卡点。",
			},
			{
				id: "m-y2",
				role: "pi",
				time: "18:18",
				text: "已经按你喜欢的 3 段式收好终稿了，随时可以从「最近交付」里打开接着改。",
				deliverableRef: "deliv-weekly",
			},
			{ id: "div-today", kind: "date_divider", role: "system", time: "", text: "今天" },
			{
				id: "m-1",
				role: "user",
				time: "10:00",
				text: "帮我把画布导出弄快点，顺便查查远程桌面老断线的原因，别改我电脑配置。",
			},
			{
				id: "m-2",
				role: "pi",
				time: "10:02",
				text: "好的，两件事我都安排下去了：",
				quickChoiceId: "qc-canvas",
				introSecondLine: "远程桌面：完全没动你的配置。不过要看一眼昨天的断线记录才能确定原因，方便我只读看一眼吗？",
				decisionRef: { taskId: "task-remote", decisionId: "dec-remote-log" },
				taskRefs: ["task-canvas", "task-remote"],
			},
		],
		draft: "",
		ephemeralMode: false,
		supplementTaskId: null,
		continueDeliverableId: null,
		lastActiveTaskId: "task-canvas",
		tasks,
		taskOrder: ["task-canvas", "task-remote"],
		projects: createInitialProjects(),
		projectOrder: ["canvas", "remote"],
		deliverables: createInitialDeliverables(),
		quickChoices,
		improvement: {
			id: "imp-report-rhythm",
			created: false,
			active: false,
			mode: "default",
			mergedProgressCount: 0,
			triggerText: "以后少报中间进度",
			whyText: "之前每做完一个小步骤就发一条消息，容易刷屏盖掉真正需要你点头的正事。开启后，普通中间进度会安静合并进现场，做好或卡住再跟你说。",
			beforeSample: "开启前：拆步骤发一条 → 跑测试发一条 → 收尾发一条。",
			afterSample: "开启后：普通中间进度自动合并，做好或卡住再发一句清楚结论。",
			minimalSample: "只说最终结果：只有彻底做完或卡住等你时才发一句。",
			updatedAt: "10:02",
		},
		about: createInitialAbout(),
		lastNotice: null,
		appliedEvents: {},
	};
}
