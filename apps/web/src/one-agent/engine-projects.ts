/**
 * v4 终稿后台事项与并行协作处理（纯函数，全大白话、零工程黑话）：
 * - 按任务真实类型分配 sceneKind（live_page / draft / evidence）；
 * - 预置样例推进时：开启「少报中间进度」会真实合并中间步骤并累加 mergedProgressCount，完成时自动把成品写入「最近交付」；
 * - 连发方案 A/B（如周五发布会提纲 + 画布批量导出 / 新方案）互不串台、各自独立建单，并附「便宜的纠错出口」。
 */
import { statusZh } from "./engine-tasks";
import type { ChatMessage, OneAgentState, ProjectGroup, RoutingCorrection, SceneKind, TaskItem } from "./types";

export function inferSceneKind(text: string): SceneKind {
	if (/(排查|查查|查一下|原因|断线|日志|记录|调研|分析|对比|核查|调查)/.test(text) && !/(提纲|周报|草稿|文案|邮件|方案)/.test(text)) {
		return "evidence";
	}
	if (/(提纲|起草|周报|文案|方案|草稿|邮件|汇报|总结|计划|行程|清单|答谢信|公告|稿|说明|写一份|写个)/.test(text)) {
		return "draft";
	}
	if (/(画布|页面|网页|界面|预览|导出)/.test(text)) {
		return "live_page";
	}
	return "draft";
}

function findPrevTaskId(state: OneAgentState, excludeId?: string): string | undefined {
	if (state.lastActiveTaskId && state.lastActiveTaskId !== excludeId && state.tasks[state.lastActiveTaskId]) {
		return state.lastActiveTaskId;
	}
	for (let i = state.taskOrder.length - 1; i >= 0; i--) {
		const id = state.taskOrder[i];
		const t = state.tasks[id];
		if (t && id !== excludeId && (t.status === "running" || t.status === "waiting_decision" || t.status === "paused")) {
			return id;
		}
	}
	return undefined;
}

export function buildDraftContent(title: string, rawText: string): { outline: string[]; fullText: string; summary: string } {
	if (/发布会|提纲/.test(rawText) || /发布会/.test(title)) {
		const outline = [
			"1. 开场 3 分钟：一句大白话说清这次解决什么痛点（不再多头找助理、不用记复杂入口）",
			"2. 现场实演 8 分钟：在一个聊天里同时推进两件事 + 翻篇不丢历史 + 随时看现场与纠错",
			"3. 安全边界 3 分钟：哪些事单次单独问、哪些底线永远锁死，让用户真正放心",
			"4. 收尾问答 5 分钟：公布试用范围与第一批反馈入口",
		];
		return {
			outline,
			summary: "4 段式 19 分钟发布会提纲，已按「痛点 → 现场实演 → 安全边界 → 问答」排好节奏。",
			fullText: [
				"周五发布会提纲（初稿）",
				"",
				"一、开场：为什么只留一个聊天",
				"· 用一句人话交代背景：大家不想管一堆配置和后台，只想交代完事情就拿到对的结果。",
				"",
				"二、现场实演（核心 8 分钟）",
				"· 演示在一个聊天里连续交代两件不同的事，互不串台；",
				"· 演示点「换个改法」区分只改这一次和以后都这样，以及随时能点「这是另一件事 / 只要稿子」低成本纠错；",
				"· 演示点进「最近交付」翻出昨天的周报，一键接着改或标记下次照这版。",
				"",
				"三、让用户放心的底线（3 分钟）",
				"· 看日志、改配置、对外发消息每次单独问，绝不跨事沿用；密码、付款、自解暂停永远锁死。",
				"",
				"四、互动问答与收尾（5 分钟）",
				"· 收集真实槽点，明确下一周优先改进项。",
			].join("\n"),
		};
	}

	const outline = [
		`1. 核心目标：把「${title}」要解决的问题和边界先说清楚`,
		"2. 关键要点与执行节奏：先给直接能用的结论和分步安排",
		"3. 风险提醒与待你确认项：标明哪些地方需要你拍板再动",
	];
	return {
		outline,
		summary: `已为「${title}」理出结构化草稿大纲与正文初稿，随时可以接着改。`,
		fullText: [
			`${title}（初稿）`,
			"",
			`需求原话：${rawText}`,
			"",
			"一、目标与边界",
			`· 围绕「${title}」先落出一版直接能看、能改的初稿，不堆空话。`,
			"",
			"二、主要内容安排",
			"· 第一部分：直接给出核心结论和优先事项；",
			"· 第二部分：拆解具体步骤与时间节点，标出需要协作的环节；",
			"· 第三部分：列出需要你单独拍板的事项，没经确认不对外发出。",
		].join("\n"),
	};
}

export function handleLaunchOutline(
	state: OneAgentState,
	rawText: string,
	time: string,
	seq: number,
): { nextState: Partial<OneAgentState>; reply: ChatMessage } {
	const existing = state.tasks["task-launch-outline"];
	if (existing) {
		if (existing.status === "paused") {
			return {
				nextState: {},
				reply: { id: `m-${seq}-pi`, role: "pi", time, text: "「周五发布会提纲」正暂停着呢，我没偷偷恢复它。要继续写跟我说一声或在现场点继续就行。", taskRefs: [existing.id] },
			};
		}
		return {
			nextState: {},
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: `「周五发布会提纲」已经在处理中了（${statusZh(existing.status)}），点下面直接看当前草稿。`, taskRefs: [existing.id] },
		};
	}

	const prevTaskId = findPrevTaskId(state, "task-launch-outline");
	const draftData = buildDraftContent("周五发布会提纲", rawText);
	const group: ProjectGroup = {
		projectKey: "launch-outline",
		projectName: "周五发布会提纲",
		summary: "起草周五 19 分钟发布会提纲，保持大白话、重现场演示与安全底线。",
		ownerId: "ag-launch-writer",
		ownerName: "文稿整理",
		defaultModel: "GPT-5.4",
		rules: ["不用工程黑话，直接讲用户听得懂的好处和实演环节。", "整场控制在 20 分钟以内，留足现场提问时间。"],
		pitfalls: ["以前提纲容易写成功能流水账，这次先抓痛点和现场演示。"],
	};
	const task: TaskItem = {
		id: "task-launch-outline",
		projectKey: group.projectKey,
		projectName: group.projectName,
		title: "周五发布会提纲",
		shortTitle: "发布会提纲",
		sceneKind: "draft",
		status: "running",
		rev: 1,
		pauseLocked: false,
		latestChange: "已经单开处理，4 段式初稿大纲已出来，正在顺一遍演示节奏",
		conclusion: "已为你单独开项起草周五发布会提纲，没有串到画布或远程排查里；点开现场可直接切换看大纲和全文草稿。",
		constraints: ["全篇大白话，不用技术术语", "控制在 20 分钟以内"],
		nextStep: "顺完演示口语表达后存进「最近交付」。",
		verification: "初稿大纲与正文已可读，正在做最后润色。",
		updatedAt: time,
		isParallelHelper: false,
		model: "GPT-5.4",
		modelLocked: false,
		autoScript: "launch-outline",
		autoStage: 0,
		agents: [
			{
				id: group.ownerId,
				name: group.ownerName,
				role: "负责发布会提纲起草与口语打磨",
				kind: "owner",
				status: "working",
				currentStep: "已写出 4 段式初稿，正在顺一遍演示节奏",
				model: "GPT-5.4",
			},
		],
		steps: [
			{ id: `st-l1-${seq}`, label: "搭好 4 段式提纲骨架", status: "done", detail: "按「痛点开场 → 现场实演 → 安全边界 → 问答」排好 19 分钟节奏。", resultTag: "初稿可读" },
			{ id: `st-l2-${seq}`, label: "润色口语表达与演示台词", status: "active", detail: "去掉拗口书面语，让上台拿着提纲就能直接讲。" },
		],
		draftPreview: {
			title: "周五发布会提纲（初稿）",
			updatedNote: `今天 ${time} 更新 · 可随时接着改`,
			viewMode: "outline",
			outline: draftData.outline,
			fullText: draftData.fullText,
		},
		history: [{ id: `h-${seq}-l1`, time, text: "作为独立新事开始起草周五发布会提纲，不干扰手头画布与远程排查。" }],
	};

	const correction: RoutingCorrection = {
		id: `rc-${seq}`,
		kind: "created_new",
		userText: rawText,
		taskId: task.id,
		previousTaskId: prevTaskId,
	};

	const mode = state.improvement.active ? state.improvement.mode : "default";
	const piText =
		mode === "default"
			? "好，「周五发布会提纲」已经单独开了一项在写，不会和画布导出混在一起。4 段式初稿已经出来了，点下面就能直接看草稿。"
			: "好，「周五发布会提纲」已单独开项在写（中间过程不刷屏，写完通知你）。点下面现在就能看初稿。";

	return {
		nextState: {
			projects: { ...state.projects, [group.projectKey]: group },
			projectOrder: [...state.projectOrder, group.projectKey],
			tasks: { ...state.tasks, [task.id]: task },
			taskOrder: [...state.taskOrder, task.id],
			lastActiveTaskId: task.id,
		},
		reply: { id: `m-${seq}-pi`, role: "pi", time, text: piText, taskRefs: [task.id], routingCorrection: correction },
	};
}

export function handleCanvasBatch(state: OneAgentState, rawText: string, time: string, seq: number): { nextState: Partial<OneAgentState>; reply: ChatMessage } {
	const existing = state.tasks["task-canvas-batch"];
	const mode = state.improvement.active ? state.improvement.mode : "default";
	if (existing) {
		if (existing.status === "paused") {
			return {
				nextState: {},
				reply: { id: `m-${seq}-pi`, role: "pi", time, text: "「画布批量导出」正暂停着呢，我没偷偷恢复它。要继续做跟我说一声「继续批量导出」或在现场点继续就行。", taskRefs: [existing.id] },
			};
		}
		if (existing.status === "done") {
			return {
				nextState: {},
				reply: { id: `m-${seq}-pi`, role: "pi", time, text: "「画布批量导出」已经做好了，没重复开新活。要接着加什么要求直接告诉我。", taskRefs: [existing.id] },
			};
		}
		return {
			nextState: {},
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: "「画布批量导出」已经在单独副本里忙着了，没有重复安排。", taskRefs: [existing.id] },
		};
	}

	const prevTaskId = findPrevTaskId(state, "task-canvas-batch");
	const canvasGroup = state.projects.canvas;
	const ownerBusy = Object.values(state.tasks).some((t) => t.projectKey === "canvas" && t.status === "running");
	const batchTask: TaskItem = {
		id: "task-canvas-batch",
		projectKey: "canvas",
		projectName: canvasGroup.projectName,
		title: "画布批量导出",
		shortTitle: "批量导出",
		sceneKind: "live_page",
		status: "running",
		rev: 1,
		pauseLocked: false,
		latestChange: ownerBusy ? "单独分了一位帮手一起做，互不打架，做完自动解散" : "画布开发正好空着，已经直接接手做了",
		conclusion: ownerBusy
			? "原来的画布开发正在核对透明背景，所以我多叫了一位帮手拿单独副本一起做批量导出，互不打架，做完统一核对再自动解散。"
			: "画布开发这会儿没别的活，已经直接接手做批量导出，不用再多派人。",
		constraints: ["和单张导出分开改，互不打架", "导出失败的那张单独标出来，不漏掉"],
		nextStep: "测完同时导出 10 张和失败单独重试后统一检查。",
		verification: "10 张一起导出和失败单重测顺后再合并检查。",
		updatedAt: time,
		isParallelHelper: ownerBusy,
		parallelNote: ownerBusy ? "单独分人并行做，互不打架，做完自动解散" : undefined,
		model: "Claude Sonnet 4",
		modelLocked: false,
		autoScript: "canvas-batch",
		autoStage: 0,
		agents: [
			{
				id: canvasGroup.ownerId,
				name: canvasGroup.ownerName,
				role: ownerBusy ? "负责画布整体把关" : "直接接手做批量导出",
				kind: "owner",
				status: "working",
				currentStep: ownerBusy ? "看着接口别冲突，等两边做完统一检查" : "正在做多选批量排队和失败单独重试",
				model: "Claude Sonnet 4",
			},
			...(ownerBusy
				? [
						{
							id: "ag-canvas-reinf-batch",
							name: "帮手 · 批量导出",
							role: "单独分人一起做，做完自动解散",
							kind: "reinforcement" as const,
							status: "working" as const,
							currentStep: "在独立副本里做多选排队、失败单重和打包导出",
							model: "Claude Sonnet 4",
							autoReleaseNote: "做完自动解散，不弄乱侧栏",
						},
					]
				: []),
		],
		steps: [
			{
				id: "st-b1",
				label: ownerBusy ? "分出独立副本并拉帮手同步开干" : "开出独立副本开始做批量队列",
				status: "active",
				detail: "自动带着画布以前记下来的规矩干活，和单张导出互不覆盖。",
				resultTag: ownerBusy ? "并行中" : "进行中",
			},
			{
				id: "st-b2",
				label: "两边做完统一核对并自动收尾",
				status: "waiting",
				detail: ownerBusy ? "等画布提速核对完透明背景后，按顺序统一检查画质，没问题就自动解散帮手。" : "核对完 10 张同时导出和单张导出都没问题再交付。",
			},
		],
		screen: {
			title: "批量导出测试画面",
			location: "画布批量导出独立副本",
			controlMode: "watch",
			activeView: 0,
			views: [
				{
					label: "并行进度",
					caption: "两件事在各自独立副本里同时做，互不干扰",
					lines: [
						"这边：正在做多选画布排队、失败单重与一键打包",
						"那边：导出变快点正在核对透明背景（互不覆盖文件）",
						ownerBusy ? "等那边核对完高清样图，这边马上接力做最后统一检查" : "做好后直接做全套高清样图检查",
					],
				},
			],
		},
		history: [
			{
				id: `h-${seq}-b1`,
				time,
				text: ownerBusy ? "多派了一位帮手拿单独副本一起做批量导出，互不打架，做完自动解散。" : "画布开发正好空着，已直接接手做批量导出。",
			},
		],
	};

	const piText =
		mode === "minimal"
			? ownerBusy
				? "好，已经多派了位帮手单独并行做批量导出（做完自动解散），做好或卡住再找你。"
				: "好，画布开发正好空着，已经直接接手做批量导出，做好或卡住再找你。"
			: mode === "digest"
				? ownerBusy
					? "好，画布这边正忙着核对透明背景，我单独分了位帮手一起做批量导出，互不打架、做完自动解散。普通进度就不刷屏打扰你了，做好了再告诉你。"
					: "好，画布开发正好空着，已经直接接手做批量导出。中间过程不刷屏，做好了再告诉你。"
				: ownerBusy
					? "好，画布这边还在核对透明背景，所以我单独分了位帮手拿副本一起做「画布批量导出」，互不打架、做完统一检查后自动解散。"
					: "好，画布开发这会儿空着，已经直接接手做「画布批量导出」，不用另加人手。有新进展我跟你说。";

	const correction: RoutingCorrection = {
		id: `rc-${seq}`,
		kind: "created_new",
		userText: rawText,
		taskId: "task-canvas-batch",
		previousTaskId: prevTaskId,
	};

	return {
		nextState: {
			tasks: { ...state.tasks, "task-canvas-batch": batchTask },
			taskOrder: [...state.taskOrder, "task-canvas-batch"],
			lastActiveTaskId: "task-canvas-batch",
		},
		reply: { id: `m-${seq}-pi`, role: "pi", time, text: piText, taskRefs: ["task-canvas-batch"], routingCorrection: correction },
	};
}

export function handleCanvasAddon(state: OneAgentState, rawText: string, time: string, seq: number): { nextState: Partial<OneAgentState>; reply: ChatMessage } {
	const feat =
		rawText
			.replace(/^.*?画布/, "")
			.replace(/^(再加一个|再加个|再加|新增一个|新增|加一个|加个|增加一个|增加|补一个|支持)/, "")
			.replace(/[。！!？?]+$/, "")
			.trim() || "新功能";
	const title = `画布加${feat}`;
	const existing = Object.values(state.tasks).find((t) => t.projectKey === "canvas" && (t.title === title || t.shortTitle === `加${feat}`));
	if (existing) {
		return {
			nextState: {},
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: `「${existing.title}」已经在画布清单里了（目前${statusZh(existing.status)}），没重复记。`, taskRefs: [existing.id] },
		};
	}

	const prevTaskId = findPrevTaskId(state);
	const canvasGroup = state.projects.canvas;
	const ownerBusy = Object.values(state.tasks).some((t) => t.projectKey === "canvas" && t.status === "running");
	const taskId = `task-canvas-addon-${seq}`;
	const task: TaskItem = {
		id: taskId,
		projectKey: "canvas",
		projectName: canvasGroup.projectName,
		title,
		shortTitle: `加${feat}`,
		sceneKind: "live_page",
		status: "running",
		rev: 1,
		pauseLocked: false,
		latestChange: ownerBusy ? "已分帮手单独记下，等接上真实代码后实现核对" : "画布开发已接手记下，等接上真实代码后实现核对",
		conclusion: `已经把「${title}」单独记在画布下面，不会和批量导出混在一起；没接真实代码库之前我不会假装已经做好。`,
		constraints: ["和批量导出分开做，互不覆盖", "没真正测过之前不说已经做好"],
		nextStep: "接上真实代码库后实现并核对效果。",
		verification: "还没在真实环境里跑过，保持进行中。",
		updatedAt: time,
		isParallelHelper: ownerBusy,
		parallelNote: ownerBusy ? "单独分人并行做，互不打架，做完自动解散" : undefined,
		model: "Claude Sonnet 4",
		modelLocked: false,
		agents: [
			{
				id: canvasGroup.ownerId,
				name: canvasGroup.ownerName,
				role: "负责画布整体把关",
				kind: "owner",
				status: "working",
				currentStep: `整理「${title}」怎么接进去最顺手`,
				model: "Claude Sonnet 4",
			},
			...(ownerBusy
				? [
						{
							id: `ag-canvas-reinf-${seq}`,
							name: `帮手 · ${feat}`,
							role: "单独分人一起做，做完自动解散",
							kind: "reinforcement" as const,
							status: "working" as const,
							currentStep: `准备「${feat}」的实现方案`,
							model: "Claude Sonnet 4",
							autoReleaseNote: "做完自动解散",
						},
					]
				: []),
		],
		steps: [{ id: `st-ad-${seq}`, label: `记下「${feat}」需求边界`, status: "active", detail: "已归到画布下面，等待接上真实代码库后再改并核对。" }],
		screen: {
			title: `${feat} · 准备画面`,
			location: "画布独立副本",
			controlMode: "watch",
			activeView: 0,
			views: [{ label: "当前说明", caption: "等待接上真实仓库执行", lines: [`事项：${title}`, "没实测过之前绝不假装已经做好"] }],
		},
		history: [{ id: `h-${seq}-a`, time, text: `单独记下了「${title}」，没和批量导出混在一起。` }],
	};

	const piText = ownerBusy
		? `收到，已经把「${title}」单独安排进画布里（顺手分了位帮手，没和批量导出混在一起）。不过这里没连真实代码库，没实测前我不会假装做好。`
		: `收到，画布开发正好空着，已经把「${title}」接下了（没和批量导出混在一起）。没连真实代码库前我不会假装做好。`;
	const correction: RoutingCorrection = { id: `rc-${seq}`, kind: "created_new", userText: rawText, taskId, previousTaskId: prevTaskId };
	return {
		nextState: {
			tasks: { ...state.tasks, [taskId]: task },
			taskOrder: [...state.taskOrder, taskId],
			lastActiveTaskId: taskId,
		},
		reply: { id: `m-${seq}-pi`, role: "pi", time, text: piText, taskRefs: [taskId], routingCorrection: correction },
	};
}

export function createStandaloneTask(
	state: OneAgentState,
	rawText: string,
	time: string,
	seq: number,
	options?: { allowCorrection?: boolean; previousTaskId?: string },
): { nextState: Partial<OneAgentState>; task: TaskItem; reply: ChatMessage } {
	const cleaned = rawText
		.replace(/^(请|帮我|麻烦|我想|再|顺手)?(新建一个|新建|建立一个|建立|起草一份|起草一个|起草|规划一个|规划|做一个|做个|整理一份|整理一个|整理|写一份|写个|迁移|排查|优化|准备)/, "")
		.replace(/[。！!？?]+$/, "")
		.trim();
	const displayName = cleaned.length > 36 ? cleaned.slice(0, 36) : cleaned || "新安排的事";
	const canonical = displayName.replace(/项目$/, "").trim() || displayName;
	const key = `proj-${canonical}`;
	const sceneKind = inferSceneKind(rawText);

	const existingGroup = Object.values(state.projects).find(
		(p) =>
			p.projectKey === key ||
			p.projectName === displayName ||
			p.projectName === canonical ||
			(p.projectName.length >= 3 && rawText.includes(p.projectName) && !/^(新建|建立|再起草|起草)/.test(rawText.replace(/^(请|帮我|麻烦|我想)/, ""))),
	);
	const reused = !!existingGroup;
	const group: ProjectGroup = existingGroup ?? {
		projectKey: key,
		projectName: displayName,
		summary: `专门记住「${displayName}」相关要求和进展的地方。`,
		ownerId: `ag-owner-${seq}`,
		ownerName: sceneKind === "draft" ? "文稿整理" : sceneKind === "evidence" ? "只读排查" : `${canonical}负责`,
		defaultModel: "GPT-5.4",
		rules: ["没亲自核对过的结果，不乱说已经办妥。"],
		pitfalls: ["后面遇到需要注意的细节，都会自动攒在这里。"],
	};
	const taskId = `task-${seq}`;
	const draftData = sceneKind === "draft" ? buildDraftContent(displayName, rawText) : undefined;
	const newTask: TaskItem = {
		id: taskId,
		projectKey: group.projectKey,
		projectName: group.projectName,
		title: displayName,
		shortTitle: displayName,
		sceneKind,
		status: "running",
		rev: 1,
		pauseLocked: false,
		latestChange:
			sceneKind === "draft"
				? "已单独开项并写出初稿骨架，点开现场可直接看草稿"
				: sceneKind === "evidence"
					? "已单独开项，保持只读整理线索中"
					: reused
						? `交回原来负责「${group.projectName}」的人接着做`
						: "已经单开一项记下来，等接上真实工具后往下办",
		conclusion:
			sceneKind === "draft"
				? `已经把「${displayName}」单独记进「正在做的事」并生成了初稿骨架，不会串到别的事里。`
				: `已经把「${displayName}」单独记进「正在做的事」里；没连外网和真实工具前我不会假装已经办妥。`,
		constraints: ["和其他进行中的事完全隔离", "没实测过不乱说已完成"],
		nextStep: sceneKind === "draft" ? "可随时点开草稿预览并继续补要求。" : "接上真实工具和联网能力后继续办理。",
		verification: sceneKind === "draft" ? "初稿已可读，待你审阅定稿。" : "自定义新事项尚未经过真实环境验证，不会自动标完成。",
		updatedAt: time,
		isParallelHelper: false,
		model: group.defaultModel,
		modelLocked: false,
		agents: [
			{
				id: group.ownerId,
				name: group.ownerName,
				role: `负责「${displayName}」的跟进与整理`,
				kind: "owner",
				status: "working",
				currentStep: sceneKind === "draft" ? "已整理好初稿骨架，等你随时补充" : `已记下「${displayName}」的范围和要求`,
				model: group.defaultModel,
			},
		],
		steps: [{ id: `st-p-${seq}`, label: `单开「${displayName}」并立起初版`, status: "active", detail: "已独立进入「正在做的事」，绝不和手头其他事串台。" }],
		...(sceneKind === "draft" && draftData
			? {
					draftPreview: {
						title: `${displayName}（初稿）`,
						updatedNote: `今天 ${time} 生成`,
						viewMode: "outline" as const,
						outline: draftData.outline,
						fullText: draftData.fullText,
					},
				}
			: sceneKind === "evidence"
				? {
						evidence: {
							title: `${displayName} · 排查依据`,
							readonlyBadge: "只读查看 · 未修改本机配置",
							caption: "已单开只读排查记录，未连接外部工具前只记录已知线索。",
							findings: [{ time, label: "已登记排查范围", detail: `原需求：${rawText}`, verified: false }],
							safetyNotes: ["全程只读，不会改动你的本机配置或文件。"],
						},
					}
				: {
						screen: {
							title: `${displayName} · 现场画面`,
							location: "独立工作画面",
							controlMode: "watch" as const,
							activeView: 0,
							views: [{ label: "当前记录", caption: "已记入正在做的事", lines: [`事项：${group.projectName}`, "当前未接真实工具与外网，不会假装已经做好"] }],
						},
					}),
		history: [{ id: `h-${seq}-p`, time, text: reused ? `继续交回给原来负责「${group.projectName}」的人。` : `新建并接手「${group.projectName}」。` }],
	};

	const prevTaskId = options?.previousTaskId ?? findPrevTaskId(state, taskId);
	const correction: RoutingCorrection | undefined =
		options?.allowCorrection === false
			? undefined
			: { id: `rc-${seq}`, kind: "created_new", userText: rawText, taskId, previousTaskId: prevTaskId };

	return {
		task: newTask,
		nextState: {
			projects: reused ? state.projects : { ...state.projects, [group.projectKey]: group },
			projectOrder: reused ? state.projectOrder : [...state.projectOrder, group.projectKey],
			tasks: { ...state.tasks, [taskId]: newTask },
			taskOrder: [...state.taskOrder, taskId],
			lastActiveTaskId: taskId,
		},
		reply: {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			text:
				sceneKind === "draft"
					? `收到，「${displayName}」已经单独开了一项，初稿骨架也顺手理出来了，点下面就能直接看草稿（不会和手头别的事串台）。`
					: reused
						? `收到，「${displayName}」继续交回给原来负责的人接着跟；没真正做完前我不会瞎说已完成。`
						: `收到，我已经把「${displayName}」单开一项记到「正在做的事」里了，不会串到上一件事；这里没连真实工具，不会无证据假装办完。`,
			taskRefs: [taskId],
			...(correction ? { routingCorrection: correction } : {}),
		},
	};
}
