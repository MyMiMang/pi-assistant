/**
 * 语音输入草稿合并（锚点插入、光标随编辑平移、增量装配）与本地 ASR 录音租约管理。
 */

export interface ComposerDraft {
	text: string;
	/** 开始录制时的光标位置（锚点）。 */
	anchor: number;
	/** 引用回复（msg 引用子任务引入）；语音取消 / 插入都不动它。 */
	replyTo?: string | null;
}

/**
 * 把转写结果插到**开始录制时的锚点**，保留用户之后的编辑。
 * IME 组合中（composing）不插入，返回 deferred=true，等 compositionend 再调用。
 */
export function insertAtAnchor(draft: ComposerDraft, insert: string, opts: { composing?: boolean } = {}): { draft: ComposerDraft; cursor: number; deferred: boolean } {
	if (opts.composing) return { draft, cursor: draft.anchor, deferred: true };
	const at = Math.max(0, Math.min(draft.anchor, draft.text.length));
	const next = draft.text.slice(0, at) + insert + draft.text.slice(at);
	return { draft: { ...draft, text: next }, cursor: at + insert.length, deferred: false };
}

/** 取消语音：草稿（含引用）**原样不动**。 */
export function applyVoiceCancel(draft: ComposerDraft): ComposerDraft {
	return draft;
}

/** 录制期间用户切换了对话 / 助理：结果**不插入**（避免插到别的会话草稿里）。 */
export function shouldInsert(started: { agentId?: string; conversationId?: string }, current: { agentId?: string; conversationId?: string }): boolean {
	if (started.conversationId && current.conversationId && started.conversationId !== current.conversationId) return false;
	if (started.agentId && current.agentId && started.agentId !== current.agentId) return false;
	return true;
}

/** 英文 / 数字之间需要空格，CJK 之间不插空格（避免「你好 世界」）。 */
export function needsSeparator(prevChar: string | undefined, nextChar: string | undefined): boolean {
	if (!prevChar || !nextChar) return false;
	const latin = (c: string) => /[A-Za-z0-9]/.test(c);
	return latin(prevChar) && latin(nextChar);
}

/** 把多段文本拼成一段（英文补空格，中文直接接；空段丢弃）。 */
export function smartJoin(parts: string[]): string {
	let out = "";
	for (const raw of parts) {
		const t = raw.trim();
		if (!t) continue;
		if (!out) {
			out = t;
			continue;
		}
		out += needsSeparator(out[out.length - 1], t[0]) ? ` ${t}` : t;
	}
	return out;
}

/**
 * 用户编辑后把光标位置映射到新文本（用于「段序不错乱」）。
 * 取公共前缀 `p` 与公共后缀 `s`：位置在替换区之前不动、之后整体平移、落在替换区内则落到替换区末尾。
 */
export function mapPositionThroughEdit(prev: string, next: string, pos: number): number {
	if (prev === next) return pos;
	const maxP = Math.min(prev.length, next.length);
	let p = 0;
	while (p < maxP && prev[p] === next[p]) p++;
	const maxS = Math.min(prev.length - p, next.length - p);
	let s = 0;
	while (s < maxS && prev[prev.length - 1 - s] === next[next.length - 1 - s]) s++;
	const prevSuffixStart = prev.length - s;
	if (pos <= p) return pos;
	if (pos >= prevSuffixStart) return pos + (next.length - prev.length);
	return next.length - s;
}

/**
 * 增量草稿装配器：把**按序到达**的已确认段追加到录制锚点之后，
 * 同时保留用户在别处的编辑；光标随编辑平移，下一段永远接在语音块末尾（不重复、不乱序）。
 */
export class VoiceDraftAssembler {
	private pos: number;
	private last: string | null;

	constructor(anchor: number, initialText = "") {
		this.pos = anchor;
		this.last = initialText;
	}

	get cursor(): number {
		return this.pos;
	}

	/** 用最新草稿文本同步光标（用户编辑不影响已插入语音的顺序）。 */
	sync(value: string): void {
		if (this.last === null) {
			this.last = value;
			return;
		}
		if (this.last === value) return;
		this.pos = mapPositionThroughEdit(this.last, value, this.pos);
		this.last = value;
	}

	/** 追加一段已确认文本；返回新文本与光标。 */
	append(value: string, segment: string): { text: string; cursor: number } {
		this.sync(value);
		const at = Math.max(0, Math.min(this.pos, value.length));
		const sep = needsSeparator(value[at - 1], segment[0]) ? " " : "";
		const insert = sep + segment;
		const text = value.slice(0, at) + insert + value.slice(at);
		this.pos = at + insert.length;
		this.last = text;
		return { text, cursor: this.pos };
	}
}

// ------------------------------------------------------------------ 录音租约（本地 ASR）
export interface AsrLeaseDeps {
	acquire: (provider: string, model: string) => Promise<string | null>;
	release: (leaseId: string) => void | Promise<void>;
}

/**
 * 本地 ASR 录音租约：录音 / 重试期间持有，避免本地模型被 idle（默认 90s）卸载。
 *
 *  - `begin` 并发调用（极快重复点击 / 重试与录音重叠）只保留**最新**一次，旧 id 立即释放，
 *    否则旧 leaseId 丢失、服务端租约计数不归零，本地模型永远无法 idle 卸载；
 *  - `acquire` 是异步的，回调只读写**本次创建**的 entry，不用「当前对象」引用，避免串号；
 *  - `end` 幂等；已释放后 acquire 才 resolve 的 id 也会被回收。
 */
export class AsrLeaseManager {
	private cur: { id: string | null; cancelled: boolean } = { id: null, cancelled: false };

	constructor(private deps: AsrLeaseDeps) {}

	begin(provider: string, model: string): void {
		const prev = this.cur;
		prev.cancelled = true;
		if (prev.id) {
			void this.deps.release(prev.id);
			prev.id = null;
		}
		const entry = { id: null as string | null, cancelled: false };
		this.cur = entry;
		void this.deps.acquire(provider, model).then((id) => {
			if (entry.cancelled || this.cur !== entry) {
				if (id) void this.deps.release(id);
				return;
			}
			entry.id = id;
		});
	}

	end(): void {
		const cur = this.cur;
		cur.cancelled = true;
		if (cur.id) {
			void this.deps.release(cur.id);
			cur.id = null;
		}
	}

	/** 当前持有的租约 id（测试用）。 */
	get id(): string | null {
		return this.cur.id;
	}
}
