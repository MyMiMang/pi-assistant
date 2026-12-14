/** 一次会话的用户输入归属。收到 user_start 前，插话只能撤回，不能用上一轮结果结算。 */
import { updateMessage } from "../messages.ts";
import { INTERJECTION_PREFIX, recallQueuedSteer, type AgentSession } from "../pi-adapter/index.ts";
import { sendIntentOf } from "../pi-adapter/send-intent.ts";
import { fireAgentReceipt, markReceiptStarted, onReceiptTargetError, onReceiptTargetSettled, reconcileReleasedWork } from "../agent-receipts.ts";
import { owner, pending } from "./delegation-store.ts";

export class TurnInputs {
	readonly entries: string[] = [];
	private readonly texts = new Map<string,string>();
	private readonly consumed = new Set<string>();
	private readonly links = new Map<string,string>();
	private readonly hidden = new Map<string,{ source?:string; resolve:(ok:boolean)=>void; ack: Promise<boolean> }>();
	private primary?: string;
	private current?: string;
	constructor(private readonly cid: string, private readonly steering: string[]) {}

	stage(mid: string, text: string, queued: boolean, source?: string) {
		if (source) this.links.set(mid,source);
		if (queued) {
			this.steering.push(mid);
			this.texts.set(mid,text);
			updateMessage(mid,{meta:{delivery:"queued"}});
		} else {
			this.primary = mid;
			this.current = source ?? mid;
		}
		this.entries.push(mid);
	}
	get source() { return this.current; }
	exclusive(mid: string) { return this.owns(mid) && this.consumed.size === 1 && !this.primary && !this.steering.length; }
	owns(mid: string) { return this.consumed.has(mid); }
	isQueued(mid: string) { return this.texts.has(mid) || this.primary === mid; }

	start(text: string) {
		if (!this.primary && /（(?:子代理|帮手)事件 /.test(text)) return;
		const primary = this.primary;
		const mid = primary ?? (text.includes(INTERJECTION_PREFIX) ? this.steering.shift() : undefined);
		if (!mid) return;
		this.primary = undefined;
		if (this.texts.delete(mid)) updateMessage(mid,{meta:{delivery:"delivered",deliveredAt:Date.now()}});
		const source = this.links.get(mid) ?? mid;
		this.links.delete(mid);
		this.consumed.add(source);
		const r = owner(this.cid,source);
		if (r && source === mid) markReceiptStarted(r.id,r.execution_gen);
		if (r || !this.current) this.current = source;
	}

	forget(mid: string) {
		for (const queue of [this.entries,this.steering]) {
			const i = queue.indexOf(mid);
			if (i !== -1) queue.splice(i,1);
		}
		this.texts.delete(mid);
		this.links.delete(mid);
		this.consumed.delete(mid);
		if (this.primary === mid) this.primary = undefined;
		if (this.current === mid) this.current = undefined;
	}
	recall(s: AgentSession | null, mid: string) {
		const input = this.texts.get(mid);
		if (!s || !input) return false;
		// 同文连发不能靠 findIndex 撤错上一条。队列长度不一致时宁可拒绝。
		const index = this.steering.indexOf(mid);
		if (index < 0 || !recallQueuedSteer(s,input,{index,count:this.steering.length})) return false;
		sendIntentOf(s)?.unstage(input);
		this.forget(mid);
		return true;
	}
	/** 隐藏回执调用返回时可能只排了队。SDK 真正开始该条消息后才能确认投递。 */
	expect(text: string, source?: string) {
		if (this.hidden.has(text)) return;
		let accept!: (ok: boolean) => void;
		const ack = new Promise<boolean>(resolve => { accept = resolve; });
		this.hidden.set(text, { source, resolve: accept, ack });
		return ack;
	}
	ack(text: string, accepted: boolean, expected?: Promise<boolean>) {
		const item = this.hidden.get(text);
		if (!item || (expected && item.ack !== expected)) return;
		this.hidden.delete(text);
		if (accepted && item.source) this.continueSource(item.source);
		item.resolve(accepted);
	}
	continueSource(source: string) {
		if (!owner(this.cid,source)?.started_at) return;
		this.current = source;
		this.consumed.add(source);
	}
	rejectHidden() {
		for (const key of this.hidden.keys()) this.ack(key,false);
	}

	/** 只有已进入本轮的来源才能收到 settled。不能将普通对话结论回传给旧委派。 */
	settle(agent: string, stopped: boolean, dropped = false, error?: string) {
		// 整轮报错时，先消费的输入即使已有阶段性输出，也不能据此结算为成功。
		if (error && !stopped) {
			if (!this.consumed.size) onReceiptTargetError(agent, this.cid, error, this.current ?? null);
			for (const mid of this.consumed) onReceiptTargetError(agent, this.cid, error, mid);
		} else {
			for (const mid of this.consumed) onReceiptTargetSettled(agent, this.cid, stopped, mid);
		}
		if (this.primary) {
			const r = owner(this.cid, this.primary);
			const reason = stopped ? "执行已停止" : error || "目标消息未进入执行";
			if (r) fireAgentReceipt(r.id, stopped ? "aborted" : "error", reason, undefined, r.execution_gen);
		}
		if (!stopped) reconcileReleasedWork(this.cid,this.consumed);
		this.clear(stopped,dropped);
	}
	clear(stopped: boolean, dropped = false) {
		this.rejectHidden();
		// 上一轮正常结束不是后续排队输入失败的证据。只有明确清队列才回收。
		for (const mid of stopped || dropped ? [...this.steering] : []) {
			const r = owner(this.cid,mid);
			if (r) fireAgentReceipt(r.id,stopped ? "aborted" : "error",stopped ? "执行已停止" : "排队消息未进入模型",undefined,r.execution_gen);
			this.forget(mid);
			updateMessage(mid,{ meta:{delivery:stopped ? "stopped" : "failed"} });
		}
		if (this.primary) this.forget(this.primary);
		this.consumed.clear();
		this.current = undefined;
	}
	stop() {
		this.rejectHidden();
		for (const r of pending(this.cid)) fireAgentReceipt(r.id,"aborted","执行已停止",undefined,r.execution_gen);
	}
}
