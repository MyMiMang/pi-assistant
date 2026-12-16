/**
 * v4 终稿自然语言意图解析（纯函数）：
 * 1) 查记录授权严防否定/疑问/引用/含糊误同意；
 * 2) 分句暂停/继续（含「只停画布，其他继续」「只停画布，远程继续」、防否定继续误恢复、诚实反馈状态）；
 * 3) 显式指定模型锁定（如「画布这次只用 Gemini 4 Neon」）；
 * 4) 纯文字一步直答（润色、百分比与四则计算、复盘短提纲等，绝不立项、不进「正在做的事」）；
 * 5) 聊天直答实时进展与谁在忙。
 */
import { applyModelLockToTask, applyPauseToTask, canPauseStatus, describeKeptTask, findMentionedTasks, statusZh } from "./engine-tasks";
import type { ChatMessage, OneAgentState, TaskItem } from "./types";

const PAUSE_NEGATION_RE = /(不要|别|不用|无需|千万别|先别|暂不|暂别|勿|别再)[^，,；;。]{0,10}(暂停|停下|停掉|停止|中断|只停)/;
const RESUME_NEGATION_RE = /(不要|别|不用|无需|千万别|先别|暂不|暂别|勿|别再|先不要)[^，,；;。]{0,12}(继续|恢复|接着做|重新开始)/;
const PAUSE_VERB_RE = /(暂停|先停|停一下|停掉|停下|只停)/;
const RESUME_VERB_RE = /(继续|恢复|接着做|重新开始)/;

const QUESTION_RE = /[?？]|吗|呢|么|是否|能否|能不能|可不可以|要不要|还是|为什么|怎么|什么叫|什么意思/;
const QUOTE_RE = /[「」『』“”"'《》]/;
const HEDGE_RE = /(暂时|先等等|先放着|先不|先别|考虑|再想想|不确定|犹豫|待会|回头|再说|也许|可能|大概)/;
const CONSENT_NEG_RE = /(不|别|勿|未|否|禁止|拒绝|没同意|不要|不能|不可|不行|无权)/;

export type DecisionIntent = "allow-readonly" | "clues-only" | "explain_wait" | null;

export function classifyRemoteDecisionIntent(text: string): DecisionIntent {
	const mentionsLogOrDecision = /(只读|看日志|查看日志|读日志|排查日志|看记录|看一下|断线记录|连接记录|现有线索|现有现象|按现象猜)/.test(text);
	if (!mentionsLogOrDecision) return null;

	const isQuestion = QUESTION_RE.test(text);
	const isQuoted = QUOTE_RE.test(text);
	const isHedged = HEDGE_RE.test(text);

	const explicitClues =
		/(按现象猜|只用现有线索|先用现有线索|用现有线索|按现有线索|仅凭现有现象|用现有现象|别看日志|不看日志|不要看日志|别读日志|不读日志|别看记录|不看记录|不要看记录|别看)/.test(
			text,
		) &&
		!/(不要|别|不用|不是)[^，,；;。]{0,3}(现有线索|现有现象|按现象猜)/.test(text) &&
		!isQuestion &&
		!isQuoted &&
		!isHedged;
	if (explicitClues) return "clues-only";

	const positiveConsent = /(可以.*只看一下|只看一下|允许只读|同意只读|可以看日志|准许只读|允许查看日志|允许看日志|允许只读查日志|只读看日志|看一眼记录|可以看记录|允许看记录|就看日志)/.test(
		text,
	);
	if (positiveConsent && !CONSENT_NEG_RE.test(text) && !isQuestion && !isQuoted && !isHedged) {
		return "allow-readonly";
	}

	return "explain_wait";
}

export function isPauseOrResumeInput(trimmed: string, state: OneAgentState): boolean {
	if (PAUSE_VERB_RE.test(trimmed) || PAUSE_NEGATION_RE.test(trimmed) || RESUME_NEGATION_RE.test(trimmed)) return true;
	return RESUME_VERB_RE.test(trimmed) && (findMentionedTasks(trimmed, state).length > 0 || /(其他|其余|剩下)/.test(trimmed));
}

export function handlePauseResumeIntent(
	state: OneAgentState,
	trimmed: string,
	time: string,
	seq: number,
): { nextTasks?: Record<string, TaskItem>; reply: ChatMessage } {
	const clauses = trimmed
		.split(/[，,；;。]+/)
		.map((s) => s.trim())
		.filter(Boolean);
	const nextTasks: Record<string, TaskItem> = { ...state.tasks };
	const notes: string[] = [];
	const touchedIds: string[] = [];
	const pushNote = (s: string) => {
		if (!notes.includes(s)) notes.push(s);
	};
	const touch = (id: string) => {
		if (!touchedIds.includes(id)) touchedIds.push(id);
	};

	let hasUnscopedPause = false;
	let hasNegatedPause = false;
	let hasNegatedResume = false;
	const pausedThisTurn = new Set<string>();

	for (const clause of clauses) {
		const targets = findMentionedTasks(clause, state);

		if (PAUSE_NEGATION_RE.test(clause)) {
			hasNegatedPause = true;
			for (const t of targets) {
				pushNote(describeKeptTask(nextTasks[t.id]));
				touch(t.id);
			}
			continue;
		}

		if (RESUME_NEGATION_RE.test(clause)) {
			hasNegatedResume = true;
			for (const t of targets) {
				pushNote(describeKeptTask(nextTasks[t.id]));
				touch(t.id);
			}
			continue;
		}

		if (PAUSE_VERB_RE.test(clause)) {
			if (targets.length === 0) {
				hasUnscopedPause = true;
			} else {
				for (const t of targets) {
					const cur = nextTasks[t.id];
					if (canPauseStatus(cur.status)) {
						nextTasks[t.id] = applyPauseToTask(cur, true, time, seq);
						pausedThisTurn.add(t.id);
						pushNote(`已停下「${cur.title}」，你没说继续前不会偷偷接着做`);
					} else if (cur.status === "paused") {
						pushNote(`「${cur.title}」本来就停着呢`);
					} else {
						pushNote(`「${cur.title}」已经${statusZh(cur.status)}，不用暂停`);
					}
					touch(t.id);
				}
			}
			continue;
		}

		if (RESUME_VERB_RE.test(clause)) {
			if (targets.length === 0 && /(其他|其余|剩下)/.test(clause)) {
				const others = state.taskOrder
					.map((id) => nextTasks[id])
					.filter((t) => t && !pausedThisTurn.has(t.id) && (t.status === "running" || t.status === "waiting_decision"));
				for (const o of others) {
					pushNote(describeKeptTask(o));
					touch(o.id);
				}
				continue;
			}
			for (const t of targets) {
				const cur = nextTasks[t.id];
				if (cur.status === "paused") {
					const resumed = applyPauseToTask(cur, false, time, seq);
					nextTasks[t.id] = resumed;
					pushNote(resumed.status === "waiting_decision" ? `已恢复「${cur.title}」（还是等你点头能不能只读看记录）` : `已继续做「${cur.title}」`);
				} else {
					pushNote(describeKeptTask(cur));
				}
				touch(t.id);
			}
		}
	}

	if (touchedIds.length > 0) {
		return {
			nextTasks,
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: `${notes.join("；")}。`, taskRefs: touchedIds },
		};
	}

	if (hasNegatedResume && !hasUnscopedPause) {
		const paused = state.taskOrder.map((id) => state.tasks[id]).filter((t) => t?.status === "paused");
		return {
			reply: {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				text: paused.length > 0 ? `${paused.map((t) => `「${t.title}」`).join("、")}继续保持暂停，不会自己恢复。` : "好的，现在没有停着的事，一切照旧。",
				...(paused.length > 0 ? { taskRefs: paused.map((t) => t.id) } : {}),
			},
		};
	}

	if (hasNegatedPause && !hasUnscopedPause) {
		return {
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: "收到，手头的事都不停，继续按原来推进。" },
		};
	}

	const pausable = state.taskOrder.map((id) => state.tasks[id]).filter((t) => t && canPauseStatus(t.status));
	if (pausable.length === 0) {
		return { reply: { id: `m-${seq}-pi`, role: "pi", time, text: "现在没有能暂停的进行中事项。" } };
	}
	if (pausable.length === 1) {
		const only = pausable[0];
		nextTasks[only.id] = applyPauseToTask(only, true, time, seq);
		return {
			nextTasks,
			reply: { id: `m-${seq}-pi`, role: "pi", time, text: `手头只有「${only.title}」能暂停，已经帮你停下来了。`, taskRefs: [only.id] },
		};
	}
	return {
		reply: {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			text: `手头有 ${pausable.length} 件事，免得停错，你要停哪一件？`,
			clarifyPause: { id: `clarify-${seq}`, taskIds: pausable.map((a) => a.id) },
		},
	};
}

const MODEL_PATTERNS: Array<{ re: RegExp; label: string }> = [
	{ re: /gemini\s*4\s*neon/i, label: "Gemini 4 Neon" },
	{ re: /gemini\s*2\.5\s*pro/i, label: "Gemini 2.5 Pro" },
	{ re: /claude\s*opus/i, label: "Claude Opus 4" },
	{ re: /claude\s*sonnet/i, label: "Claude Sonnet 4" },
	{ re: /claude\s*code/i, label: "Claude Code" },
	{ re: /\bcodex\b/i, label: "Codex" },
	{ re: /gpt[-\s]*5\.4/i, label: "GPT-5.4" },
	{ re: /\bopencode\b/i, label: "OpenCode" },
];

export function handleModelLockIntent(
	state: OneAgentState,
	trimmed: string,
	time: string,
	seq: number,
): { tasks: Record<string, TaskItem>; reply: ChatMessage } | null {
	if (!/(只用|改用|换成|锁定|指定|切到|用)/.test(trimmed)) return null;
	const hit = MODEL_PATTERNS.find((m) => m.re.test(trimmed));
	if (!hit) return null;
	const mentioned = findMentionedTasks(trimmed, state);
	const target = mentioned[0] ?? state.tasks["task-canvas"] ?? state.tasks[state.taskOrder[0]];
	if (!target) return null;
	return applyModelLockToTask(state, target.id, hit.label, time, seq);
}

function formatNum(n: number): string {
	const rounded = Math.round(n * 10000) / 10000;
	return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function trySimpleMath(trimmed: string): string | null {
	const pct = trimmed.match(/(\d+(?:\.\d+)?)\s*的\s*(\d+(?:\.\d+)?)\s*%/);
	if (pct) {
		const base = Number(pct[1]);
		const rate = Number(pct[2]);
		if (Number.isFinite(base) && Number.isFinite(rate)) {
			return `${pct[1]} 的 ${pct[2]}% 是 ${formatNum((base * rate) / 100)}。`;
		}
	}
	const expr = trimmed.match(/^\s*(\d+(?:\.\d+)?)\s*([+\-*/×÷])\s*(\d+(?:\.\d+)?)\s*(?:是多少|等于几|等于多少|=|\?|？)?\s*$/);
	if (expr) {
		const a = Number(expr[1]);
		const b = Number(expr[3]);
		const op = expr[2];
		if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
		if ((op === "/" || op === "÷") && b === 0) return "除数不能是 0。";
		const res = op === "+" ? a + b : op === "-" ? a - b : op === "*" || op === "×" ? a * b : a / b;
		return `${expr[1]} ${op} ${expr[3]} = ${formatNum(res)}。`;
	}
	return null;
}

const DIRECT_SMALL_RE = /^(润色|帮我润色|改顺一点|顺一下)|^(帮我写.*周五复盘|写份.*复盘提纲)|什么区别|有什么区别|是什么意思|为什么用|总结一下|概括一下|翻译|帮我写两句|320×640|390×844/;

export function handleDirectSmallTaskIntent(trimmed: string, time: string, seq: number): ChatMessage | null {
	const mathAns = trySimpleMath(trimmed);
	if (mathAns) {
		return { id: `m-${seq}-pi`, role: "pi", time, directBadge: "一步直答", text: mathAns };
	}

	if (!DIRECT_SMALL_RE.test(trimmed)) return null;

	if (/^(润色|帮我润色|改顺一点|顺一下)/.test(trimmed)) {
		const body = trimmed.replace(/^(润色|帮我润色|改顺一点|顺一下)[：:\s]*/, "").trim();
		if (/导出.*快多/.test(body) || !body) {
			return {
				id: `m-${seq}-pi`,
				role: "pi",
				time,
				directBadge: "一步直答",
				text: [
					"给你两版顺口的说法，直接复制就能发：",
					"· 群里顺口说：「画布导出提速好了，比之前快了 3 倍，大家可以直接用，有异常随时告诉我。」",
					"· 正式更新说明：「画布导出性能已完成优化，常规导出耗时明显缩短，欢迎体验反馈。」",
				].join("\n"),
			};
		}
		return {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			directBadge: "一步直答",
			text: [
				"帮你润色成两版，直接选一句用就行：",
				`· 自然口语版：「${body.replace(/[。！!]+$/, "")}，已经整理妥当，大家直接用就行。」`,
				`· 简明正式版：「已完成更新：${body.replace(/[。！!]+$/, "")}，欢迎试用并反馈。」`,
			].join("\n"),
		};
	}

	if (/复盘提纲|周五复盘/.test(trimmed)) {
		return {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			directBadge: "一步直答",
			text: [
				"给你写好了，15 分钟就能开完的周五复盘提纲：",
				"1. 这周真正做成的 3 件事（只说核对过的结果，不流水账）",
				"2. 最拖节奏的 1–2 个卡点（说清为什么卡，不互相甩锅）",
				"3. 下周最要紧的头一件事，谁来盯到底",
				"4. 需要大家现场定夺的问题（带着建议来，5 秒拍板）",
			].join("\n"),
		};
	}
	if (/320×640|390×844/.test(trimmed)) {
		return {
			id: `m-${seq}-pi`,
			role: "pi",
			time,
			directBadge: "一步直答",
			text: "320×640 重点是不横向撑破、按钮别被切边；390×844 重点是手指好点、输入框一打开就能直接打字。这种小问题顺手就答完了，不占后台任务。",
		};
	}
	return {
		id: `m-${seq}-pi`,
		role: "pi",
		time,
		directBadge: "一步直答",
		text: "这类纯文字小事直接一句话办完就行，不用单独开后台任务。接上实时模型后会直接帮你写成稿。",
	};
}

const STATUS_QUERY_RE = /(进展怎么样|进度怎么样|什么进展|现在进展|当前进展|画布进度|远程桌面进度|怎么样了|做完了吗|好了吗|后台.*(在干|在做|干什么|做什么|agent|代理|负责人)|谁在忙|谁在做|哪些事在做|在忙什么|任务状态)/i;

export function handleStatusQueryIntent(state: OneAgentState, trimmed: string, time: string, seq: number): ChatMessage | null {
	if (!STATUS_QUERY_RE.test(trimmed)) return null;
	const mentioned = findMentionedTasks(trimmed, state);
	const list = mentioned.length > 0 ? mentioned : state.taskOrder.map((id) => state.tasks[id]).filter(Boolean);
	if (list.length === 0) {
		return { id: `m-${seq}-pi`, role: "pi", time, text: "现在手头没压着活，有事直接告诉我。" };
	}

	const askingWho = /(agent|后台|谁在做|谁在忙|负责人|代理|分工)/i.test(trimmed);
	const lines = list.map((t) => {
		const lockTag = t.modelLocked ? `（只用 ${t.model}）` : "";
		if (askingWho) {
			const who = t.agents.map((a) => `${a.name}：${a.currentStep}`).join("；");
			return `· ${t.title}${lockTag}［${statusZh(t.status)}］— ${who}`;
		}
		return `· ${t.title}${lockTag}［${statusZh(t.status)}］：${t.latestChange}`;
	});
	const head = askingWho ? "这会儿各件事谁在忙都在这儿（点下面任意一行就能看现场）：" : "目前手头这几件事的进展如下（点任意一行直接看现场）：";
	return {
		id: `m-${seq}-pi`,
		role: "pi",
		time,
		text: `${head}\n${lines.join("\n")}`,
		taskRefs: list.map((t) => t.id),
	};
}
