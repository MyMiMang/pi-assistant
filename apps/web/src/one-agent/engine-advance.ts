/**
 * v4 终稿预置任务推进引擎（纯函数）：
 * - 开启「少报中间进度」后，普通中间步骤静默合并进现场，并真实累加 mergedProgressCount；
 * - 任务完成时自动生成独立留存的成品并落入「最近交付」。
 */
import { buildDraftContent } from "./engine-projects";
import type { ChatMessage, DeliverableItem, OneAgentState, TaskItem } from "./types";

export function advanceScriptedTask(
	state: OneAgentState,
	taskId: string,
	time: string,
	seq: number,
): {
	tasks: Record<string, TaskItem>;
	deliverables?: DeliverableItem[];
	improvement?: OneAgentState["improvement"];
	reply: ChatMessage | null;
} | null {
	const task = state.tasks[taskId];
	if (!task || task.status !== "running" || !task.autoScript) return null;
	const mode = state.improvement.active ? state.improvement.mode : "default";
	const stage = task.autoStage ?? 0;

	if (task.autoScript === "canvas-speed") {
		const doneSummary = "常规导出从 12 秒降到 4 秒，透明背景和高清细节也都核对通过了";
		const delivId = `deliv-canvas-${seq}`;
		const newDeliv: DeliverableItem = {
			id: delivId,
			title: "画布导出提速验收结果",
			category: "功能验收",
			deliveredAt: `今天 ${time}`,
			summary: "常规导出 12 秒降到 4 秒，高清多图层与透明背景阴影均核对无灰边。",
			contentLines: [
				"常规画布导出：3.9 秒 → 1.1 秒；高清多图层画布：12.4 秒 → 3.8 秒。",
				"透明阴影边缘在苹果浏览器和桌面端实看均无发灰锯齿。",
				"独立测试副本核对通过，未改动其他画布交互。",
			],
			reuseAsTemplate: false,
			reuseScopeNote: "只沿用「耗时对比 + 透明背景实看」的验收核对项，绝不带走旧样图数据。",
			sourceTaskId: task.id,
		};
		const updated: TaskItem = {
			...task,
			status: "done",
			autoStage: 1,
			deliverableId: delivId,
			latestChange: doneSummary,
			conclusion: `${doneSummary}，没有影响原来画质。`,
			nextStep: "已经做完并放进「最近交付」；想继续调随时说。",
			verification: "常规、高清和透明背景样图全部核对通过。",
			updatedAt: time,
			agents: task.agents.map((a) => ({ ...a, status: "done", currentStep: "全部核对通过，已交付" })),
			steps: task.steps.map((s) => ({ ...s, status: "done" })),
			history: [...task.history, { id: `h-${seq}-done`, time, text: doneSummary }],
		};
		const text =
			mode === "minimal"
				? "「画布导出变快点」做完了（12 秒降到 4 秒，透明背景也核对没问题）。"
				: `「画布导出变快点」全部核对通过了：${doneSummary}，结果已经存进「最近交付」。`;
		return {
			tasks: { ...state.tasks, [task.id]: updated },
			deliverables: [newDeliv, ...state.deliverables],
			reply: { id: `m-${seq}-pi`, role: "pi", time, text, taskRefs: [task.id], deliverableRef: delivId },
		};
	}

	if (task.autoScript === "launch-outline") {
		if (stage === 0) {
			const midText = "已经补齐现场演示步骤和安全边界两段，正在最后顺一遍口语表达";
			const updated: TaskItem = {
				...task,
				autoStage: 1,
				latestChange: midText,
				updatedAt: time,
				agents: task.agents.map((a) => ({ ...a, currentStep: "正在最后顺一遍口语表达和问答部分" })),
				steps: task.steps.map((s, idx) => (idx === 0 ? { ...s, status: "done" } : idx === 1 ? { ...s, status: "active" } : s)),
				history: [...task.history, { id: `h-${seq}-mid`, time, text: midText }],
			};
			if (mode !== "default") {
				return {
					tasks: { ...state.tasks, [task.id]: updated },
					improvement: { ...state.improvement, mergedProgressCount: state.improvement.mergedProgressCount + 1, updatedAt: time },
					reply: null,
				};
			}
			return {
				tasks: { ...state.tasks, [task.id]: updated },
				reply: { id: `m-${seq}-pi`, role: "pi", time, text: `顺口同步一下：「${task.title}」${midText}。`, taskRefs: [task.id] },
			};
		}

		const delivId = `deliv-launch-${seq}`;
		const draft = task.draftPreview ?? { title: task.title, updatedNote: `今天 ${time}`, viewMode: "outline" as const, ...buildDraftContent(task.title, task.title) };
		const newDeliv: DeliverableItem = {
			id: delivId,
			title: "周五发布会提纲（定稿）",
			category: "活动提纲",
			deliveredAt: `今天 ${time}`,
			summary: "4 段式 19 分钟发布会提纲，已去掉术语，直接能拿着排练。",
			contentLines: draft.outline,
			reuseAsTemplate: false,
			reuseScopeNote: "只沿用「痛点开场 → 实演 → 底线 → 问答」的发布会结构，绝不带走本次具体产品数据。",
			sourceTaskId: task.id,
		};
		const updated: TaskItem = {
			...task,
			status: "done",
			autoStage: 2,
			deliverableId: delivId,
			latestChange: "周五发布会提纲已经写好并存进「最近交付」",
			conclusion: "4 段式发布会提纲已定稿，你可以点进「最近交付」随时查看全文或接着改。",
			nextStep: "已存进「最近交付」，随时可以接着改这版。",
			verification: "已逐段顺过口语表达和 19 分钟时长分配。",
			updatedAt: time,
			agents: task.agents.map((a) => ({ ...a, status: "done", currentStep: "提纲已定稿并入最近交付" })),
			steps: task.steps.map((s) => ({ ...s, status: "done" })),
			history: [...task.history, { id: `h-${seq}-done`, time, text: "发布会提纲定稿，已存入最近交付。" }],
		};
		return {
			tasks: { ...state.tasks, [task.id]: updated },
			deliverables: [newDeliv, ...state.deliverables],
			reply: {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				text: "「周五发布会提纲」写好了，已经放进「最近交付」，随时可以点开看全文或接着改。",
				taskRefs: [task.id],
				deliverableRef: delivId,
			},
		};
	}

	// canvas-batch
	if (stage === 0) {
		const midText = "批量排队和同时导出 10 张测顺了，正在查失败单独重试和打包";
		const updated: TaskItem = {
			...task,
			autoStage: 1,
			latestChange: midText,
			updatedAt: time,
			agents: task.agents.map((a) => ({
				...a,
				currentStep: a.kind === "reinforcement" ? "正在核对失败单独重试和打包导出" : "已确认和单张导出互不冲突",
			})),
			steps: task.steps.map((s, idx) => (idx === 0 ? { ...s, status: "done" } : idx === 1 ? { ...s, status: "active" } : s)),
			history: [...task.history, { id: `h-${seq}-mid`, time, text: midText }],
		};
		if (mode !== "default") {
			return {
				tasks: { ...state.tasks, [task.id]: updated },
				improvement: { ...state.improvement, mergedProgressCount: state.improvement.mergedProgressCount + 1, updatedAt: time },
				reply: null,
			};
		}
		return {
			tasks: { ...state.tasks, [task.id]: updated },
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: "顺口同步一下：「画布批量导出」已经把多张排队做顺了，正在核对失败单独重试和打包。", taskRefs: [task.id] },
		};
	}

	const doneSummary = "一次导出 10 张和单张失败重试都测顺了，临时帮手已自动解散，单张导出不受影响";
	const delivId = `deliv-batch-${seq}`;
	const newDeliv: DeliverableItem = {
		id: delivId,
		title: "画布批量导出验收结果",
		category: "功能验收",
		deliveredAt: `今天 ${time}`,
		summary: "支持多选画布一次导出 10 张与单张失败重试，单张导出不受影响。",
		contentLines: ["10 张画布并行排队导出平均耗时 6.2 秒。", "单张失败会单独标出并支持只重试失败项。", "临时帮手已完成收尾并自动解散。"],
		reuseAsTemplate: false,
		reuseScopeNote: "只沿用批量功能验收标准，绝不带走本次测试画布内容。",
		sourceTaskId: task.id,
	};
	const updated: TaskItem = {
		...task,
		status: "done",
		autoStage: 2,
		deliverableId: delivId,
		latestChange: doneSummary,
		conclusion: `${doneSummary}。已经统一合到一起检查过。`,
		nextStep: "做完了，临时帮手已经自动解散。",
		verification: "10 张一起导出和失败单重全部核对通过，单张导出没受影响。",
		updatedAt: time,
		agents: task.agents.map((a) => ({
			...a,
			status: "done",
			currentStep: a.kind === "reinforcement" ? "做完核对好了，已自动解散" : "统一检查通过并已交付",
		})),
		steps: task.steps.map((s) => ({ ...s, status: "done" })),
		history: [...task.history, { id: `h-${seq}-done`, time, text: doneSummary }],
	};
	const text =
		mode === "minimal"
			? "「画布批量导出」做完了（10 张同时导出和单重都测顺了，临时帮手已解散）。"
			: `「画布批量导出」做好了：${doneSummary}。`;
	return {
		tasks: { ...state.tasks, [task.id]: updated },
		deliverables: [newDeliv, ...state.deliverables],
		reply: { id: `m-${seq}-pi`, role: "pi", time, text, taskRefs: [task.id], deliverableRef: delivId },
	};
}
