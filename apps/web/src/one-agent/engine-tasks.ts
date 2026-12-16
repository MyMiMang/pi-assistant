/**
 * v4 终稿核心任务变换（纯函数）：
 * - 底层严格保留控制版本 rev 与暂停防误恢复锁定；
 * - 「换个改法」严格区分「只改这一次」与「以后都这样」，且在「只聊这一次」模式下绝不写入「关于我」；
 * - 远程排查只读确认仅针对这一次生效，查清后自动生成独立留存的排查结论成品入「最近交付」。
 */
import type {
	ApproachScope,
	ChatMessage,
	DeliverableItem,
	OneAgentState,
	ProjectGroup,
	TaskItem,
	TaskStatus,
	UserHabit,
} from "./types";

export function canPauseStatus(status: TaskStatus): boolean {
	return status === "running" || status === "waiting_decision";
}

export function statusZh(status: TaskStatus): string {
	switch (status) {
		case "running":
			return "进行中";
		case "waiting_decision":
			return "等你点头";
		case "paused":
			return "已暂停";
		case "done":
			return "已完成";
		case "unverified":
			return "还没核实";
		case "failed":
			return "遇到卡点";
	}
}

export function describeKeptTask(task: TaskItem): string {
	switch (task.status) {
		case "running":
			return `「${task.title}」继续做着`;
		case "waiting_decision":
			return `「${task.title}」还是等你点头（没暂停）`;
		case "paused":
			return `「${task.title}」继续保持暂停`;
		case "done":
			return `「${task.title}」已经做完了`;
		case "unverified":
			return `「${task.title}」目前是按现象推测、还没核实`;
		case "failed":
			return `「${task.title}」正卡着等你处理`;
	}
}

export function findMentionedTasks(clause: string, state: OneAgentState): TaskItem[] {
	const list = state.taskOrder.map((id) => state.tasks[id]).filter(Boolean);
	const specific: TaskItem[] = [];
	for (const task of list) {
		if (task.id === "task-canvas-batch") {
			if (/批量导出|批量/.test(clause)) specific.push(task);
			continue;
		}
		if (task.id === "task-remote") {
			if (/远程桌面|远程|断连|断线|日志|记录/.test(clause)) specific.push(task);
			continue;
		}
		if (task.id === "task-canvas") {
			if (/画布导出|单张导出|导出提速|导出变快/.test(clause)) specific.push(task);
			continue;
		}
		if (task.id === "task-launch-outline") {
			if (/发布会|提纲/.test(clause)) specific.push(task);
			continue;
		}
		const short = task.shortTitle || task.title.replace(/^画布(新增|加)/, "");
		if (
			clause.includes(task.title) ||
			(short.length >= 2 && clause.includes(short)) ||
			(task.projectName.length >= 2 && clause.includes(task.projectName))
		) {
			specific.push(task);
		}
	}
	if (specific.length > 0) return specific;
	if (/画布/.test(clause) && state.tasks["task-canvas"]) return [state.tasks["task-canvas"]];
	return [];
}

export function applyPauseToTask(task: TaskItem, pause: boolean, time: string, seq: number): TaskItem {
	if (pause) {
		if (!canPauseStatus(task.status)) return task;
		const nextRev = task.rev + 1;
		const note = "已暂停 · 你没说继续前，不会自己偷偷接着做";
		return {
			...task,
			status: "paused",
			rev: nextRev,
			pauseLocked: true,
			pauseNote: note,
			latestChange: "已暂停，等你让我继续再动",
			nextStep: "你没说继续前，不会自动重启或偷偷接着做。",
			updatedAt: time,
			agents: task.agents.map((a) => ({
				...a,
				status: a.status === "done" ? "done" : "paused",
				currentStep: "已停手，等你点头继续",
			})),
			steps: task.steps.map((s) => (s.status === "active" ? { ...s, status: "paused" } : s)),
			history: [...task.history, { id: `h-${seq}-${task.id}`, time, text: note }],
		};
	}

	if (task.status !== "paused") return task;
	const nextRev = task.rev + 1;
	const restoredStatus: TaskStatus = task.decision && !task.decision.resolvedOptionId ? "waiting_decision" : "running";
	return {
		...task,
		status: restoredStatus,
		rev: nextRev,
		pauseLocked: false,
		pauseNote: undefined,
		latestChange: restoredStatus === "waiting_decision" ? "已恢复，还在等你点头能不能只读看记录" : "已恢复，接着往下做",
		nextStep: restoredStatus === "waiting_decision" ? "等你点头后继续。" : "按原来约定继续推进。",
		updatedAt: time,
		agents: task.agents.map((a) => ({
			...a,
			status: restoredStatus === "waiting_decision" ? "waiting" : "working",
			currentStep: restoredStatus === "waiting_decision" ? "等你点头能不能只读看记录" : "已恢复继续处理",
		})),
		steps: task.steps.map((s) => (s.status === "paused" ? { ...s, status: restoredStatus === "waiting_decision" ? "waiting" : "active" } : s)),
		history: [...task.history, { id: `h-${seq}-${task.id}`, time, text: "已按你的要求继续推进。" }],
	};
}

export function applySceneNoteToTask(
	state: OneAgentState,
	taskId: string,
	rawNote: string,
	time: string,
	seq: number,
): { tasks: Record<string, TaskItem>; projects: Record<string, ProjectGroup>; reply: ChatMessage } | null {
	const task = state.tasks[taskId];
	const text = rawNote.trim();
	if (!task || !text) return null;
	const nextRev = task.rev + 1;
	const updatedDraft = task.draftPreview
		? {
				...task.draftPreview,
				updatedNote: `今天 ${time} 已补进你的新要求`,
				outline: [...task.draftPreview.outline, `补充要点：${text}`],
				fullText: `${task.draftPreview.fullText}\n\n补充要求：${text}`,
			}
		: undefined;
	const updatedTask: TaskItem = {
		...task,
		rev: nextRev,
		constraints: [...task.constraints, text],
		latestChange: `已记下新要求：${text.length > 24 ? `${text.slice(0, 24)}…` : text}`,
		updatedAt: time,
		...(updatedDraft ? { draftPreview: updatedDraft } : {}),
		steps: [
			...task.steps,
			{
				id: `st-note-${seq}`,
				label: `补充要求：${text.length > 22 ? `${text.slice(0, 22)}…` : text}`,
				status: task.status === "paused" ? "paused" : "active",
				detail: "已经同步给正在干活的人，也记进这件事的规矩里，后面新加入的人都会遵守。",
			},
		],
		history: [...task.history, { id: `h-${seq}-note`, time, text: `你在现场插了一句要求：${text}` }],
	};

	const group = state.projects[task.projectKey];
	const nextProjects = group
		? {
				...state.projects,
				[group.projectKey]: {
					...group,
					rules: group.rules.includes(text) ? group.rules : [text, ...group.rules],
				},
			}
		: state.projects;

	const reply: ChatMessage = {
		id: `m-${seq}-pi`,
		role: "pi",
		time,
		text: `收到，你给「${task.title}」插的那句要求我已经转给正在忙的人，也记到这件事的规矩里了。`,
		taskRefs: [task.id],
	};
	return { tasks: { ...state.tasks, [task.id]: updatedTask }, projects: nextProjects, reply };
}

export function applyModelLockToTask(
	state: OneAgentState,
	taskId: string,
	modelName: string,
	time: string,
	seq: number,
): { tasks: Record<string, TaskItem>; reply: ChatMessage } | null {
	const task = state.tasks[taskId];
	if (!task) return null;
	const nextRev = task.rev + 1;
	const updated: TaskItem = {
		...task,
		rev: nextRev,
		model: modelName,
		modelLocked: true,
		latestChange: `已锁定只用 ${modelName}（不会偷偷换别的）`,
		updatedAt: time,
		agents: task.agents.map((a) => ({ ...a, model: modelName })),
		history: [...task.history, { id: `h-${seq}-model`, time, text: `已按你要求只用 ${modelName}，额度不够直接告诉你，绝不偷换。` }],
	};
	return {
		tasks: { ...state.tasks, [task.id]: updated },
		reply: {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			text: `好，「${task.title}」已经锁死只用 ${modelName} 了——绝不会偷偷给你换别的模型，如果额度不够我会直接告诉你。其他事不受影响。`,
			taskRefs: [task.id],
		},
	};
}

export function changeApproachInternal(
	state: OneAgentState,
	choiceId: string,
	requestedScope: ApproachScope,
	customText: string | undefined,
	time: string,
	seq: number,
): {
	quickChoices: OneAgentState["quickChoices"];
	tasks: Record<string, TaskItem>;
	about: OneAgentState["about"];
	reply: ChatMessage;
	notice: OneAgentState["lastNotice"];
} | null {
	const item = state.quickChoices[choiceId];
	if (!item || item.changed) return null;
	const task = state.tasks[item.taskId];
	if (!task) return null;

	// 「只聊这一次」开启时，强制降级为只改这一次，绝不污染「关于我」
	const effectiveScope: ApproachScope = state.ephemeralMode ? "once" : requestedScope;
	const trimmed = customText?.trim();
	const chosenLabel = trimmed || item.altLabel;
	const chosenDetail = trimmed ? `已经按你刚说的改成：${trimmed}` : item.altDetail;
	const nextRev = task.rev + 1;
	const habitId = effectiveScope === "always" ? `hb-chat-${seq}` : undefined;

	let nextAbout = state.about;
	if (effectiveScope === "always" && habitId) {
		const newHabit: UserHabit = {
			id: habitId,
			kind: "preference",
			title: trimmed ? `画布改动偏好：${trimmed}` : "改画布导出时优先保守小改，不动底层流程",
			detail: trimmed ? `你刚在聊天里选了「以后都这样」：${trimmed}。` : "你刚在聊天里选了「以后都这样」，以后涉及重做底层流程先问你再动手。",
			source: `今天 ${time} 刚从聊天记住`,
			enabled: true,
			fresh: true,
		};
		nextAbout = {
			...state.about,
			habits: [newHabit, ...state.about.habits.map((h) => ({ ...h, fresh: false }))],
			unreadHabitId: habitId,
		};
	}

	const updatedTask: TaskItem = {
		...task,
		rev: nextRev,
		latestChange: `已换做法：${chosenLabel}`,
		conclusion: `已按你的意思换了做法：${chosenDetail}`,
		constraints: [...task.constraints, `换个改法（${effectiveScope === "always" ? "长期生效" : "仅这一次"}）：${chosenLabel}`],
		updatedAt: time,
		steps: [
			...task.steps,
			{
				id: `st-chg-${seq}`,
				label: `改了做法：${chosenLabel}`,
				status: task.status === "paused" ? "paused" : "active",
				detail: chosenDetail,
				resultTag: effectiveScope === "always" ? "已记入关于我" : "只改这一次",
			},
		],
		history: [
			...task.history,
			{
				id: `h-${seq}-chg`,
				time,
				text: effectiveScope === "always" ? `你换了改法：${chosenLabel}，并选了「以后都这样」，已记进「关于我」。` : `你换了改法：${chosenLabel}（只改这一次，未记进「关于我」）。`,
			},
		],
	};

	const nextChoices = {
		...state.quickChoices,
		[choiceId]: { ...item, changed: { chosenLabel, scope: effectiveScope, at: time, habitId } },
	};

	const replyText =
		effectiveScope === "always"
			? `好，已经改成「${chosenLabel}」了，也记到「关于我」里了，以后遇到这类事先照这样来。`
			: state.ephemeralMode
				? `好，已经改成「${chosenLabel}」了——现在开着「只聊这一次」，只改这一次，没记进「关于我」。`
				: `好，已经改成「${chosenLabel}」了——只改这一次，没记进「关于我」，以后还是按你原来的习惯来。`;

	const reply: ChatMessage = {
		id: `m-${seq}-pi`,
		role: "pi",
		time,
		text: replyText,
		taskRefs: [task.id],
		...(habitId ? { habitLinkId: habitId } : {}),
		...(state.ephemeralMode ? { ephemeralTag: true } : {}),
	};

	const notice: OneAgentState["lastNotice"] =
		effectiveScope === "always"
			? { id: `nt-${seq}`, text: "已记到「关于我」的新习惯里", actionLabel: "去看看", actionKind: "open-about" }
			: null;

	return {
		quickChoices: nextChoices,
		tasks: { ...state.tasks, [task.id]: updatedTask },
		about: nextAbout,
		reply,
		notice,
	};
}

export function resolveDecisionInternal(
	state: OneAgentState,
	taskId: string,
	decisionId: string,
	optionId: string,
	time: string,
	seq: number,
): { tasks: Record<string, TaskItem>; deliverables: DeliverableItem[]; reply: ChatMessage | null } {
	const task = state.tasks[taskId];
	if (!task || !task.decision || task.decision.id !== decisionId) return { tasks: state.tasks, deliverables: state.deliverables, reply: null };
	// 严格防误触：必须处于 waiting_decision 且未解决；暂停后旧按钮或迟到事件绝不恢复或核准
	if (task.status !== "waiting_decision" || task.decision.resolvedOptionId) {
		return { tasks: state.tasks, deliverables: state.deliverables, reply: null };
	}
	const opt = task.decision.options.find((o) => o.id === optionId);
	if (!opt) return { tasks: state.tasks, deliverables: state.deliverables, reply: null };

	const resolvedDecision = { ...task.decision, resolvedOptionId: opt.id, resolvedLabel: opt.label, resolvedAt: time };
	let updated: TaskItem;
	let piText: string;
	let nextDeliverables = state.deliverables;
	let deliverableRef: string | undefined;

	if (opt.id === "allow-readonly") {
		const delivId = `deliv-remote-${seq}`;
		deliverableRef = delivId;
		const newDeliv: DeliverableItem = {
			id: delivId,
			title: "远程桌面断线排查结论",
			category: "只读排查结论",
			deliveredAt: `今天 ${time}`,
			summary: "3 次断线均发生在合盖唤醒后 90 秒内，原因为连接保活时间偏短；本机配置零改动。",
			contentLines: [
				"08:14 · 合盖唤醒 78 秒后连接超时断开。",
				"09:03 · 合盖唤醒 84 秒后连接超时断开。",
				"09:47 · 合盖唤醒 91 秒后连接超时断开。",
				"建议下一步：等你同意修改配置时，再调长连接保活时间（本次一点未动配置）。",
			],
			reuseAsTemplate: false,
			reuseScopeNote: "只沿用「先时间线证据 → 再根因与可选建议」的排查记录结构，绝不带走你的本机记录或单次查看许可。",
			sourceTaskId: task.id,
		};
		nextDeliverables = [newDeliv, ...state.deliverables];

		updated = {
			...task,
			status: "done",
			deliverableId: delivId,
			latestChange: "查清楚了：合盖唤醒后连接超时断线（配置一点没动）",
			conclusion: "查清楚了，你的电脑配置一点没动：三次断线都是在合盖唤醒后 90 秒左右发生的，原因是连接保活时间设得太短。什么时候想调参数你再跟我说。",
			nextStep: "原因已经找出来并存进「最近交付」；你要改配置时再告诉我。",
			verification: "已核对最近 3 次断线记录和唤醒时间完全吻合，本机配置零改动。",
			updatedAt: time,
			decision: resolvedDecision,
			agents: task.agents.map((a) => ({ ...a, status: "done", currentStep: "只读排查完了，电脑配置一点没动" })),
			steps: task.steps.map((s) =>
				s.status === "waiting"
					? { ...s, status: "done", label: "只读看了昨天的断线记录", detail: "三次掉线都发生在合盖唤醒后约 90 秒，确认是连接超时，电脑配置一点没动。", resultTag: "已确认根因" }
					: s,
			),
			evidence: {
				title: "断线排查依据与发现",
				readonlyBadge: "只读查完 · 未修改本机配置",
				caption: "已完成单次只读核对（本次许可已自动失效，绝不沿用给下一件事）。",
				findings: [
					{ time: "08:14", label: "合盖唤醒 78 秒后超时断开", detail: "记录显示网络连接恢复前保活计时已超时。", verified: true },
					{ time: "09:03", label: "合盖唤醒 84 秒后超时断开", detail: "与第一次一致，属于同一保活超时原因。", verified: true },
					{ time: "09:47", label: "合盖唤醒 91 秒后超时断开", detail: "三次掉线全部吻合；电脑配置零改动。", verified: true },
				],
				safetyNotes: [
					"本次全程只读，电脑网络与电源配置一点没动。",
					"刚才那次同意已经用完失效，下一件事仍会重新问你。",
				],
			},
			history: [...task.history, { id: `h-${seq}-d`, time, text: "你同意单次只读看记录后定位到原因：合盖唤醒后连接超时（没动配置）。" }],
		};
		piText = "只读看完了，你的电脑配置一点没动（刚才那次同意也只用这一次，已经失效）。三次断线都是合盖唤醒后 90 秒左右连接超时导致的，结论已经存进「最近交付」。";
	} else {
		updated = {
			...task,
			status: "unverified",
			latestChange: "按现象猜了 2 个可能原因（没看记录，还没核实）",
			conclusion: "完全没翻你的记录，也没动配置。按掉线时间点看，最可能是合盖唤醒后切网或连接超时。因为没看记录也没核实，先老实记成「还没核实」，不算已经修好。",
			nextStep: "你可以先照着排查，或者回头想看记录了再叫我。",
			verification: "仅靠现象推测，未读记录也未核实，不算已修复。",
			updatedAt: time,
			decision: resolvedDecision,
			agents: task.agents.map((a) => ({ ...a, status: "done", currentStep: "已按现象整理了猜测清单（没碰记录和配置）" })),
			steps: task.steps.map((s) =>
				s.status === "waiting"
					? { ...s, status: "done", label: "按现象列出 2 个最可能的原因", detail: "没看你的记录也没动配置，如实标成「还没核实」。", resultTag: "还没核实" }
					: s,
			),
			evidence: {
				title: "基于现象的初步推测",
				readonlyBadge: "未读本机记录 · 未修改配置",
				caption: "未查看本机日志，以下仅为按时间规律整理的待核实推测。",
				findings: [
					{ label: "可能原因 1：唤醒后短暂切网", detail: "电脑唤醒瞬间无线网重连，导致旧会话中断（尚未核实）。", verified: false },
					{ label: "可能原因 2：连接保活超时", detail: "三次都落在约 1 分半，高度像保活计时器偏短（尚未核实）。", verified: false },
				],
				safetyNotes: ["未翻看任何系统记录，也未改动任何配置。", "结果已如实标为「还没核实」。"],
			},
			history: [...task.history, { id: `h-${seq}-d`, time, text: "按你要求没看记录，先根据现象整理了 2 个可能原因（还没核实）。" }],
		};
		piText = "好，不看记录也不动配置。按掉线时间看，最可能是合盖唤醒后切网或者连接超时；不过因为没看记录也没验证，我先标成「还没核实」，不算已经修好。";
	}

	return {
		tasks: { ...state.tasks, [taskId]: updated },
		deliverables: nextDeliverables,
		reply: { id: `m-${seq}-pi`, role: "pi", time, text: piText, taskRefs: [taskId], ...(deliverableRef ? { deliverableRef } : {}) },
	};
}
