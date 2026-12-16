import { isOneAgentHomeConversation } from "../one-agent/home.ts";
import { AgentModelSelection } from "./model-selection.ts";
import { TurnInputs } from "./turn-inputs.ts";
import { owner, setTurnSourceReader } from "./delegation-store.ts";
import { onReceiptTargetError, disposeAgentReceipts } from "../agent-receipts.ts";
/** 每个对话一个运行时（独立的 Pi 会话）：发消息 / 插话 / 停止 / 群聊回合 / 整理上下文 / 隐藏触发。 */
import { attachModelIntent, createAgentSession } from "./agent-session.ts";
import { listSubagents, stopAgentSubagents, stopConversationSubagents, isLiveSubagent, agentFast } from "../subagents.ts";
import { cancelWaitsForConversation } from "../task-waits.ts";
import { imageKey } from "../image-gen/index.ts";
import { tierOf, hostAllowedFor, hostNeedsApps, hostSettings } from "../host-control.ts";
import { wechatAllowed } from "../wechat.ts";
import { accountsFor } from "../email.ts";
import { cancelAdvances, drainAdvances, listAdvances } from "../proactive-advance.ts";
import { hiddenConversation } from "../proactive.ts";
import { NUDGE_TYPE } from "@pi-assistant/ext-skills";
import { conversationForkParent, currentConversation, getConversation, setConversationSession } from "../conversations.ts";
import { skillsVersion } from "../skills.ts";
import { assignmentsVersion } from "../skill-assignments.ts";
import { mcpVersion } from "../mcp.ts";
import { packagesVersion } from "../pi-packages.ts";
import { db } from "../db.ts";
import { type AttachmentInput, isImageAttachment, prepareAttachments } from "../attachments.ts";
import { sendIntentOf } from "../pi-adapter/send-intent.ts";
import { scopedProtocol } from "../pi-adapter/relay-capabilities.ts";
import { isStopCommand } from "../interject.ts";
import { forgetRoomConversation, insertMessage, updateMessage } from "../messages.ts";
import { cliServiceFor } from "../cli-services.ts";
import { defaultModelSetting, models } from "../models.ts";
import { composeQuotedInput } from "../replies.ts";
import { trimOversizedSessionFile, abortSession, clearQueued, type AgentSession, type SkillInvocationInput, compactSession, triggerHidden, whenSessionReady, checkUndelivered, stopPendingInputs, applyModelSettings, disposeSession, injectContext, isSessionBusy, lastAssistantText, modelErrorMessage, promptSession, skillCommand, sessionFileOf, sessionStats, subscribeSession } from "../pi-adapter/index.ts";
import { attachFastMode } from "../pi-adapter/fast-mode.ts";
import { requests } from "../requests.ts";
import { computerFor, desktopStatus } from "../desktop.ts";
import { type AgentRow, getAgent, setAgentStatus } from "./rows.ts";
import { roomHooks } from "./room-hooks.ts";
import { bindSession } from "./bind-session.ts";
import { CHAT_PLAN_RULE, isChatConversation } from "../chat-projects/rules.ts";
import { BG_NOTE_TYPE, killConversationJobs, takeInterruptedNote } from "./bg-wiring.ts";
import { clearCompactionSelection } from "./compaction-selection.ts";
import { pendingUpdates } from "./skill-suggest.ts";
import { sendBgResult } from "../pi-adapter/bg-shell.ts";

/** 仅配置变化重建会话；暂停和驱动状态由工具调用时重新检查。 */
const hostKey = (agentId: string) =>
	hostAllowedFor(agentId) ? `${hostSettings().approvedHash}:${tierOf(agentId)}` : hostNeedsApps(agentId) ? "needs-apps" : "off";

export class AgentRuntime extends AgentModelSelection {
	session: AgentSession | null = null;
	private modelKey = "";
	private unsub: (() => void) | null = null;
	private creating: Promise<AgentSession | null> | null = null;
	private ensuring = 0;
	private sessionRevision = 0;
	private preparing = 0;
	private delegated = false;
	lastActiveAt = Date.now();
	isDelegatedTurn() { return this.delegated; }
	private touch() { this.lastActiveAt = Date.now(); }
	/** 只有宿主发起的技能用途推断允许无输出结束，普通请求与真实错误照常可见。 */
	private allowEmptyNudge = false;
	constructor(
		id: string,
		readonly conversationId: string,
	) { super(id); this.inputs = new TurnInputs(conversationId,this.steering); }

	/** 原选失效时，只有普通文本可以使用原有的默认模型回落。 */
	private selectionGuard(files?: AttachmentInput[]) {
		const active = files?.some(isImageAttachment);
		const retained = () => !!(this.session && sendIntentOf(this.session)?.hasRetainedImages());
		const hadRetained = retained();
		return () => {
			const a = getAgent(this.id);
			if (!a || !(active || hadRetained || retained() || (a.thinking && a.thinking_explicit))) return;
			const pick = this.configuredModelFor(a) ?? defaultModelSetting();
			if (pick && !cliServiceFor(pick.provider) && !models.getModel(pick.provider, pick.id)) return "原选模型已停用或移除，请重新选择模型；本次未发送。";
		};
	}

	async ensure(): Promise<AgentSession | null> {
		if (isOneAgentHomeConversation(this.conversationId)) return null;
		this.touch();
		this.ensuring++;
		try {
			const s = await this.ensureSession();
			const note = s ? takeInterruptedNote(this.conversationId) : null;
			if (s && note) await injectContext(s, BG_NOTE_TYPE, note).catch(() => {});
			return s;
		} finally {
			this.ensuring--;
			this.touch();
		}
	}

	/** 等前一轮的准入/结算结束后才登记回执，避免旧轮清理新回执。只有 custom_start 算送达。 */
	private sendHidden(s: AgentSession, text: string, source: string | undefined, send: () => Promise<void>, earlyAck: boolean) {
		return whenSessionReady(s, async () => {
			const ack = this.inputs.expect(text, source);
			if (!ack) return false;
			setAgentStatus(this.id, "running");
			const missed = () => this.inputs.ack(text, false, ack);
			const submission = send().then(() => checkUndelivered(s, missed), error => {
				missed();
				throw error;
			});
			// 回执唤醒只等真正进入上下文，不等待后续可能很长的模型执行。
			if (earlyAck) void submission.catch(() => settleAgent(this.id));
			else await submission;
			return ack;
		});
	}

	/** 后台命令结束了：这一轮还在跑 → 插话（steer）；已空闲 → 开新一轮接着处理（Pi sendCustomMessage 公开接口） */
	async deliverBgResult(text: string, source?:string) {
		const s = await this.ensure();
		if (!s) {
			if (source) onReceiptTargetError(this.id,this.conversationId,this.unavailableModel(),source);
			return;
		}
		try {
			if (!await this.sendHidden(s, text, source, () => sendBgResult(s, text), false))
				throw new Error("后台任务结果没有进入会话");
		} catch (e) {
			const error = modelErrorMessage(e);
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: `出错了：${error}`, status: "error", meta: { kind: "model-error", error,turnSource:source } });
			onReceiptTargetError(this.id,this.conversationId,error,source ?? null);
			if (!isSessionBusy(s)) { this.touch(); settleAgent(this.id); }
		}
	}

	private ensureSession(): Promise<AgentSession | null> {
		if (this.creating) return this.creating;
		const revision = this.sessionRevision;
		const pending = Promise.resolve().then(() => this.loadSession(revision));
		this.creating = pending;
		void pending.finally(() => { if (this.creating === pending) this.creating = null; }).catch(() => {});
		return pending;
	}

	private async loadSession(revision: number): Promise<AgentSession | null> {
		const a = getAgent(this.id);
		if (!a) return null;
		const model = await this.resolveModel(a).catch(e => {
			if (cliServiceFor(a.model_provider)) return null;
			throw e;
		});
		if (!model || revision !== this.sessionRevision) return null;
		const ds = await desktopStatus(this.id).catch(() => null);
		if (revision !== this.sessionRevision) return null;
		const desk = ds?.state === "running" ? "on" : ds?.available ? "off" : "none";
		const thinking = this.thinkingFor(a);
		// 模型 / 思考强度不在 key 里：用 session.setModel / setThinkingLevel 原地切换，不重建会话
		const room = roomHooks?.info(this.id, this.conversationId) ?? null;
		const chatRules = !room && isChatConversation(this.conversationId) ? CHAT_PLAN_RULE : undefined;
		const key = `${a.name}|${a.persona}|room:${room?.key ?? "-"}|desk:${desk}|pc:${computerFor(this.id)}|skills:${skillsVersion()}|assign:${assignmentsVersion()}|mcp:${mcpVersion()}|pkg:${packagesVersion()}|host:${hostKey(this.id)}|mail:${accountsFor(this.id).map((a) => a.id).join(",")}|wx:${wechatAllowed(this.id)}|img:${imageKey(this.id)}`;
		if (this.session && this.modelKey === key) {
			if (!isSessionBusy(this.session)) {
				const s = this.session;
				await applyModelSettings(s, models, model, thinking).catch((e) => console.warn(`[model] ${e instanceof Error ? e.message : e}`));
				if (!isSessionBusy(s)) this.setSendThinking(s, a);
			}
			return revision === this.sessionRevision ? this.session : null;
		}
		if (this.session && isSessionBusy(this.session)) return this.session; // 运行中先不切换
		await this.clearSession();
		if (revision !== this.sessionRevision) return null;
		this.inputs.entries.length = 0;
		const sessionFile = getConversation(this.conversationId)?.session_file;
		const effectiveFile = sessionFile ? await trimOversizedSessionFile(sessionFile).catch(() => sessionFile) : sessionFile;
		if (revision !== this.sessionRevision) return null;
		const session = await createAgentSession(a, {
			sessionDir: "sessions",
			sessionFile: effectiveFile,
			// 从消息另开、且分支点在首条消息之前：新会话只记父关系，等首条消息落盘（官方 newSession({ parentSession }) 语义）
			parentSession: conversationForkParent(this.conversationId),
			model,
			thinking,
			rules: room?.rules ?? chatRules,
			conversationId: this.conversationId,
			taskId: null,
			ext: { allowSpawn: true, actor: room ? "group" : this.conversationId === hiddenConversation(this.id) ? "background" : "main" },
		});
		if (revision !== this.sessionRevision) { await disposeSession(session); return null; }
		// 请求级 Fast：每次请求重新读这个助理的开关（公开 hook，不重建会话；与 thinking / 模型无关）
		const fast = attachFastMode(session, () => agentFast(this.id));
		const intent = attachModelIntent(session);
		this.setSendThinking(session, a);
		const file = sessionFileOf(session);
		if (file && file !== getConversation(this.conversationId)?.session_file) setConversationSession(this.conversationId, file);
		const unUser = subscribeSession(session, (e) => {
			if (this.session !== session) return;
			if (e.type === "assistant_start" || e.type === "compaction_start") setAgentStatus(this.id, "running");
			if (e.type === "custom_start") this.inputs.ack(e.text,true);
			if (e.type === "user_start") { this.allowEmptyNudge = false; this.inputs.start(e.text); }
		});
		const unBind = bindSession(session, this.id, this.conversationId, null, (aborted, error) => {
			if (this.session !== session || isSessionBusy(session)) return;
			this.inputs.settle(this.id, aborted, false, error);
			this.touch();
			this.delegated = false;
			intent.settled();
			settleAgent(this.id);
			if (aborted) cancelAdvances(this.id, this.conversationId);
			else drainAdvances(this.id, this.conversationId);
			for (const w of [...this.waiters]) w(aborted);
		}, undefined, this.inputs.entries, fast, () => this.allowEmptyNudge, () => this.inputs.source);
		this.unsub = () => (unUser(), unBind());
		this.session = session;
		this.modelKey = key;
		return session;
	}

	/** 把附件整理成模型输入（看图模型收到图片本身；文档附上文字摘录） */
	private async withAttachments(s: AgentSession, text: string, files?: AttachmentInput[], onUnsent?: () => void) {
		this.preparing++;
		const revision = this.sessionRevision;
		try {
			const input = await this.prepareInput(s, text, files, onUnsent);
			if (revision !== this.sessionRevision || s !== this.session) { input.cancel?.(); throw new Error("会话已停止或替换，本次未发送。"); }
			return input;
		}
		finally { this.preparing--; this.touch(); }
	}

	private async prepareInput(s: AgentSession, text: string, files?: AttachmentInput[], onUnsent?: () => void) {
		const model = s.model;
		const intent = sendIntentOf(s);
		intent?.validate(model);
		const once = intent?.strict(model) ?? false;
		if (!files?.length) return { text, images: undefined, once };
		const active = files.some(isImageAttachment);
		const capability = model && intent?.capability(model);
		const unknown = !!model && scopedProtocol(model.api) && !!capability && capability.vision === undefined;
		const vision = !!model && (intent?.knownVision(model) || unknown);
		if (active && !vision) throw new Error(capability?.vision === false ? "当前会话模型不支持图片输入；本次未送达。" : "当前会话模型未声明可用的图片输入；本次未送达。");
		const p = await prepareAttachments(files, { vision, requireImages: active });
		if (active && (s !== this.session || model !== s.model)) throw new Error("会话模型已变化；本次图片未送达，请重新发送。");
		const body = [text, p.text].filter((x) => x.trim()).join("\n\n");
		const staged = active && model ? intent?.stage(body, { images: p.images, model, unknown, onUnsent }) : undefined;
		return { text: staged?.text ?? body, images: unknown ? undefined : p.images, once: once || (active && unknown), cancel: staged?.cancel };
	}

	/** 已经发出、还没送进模型上下文的插话（用户消息 id，按顺序） */
	private steering: string[] = [];
	private readonly inputs: TurnInputs;
	get inputSource() { return this.inputs.source; }
	continueSource(source:string) { this.inputs.continueSource(source); }
	exclusiveInput(mid: string) { return this.inputs.exclusive(mid) && !this.preparing && !this.ensuring; }
	ownsInput(mid: string) { return this.inputs.owns(mid); }
	queuedInput(mid: string) { return this.inputs.isQueued(mid); }

	/** 空闲开始新轮；忙时停止词中止，其余消息走 steer 并映射送达状态。 */
	async send(text: string, files?: AttachmentInput[], opts: { messageId?: string; quote?: string; skills?: SkillInvocationInput[]; delegated?: boolean; receiptSource?: string } = {}): Promise<"started" | "steered" | "stopped" | "none"> {
		if (isOneAgentHomeConversation(this.conversationId)) return "none";
		this.touch();
		if ((this.busy || listSubagents(this.id).some((r) => isLiveSubagent(r.status))) && !files?.length && isStopCommand(text)) {
			if (opts.messageId) updateMessage(opts.messageId, { meta: { delivery: "stop" } });
			await this.abort();
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "assistant", content: "好的，已经停下了。", status: "done", meta: { system: "stopped" } });
			return "stopped";
		}
		if (!this.busy && isStopCommand(text) && !files?.length && (this.hasPendingCards() || listAdvances({ agentId: this.id, conversationId: this.conversationId, status: "queued" }).length > 0)) {
			// 等待卡片或推进队列时说停也要真正取消，不依赖下一次settle。
			await this.abort();
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "assistant", content: "好的，已经停下了。", status: "done", meta: { system: "stopped" } });
			return "stopped";
		}
		const selectionError = this.selectionGuard(files);
		const blocked = this.exactAgyError() ?? selectionError() ?? (this.busy ? undefined : this.outdatedThinkingError());
		const s = blocked ? null : await this.ensure();
		const error = blocked ?? this.exactAgyError() ?? selectionError();
		if (opts.receiptSource && !owner(this.conversationId,opts.receiptSource)) return "none";
		if (!s || error) {
			if (error && opts.messageId) updateMessage(opts.messageId, { meta: { delivery: "failed" } });
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: error ?? this.unavailableModel(), status: "error", meta: { action: "open-models", turnSource: opts.receiptSource ?? opts.messageId } });
			return "none";
		}
		const steer = isSessionBusy(s);
		const question = steer && !opts.delegated && !files?.length ? this.pendingFreeTextQuestion() : undefined;
		if (question) {
			requests.resolve(question.id, { answer: text }, "user");
			if (opts.messageId) updateMessage(opts.messageId, { meta: { delivery: "delivered", deliveredAt: Date.now() } });
			return "steered";
		}
		// 引用作为带 role wrapper 的上下文拼在用户新消息之前（不改 Pi 消息格式）
		const fullText = composeQuotedInput(text, opts.quote);
		// 本次点选的技能 → Pi 原生 `/skill:name`（Pi 自己读全文并拼进本轮输入）；只接受会话已加载的技能，失败不发送
		let skillCmd: string | undefined;
		if (opts.skills?.length) {
			try {
				skillCmd = skillCommand(s, opts.skills);
			} catch (e) {
				insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: `本次选用的技能不可用：${e instanceof Error ? e.message : String(e)}`, status: "error", meta: {turnSource:opts.receiptSource ?? opts.messageId} });
				return "none";
			}
		}
		const unsent = (reason: string) => {
			if (opts.messageId) {
				this.inputs.forget(opts.messageId);
				updateMessage(opts.messageId, { meta: { delivery: "failed" } });
			}
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: `本次未送达：${reason}`, status: "error", meta: {turnSource:opts.receiptSource ?? opts.messageId} });
		};
		const input = await this.withAttachments(s, fullText, files, () => unsent("会话结束前未能送出图片。请重新发送。")).catch((e: unknown) => { unsent(modelErrorMessage(e)); });
		if (!input) return "none";
		if (opts.receiptSource && !owner(this.conversationId,opts.receiptSource)) {
			if ("cancel" in input) input.cancel?.();
			return "none";
		}
		const changed = selectionError();
		if (changed) {
			if ("cancel" in input) input.cancel?.();
			unsent(changed);
			return "none";
		}
		setAgentStatus(this.id, "running");
		const revision = this.sessionRevision;
		const queued = isSessionBusy(s);
		if (opts.messageId) this.inputs.stage(opts.messageId,input.text,queued,opts.receiptSource);
		else if (opts.receiptSource) this.inputs.continueSource(opts.receiptSource);
		// A delegated steer also locks the enclosing turn. A normal steer cannot unlock it.
		if (!queued) this.delegated = !!opts.delegated;
		else if (opts.delegated) this.delegated = true;
		promptSession(s, input.text, input.images, skillCmd, input.once).catch((e: unknown) => {
			if ("cancel" in input) input.cancel?.();
			if (this.session !== s) { onReceiptTargetError(this.id,this.conversationId,e,opts.receiptSource ?? opts.messageId ?? null); return; }
			if (queued && revision !== this.sessionRevision) return; // 只有主动停止才统一清队；渠道也可能抛 AbortError
			if (opts.messageId) updateMessage(opts.messageId, { meta: { delivery: "failed" } });
			if (opts.messageId) {
				this.inputs.forget(opts.messageId);
			}
			const error = modelErrorMessage(e);
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: `出错了：${error}`, status: "error", meta: { kind: "model-error", error, turnSource:opts.receiptSource ?? opts.messageId } });
			onReceiptTargetError(this.id,this.conversationId,error,opts.receiptSource ?? opts.messageId ?? null);
			// 预检同时拒绝首条和排队项时，后者的 catch 可能更早执行。只有首条能收尾整轮。
			if (!queued && !isSessionBusy(s)) {
				clearQueued(s);
				this.inputs.settle(this.id,false,true);
				this.delegated = false; this.touch(); settleAgent(this.id);
			}
		});
		return queued ? "steered" : "started";
	}

	/**
	 * 撤回一条还没送达的插话（单聊 / 群里成员的对话共用）：还在 Pi 的排队里就拿掉（其余的原样排回），
	 * 助理永远看不到它；已经读到了（或这一轮已结束）返回 false。
	 */
	recallSteering(mid: string): boolean { return this.inputs.recall(this.session,mid); }

	private pendingFreeTextQuestion() {
		return db.prepare(`SELECT id FROM requests
			WHERE conversation_id = ? AND kind = 'question' AND status = 'pending'
			AND task_id IS NULL AND json_extract(payload, '$.allowFreeText') = 1
			ORDER BY rowid DESC LIMIT 1`).get(this.conversationId) as { id: string } | undefined;
	}

	private hasPendingCards() {
		return !!db.prepare("SELECT 1 FROM requests WHERE status = 'pending' AND conversation_id = ? LIMIT 1").get(this.conversationId);
	}
	/** 停止时：这个对话里还在等用户处理的审批 / 提问按拒绝处理，让卡住的工具调用立刻返回 */
	private cancelPending(note: string) {
		const rows = db.prepare("SELECT id FROM requests WHERE status = 'pending' AND conversation_id = ?").all(this.conversationId) as { id: string }[];
		for (const r of rows) requests.resolve(r.id, { approved: false, answer: "（用户已停止）", note }, "system");
	}

	private waiters = new Set<(aborted: boolean) => void>();
	/** 群聊发送并等待结算，返回中止、错误、回复与本轮用量。 */
	async turn(text: string, files?: AttachmentInput[], opts: { onToolStep?: (done: number) => void } = {}): Promise<{ ok: boolean; aborted: boolean; error?: string; text: string; tokens: number }> {
		this.touch();
		const selectionError = this.selectionGuard(files);
		const blocked = this.exactAgyError() ?? selectionError() ?? this.outdatedThinkingError();
		const s = blocked ? null : await this.ensure();
		const errorBeforeSend = blocked ?? this.exactAgyError() ?? selectionError();
		if (!s || errorBeforeSend) {
			const error = errorBeforeSend ?? this.unavailableModel();
			insertMessage({ agentId: this.id, conversationId: this.conversationId, role: "system", content: error, status: "error", meta: { action: "open-models" } });
			return { ok: false, aborted: false, error, text: "", tokens: 0 };
		}
		let unsent = false;
		const input = await this.withAttachments(s, text, files, () => { unsent = true; }).catch((e: unknown) => modelErrorMessage(e));
		if (typeof input === "string") return { ok: false, aborted: false, error: `本次未送达：${input}`, text: "", tokens: 0 };
		const changed = selectionError();
		if (changed) {
			if ("cancel" in input) input.cancel?.();
			return { ok: false, aborted: false, error: changed, text: "", tokens: 0 };
		}
		const before = sessionStats(s).session?.tokens.total ?? 0;
		const startedAt = Date.now();
		setAgentStatus(this.id, "running");
		// 进度回调：每完成一个工具步骤告诉调用方做完了几个（群调度据此让出发言位，决策 0026）；只用 Pi 公开事件
		let toolSteps = 0;
		const unStep = opts.onToolStep ? subscribeSession(s, (e) => e.type === "tool_end" && opts.onToolStep!(++toolSteps)) : undefined;
		let abortedFlag = false;
		let resolveDone!: () => void;
		const done = new Promise<void>((resolve) => { resolveDone = resolve; });
		const w = (a: boolean) => { abortedFlag ||= a; resolveDone(); };
		this.waiters.add(w);
		let thrown: string | undefined;
		try {
			await promptSession(s, input.text, input.images, undefined, input.once).catch((e: unknown) => {
				if ("cancel" in input) input.cancel?.();
				thrown = e instanceof Error ? e.message : String(e);
			});
			// prompt 正常返回时这一轮已结束；仍在跑（排在后面）就等 settled
			if (isSessionBusy(s)) await done;
		} finally {
			unStep?.();
			this.waiters.delete(w);
		}
		const aborted = abortedFlag;
		if (!isSessionBusy(s)) settleAgent(this.id);
		const err = db.prepare("SELECT meta FROM messages WHERE conversation_id = ? AND role = 'assistant' AND status = 'error' AND created_at >= ? AND COALESCE(json_extract(meta, '$.supersededByCompaction'), 0) != 1 ORDER BY rowid DESC LIMIT 1").get(this.conversationId, startedAt) as { meta: string } | undefined;
		const error = thrown ?? (unsent ? "会话结束前未能送出图片；请重新发送。" : undefined) ?? (err ? String(JSON.parse(err.meta).error ?? "模型请求失败") : undefined);
		return { ok: !error && !aborted, aborted, error, text: lastAssistantText(s), tokens: Math.max(0, (sessionStats(s).session?.tokens.total ?? 0) - before) };
	}

	/** 停止：清掉没送达的插话，拒绝等待中的审批，中止模型请求和正在跑的工具（命令子进程、电脑操作随 abort 信号结束） */
	async abort(opts: { scope?: "agent" | "conversation" } = {}) {
		this.sessionRevision++;
		this.inputs.stop();
		if (this.session) stopPendingInputs(this.session); // 不等帮手退出才撤掉待唤醒消息
		// 先同步失效推进队列与在飞回调，不能等模型abort异步完成再取消。
		cancelAdvances(this.id, this.conversationId);
		// 用户说停：这个对话登记中的任务等待一并取消，避免停下后又被唤醒
		cancelWaitsForConversation(this.conversationId, "用户停止了任务");
		if (opts.scope === "conversation") await stopConversationSubagents(this.id, this.conversationId);
		else await stopAgentSubagents(this.id);
		this.cancelPending("用户停止了任务");
		killConversationJobs(this.conversationId); // 这个对话里转到后台的命令一起结束
		if (this.session) await abortSession(this.session);
		this.inputs.clear(true);
		this.delegated = false;
		this.touch();
		settleAgent(this.id);
	}

	get busy() {
		return !!this.creating || this.ensuring > 0 || this.preparing > 0 || (!!this.session && isSessionBusy(this.session));
	}

	detachSession(logTag?: string): Promise<void> {
		this.sessionRevision++;
		return this.clearSession(logTag);
	}
	private clearSession(logTag?: string): Promise<void> {
		const s = this.session;
		this.inputs.rejectHidden();
		this.unsub?.(); this.unsub = null; this.session = null; this.modelKey = "";
		return s ? disposeSession(s).catch((e) => { if (logTag) console.warn(logTag, e); }) : Promise.resolve();
	}
	/** Eviction is not a user stop: no queue, helper, job or disk state is changed. */
	releaseIfIdle(cutoff: number): boolean {
		if (this.lastActiveAt > cutoff || this.busy || this.creating || this.ensuring || this.preparing || this.session?.isCompacting || this.steering.length || this.waiters.size || this.hasPendingCards()) return false;
		void this.detachSession("[idle-session] dispose failed");
		return true;
	}

	/** 手动整理上下文（Pi compaction）。instructions 可选，只影响摘要请求（希望保留什么）；空 = 原行为，不改变主会话 / 安全策略。 */
	async compact(instructions?: string, operationId?: string) {
		const s = await this.ensure();
		if (!s) throw new Error("还没有可用的模型");
		if (isSessionBusy(s)) throw new Error("助理正在工作，等这一轮结束再整理");
		const focus = typeof instructions === "string" ? instructions.trim() : "";
		setAgentStatus(this.id, "running");
		try { return await compactSession(s, focus || undefined, operationId); }
		finally { this.touch(); settleAgent(this.id); }
	}

	/** 让助理在后台接着做一轮（指令对模型可见，聊天里不显示）。返回 false 表示这一轮没能触发（无会话/模型或 Pi 报错）——
	 *  调用方（如任务等待唤醒）据此重试，而不是把“静默失败”当成已唤醒。 */
	async nudge(text: string, opts: { onlyIdle?: boolean; allowEmpty?: boolean; confirmDelivery?: boolean; receiptSource?:string } = {}): Promise<boolean> {
		const s = await this.ensure();
		if (!s || (opts.onlyIdle && isSessionBusy(s))) return false;
		const allowEmpty = !!opts.allowEmpty && !!opts.onlyIdle;
		if (allowEmpty) this.allowEmptyNudge = true;
		let delivered = false;
		try {
			delivered = await this.sendHidden(s, text, opts.receiptSource, () => triggerHidden(s, NUDGE_TYPE, text), !!opts.confirmDelivery);
			return delivered;
		} catch {
			return false;
		} finally {
			if (allowEmpty) this.allowEmptyNudge = false;
			if (!delivered && !isSessionBusy(s)) { this.touch(); settleAgent(this.id); }
		}
	}

	async inject(text: string) {
		const s = await this.ensure();
		if (s) await injectContext(s, "pia_task_result", text).catch(() => {});
	}
}

/** 每个对话一个运行时（独立的 Pi 会话） */
export const runtimes = new Map<string, AgentRuntime>();
setTurnSourceReader(cid => runtimes.get(cid)?.inputSource);
/** 某个对话结束一轮后：助理所有对话都空闲了才标记为空闲 */
export function settleAgent(agentId: string) {
	const busy = [...runtimes.values()].some((r) => r.id === agentId && r.busy);
	if (!busy) setAgentStatus(agentId, "idle");
}
/** 删除助理时释放它所有对话的会话 */
export async function disposeRuntime(agentId: string) {
	disposeAgentReceipts(agentId); clearCompactionSelection(agentId);
	for (const cid of new Set(listAdvances({ agentId }).filter((r) => r.status === "queued" || r.status === "started").map((r) => r.conversation_id))) cancelAdvances(agentId, cid, "助理会话已释放，取消尚未完成的主动推进");
	await stopAgentSubagents(agentId);
	for (const [k, r] of [...runtimes]) {
		if (r.id !== agentId) continue;
		await r.abort().catch(() => {});
		await r.detachSession(); pendingUpdates.delete(k); forgetRoomConversation(k); runtimes.delete(k);
	}
}
export async function disposeConversationRuntime(conversationId: string) {
	disposeAgentReceipts(undefined, conversationId); pendingUpdates.delete(conversationId); forgetRoomConversation(conversationId);
	const r = runtimes.get(conversationId);
	if (!r) {
		const c = db.prepare("SELECT agent_id FROM conversations WHERE id = ?").get(conversationId) as { agent_id: string } | undefined;
		if (c) {
			cancelAdvances(c.agent_id, conversationId, "对话已释放，取消尚未执行的主动推进");
			cancelWaitsForConversation(conversationId, "对话已释放");
			await stopConversationSubagents(c.agent_id, conversationId);
		}
		return;
	}
	await r.abort({ scope: "conversation" }).catch(() => {});
	await r.detachSession(); runtimes.delete(conversationId);
}
/** 取某个对话的运行时；不传对话 = 助理的当前对话 */
export function runtime(agentId: string, conversationId?: string | null) {
	const conv = conversationId ?? currentConversation(agentId);
	let r = runtimes.get(conv);
	if (!r) runtimes.set(conv, (r = new AgentRuntime(agentId, conv)));
	return r;
}
