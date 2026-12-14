import { AlarmClock, Brain, Puzzle, Check, ChevronRight, Globe, Hand, Loader2, Monitor, Terminal, X, FileText, FolderSearch, PenLine, Send, Sparkles, Eye } from "lucide-react";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { t } from "../i18n";
import { useStore } from "../store";
import type { Agent, Message } from "../types";
import Attachments from "./Attachments";
import { ApprovalCard, QuestionCard, TaskCard } from "./Cards";
import { ToolStepDetail } from "./ToolStepDetail";
import { CompactionProgress } from "./CompactionProgress";
import { WorkResultCard } from "./WorkItems";
import Markdown from "./Markdown";
import { quietThinking } from "../room-group";
import { splitThinking } from "../thinking";
import { slowStepHint } from "../slowStep";
import { fmtMoney, fmtTok, type MsgUsage, useFx } from "./usage-fmt";
import { fastStatusDetail, fastStatusText, type MessageFastMeta } from "../fast-mode";
import { Avatar, cx } from "./ui";
import { ProposalCard, RoomGoalCard, RoomPlanCard } from "./RoomCards";
import { ProjectDeliveryCard } from "./RoomDelivery";
import { MessageActions, QuotedMessage, type MessageInteraction } from "./MessageReply";
import { fmtClock } from "../clock";
import { quotedBlock } from "../replies";
import { canRecall } from "../recall-api";
import { assistantErrorDetail, assistantErrorKind, assistantErrorText, botBodyView, legacyCompactionFallback, type CompactionOutcome } from "../message-body";
export { legacyCompactionFallback, type LegacyCompactionFallback, type LegacyCompactionMessage } from "../message-body";

// ------------------------------------------------------------------ 工具 → 文案
const TOOL_LABEL: Record<string, string> = {
	bash: "运行命令", read: "读取文件", write: "写入文件", edit: "修改文件", ls: "查看目录", find: "查找文件", grep: "搜索内容",
	deliver_file: "发送文件", ask_user: "询问你", spawn_task: "创建后台任务" /* 旧历史记录里的工具名，决策 0027 起已不再提供 */, spawn_subagent: "派帮手", subagent_message: "补充帮手要求", subagent_stop: "停止帮手", computer_screenshot: "查看屏幕", request_handoff: "请你接手",
	web_fetch: "打开网页", web_search: "搜索网页", browser: "操作浏览器",
	chat_plan: "出方案卡", chat_project_start: "开始项目", chat_stage_done: "标记阶段完成", chat_project_done: "交付项目",
};
/** 进行中的活动文案（来自 Pi tool_execution 事件 → 工具步骤消息） */
export function activityOf(name: string | undefined, args: Record<string, any> = {}): { text: string; icon: ReactNode; detail?: string } {
	const n = name ?? "";
	const url = args.url ?? args.href;
	if (url || /web|browser|fetch|navigate|open_url/i.test(n)) return { text: "正在打开网页…", icon: <Globe className="pa-ic" />, detail: url ? String(url).replace(/^https?:\/\//, "").slice(0, 48) : undefined };
	if (n === "read") return { text: "正在读取文件…", icon: <FileText className="pa-ic" />, detail: args.path };
	if (n === "write" || n === "edit") return { text: n === "write" ? "正在写入文件…" : "正在修改文件…", icon: <PenLine className="pa-ic" />, detail: args.path };
	if (n === "ls" || n === "find" || n === "grep") return { text: "正在查找文件…", icon: <FolderSearch className="pa-ic" />, detail: args.pattern ?? args.path };
	if (n === "bash") return { text: "正在运行命令…", icon: <Terminal className="pa-ic" />, detail: String(args.command ?? "").slice(0, 48) };
	if (n === "deliver_file") return { text: "正在整理文件发给你…", icon: <Send className="pa-ic" />, detail: args.path };
	if (n === "spawn_subagent") return { text: "正在安排帮手…", icon: <Sparkles className="pa-ic" />, detail: String(args.task ?? "").slice(0, 48) };
	if (n === "ask_user") return { text: "等你回复…", icon: <Hand className="pa-ic" /> };
	if (n === "memory_remember") return { text: "正在记下来…", icon: <Brain className="pa-ic" />, detail: String(args.content ?? "").slice(0, 48) };
	if (n === "memory_recall" || n === "memory_reflect") return { text: "正在回忆…", icon: <Brain className="pa-ic" />, detail: args.query };
	if (n === "memory_forget") return { text: "正在忘掉一条记忆…", icon: <Brain className="pa-ic" /> };
	if (n.startsWith("routine_")) return { text: "正在设置定时任务…", icon: <AlarmClock className="pa-ic" />, detail: args.name };
	if (n.startsWith("skill_")) return { text: "正在整理技能…", icon: <Puzzle className="pa-ic" />, detail: args.name };
	if (n === "computer_screenshot") return { text: "正在查看屏幕…", icon: <Eye className="pa-ic" /> };
	if (n === "request_handoff") return { text: "等你接手…", icon: <Hand className="pa-ic" /> };
	if (n.startsWith("mcp") || n.includes("cua")) return { text: "正在操作电脑…", icon: <Monitor className="pa-ic" /> };
	if (!n) return { text: "正在思考…", icon: <Sparkles className="pa-ic" /> };
	return { text: `正在${TOOL_LABEL[n] ?? "处理"}…`, icon: <Sparkles className="pa-ic" /> };
}
const brief = (args: Record<string, any> = {}) => String(args.command ?? args.path ?? args.url ?? args.title ?? args.question ?? args.pattern ?? "").slice(0, 80);
const stepTitle = (m: Message) => m.meta.executionSource === "native-acp" ? String(m.meta.title ?? "工具操作") : TOOL_LABEL[m.meta.toolName as string] ?? String(m.meta.toolName ?? "");
const secs = (ms: number) => (ms < 1000 ? "<1 秒" : ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);

// ------------------------------------------------------------------ 消息分组
export type Part = { kind: "msg"; m: Message; next?: Message; supersededCompaction?: boolean } | { kind: "steps"; items: Message[] };
export type Row = { kind: "user"; m: Message } | { kind: "system"; m: Message } | { kind: "bot"; id: string; parts: Part[] } | { kind: "day"; label: string; id: string };

/** quiet：单聊主界面不单独显示只有思考的一步；帮手详情（查看过程）传 false 看完整过程 */
export function group(list: Message[], quiet = true): Row[] {
	const rows: Row[] = [];
	let lastCompactionIdx = -1;
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i]!;
		if (m.role === "card" && m.meta.kind === "compaction-progress") {
			lastCompactionIdx = i;
			break;
		}
	}
	let lastTs = 0;
	for (let i = 0; i < list.length; i++) {
		const m = list[i]!;
		if (m.created_at - lastTs > 30 * 60_000) rows.push({ kind: "day", label: fmtClock(m.created_at, "今天 "), id: `d${m.id}` });
		lastTs = m.created_at;
		if (m.role === "user" || m.role === "system") {
			rows.push({ kind: m.role, m } as Row);
			continue;
		}
		if (quiet && quietThinking(m)) continue; // 只有思考没有文字的一步：不单独占一块，前后步骤连成一组
		let bot = rows[rows.length - 1];
		if (bot?.kind !== "bot") rows.push((bot = { kind: "bot", id: m.id, parts: [] }));
		const parts = bot.parts;
		if (m.role === "tool") {
			const last = parts[parts.length - 1];
			if (last?.kind === "steps") last.items.push(m);
			else parts.push({ kind: "steps", items: [m] });
		} else {
			const superseded = m.role === "card" && m.meta.kind === "compaction-progress" && i < lastCompactionIdx;
			parts.push(superseded ? { kind: "msg", m, next: list[i + 1], supersededCompaction: true } : { kind: "msg", m, next: list[i + 1] });
		}
	}
	return rows;
}

const stepDetailUrl = (m: Message) => {
	const q = m.room_id ? `?roomId=${encodeURIComponent(m.room_id)}` : m.conversation_id ? `?conversationId=${encodeURIComponent(m.conversation_id)}` : "";
	return `/api/messages/${encodeURIComponent(m.id)}${q}`;
};

type StepDetailState = { loading: boolean; meta?: Record<string, any>; error?: string };

// ------------------------------------------------------------------ 步骤列表：进行中默认展开（用户可随时收起），完成后自动收起
function Steps({ items, live, busy }: { items: Message[]; live: boolean; busy?: boolean }) {
	const [open, setOpen] = useState(live);
	const [detail, setDetail] = useState<string | null>(null);
	const [details, setDetails] = useState<Record<string, StepDetailState>>({});
	const mountedRef = useRef(true);
	const ctrlsRef = useRef(new Map<string, AbortController>());
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			for (const c of ctrlsRef.current.values()) c.abort();
			ctrlsRef.current.clear();
		};
	}, []);
	const loadStepDetail = (m: Message) => {
		if (ctrlsRef.current.has(m.id)) return;
		const ctrl = new AbortController();
		ctrlsRef.current.set(m.id, ctrl);
		setDetails((s) => ({ ...s, [m.id]: { loading: true } }));
		void api<Message>(stepDetailUrl(m), { signal: ctrl.signal })
			.then((full) => {
				if (ctrlsRef.current.get(m.id) === ctrl) ctrlsRef.current.delete(m.id);
				if (ctrl.signal.aborted || !mountedRef.current) return;
				setDetails((s) => ({ ...s, [m.id]: { loading: false, meta: full?.meta ?? {} } }));
			})
			.catch((e) => {
				if (ctrlsRef.current.get(m.id) === ctrl) ctrlsRef.current.delete(m.id);
				if (ctrl.signal.aborted || !mountedRef.current) return;
				setDetails((s) => ({ ...s, [m.id]: { loading: false, error: e instanceof Error ? e.message : String(e) } }));
			});
	};
	const toggleStep = (m: Message) => {
		if (detail === m.id) {
			setDetail(null);
			return;
		}
		setDetail(m.id);
		if (m.meta.detailCompact && !details[m.id]?.meta && !details[m.id]?.loading) loadStepDetail(m);
	};
	// 记录用户是否手动开合过：手动收起运行中的步骤后，后续流式更新不能把它重新弹开；
	// 用户手动展开后，完成时的自动收起也不再覆盖他的选择。
	const userToggled = useRef(false);
	const wasLive = useRef(live);
	useEffect(() => {
		if (live && !wasLive.current && !userToggled.current) setOpen(true); // 新变成进行中：自动展开
		else if (!live && wasLive.current && !userToggled.current) setOpen(false); // 完成后自动收起
		wasLive.current = live;
	}, [live]);
	const toggle = () => {
		userToggled.current = true;
		setOpen((v) => !v);
	};
	const errors = items.filter((m) => m.status === "error").length;
	const interrupted = items.filter((m) => m.status === "interrupted").length;
	const running = items.some((m) => m.status === "running");
	const active = live && running;
	const failed = items.filter((m) => m.status === "error").slice(-1)[0];
	const took = Math.max(0, (items[items.length - 1].updated_at ?? 0) - items[0].created_at);
	// 单个步骤失败 ≠ 整个任务停：汇总里写清成功/失败个数，并把失败的那一步点名
	const head = active ? `正在进行 · 第 ${items.length} 步` : errors || interrupted || running ? `${items.length} 个步骤 · ${items.filter((m) => m.status === "done").length} 成功${errors ? ` · ${errors} 失败` : ""}${interrupted ? ` · ${interrupted} 已中断` : ""}${running ? " · 结果待确认" : ""}` : `${items.length} 个步骤 · 全部成功`;
	return (
		<div className={cx("pa-steps", open && "open")} data-testid="steps">
			<button className="pa-steps-head" onClick={toggle} aria-expanded={open}>
				{active ? <span className="pa-spinner" /> : errors || interrupted || running ? <X className="pa-ic text-red-500" /> : <Check className="pa-ic ok" />}
				<span>{head}</span>
				{!live && failed && <small className="text-red-500" data-testid="steps-failed">· {stepTitle(failed)}失败{busy ? "（这一步失败，任务继续）" : ""}</small>}
				{!live && <small>用时 {secs(took)}</small>}
				<ChevronRight className="pa-ic pa-chev" />
			</button>
			{/* 折叠动画靠 grid 0fr↔1fr（外层单一子元素），展开时显示完整内容、不再用固定 max-height 截断 */}
			<div className="pa-steps-list" data-testid="steps-list">
				<ol>
				{items.map((m) => {
					const native = m.meta.executionSource === "native-acp";
					const running = m.status === "running";
					const stopped = m.status === "interrupted";
					const compact = !!m.meta.detailCompact;
					const cached = details[m.id];
					const detailMeta = compact ? cached?.meta : m.meta;
					return (
						<li key={m.id} className="flex-wrap" onClick={() => toggleStep(m)} style={{ cursor: "pointer" }}>
							<i className={cx("pa-st-dot", (m.status === "error" || stopped) && "err")}>{running ? <Loader2 className="pa-ic animate-spin" /> : m.status === "error" || stopped ? <X className="pa-ic" /> : <Check className="pa-ic" />}</i>
							<span className="pa-step-txt">{stepTitle(m)}</span>
							<code>{native ? "工具自带操作" : compact ? String(m.meta.brief ?? "") : brief(m.meta.args)}</code>
							<small>{running ? "…" : stopped ? "已中断" : secs(Math.max(0, m.updated_at - m.created_at))}</small>
							{detail === m.id && (
								compact && !detailMeta ? (
									cached?.error ? (
										<div
											className="pa-pre w-full cursor-pointer text-xs text-red-500"
											role="button"
											tabIndex={0}
											data-testid="step-detail-error"
											onClick={(e) => { e.stopPropagation(); loadStepDetail(m); }}
											onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); loadStepDetail(m); } }}
										>
											详情加载失败：{cached.error}（点击重试）
										</div>
									) : (
										<pre className="pa-pre w-full text-mut" onClick={(e) => e.stopPropagation()} data-testid="step-detail-loading">
											正在加载步骤详情…
										</pre>
									)
								) : detailMeta ? (
									<ToolStepDetail toolName={String(m.meta.toolName ?? "")} meta={detailMeta} />
								) : null
							)}
						</li>
					);
				})}
				</ol>
			</div>
		</div>
	);
}

export function Activity({ tool }: { tool?: Message }) {
	const a = tool?.meta.executionSource === "native-acp" ? { text: stepTitle(tool), icon: <Terminal className="pa-ic" />, detail: "工具自带操作" } : activityOf(tool?.meta.toolName, tool?.meta.args);
	const [now, setNow] = useState(() => Date.now());
	const startedAt = tool?.status === "running" ? tool.created_at : undefined;
	useEffect(() => {
		if (!startedAt) return;
		const id = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(id);
	}, [startedAt]);
	const slow = slowStepHint(startedAt, now);
	return (
		<>
			<div className="pa-activity" data-testid="activity">
				<span className="pa-spinner" />
				{a.icon}
				<span className="pa-act-txt">
					<span className="pa-shimmer">{a.text}</span>
				</span>
				{a.detail && <span className="pa-act-url truncate">{a.detail}</span>}
			</div>
			{slow && <p className="mt-1 text-xs text-mut" data-testid="activity-slow">{slow}</p>}
		</>
	);
}

/** 可折叠的「思考」：默认收起；思考中显示动态提示 */
export function Thinking({ text, live }: { text: string; live: boolean }) {
	return (
		<details className="pa-thinking" data-testid="thinking">
			<summary>
				<Brain className="pa-ic" />
				<span className={live ? "pa-shimmer" : undefined}>{live ? "思考中…" : "思考"}</span>
			</summary>
			<div className="pa-thinking-body">{text}</div>
		</details>
	);
}

const EMPTY_SPLIT = { text: "", thinking: "" };

/** 比较两组 Part 内真实引用是否完全一致，供 BotTurn / RoomBotTurn 的 memo 跳过历史轮次重渲染。 */
export function sameParts(a?: readonly Part[], b?: readonly Part[]): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i], y = b[i];
		if (x.kind !== y.kind) return false;
		if (x.kind === "msg") {
			const ym = y as typeof x;
			if (x.m !== ym.m || !!x.supersededCompaction !== !!ym.supersededCompaction) return false;
		}
		else {
			const yi = (y as typeof x).items;
			if (x.items !== yi && (x.items.length !== yi.length || x.items.some((m, j) => m !== yi[j]))) return false;
		}
	}
	return true;
}

/** 单遍 O(N) 计算单聊用户消息反应（👀 / ✓），语义与历史逐行查找等价。 */
export function computeReactions(rows: readonly Row[], isLiveTail: boolean): Map<string, "eyes" | "done"> {
	const reactions = new Map<string, "eyes" | "done">();
	let pendingUserId: string | null = null;
	let firstBot: Extract<Row, { kind: "bot" }> | null = null;
	const settleDone = (userId: string, bot: Extract<Row, { kind: "bot" }> | null) => {
		if (!bot) return;
		let stepsCount = 0;
		let failed = false;
		for (const p of bot.parts) {
			if (p.kind === "steps") {
				stepsCount += p.items.length;
				if (!failed && p.items.some((s) => s.status === "error")) failed = true;
			} else if (p.m.status === "error") {
				failed = true;
			}
		}
		if (!failed && stepsCount > 0 && stepsCount <= 3) reactions.set(userId, "done");
	};
	for (const r of rows) {
		if (r.kind === "user") {
			if (pendingUserId !== null) settleDone(pendingUserId, firstBot);
			pendingUserId = r.m.id;
			firstBot = null;
		} else if (r.kind === "bot" && pendingUserId !== null && firstBot === null) {
			firstBot = r;
		}
	}
	if (pendingUserId !== null) {
		if (isLiveTail) reactions.set(pendingUserId, "eyes");
		else settleDone(pendingUserId, firstBot);
	}
	return reactions;
}

export const BotPart = memo(function BotPart({ p, live, busy, toolOnly, next, renderSubagent, onQuote, onJump, interaction }: { p: Part; live: boolean; busy?: boolean; toolOnly?: boolean; next?: Message; renderSubagent?: (m: Message) => ReactNode; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => MessageInteraction }) {
	const rawContent = p.kind === "msg" && p.m.role !== "card" ? p.m.content : "";
	const split = useMemo(() => (rawContent ? splitThinking(rawContent) : EMPTY_SPLIT), [rawContent]);
	if (p.kind === "steps") return <Steps items={p.items} live={live} busy={busy} />;
	const m = p.m;
	if (m.role === "card" && m.meta.kind === "compaction-progress") return <CompactionProgress m={m} superseded={p.supersededCompaction} />;
	if (m.role === "card")
		return m.meta.kind === "subagent" ? renderSubagent?.(m) ?? null : m.meta.kind === "approval" || m.meta.kind === "question" ? <div data-mid={m.id} className="pa-card-anchor">{m.meta.kind === "approval" ? <ApprovalCard m={m} /> : <QuestionCard m={m} />}</div> : m.meta.kind === "work-result" ? <WorkResultCard meta={{ ...m.meta, roomId: (m.meta.roomId as string) ?? undefined }} /> : m.meta.kind === "room-plan" ? <RoomPlanCard m={m} /> : m.meta.kind === "project-delivery" ? <ProjectDeliveryCard m={m} /> : m.meta.kind === "room-goal" ? <RoomGoalCard m={m} /> : m.meta.kind === "room-proposal" || m.meta.kind === "member-proposal" ? <ProposalCard m={m} /> : <TaskCard m={m} />;
	// 思考：原生 reasoning（meta.thinking）+ 正文里的 <think>…</think>（旧消息 / 流式中），折叠显示，不当正文
	const thinking = [String(m.meta.thinking ?? "").trim(), split.thinking].filter(Boolean).join("\n\n");
	const body = split.text;
	// 失败 / 中断即使没有正文也要有气泡把原因显示出来（否则界面上只剩「引用」，看起来像正文空白）
	// 工具步骤占位（同一轮只有步骤 / toolCall 占位）不算「空回复」，不插兜底文案
	const toolPlaceholder = !!(m.meta.toolCallId ?? m.meta.toolName) || (Array.isArray(m.meta.toolCalls) && m.meta.toolCalls.length > 0);
	const metaOutcome: CompactionOutcome | null =
		m.meta.compactionOutcome === "recovered" || m.meta.compactionOutcome === "handed_off"
			? m.meta.compactionOutcome
			: null;
	const legacy = m.meta.supersededByCompaction ? null : legacyCompactionFallback(m, next ?? p.next);
	const view = botBodyView({
		body,
		thinking: !!thinking,
		status: m.status,
		error: m.meta.error,
		hasAttachments: !!m.meta.attachments?.length,
		toolOnly: !!toolOnly || m.role === "tool" || toolPlaceholder,
		retry: m.meta.retry as { attempt?: number; max?: number } | null,
		retried: !!m.meta.retried,
		retryFailed: Number(m.meta.retryFailed) || undefined,
		supersededByCompaction: !!m.meta.supersededByCompaction || !!legacy?.supersededByCompaction,
		compactionRecovering: m.meta.supersededByCompaction ? !!m.meta.compactionRecovering : !!legacy?.compactionRecovering,
		compactionOutcome: metaOutcome ?? legacy?.compactionOutcome ?? null,
	});
	const softRetry = view.retryState === "retried" || view.retryState === "retrying";
	const softNotice = softRetry || view.compactionState !== null;
	const quoted = onJump ? quotedBlock(m) : null;
	if (toolOnly && !view.showBubble && !thinking && !m.meta.attachments?.length) return null;
	return (
		<>
			{thinking && <Thinking text={thinking} live={m.status === "streaming" && !body} />}
			<div className="pa-bot-msg" data-mid={m.id} {...(interaction ? interaction(m) : undefined)}>
				{quoted && <QuotedMessage block={quoted} onJump={onJump!} />}
				{view.showBubble && (
					<div className={cx("pa-bubble prose-wrap", (m.status === "error" || view.showError) && !softNotice && "error")}>
						{body ? <Markdown text={body} streaming={m.status === "streaming"} /> : null}
						{m.status === "streaming" && <span className="caret text-sm" />}
						{view.showError && (
							<div
								className={cx("text-xs", softNotice ? "text-mut2" : "text-red-500", body && "mt-1")}
								data-testid="msg-error"
								data-kind={view.errorKind}
								data-retry={view.retryState ?? undefined}
								data-compaction={view.compactionState ?? undefined}
							>
								<div>{softNotice ? (view.compactionState ? view.compactionNote : view.retryNote) : view.errorText}</div>
								{view.retryState === "failed" && !view.compactionState && <div className="opacity-80" data-testid="msg-retry-note">{view.retryNote}</div>}
								{/* 服务返回的原始信息放可展开详情：title 在手机上看不到，额度 / 限流的原因要能点开 */}
								{view.errorDetail && (
									<details className="mt-1" data-testid="msg-error-detail">
										<summary className="cursor-pointer opacity-80">查看服务返回的信息</summary>
										<pre className="pa-pre whitespace-pre-wrap text-[11px] leading-relaxed">{view.errorDetail}</pre>
									</details>
								)}
							</div>
						)}
						{view.showEmpty && <div className={cx("text-xs text-mut2", body && "mt-1")} data-testid="msg-empty">{view.emptyText}</div>}
						{view.showInterrupted && <div className={cx("text-xs text-mut2", body && "mt-1")} data-testid="msg-interrupted">{view.interruptedText}</div>}
					</div>
				)}
				<MessageActions m={m} copyText={body.trim()} onQuote={onQuote} side="left" />
			</div>
			{m.meta.attachments?.length ? <Attachments items={m.meta.attachments} /> : null}
			{m.meta.usage && m.status === "done" ? <UsageLine u={m.meta.usage as MsgUsage} model={String(m.meta.model ?? "")} /> : null}
			{m.meta.fast && (m.status === "done" || m.status === "error") ? <FastLine meta={m.meta.fast as MessageFastMeta} /> : null}
		</>
	);
});

/** 只显示本次确实尝试 Fast 或服务明确回显快档的情况；未开启的普通 default 回显不占位。 */
function FastLine({ meta }: { meta: MessageFastMeta }) {
	const text = fastStatusText(meta);
	if (!text) return null;
	const warn = meta.observedKind === "standard" || meta.status === "conflict";
	return (
		<div className={cx("pa-usage pa-fast-line", warn && "warn")} title={fastStatusDetail(meta)} data-testid="msg-fast">
			{text}
		</div>
	);
}

/** 每条回复的用量：桌面上悬停显示，手机上常驻（很淡） */
function UsageLine({ u, model }: { u: MsgUsage; model: string }) {
	const fx = useFx();
	const inTok = u.input + u.cacheRead + u.cacheWrite;
	if (!inTok && !u.output) return null; // 没有用量（如 OpenCode 被工具打断的中间段、停止的回合）不显示「0 → 0」
	const detail = `${model}\n输入 ${fmtTok(u.input)} · 读缓存 ${fmtTok(u.cacheRead)} · 写缓存 ${fmtTok(u.cacheWrite)}\n输出 ${fmtTok(u.output)}${u.reasoning ? `（推理 ${fmtTok(u.reasoning)}）` : ""}${(u.cost ?? 0) > 0 ? `\n费用 ${fmtMoney(u.cost, fx)}${u.saved ? ` · 缓存省下 ${fmtMoney(u.saved, fx)}` : ""}` : ""}`;
	return (
		<div className="pa-usage" title={detail} data-testid="msg-usage">
			{fmtTok(inTok)} → {fmtTok(u.output)} token{inTok ? ` · 命中 ${Math.round((u.cacheRead / inTok) * 100)}%` : ""}{(u.cost ?? 0) > 0 ? ` · ${fmtMoney(u.cost, fx)}` : ""}
		</div>
	);
}

export const BotTurn = memo(function BotTurn({ row, agent, live, offscreen, renderSubagent, onQuote, onJump, interaction }: { row: Extract<Row, { kind: "bot" }> | null; agent: Pick<Agent, "id" | "avatar" | "color">; live: boolean; offscreen?: boolean; renderSubagent?: (m: Message) => ReactNode; onQuote?: (m: Message) => void; onJump?: (id: string) => void; interaction?: (m: Message) => MessageInteraction }) {
	const all = row?.parts ?? [];
	// 子代理指令卡不再显示（任务走 header 的「子代理」入口）；整轮只有它时这一轮也不占位
	const parts = renderSubagent ? all : all.filter((p) => !(p.kind === "msg" && p.m.role === "card" && p.m.meta.kind === "subagent"));
	const last = parts[parts.length - 1];
	const runningTool = parts.flatMap((p) => (p.kind === "steps" ? p.items : [])).find((m) => m.status === "running");
	const streaming = last?.kind === "msg" && last.m.status === "streaming";
	const waitingCard = last?.kind === "msg" && last.m.role === "card" && last.m.meta.status === "pending";
	if (!parts.length && !live) return null;
	return (
		<div className={cx("pa-msg bot", offscreen && !live && !streaming && "pa-msg-offscreen")}>
			<div className="pa-av-col">
				<Avatar agentId={agent.id} text={agent.avatar} color={agent.color} size={26} />
			</div>
			<div className="pa-bot-body">
				{parts.map((p, i) => (
					<BotPart renderSubagent={renderSubagent} onQuote={onQuote} onJump={onJump} interaction={interaction} busy={live} toolOnly={parts[i + 1]?.kind === "steps"} key={p.kind === "msg" ? p.m.id : p.items[0].id} p={p} live={live && i === parts.length - 1 && p.kind === "steps"} />
				))}
				{live && !streaming && !waitingCard && <Activity tool={runningTool} />}
			</div>
		</div>
	);
}, (prev, next) =>
	prev.row?.id === next.row?.id &&
	sameParts(prev.row?.parts, next.row?.parts) &&
	prev.agent.id === next.agent.id &&
	prev.agent.avatar === next.agent.avatar &&
	prev.agent.color === next.agent.color &&
	prev.live === next.live &&
	!!prev.offscreen === !!next.offscreen &&
	prev.renderSubagent === next.renderSubagent &&
	prev.onQuote === next.onQuote &&
	prev.onJump === next.onJump &&
	prev.interaction === next.interaction);

export const UserMsg = memo(function UserMsg({ m, reaction, offscreen, onQuote, onFork, onJump, onRecall, interaction }: { m: Message; reaction?: "eyes" | "done"; offscreen?: boolean; onQuote?: (m: Message) => void; onFork?: (m: Message) => void; onJump?: (id: string) => void; onRecall?: (m: Message) => void; interaction?: MessageInteraction }) {
	const quoted = onJump ? quotedBlock(m) : null;
	return (
		<div className={cx("pa-msg user", m.meta?.optimistic && "opacity-70", offscreen && m.status !== "streaming" && "pa-msg-offscreen")} data-mid={m.id} {...interaction}>
			{quoted && <QuotedMessage block={quoted} onJump={onJump!} mine />}
			{m.content && (
				<div className="pa-bubble relative">
					{m.content}
					{reaction && <span className={cx("pa-reaction", reaction === "done" && "done")} title={reaction === "done" ? "已完成" : "收到，正在处理"}>{reaction === "done" ? "✓" : "👀"}</span>}
				</div>
			)}
			{m.meta?.attachments?.length ? <Attachments items={m.meta.attachments} mine /> : null}
			<Delivery state={m.meta?.delivery} />
			{/* 还没送达（助理 / 群成员还没读到）才有撤回；撤回后这条变成灰字提示 */}
			{onRecall && canRecall(m) && (
				<button type="button" className="pa-delivery pa-recall-btn" onClick={() => onRecall(m)} title={t("助理还没读到这条，撤回后它永远看不到")} data-testid="recall-btn">
					{t("撤回")}
				</button>
			)}
			<MessageActions m={m} onQuote={onQuote} onFork={onFork} side="right" />
		</div>
	);
});

/** 工作途中发的消息：显示它有没有送进正在进行的任务 */
const DELIVERY: Record<string, [string, string]> = {
	queued: ["等当前这一步做完送达…", "助理正在工作，这条会在它当前这一步做完后立刻送到，不用等整个任务结束"],
	delivered: ["已送达正在进行的任务", "助理已经读到这条，会决定是补充进去、换方向还是停下"],
	stop: ["已停止", "这条是停止指令：正在进行的任务、命令和电脑操作都已停下"],
	stopped: ["任务已停止，未送达", "送达前任务就停了，助理没看到这条；需要的话再发一次"],
};
function Delivery({ state }: { state?: string }) {
	const d = state ? DELIVERY[state] : undefined;
	if (!d) return null;
	return (
		<div className="pa-delivery" title={t(d[1])} data-testid="delivery" data-state={state}>
			{state === "queued" ? <Loader2 className="pa-ic animate-spin" /> : <Check className="pa-ic" />}
			{t(d[0])}
		</div>
	);
}

export const SystemMsg = memo(function SystemMsg({ m, canContinue = true, offscreen, onReedit }: { m: Message; canContinue?: boolean; offscreen?: boolean; onReedit?: (text: string) => void }) {
	const offCls = offscreen && m.status !== "streaming" && "pa-msg-offscreen";
	if (m.meta.recalled)
		return (
			<div className={cx("flex min-w-0 justify-center py-1", offCls)} data-mid={m.id} data-testid="recalled">
				<div className="max-w-md min-w-0 break-words rounded-full px-3 py-1 text-center text-xs text-mut2">
					{t("你撤回了一条消息")}
					{onReedit && (
						<button type="button" className="ml-2 font-medium text-accent" data-testid="recall-reedit" onClick={() => onReedit(String(m.meta.recalledText ?? ""))}>
							{t("重新编辑")}
						</button>
					)}
				</div>
			</div>
		);
	const modelFailure = m.status === "error" && (m.meta.kind === "task-error" || m.meta.kind === "model-error");
	const detail = modelFailure ? assistantErrorDetail(m.meta.error) : "";
	return (
		<div className={cx("flex min-w-0 justify-center py-1", offCls)} data-mid={m.id}>
			<div className={cx("max-w-md min-w-0 break-words px-3 py-1 text-center text-xs", m.meta.kind === "compaction" || modelFailure ? "rounded-xl" : "rounded-full", m.status === "error" ? "bg-red-500/10 text-red-600" : "bg-hover text-mut")}>
				{modelFailure ? (
					<div className="text-left" data-testid="system-model-error" data-kind={assistantErrorKind(m.meta.error)}>
						{m.meta.kind === "task-error" && <div className="font-medium">后台任务「{String(m.meta.taskTitle ?? "")}」失败</div>}
						<div>{assistantErrorText(m.meta.error)}</div>
						{detail && <details className="mt-1"><summary className="cursor-pointer">查看服务返回的信息</summary><pre className="pa-pre whitespace-pre-wrap text-[11px] leading-relaxed">{detail}</pre></details>}
					</div>
				) : m.content}
				{m.meta.kind === "compaction" && m.meta.summary && (
					<details className="mt-1 text-left">
						<summary className="cursor-pointer text-accent">查看摘要</summary>
						<div className="mt-1 whitespace-pre-wrap rounded-lg bg-card p-2 text-[11px] leading-relaxed">{m.meta.summary}</div>
					</details>
				)}
				{m.meta.action === "room-continue" && m.room_id && canContinue && (
					<button className="ml-2 font-medium text-accent" data-testid="room-continue" onClick={() => api(`/api/rooms/${m.room_id}/continue`, { method: "POST" })}>
						继续
					</button>
				)}
				{m.meta.action === "room-settings" && m.room_id && (
					<button className="ml-2 font-medium text-accent" onClick={() => window.dispatchEvent(new CustomEvent("pia:room-settings", { detail: m.room_id }))}>
						群设置
					</button>
				)}
				{m.meta.action === "open-models" && (
					<button className="ml-2 font-medium text-accent" onClick={() => useStore.getState().set({ settings: "models" })}>
						去配置
					</button>
				)}
			</div>
		</div>
	);
});

