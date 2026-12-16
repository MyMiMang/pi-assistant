/**
 * v4 终稿轻纠错与成品续改（纯函数）：
 * - 便宜的纠错出口：「这是另一件事」「补进上一件事」「只要稿子」，点击后真实调整归属或撤销立项并直接给清爽文字稿；
 * - 显式补充到已有事项（含自然语言点名补充）自动附「这是另一件事 / 只要稿子」出口；
 * - 续改「最近交付」成品时保留原成品不丢，独立输出修改版或新建续改任务。
 */
import { buildDraftContent, createStandaloneTask } from "./engine-projects";
import { findMentionedTasks } from "./engine-tasks";
import type { ChatMessage, DeliverableItem, OneAgentState, RoutingCorrection, RoutingFixChoice, TaskItem } from "./types";

function removeTaskAndCleanup(
	state: OneAgentState,
	taskId: string,
): { tasks: Record<string, TaskItem>; taskOrder: string[]; projects: OneAgentState["projects"]; projectOrder: string[] } {
	const removed = state.tasks[taskId];
	const nextTasks = { ...state.tasks };
	delete nextTasks[taskId];
	const nextOrder = state.taskOrder.filter((id) => id !== taskId);
	if (!removed) return { tasks: nextTasks, taskOrder: nextOrder, projects: state.projects, projectOrder: state.projectOrder };

	const stillHasGroupTasks = nextOrder.some((id) => nextTasks[id]?.projectKey === removed.projectKey);
	if (stillHasGroupTasks || removed.projectKey === "canvas" || removed.projectKey === "remote") {
		return { tasks: nextTasks, taskOrder: nextOrder, projects: state.projects, projectOrder: state.projectOrder };
	}
	const nextProjects = { ...state.projects };
	delete nextProjects[removed.projectKey];
	const nextProjectOrder = state.projectOrder.filter((k) => k !== removed.projectKey);
	return { tasks: nextTasks, taskOrder: nextOrder, projects: nextProjects, projectOrder: nextProjectOrder };
}

function mergeTextIntoTask(task: TaskItem, text: string, time: string, seq: number): { updated: TaskItem; historyId: string; stepId: string } {
	const historyId = `h-${seq}-mrg`;
	const stepId = `st-mrg-${seq}`;
	const short = text.length > 24 ? `${text.slice(0, 24)}…` : text;
	const updatedDraft = task.draftPreview
		? {
				...task.draftPreview,
				updatedNote: `今天 ${time} 已并入新补充`,
				outline: [...task.draftPreview.outline, `补充要点：${text}`],
				fullText: `${task.draftPreview.fullText}\n\n补充要点：${text}`,
			}
		: undefined;
	const updated: TaskItem = {
		...task,
		rev: task.rev + 1,
		constraints: [...task.constraints, text],
		latestChange: `已补进新要求：${short}`,
		updatedAt: time,
		...(updatedDraft ? { draftPreview: updatedDraft } : {}),
		steps: [...task.steps, { id: stepId, label: `补进要求：${short}`, status: task.status === "paused" ? "paused" : "active", detail: text }],
		history: [...task.history, { id: historyId, time, text: `补充要求：${text}` }],
	};
	return { updated, historyId, stepId };
}

function rollbackMergedTask(task: TaskItem, rc: RoutingCorrection): TaskItem {
	const constraints = rc.addedConstraint ? task.constraints.filter((c) => c !== rc.addedConstraint) : task.constraints;
	const history = rc.addedHistoryId ? task.history.filter((h) => h.id !== rc.addedHistoryId) : task.history;
	const steps = rc.addedStepId ? task.steps.filter((s) => s.id !== rc.addedStepId) : task.steps;
	const draftPreview =
		task.draftPreview && rc.addedConstraint
			? {
					...task.draftPreview,
					outline: task.draftPreview.outline.filter((l) => l !== `补充要点：${rc.addedConstraint}`),
					fullText: task.draftPreview.fullText.replace(`\n\n补充要点：${rc.addedConstraint}`, ""),
				}
			: task.draftPreview;
	return {
		...task,
		rev: task.rev + 1,
		constraints,
		history,
		steps,
		...(draftPreview ? { draftPreview } : {}),
		latestChange: rc.previousLatestChange ?? task.latestChange,
	};
}

/** 识别明确指向已有事项的补充句（避免把独立新方案误吞成插话） */
export function detectTargetedSupplement(state: OneAgentState, trimmed: string): TaskItem | null {
	if (/^(再起草|起草|新建|建立|帮我规划|帮我写一份|写一份)/.test(trimmed)) return null;
	if (!/(给|顺便在|补一句|补充|加上|里加|里补|改一下|顺便改)/.test(trimmed)) return null;
	if (/画布/.test(trimmed) && /(批量|水印|新功能|再加一个|再加个)/.test(trimmed)) return null;
	const mentioned = findMentionedTasks(trimmed, state);
	return mentioned.length === 1 ? mentioned[0] : null;
}

export function applySupplementMessage(
	state: OneAgentState,
	target: TaskItem,
	trimmed: string,
	time: string,
	seq: number,
): { nextState: Partial<OneAgentState>; reply: ChatMessage } {
	const prevLatest = target.latestChange;
	const { updated, historyId, stepId } = mergeTextIntoTask(target, trimmed, time, seq);
	const correction: RoutingCorrection = {
		id: `rc-${seq}`,
		kind: "merged_into",
		userText: trimmed,
		taskId: target.id,
		addedConstraint: trimmed,
		addedHistoryId: historyId,
		addedStepId: stepId,
		previousLatestChange: prevLatest,
	};
	return {
		nextState: {
			supplementTaskId: null,
			lastActiveTaskId: target.id,
			tasks: { ...state.tasks, [target.id]: updated },
		},
		reply: {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			text: `收到，已经补进「${target.title}」了，别的事不受影响。`,
			taskRefs: [target.id],
			routingCorrection: correction,
		},
	};
}

export function applyDeliverableRevision(
	state: OneAgentState,
	deliv: DeliverableItem,
	trimmed: string,
	time: string,
	seq: number,
): { nextState: Partial<OneAgentState>; reply: ChatMessage } {
	const revisedId = `deliv-rev-${seq}`;
	const revised: DeliverableItem = {
		id: revisedId,
		title: `${deliv.title}（修改版）`,
		category: deliv.category,
		deliveredAt: `今天 ${time}`,
		summary: `基于「${deliv.title}」按你的要求调整：${trimmed.length > 26 ? `${trimmed.slice(0, 26)}…` : trimmed}`,
		contentLines: [...deliv.contentLines, `本次调整补充：${trimmed}`],
		reuseAsTemplate: false,
		reuseScopeNote: deliv.reuseScopeNote,
	};
	return {
		nextState: {
			continueDeliverableId: null,
			deliverables: [revised, ...state.deliverables],
		},
		reply: {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			text: `好，已经照「${deliv.title}」帮你改出新的一版并放进「最近交付」了，原来的那一版也原样留着没覆盖。`,
			deliverableRef: revisedId,
		},
	};
}

export function applyRoutingCorrectionInternal(
	state: OneAgentState,
	correctionId: string,
	fix: RoutingFixChoice,
	time: string,
	seq: number,
): {
	patch: Partial<OneAgentState>;
	patchedMessages: ChatMessage[];
	reply: ChatMessage;
} | null {
	const msg = state.messages.find((m) => m.routingCorrection?.id === correctionId);
	const rc = msg?.routingCorrection;
	if (!rc || rc.resolvedLabel) return null;

	const markResolved = (label: string) =>
		state.messages.map((m) =>
			m.routingCorrection?.id === correctionId ? { ...m, routingCorrection: { ...m.routingCorrection, resolvedLabel: label } } : m,
		);

	if (fix === "separate_task" && rc.kind === "merged_into") {
		const orig = state.tasks[rc.taskId];
		const rolledTasks = orig ? { ...state.tasks, [orig.id]: rollbackMergedTask(orig, rc) } : state.tasks;
		const baseState: OneAgentState = { ...state, tasks: rolledTasks };
		const created = createStandaloneTask(baseState, rc.userText, time, seq, { allowCorrection: false });
		return {
			patch: { ...created.nextState, tasks: { ...rolledTasks, ...(created.nextState.tasks ?? {}) } },
			patchedMessages: markResolved("已拆成独立新事"),
			reply: {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				text: orig
					? `好，已经把刚才那句从「${orig.title}」里撤出来，单独开成「${created.task.title}」推进，两件事互不干扰。`
					: `好，已经单独开成「${created.task.title}」推进了。`,
				taskRefs: [created.task.id],
			},
		};
	}

	if (fix === "merge_prev" && rc.kind === "created_new" && rc.previousTaskId) {
		const prev = state.tasks[rc.previousTaskId];
		if (!prev) return null;
		const cleaned = removeTaskAndCleanup(state, rc.taskId);
		const { updated } = mergeTextIntoTask(prev, rc.userText, time, seq);
		return {
			patch: {
				tasks: { ...cleaned.tasks, [prev.id]: updated },
				taskOrder: cleaned.taskOrder,
				projects: cleaned.projects,
				projectOrder: cleaned.projectOrder,
				lastActiveTaskId: prev.id,
			},
			patchedMessages: markResolved(`已补进「${prev.shortTitle}」`),
			reply: {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				text: `好，已经撤掉刚才多开的那一条，把要求直接补进「${prev.title}」里了。`,
				taskRefs: [prev.id],
			},
		};
	}

	if (fix === "draft_only") {
		let patch: Partial<OneAgentState> = {};
		if (rc.kind === "created_new") {
			const cleaned = removeTaskAndCleanup(state, rc.taskId);
			patch = {
				tasks: cleaned.tasks,
				taskOrder: cleaned.taskOrder,
				projects: cleaned.projects,
				projectOrder: cleaned.projectOrder,
				lastActiveTaskId: rc.previousTaskId ?? null,
			};
		} else {
			const orig = state.tasks[rc.taskId];
			if (orig) patch = { tasks: { ...state.tasks, [orig.id]: rollbackMergedTask(orig, rc) } };
		}

		const draftTitle = rc.userText.replace(/^(请|帮我|麻烦|再|顺手)?(起草一份|起草|写一份|写个|整理)/, "").trim() || "文字草稿";
		const generated = buildDraftContent(draftTitle, rc.userText);
		const externalWarn = rc.hadExternalEffect
			? `\n\n说明：刚才已有已生效的外部动作（${rc.externalEffectNote ?? "已发出的记录"}），我如实保留记录，不会假装一键撤回。`
			: "";

		return {
			patch,
			patchedMessages: markResolved("已改成纯文字稿"),
			reply: {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				directBadge: "已改成纯文字稿",
				text: `好，已经撤掉后台立项，直接给你一版能拿来用的文字稿：\n\n${generated.fullText}${externalWarn}`,
			},
		};
	}

	return null;
}
