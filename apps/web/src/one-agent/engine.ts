/**
 * v4 终稿唯一终身主会话纯状态机（零 DOM / 零网络 / 零定时器，幂等可单测）：
 * - 彻底去除多对话，收敛为唯一时间线 + 单份草稿 + 「翻篇」 + 「只聊这一次」；
 * - 完整守护防串台、便宜纠错、临时/永久换改法、交回控制权不解暂停锁、最近交付与下次照这版、防误同意与进度真实合并计数。
 */
import {
	classifyRemoteDecisionIntent,
	handleDirectSmallTaskIntent,
	handleModelLockIntent,
	handlePauseResumeIntent,
	handleStatusQueryIntent,
	isPauseOrResumeInput,
} from "./engine-intents";
import { advanceScriptedTask } from "./engine-advance";
import { createStandaloneTask, handleCanvasAddon, handleCanvasBatch, handleLaunchOutline } from "./engine-projects";
import { applyDeliverableRevision, applyRoutingCorrectionInternal, applySupplementMessage, detectTargetedSupplement } from "./engine-routing";
import {
	applyPauseToTask,
	applySceneNoteToTask,
	canPauseStatus,
	changeApproachInternal,
	resolveDecisionInternal,
	statusZh,
} from "./engine-tasks";
import { createInitialState, formatClock } from "./scenario";
import type { ChatMessage, OneAgentAction, OneAgentState, ReportMode } from "./types";

const REAL_WORLD_RE = /(发微信|发飞书|发钉钉|发邮件|真改.*配置|改我电脑|操作我电脑|真实权限|真实账号|联网|查.*天气|今天股价|帮我付款|转账|自动更新|安装新版)/;
const IMPROVE_MORE_RE = /(还是太频繁|再少点|太吵|只报结果|只要结果)/;
const IMPROVE_INIT_RE = /(别让我.*催|老催|反复催|不用.*催|汇报太|少发点进度|少报.*进度|进度.*催|提醒太)/;
const IMPROVE_REVERT_RE = /(撤回|撤销|取消|回退).{0,6}(改进|优化|简报|汇报|精简|合并)|(恢复|切回).{0,4}(原|默认).{0,4}(汇报|节奏)/;
const IMPROVE_REVERT_NEG_RE = /(不要|别|不用|无需|先别|暂不).{0,6}(撤回|撤销|取消|回退)/;

function nextMeta(state: OneAgentState) {
	const seq = state.seq + 1;
	const clockMin = state.clockMin + 1;
	return { seq, clockMin, time: formatClock(clockMin) };
}

function commitTurn(
	state: OneAgentState,
	meta: { seq: number; clockMin: number; time: string },
	eventId: string | undefined,
	newMessages: ChatMessage[],
	patch: Partial<OneAgentState> = {},
	baseMessages?: ChatMessage[],
): OneAgentState {
	const appliedEvents = eventId ? { ...state.appliedEvents, [eventId]: true as const } : state.appliedEvents;
	const source = baseMessages ?? state.messages;
	return {
		...state,
		...patch,
		seq: meta.seq,
		clockMin: meta.clockMin,
		appliedEvents,
		messages: newMessages.length > 0 ? [...source, ...newMessages] : source,
	};
}

export function reduceOneAgent(state: OneAgentState, action: OneAgentAction): OneAgentState {
	if (action.type === "RESET") return createInitialState();
	if (action.type === "DISMISS_NOTICE") return state.lastNotice ? { ...state, lastNotice: null } : state;
	if (action.type === "CLEAR_ABOUT_UNREAD") {
		if (!state.about.unreadHabitId) return state;
		return { ...state, about: { ...state.about, unreadHabitId: null } };
	}

	if (action.type === "SET_DRAFT") {
		if (state.draft === action.text) return state;
		return { ...state, draft: action.text };
	}

	if (action.type === "SET_EPHEMERAL_MODE") {
		if (state.ephemeralMode === action.enabled) return state;
		return { ...state, ephemeralMode: action.enabled };
	}

	// 「翻篇」：划一条水平分割线、清空短期指代与补充/续改目标，历史完整保留、后台事照常跑
	if (action.type === "TURN_PAGE") {
		const meta = nextMeta(state);
		const last = state.messages.at(-1);
		const divider: ChatMessage = {
			id: `turn-${meta.seq}`,
			kind: "turn_page",
			role: "system",
			time: meta.time,
			text: "翻篇 · 刚才聊的先放一边，后台的事照常跑",
		};
		const nextMessages = last?.kind === "turn_page" ? state.messages : [...state.messages, divider];
		return {
			...state,
			seq: meta.seq,
			clockMin: meta.clockMin,
			messages: nextMessages,
			supplementTaskId: null,
			continueDeliverableId: null,
			lastActiveTaskId: null,
			lastNotice: last?.kind === "turn_page" ? { id: `nt-${meta.seq}`, text: "已经翻篇了，直接说新事就行" } : state.lastNotice,
		};
	}

	if (action.type === "SET_SUPPLEMENT") {
		return { ...state, supplementTaskId: action.taskId, continueDeliverableId: action.taskId ? null : state.continueDeliverableId };
	}

	if (action.type === "CONTINUE_DELIVERABLE") {
		if (action.deliverableId && !state.deliverables.some((d) => d.id === action.deliverableId)) return state;
		return { ...state, continueDeliverableId: action.deliverableId, supplementTaskId: action.deliverableId ? null : state.supplementTaskId };
	}

	if (action.type === "TOGGLE_DELIVERABLE_TEMPLATE") {
		const target = state.deliverables.find((d) => d.id === action.deliverableId);
		if (!target) return state;
		const meta = nextMeta(state);
		const nextFlag = !target.reuseAsTemplate;
		return {
			...state,
			seq: meta.seq,
			deliverables: state.deliverables.map((d) => (d.id === action.deliverableId ? { ...d, reuseAsTemplate: nextFlag } : d)),
			lastNotice: {
				id: `nt-${meta.seq}`,
				text: nextFlag ? `已设「${target.title}」为下次默认结构` : `已取消沿用「${target.title}」`,
				...(nextFlag ? { actionLabel: "去关于我看看", actionKind: "open-about" as const } : {}),
			},
		};
	}

	// 实时画面接手 / 交回切换：仅 live_page 有效；硬规则：交回控制权绝不解除已暂停任务的暂停锁定！
	if (action.type === "SET_SCREEN_MODE") {
		const task = state.tasks[action.taskId];
		if (!task || task.sceneKind !== "live_page" || !task.screen || task.screen.controlMode === action.mode) return state;
		const note =
			action.mode === "takeover"
				? task.status === "paused"
					? "现在由你操作；这件事仍处于暂停锁定，交回后也不会擅自恢复。"
					: "现在由你操作，办完点右上角交回给它就行。"
				: task.status === "paused"
					? "画面控制权已交回；这件事目前仍处于暂停锁定，你点「继续做」之前不会自动恢复。"
					: "已经交回给它继续处理。";
		return {
			...state,
			tasks: {
				...state.tasks,
				[task.id]: {
					...task,
					// 绝不改动 status 与 pauseLocked！
					screen: { ...task.screen, controlMode: action.mode, lastControlNote: note },
				},
			},
		};
	}

	if (action.type === "SET_SCREEN_VIEW") {
		const task = state.tasks[action.taskId];
		if (!task || !task.screen || action.viewIndex < 0 || action.viewIndex >= task.screen.views.length) return state;
		return {
			...state,
			tasks: { ...state.tasks, [task.id]: { ...task, screen: { ...task.screen, activeView: action.viewIndex } } },
		};
	}

	if (action.type === "SET_DRAFT_VIEW_MODE") {
		const task = state.tasks[action.taskId];
		if (!task || !task.draftPreview || task.draftPreview.viewMode === action.viewMode) return state;
		return {
			...state,
			tasks: { ...state.tasks, [task.id]: { ...task, draftPreview: { ...task.draftPreview, viewMode: action.viewMode } } },
		};
	}

	// 「关于我」本地直接编辑（立刻生效）
	if (action.type === "ADD_HABIT") {
		const title = action.title.trim();
		if (!title) return state;
		const meta = nextMeta(state);
		return {
			...state,
			seq: meta.seq,
			about: {
				...state.about,
				habits: [
					{
						id: `hb-${meta.seq}`,
						kind: action.kind ?? "preference",
						title,
						detail: action.detail?.trim() || "你亲手添的新习惯，之后做事都会立刻照着办。",
						source: "你亲手添的",
						enabled: true,
					},
					...state.about.habits,
				],
			},
		};
	}

	if (action.type === "UPDATE_HABIT") {
		const title = action.title.trim();
		if (!title) return state;
		return {
			...state,
			about: {
				...state.about,
				habits: state.about.habits.map((h) => (h.id === action.id ? { ...h, title, detail: action.detail.trim() || h.detail } : h)),
			},
		};
	}

	if (action.type === "TOGGLE_HABIT") {
		return {
			...state,
			about: {
				...state.about,
				habits: state.about.habits.map((h) => (h.id === action.id ? { ...h, enabled: !h.enabled } : h)),
			},
		};
	}

	if (action.type === "DELETE_HABIT") {
		return {
			...state,
			about: { ...state.about, habits: state.about.habits.filter((h) => h.id !== action.id) },
		};
	}

	if (action.type === "SET_AUTONOMY_LEVEL") {
		return {
			...state,
			about: {
				...state.about,
				autonomy: state.about.autonomy.map((a) => (a.id === action.id ? { ...a, level: action.level } : a)),
			},
		};
	}

	if ("eventId" in action && action.eventId && state.appliedEvents[action.eventId]) {
		return state;
	}

	if (action.type === "APPLY_ROUTING_CORRECTION") {
		const meta = nextMeta(state);
		const res = applyRoutingCorrectionInternal(state, action.correctionId, action.fix, meta.time, meta.seq);
		if (!res) return state;
		return commitTurn(state, meta, action.eventId, [res.reply], res.patch, res.patchedMessages);
	}

	if (action.type === "TOGGLE_PAUSE_TASK") {
		const task = state.tasks[action.taskId];
		if (!task) return state;
		const meta = nextMeta(state);
		const updated = applyPauseToTask(task, action.pause, meta.time, meta.seq);
		if (updated === task) return state;
		const piMsg: ChatMessage = {
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: action.pause
				? `已暂停「${task.title}」，你没说继续前不会偷偷接着做，别的事照常推进。`
				: updated.status === "waiting_decision"
					? `已恢复「${task.title}」，还在等你点头能不能只读看记录。`
					: `已继续做「${task.title}」。`,
			taskRefs: [task.id],
		};
		return commitTurn(state, meta, action.eventId, [piMsg], { tasks: { ...state.tasks, [task.id]: updated } });
	}

	if (action.type === "ADD_SCENE_NOTE") {
		const meta = nextMeta(state);
		const res = applySceneNoteToTask(state, action.taskId, action.text, meta.time, meta.seq);
		if (!res) return state;
		return commitTurn(state, meta, action.eventId, [res.reply], { tasks: res.tasks, projects: res.projects, lastActiveTaskId: action.taskId });
	}

	if (action.type === "CHANGE_APPROACH") {
		const meta = nextMeta(state);
		const res = changeApproachInternal(state, action.choiceId, action.scope, action.customText, meta.time, meta.seq);
		if (!res) return state;
		return commitTurn(state, meta, action.eventId, [res.reply], {
			quickChoices: res.quickChoices,
			tasks: res.tasks,
			about: res.about,
			lastNotice: res.notice,
		});
	}

	if (action.type === "RESOLVE_DECISION") {
		const meta = nextMeta(state);
		const { tasks, deliverables, reply } = resolveDecisionInternal(state, action.taskId, action.decisionId, action.optionId, meta.time, meta.seq);
		if (!reply) return state;
		return commitTurn(state, meta, action.eventId, [reply], { tasks, deliverables });
	}

	if (action.type === "RESOLVE_PAUSE_CLARIFY") {
		const meta = nextMeta(state);
		const clarifyMsg = state.messages.find((m) => m.clarifyPause?.id === action.clarifyId);
		if (!clarifyMsg?.clarifyPause || clarifyMsg.clarifyPause.resolvedLabel) return state;
		const targetIds = clarifyMsg.clarifyPause.taskIds;

		const nextTasks = { ...state.tasks };
		let resolvedLabel = "";
		let piText = "";
		let refs: string[] = [];

		if (action.choice === "none") {
			resolvedLabel = "先都不停";
			piText = "好的，手头的事都不停，继续做。";
		} else if (action.choice === "all") {
			refs = targetIds.filter((id) => nextTasks[id] && canPauseStatus(nextTasks[id].status));
			if (refs.length === 0) {
				resolvedLabel = "不用再停";
				piText = "刚才那几件事都已经结束或者停着了，没有新停下的。";
			} else {
				resolvedLabel = `已停下 ${refs.length} 件事`;
				for (const id of refs) nextTasks[id] = applyPauseToTask(nextTasks[id], true, meta.time, meta.seq);
				piText = `已经把${refs.map((id) => `「${nextTasks[id].title}」`).join("和")}都停下来了，什么时候想继续再叫我。`;
			}
		} else if (targetIds.includes(action.choice) && nextTasks[action.choice]) {
			const t = nextTasks[action.choice];
			if (!canPauseStatus(t.status)) {
				resolvedLabel = `「${t.title}」已${statusZh(t.status)}`;
				piText = `「${t.title}」已经${statusZh(t.status)}，不用再暂停。`;
				refs = [t.id];
			} else {
				resolvedLabel = `只停「${t.title}」`;
				nextTasks[t.id] = applyPauseToTask(t, true, meta.time, meta.seq);
				refs = [t.id];
				piText = `好，只停下「${t.title}」，别的事照常推进。`;
			}
		} else {
			return state;
		}

		const patchedMessages = state.messages.map((m) =>
			m.clarifyPause?.id === action.clarifyId ? { ...m, clarifyPause: { ...m.clarifyPause, resolvedLabel } } : m,
		);
		const piMsg: ChatMessage = { id: `m-${meta.seq}-pi`, role: "pi", time: meta.time, text: piText, ...(refs.length ? { taskRefs: refs } : {}) };
		return commitTurn(state, meta, action.eventId, [piMsg], { tasks: nextTasks }, patchedMessages);
	}

	if (action.type === "ADVANCE_TASK") {
		const meta = nextMeta(state);
		const res = advanceScriptedTask(state, action.taskId, meta.time, meta.seq);
		if (!res) return state;
		return commitTurn(state, meta, action.eventId, res.reply ? [res.reply] : [], {
			tasks: res.tasks,
			...(res.deliverables ? { deliverables: res.deliverables } : {}),
			...(res.improvement ? { improvement: res.improvement } : {}),
		});
	}

	if (action.type === "SET_IMPROVEMENT_MODE") {
		const meta = nextMeta(state);
		const active = action.mode !== "default";
		const label: Record<ReportMode, string> = { default: "原来的汇报方式", digest: "做好或卡住再说", minimal: "只说最终结果" };
		const nextImp = {
			...state.improvement,
			created: true,
			active,
			mode: action.mode,
			updatedAt: meta.time,
			revertedAt: active ? undefined : meta.time,
		};
		const piMsg: ChatMessage = {
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: `好，已经换成「${label[action.mode]}」，不影响手头的活，随时能撤回。`,
			improvementRef: true,
		};
		return commitTurn(state, meta, action.eventId, [piMsg], { improvement: nextImp });
	}

	if (action.type === "REVERT_IMPROVEMENT") {
		if (!state.improvement.active) return state;
		const meta = nextMeta(state);
		const nextImp = { ...state.improvement, active: false, mode: "default" as const, updatedAt: meta.time, revertedAt: meta.time };
		const piMsg: ChatMessage = {
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: "已经撤回这次进度合并规则，恢复原来的汇报节奏了。手头的活和聊天记录一点没少。",
			improvementRef: true,
		};
		return commitTurn(state, meta, action.eventId, [piMsg], { improvement: nextImp });
	}

	if (action.type === "REAPPLY_IMPROVEMENT") {
		if (state.improvement.active) return state;
		const meta = nextMeta(state);
		const nextImp = { ...state.improvement, created: true, active: true, mode: "digest" as const, updatedAt: meta.time, revertedAt: undefined };
		const piMsg: ChatMessage = {
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: "好，又帮你打开「少报中间进度」了，普通过程安静收进现场。",
			improvementRef: true,
		};
		return commitTurn(state, meta, action.eventId, [piMsg], { improvement: nextImp });
	}

	// SEND_MESSAGE
	const raw = action.text;
	const trimmed = raw.trim();
	if (!trimmed) return state;
	const meta = nextMeta(state);
	const supplementTask = state.supplementTaskId ? state.tasks[state.supplementTaskId] : null;
	const continueDeliv = state.continueDeliverableId ? state.deliverables.find((d) => d.id === state.continueDeliverableId) ?? null : null;
	const userMsg: ChatMessage = {
		id: `m-${meta.seq}-u`,
		role: "user",
		time: meta.time,
		text: raw,
		...(supplementTask ? { targetLabel: `补充给「${supplementTask.title}」` } : continueDeliv ? { targetLabel: `接着改「${continueDeliv.title}」` } : {}),
		...(state.ephemeralMode ? { ephemeralTag: true } : {}),
	};
	const draft = action.preserveDraft ? state.draft : "";
	const sendReply = (piMsg: ChatMessage, patch: Partial<OneAgentState> = {}) =>
		commitTurn(state, meta, action.eventId, [userMsg, state.ephemeralMode ? { ...piMsg, ephemeralTag: true } : piMsg], { draft, ...patch });

	// 1) 显式续改已有成品（保留原成品不覆盖）
	if (continueDeliv) {
		const { nextState, reply } = applyDeliverableRevision(state, continueDeliv, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 2) 显式补充目标任务（附便宜纠错出口）
	if (supplementTask) {
		const { nextState, reply } = applySupplementMessage(state, supplementTask, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 3) 超出演示范围的真实外网/系统/付费操作
	if (REAL_WORLD_RE.test(trimmed)) {
		return sendReply({
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: "这个页面用于体验交互流程，没有连接你的真实网络、微信或电脑权限，所以我不会假装替你执行。你可以试试连发新提纲、只停画布、翻篇、换改法或「最近交付」。",
		});
	}

	// 4) 进度合并规则（撤回 / 再少点 / 以后少报中间进度）——受「只聊这一次」保护
	if (IMPROVE_REVERT_RE.test(trimmed)) {
		if (IMPROVE_REVERT_NEG_RE.test(trimmed)) {
			return sendReply({ id: `m-${meta.seq}-pi`, role: "pi", time: meta.time, text: "好，保持现在的安静节奏，不撤回。" });
		}
		if (!state.improvement.active) {
			return sendReply({ id: `m-${meta.seq}-pi`, role: "pi", time: meta.time, text: "现在已经是原来的汇报节奏了，没有需要撤回的调整。" });
		}
		const nextImp = { ...state.improvement, active: false, mode: "default" as const, updatedAt: meta.time, revertedAt: meta.time };
		return sendReply(
			{ id: `m-${meta.seq}-pi`, role: "pi", time: meta.time, text: "已经撤回这次进度合并调整，恢复原来的节奏了。手头的活和聊天记录一点没少。", improvementRef: true },
			{ improvement: nextImp },
		);
	}

	if (IMPROVE_MORE_RE.test(trimmed) || IMPROVE_INIT_RE.test(trimmed)) {
		if (state.ephemeralMode) {
			return sendReply({
				id: `m-${meta.seq}-pi`,
				role: "pi",
				time: meta.time,
				text: "你现在开着「只聊这一次」，我这次先不把这条记进「关于我」。如果想长期少报中间进度，关掉底部「只聊这一次」再说一声就行。",
			});
		}
		const nextMode: ReportMode = IMPROVE_MORE_RE.test(trimmed) ? "minimal" : "digest";
		const nextImp = {
			...state.improvement,
			created: true,
			active: true,
			mode: nextMode,
			triggerText: trimmed,
			updatedAt: meta.time,
			revertedAt: undefined,
		};
		return sendReply(
			{
				id: `m-${meta.seq}-pi`,
				role: "pi",
				time: meta.time,
				text:
					nextMode === "minimal"
						? "收到，已经收得更安静了：只有彻底做完或者卡住等你时才发一句。随时可以去「关于我」撤回，或者直接说「撤回这次改进」。"
						: "明白，已经立刻生效：以后普通中间进度会自动合并收进现场，只有做好了或卡住需要你点头时才跟你说。不顺手随时可以在「关于我」一键撤回。",
				improvementRef: true,
			},
			{
				improvement: nextImp,
				lastNotice: { id: `nt-imp-${meta.seq}`, text: "已开启「少报中间进度」，随时可撤回", actionLabel: "去关于我看看", actionKind: "open-about" },
			},
		);
	}

	// 5) 远程桌面看记录自然语言回复（单次有效，严防否定/疑问/引用/含糊误同意，暂停态锁死）
	const remote = state.tasks["task-remote"];
	const decIntent = classifyRemoteDecisionIntent(trimmed);
	if (decIntent && remote?.decision && !remote.decision.resolvedOptionId) {
		if (remote.status === "paused") {
			return sendReply({
				id: `m-${meta.seq}-pi`,
				role: "pi",
				time: meta.time,
				text: "「远程桌面老断线」正暂停着呢，我没翻你的记录也没偷偷恢复它。等你让我继续做时再定看不看记录。",
				taskRefs: [remote.id],
			});
		}
		if (remote.status === "waiting_decision" && (decIntent === "allow-readonly" || decIntent === "clues-only")) {
			const { tasks, deliverables, reply } = resolveDecisionInternal(state, remote.id, remote.decision.id, decIntent, meta.time, meta.seq);
			if (reply) return sendReply(reply, { tasks, deliverables });
		}
		return sendReply({
			id: `m-${meta.seq}-pi`,
			role: "pi",
			time: meta.time,
			text: "放心，没得到你明确点头前，我不会翻你的电脑记录，也不会改配置（即使同意也只针对这一次排查，不沿用给下一件事）。你可以点上面「可以，只看一下」或「别看，先按现象猜」。",
			taskRefs: [remote.id],
		});
	}

	// 6) 显式指定模型锁定
	const modelLocked = handleModelLockIntent(state, trimmed, meta.time, meta.seq);
	if (modelLocked) return sendReply(modelLocked.reply, { tasks: modelLocked.tasks, lastActiveTaskId: modelLocked.reply.taskRefs?.[0] ?? state.lastActiveTaskId });

	// 7) 分句暂停 / 继续
	if (isPauseOrResumeInput(trimmed, state)) {
		const { nextTasks, reply } = handlePauseResumeIntent(state, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextTasks ? { tasks: nextTasks } : {});
	}

	// 8) 问进展 / 谁在忙
	const statusReply = handleStatusQueryIntent(state, trimmed, meta.time, meta.seq);
	if (statusReply) return sendReply(statusReply);

	// 9) 纯文字一步直答（润色、算术、复盘短提纲等，绝不立项、不进「正在做的事」）
	const directReply = handleDirectSmallTaskIntent(trimmed, meta.time, meta.seq);
	if (directReply) return sendReply(directReply);

	// 10) 周五发布会提纲（独立 draft 事项，体现连发方案 B 互不串台 + 草稿现场）
	if (/发布会.*提纲|提纲.*发布会/.test(trimmed)) {
		const { nextState, reply } = handleLaunchOutline(state, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 11) 画布：批量导出 vs 加水印等其他新功能
	if (/画布/.test(trimmed) && /批量/.test(trimmed)) {
		const { nextState, reply } = handleCanvasBatch(state, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}
	if (/画布/.test(trimmed) && /(再加|新增|加一个|加个|增加|补一个|支持)/.test(trimmed)) {
		const { nextState, reply } = handleCanvasAddon(state, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 12) 自然语言明确补给已有某件事（附「这是另一件事 / 只要稿子」便宜纠错）
	const targeted = detectTargetedSupplement(state, trimmed);
	if (targeted) {
		const { nextState, reply } = applySupplementMessage(state, targeted, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 13) 连发任意独立新方案 / 日常或工作事务（互不串台，自动按类型生成草稿/排查/画面，附便宜纠错）
	if (/^(帮我|请|麻烦|再|顺手)?(起草|做|建|新建|建立|规划|整理|写一份|写个|迁移|排查|优化|准备|方案)/.test(trimmed) && trimmed.length <= 90) {
		const { nextState, reply } = createStandaloneTask(state, trimmed, meta.time, meta.seq);
		return sendReply(reply, nextState);
	}

	// 14) 自由输入兜底（人话）
	return sendReply({
		id: `m-${meta.seq}-pi`,
		role: "pi",
		time: meta.time,
		text: "收到。这一页目前没连实时大模型，你可以直接试试「200 的 15% 是多少」、点下面 4 个例子，或发两份不同需求体验互不串台。",
	});
}
