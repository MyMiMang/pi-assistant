/**
 * 反重力 ACP 的会话卫生层：聊天级世代、进程身份、恢复 / 正式跑两段式受理窗口。
 *
 * 三条硬规则（对应审查阻塞项）：
 * 1. 独立 MCP 桥的每次注册都绑定「不可变的进程身份」，判定只看那次注册，不看全局 current。
 * 2. 受理窗口分两段：`recovery`（握手 / `session/load` 期间）一律不受理 MCP 调用；只有
 *    `prompt`（真正发了 `session/prompt` 之后）才受理，且必须仍是同一个进程、同一个世代。
 * 3. 同聊一轮：同一会话同时只允许一个进程 / 一轮，账号切换推进世代并清空旧世代账本。
 */
import { ToolBridge, type BridgeCall, type BridgeRun, type BridgeRunOptions, type CallToolResult, cancelledResult } from "./tool-bridge.ts";

/** 官方 ACP 没有公布额度接口：显式不可用，绝不退回内部 HTTP。 */
export const AGY_ACP_QUOTA = { available: false as const, reason: "官方 agy ACP 未公布额度接口，反重力 ACP 渠道不提供额度查询" };

export interface AgyProcessToken {
	readonly conversationId: string;
	/** 不透明账号档案 ID */
	readonly profileId: string;
	/** 账号世代：切换账号时递增，旧世代一切事件作废 */
	readonly epoch: number;
	readonly processId: number;
}

export interface AgyTurnToken {
	readonly conversationId: string;
	readonly profileId: string;
	readonly epoch: number;
	readonly processId: number;
	readonly turnId: number;
}

/** 受理阶段：恢复（握手 / load）不受理独立 MCP 调用；prompt 才是正式跑 */
export type AgyPhase = "recovery" | "prompt";

export type AgyBlockReason = "no-process" | "stale-process" | "no-turn" | "recovery" | "idle" | "closed";

export type AgyCallVerdict = { ok: true } | { ok: false; reason: AgyBlockReason };

export class AgyBusyError extends Error {
	readonly code = "agy_acp_busy";
}

const ledgerKey = (conversationId: string, epoch: number) => `${conversationId}\u0000${epoch}`;
/** 账本上限：单个世代最多记这么多条，超了不再增长（防止长跑会话无界占内存） */
const LEDGER_MAX = 4000;

export class AgySessionRegistry {
	private readonly epochs = new Map<string, number>();
	private readonly processes = new Map<string, AgyProcessToken>();
	private readonly turns = new Map<string, AgyTurnToken>();
	private readonly phases = new Map<number, AgyPhase>();
	private readonly usedCalls = new Map<string, Set<string>>();
	private readonly usedUsage = new Set<number>();
	private seq = 0;
	private closed = false;

	epochOf(conversationId: string): number {
		return this.epochs.get(conversationId) ?? 0;
	}

	/** 起一个进程：同一会话同时只允许一个进程；上一次的进程必须先 endProcess。 */
	beginProcess(conversationId: string, profileId: string): AgyProcessToken {
		if (this.closed) throw new AgyBusyError("反重力 ACP 适配层已关闭");
		if (!conversationId) throw new AgyBusyError("缺少会话 ID");
		if (!profileId) throw new AgyBusyError("缺少账号档案 ID");
		if (this.turns.has(conversationId)) throw new AgyBusyError("这一轮还没结束（busy）");
		const live = this.processes.get(conversationId);
		if (live) {
			// 合法续用：同一会话、同一账号档案、同一世代里进程还在 → 沿用这个进程开下一轮（不重启）
			if (live.profileId === profileId && live.epoch === this.epochOf(conversationId)) return live;
			throw new AgyBusyError(`上一个 agy 进程还在（${live.processId}），请先停止再启动`);
		}
		const token: AgyProcessToken = Object.freeze({
			conversationId,
			profileId,
			epoch: this.epochOf(conversationId),
			processId: (this.seq += 1),
		});
		this.processes.set(conversationId, token);
		return token;
	}

	endProcess(process: AgyProcessToken): void {
		const current = this.processes.get(process.conversationId);
		if (current && current.processId === process.processId) this.processes.delete(process.conversationId);
		const turn = this.turns.get(process.conversationId);
		if (turn && turn.processId === process.processId) this.dropTurn(turn);
	}

	/** 开一轮：进程必须是当前进程；busy 按聊天算（不同账号也互斥）。 */
	beginTurn(process: AgyProcessToken, phase: AgyPhase): AgyTurnToken {
		if (this.turns.has(process.conversationId)) throw new AgyBusyError("这一轮还没结束（busy）");
		const live = this.processes.get(process.conversationId);
		if (!live || live.processId !== process.processId) throw new AgyBusyError("进程已过期（账号切走了或已停止）");
		const token: AgyTurnToken = Object.freeze({
			conversationId: process.conversationId,
			profileId: process.profileId,
			epoch: process.epoch,
			processId: process.processId,
			turnId: (this.seq += 1),
		});
		this.turns.set(process.conversationId, token);
		this.phases.set(token.turnId, phase);
		return token;
	}

	/** 握手 / load 结束、真正要发 prompt 时调用；只有当前这一轮能升级。 */
	markPromptActive(turn: AgyTurnToken): boolean {
		if (!this.isTurnCurrent(turn)) return false;
		if (this.phases.get(turn.turnId) !== "recovery") return false;
		this.phases.set(turn.turnId, "prompt");
		return true;
	}

	phaseOf(turn: AgyTurnToken): AgyPhase | undefined {
		return this.phases.get(turn.turnId);
	}

	isTurnCurrent(turn: AgyTurnToken): boolean {
		if (this.closed) return false;
		const live = this.turns.get(turn.conversationId);
		if (!live || live.turnId !== turn.turnId) return false;
		const process = this.processes.get(turn.conversationId);
		return Boolean(process) && process?.processId === turn.processId && this.epochOf(turn.conversationId) === turn.epoch;
	}

	/**
	 * 独立 MCP 调用 / 迟到通知的判定：只看注册时绑定的进程身份 + 该进程自己是否真的在 prompt 受理段。
	 * `accepting` 必须由进程给出（AcpProcess 的 acceptingUpdates），不能用适配层自己开的窗口——
	 * 否则 session/load 重放与「新轮已开、旧桥还在」都会漏放。
	 */
	callVerdict(process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle"): AgyCallVerdict {
		if (this.closed) return { ok: false, reason: "closed" };
		const live = this.processes.get(process.conversationId);
		if (!live) return { ok: false, reason: "no-process" };
		if (live.processId !== process.processId || this.epochOf(process.conversationId) !== process.epoch) return { ok: false, reason: "stale-process" };
		const turn = this.turns.get(process.conversationId);
		if (!turn || turn.processId !== process.processId || turn.epoch !== process.epoch) return { ok: false, reason: "no-turn" };
		// 以进程自己的实际阶段为准：握手 / load 重放算恢复，一轮结束或取消后算空闲
		const now = phase();
		if (now === "loading") return { ok: false, reason: "recovery" };
		if (now !== "prompt") return { ok: false, reason: "idle" };
		return { ok: true };
	}

	/** 通知 / 权限请求是否还该收（迟到的旧轮一律丢）。 */
	acceptUpdates(turn: AgyTurnToken): boolean {
		return this.isTurnCurrent(turn);
	}

	endTurn(turn: AgyTurnToken): void {
		if (this.isTurnCurrent(turn)) this.dropTurn(turn);
	}

	/** 切账号：推进世代，清空该会话的进程 / 轮次与旧世代账本。 */
	switchAccount(conversationId: string): { previousEpoch: number; epoch: number } {
		const previousEpoch = this.epochOf(conversationId);
		const epoch = previousEpoch + 1;
		this.epochs.set(conversationId, epoch);
		const turn = this.turns.get(conversationId);
		if (turn) this.dropTurn(turn);
		this.processes.delete(conversationId);
		for (const key of [...this.usedCalls.keys()]) if (key.startsWith(`${conversationId}\u0000`)) this.usedCalls.delete(key);
		return { previousEpoch, epoch };
	}

	/** 恢复重放里的工具调用只认领一次；过期世代的认领请求一律拒绝。 */
	claimToolCall(turn: AgyTurnToken, toolCallId: string): boolean {
		if (!this.isTurnCurrent(turn)) return false;
		const key = ledgerKey(turn.conversationId, turn.epoch);
		const used = this.usedCalls.get(key) ?? new Set<string>();
		if (used.has(toolCallId)) return false;
		if (used.size < LEDGER_MAX) used.add(toolCallId);
		this.usedCalls.set(key, used);
		return true;
	}

	/** 用量一轮只记一次；过期世代拒绝。 */
	recordUsage(turn: AgyTurnToken): boolean {
		if (!this.isTurnCurrent(turn)) return false;
		if (this.usedUsage.has(turn.turnId)) return false;
		this.usedUsage.add(turn.turnId);
		return true;
	}

	/** 测试 / 诊断：账本规模（切号后必须归零）。 */
	ledgerSizes(): { calls: number; usage: number; turns: number; processes: number } {
		let calls = 0;
		for (const set of this.usedCalls.values()) calls += set.size;
		return { calls, usage: this.usedUsage.size, turns: this.turns.size, processes: this.processes.size };
	}

	close(): void {
		this.closed = true;
		this.turns.clear();
		this.processes.clear();
		this.phases.clear();
		this.usedCalls.clear();
		this.usedUsage.clear();
		this.epochs.clear();
	}

	private dropTurn(turn: AgyTurnToken): void {
		const live = this.turns.get(turn.conversationId);
		if (live && live.turnId === turn.turnId) this.turns.delete(turn.conversationId);
		this.phases.delete(turn.turnId);
		this.usedUsage.delete(turn.turnId);
	}
}

/**
 * 独立 MCP 桥的闸门：注册时绑定进程身份，调用时按那次绑定判定。
 * 被拦下的调用不会交给宿主，而是立刻回「已取消」，请求当拍结束（不留挂起、不拖住进程）。
 * 只记原因计数，不保留工具名 / 参数，避免无界日志。
 */
export class AgyGuardedBridge extends ToolBridge {
	private readonly blocked = new Map<AgyBlockReason, number>();
	private readonly guard: (process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle") => AgyCallVerdict;
	private readonly base: ToolBridge;

	constructor(guard: (process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle") => AgyCallVerdict, base: ToolBridge = new ToolBridge()) {
		super();
		this.guard = guard;
		this.base = base;
	}

	/**
	 * 按进程绑定；同进程续用仍是同一个绑定，切号后旧绑定立刻失效。
	 * `phase` 必须来自该进程自己的阶段（AcpProcess.phase），不能由适配层代开窗口。
	 */
	forProcess(process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle"): ToolBridge {
		return new AgyProcessBridge(this, process, phase);
	}

	override register(): never {
		throw new Error("AgyGuardedBridge 必须按进程注册：forProcess(process).register(...)");
	}

	override authorize(runId: string, token: string | undefined): BridgeRun | undefined {
		return this.base.authorize(runId, token);
	}

	override get size(): number {
		return this.base.size;
	}

	blockedByReason(): ReadonlyMap<AgyBlockReason, number> {
		return this.blocked;
	}

	blockedCount(reason: AgyBlockReason): number {
		return this.blocked.get(reason) ?? 0;
	}

	/** 诊断：基桥里还挂着的调用数。被拦下的调用不进挂起表，所以应当是 0。 */
	get pendingCount(): number {
		return this.base.pendingCount;
	}

	blockedTotal(): number {
		let total = 0;
		for (const n of this.blocked.values()) total += n;
		return total;
	}

	/** 内部：真正注册到基桥，并在回调前判定。 */
	registerBound(process: AgyProcessToken, phase: () => "loading" | "prompt" | "idle", opts: BridgeRunOptions): BridgeRun {
		let run: BridgeRun | undefined;
		run = this.base.register({
			...opts,
			// 闸门在分派之前：旧进程 / 恢复重放 / 空闲 / 已取消的调用当拍回「已取消」，不登记挂起、宿主零执行
			onToolCallGate: (call: BridgeCall) => {
				const verdict = this.guard(process, phase);
				if (verdict.ok) return null;
				this.blocked.set(verdict.reason, (this.blocked.get(verdict.reason) ?? 0) + 1);
				return cancelledResult();
			},
		});
		return run;
	}
}

class AgyProcessBridge extends ToolBridge {
	constructor(
		private readonly owner: AgyGuardedBridge,
		private readonly process: AgyProcessToken,
		private readonly phase: () => "loading" | "prompt" | "idle",
	) {
		super();
	}

	override register(opts: BridgeRunOptions): BridgeRun {
		return this.owner.registerBound(this.process, this.phase, opts);
	}

	override authorize(runId: string, token: string | undefined): BridgeRun | undefined {
		return this.owner.authorize(runId, token);
	}

	override get size(): number {
		return this.owner.size;
	}
}

export type { CallToolResult };
