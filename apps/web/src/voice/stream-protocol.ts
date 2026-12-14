/**
 * 原生流式语音协议常量、错误映射、线协议事件归一化、句段模型与传输层接口定义。
 */
import type { VoiceError } from "./audio.ts";

/** append 分片的目标时长：正常 200–400 ms（既不 100 ms 空转，也不攒成整段重发）。 */
export const STREAM_MIN_CHUNK_MS = 200;
export const STREAM_MAX_CHUNK_MS = 400;
/** 会话就绪等待上限：ready / 失败都必须快，不能堵住麦克风与租约。 */
export const STREAM_OPEN_TIMEOUT_MS = 8_000;
/** 积压判定：缓冲超过 1 s 视为后端跟不上（UI 说明用；不丢音频）。 */
export const STREAM_BACKLOG_MS = 1_000;
/** 契约默认上限（服务端创建会话时会回带真实值；这里只作缺省，不冒充）。 */
export const STREAM_DEFAULT_MAX_CHUNK_BYTES = 32_000;
export const STREAM_DEFAULT_SESSION_MS = 60_000;
export const STREAM_DEFAULT_IDLE_MS = 10_000;
/** 流式协议标识（能力判定用；与后端 `ASR_STREAM_PROTOCOL` 一致）。 */
export const ASR_STREAM_PROTOCOL = "asr-stream-v1";

// ------------------------------------------------------------------ 稳定错误码（与契约 §4 一致）

/** 服务端流式错误码（前端按 code 分支，不靠文案猜）。 */
export const ASR_STREAM_ERRORS = {
	notReady: "asr_not_ready",
	busy: "asr_stream_busy",
	seqGap: "asr_stream_seq_gap",
	seqReplay: "asr_stream_seq_replay",
	backpressure: "asr_stream_backpressure",
	expired: "asr_stream_expired",
	unknown: "asr_stream_unknown",
	sourceChanged: "asr_source_changed",
	forbidden: "asr_stream_forbidden",
	scopeMismatch: "asr_stream_scope_mismatch",
	badFormat: "asr_bad_format",
	frameTooLarge: "asr_frame_too_large",
	engineError: "asr_engine_error",
} as const;

/** 带稳定 code 的流式错误（跨层传递；`api.ts` 的 wire 实现抛它，控制器按 code 给中文）。 */
export class AsrStreamError extends Error {
	constructor(
		readonly code: string,
		readonly status = 0,
		message = code,
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = "AsrStreamError";
	}
}

// ------------------------------------------------------------------ 线协议事件归一化

/**
 * 归一化后的流事件（**会话层内部形态**，与线协议字段解耦，但语义一一对应）：
 *  - `committed`：该段当前**完整**稳定前缀（绝对量）；UI 只把「比上次新增的部分」进草稿；
 *  - `tentative`：该段**剩余部分的完整文本**（绝对量，整体替换）；
 *  - `final`：该段**完整文本**（绝对量），冻结该段；
 *  - `endpoint`：段边界通知（服务端已 reset，可继续听下一句；自身不带文本）。
 */
export type VoiceStreamUpdate =
	| { kind: "committed"; segmentId: string; text: string; seq?: number }
	| { kind: "tentative"; segmentId: string; text: string; seq?: number }
	| { kind: "final"; segmentId: string; text: string; seq?: number }
	| { kind: "endpoint"; segmentId: string; seq?: number };

const asText = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const asSegmentId = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
const asSeq = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * 把线协议事件（JSON）归一成内部形态。**未知类型 / 缺 segmentId 一律丢弃**（不猜、不伪造）。
 * 契约已冻结：committed 是稳定前缀绝对量，tentative 是剩余部分绝对量 —— 这里只做**形状**归一，不做任何 LCP。
 */
export function normalizeStreamEvent(raw: unknown): VoiceStreamUpdate | null {
	if (!raw || typeof raw !== "object") return null;
	const e = raw as Record<string, unknown>;
	const segmentId = asSegmentId(e.segmentId);
	if (!segmentId) return null;
	const seq = asSeq(e.seq);
	switch (e.type) {
		case "committed":
			return { kind: "committed", segmentId, text: asText(e.text), seq };
		case "tentative":
			return { kind: "tentative", segmentId, text: asText(e.text), seq };
		case "final":
			return { kind: "final", segmentId, text: asText(e.text), seq };
		case "endpoint":
			return { kind: "endpoint", segmentId, seq };
		default:
			return null;
	}
}

/** 归一化一批事件（append / end 响应里的 `events` / `finals`）。 */
export function normalizeStreamEvents(raw: unknown): VoiceStreamUpdate[] {
	if (!Array.isArray(raw)) return [];
	const out: VoiceStreamUpdate[] = [];
	for (const item of raw) {
		const u = normalizeStreamEvent(item);
		if (u) out.push(u);
	}
	return out;
}

/**
 * 两个字符串的最长公共前缀长度（按 UTF-16 code unit）。
 *
 * **不作为 wire 算法**：契约明确 committed / tentative 由服务端给出（server-authoritative），
 * 前端不再自算一套（历史实现曾用它，已从模型里移除）。保留为纯 helper，仅用于单测 / 诊断。
 */
export function longestCommonPrefix(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a[i] === b[i]) i++;
	return i;
}

// ------------------------------------------------------------------ 句段模型

export interface StreamCommit {
	/** 段在会话内的显示序（首次出现顺序，0 起）。 */
	index: number;
	/** 服务端段号（不透明字符串，用于 requestId / 去重）。 */
	segmentId: string;
	/** 本次新确认、需按语音原序进草稿的增补（正文字符，不含已进草稿的前缀）。 */
	text: string;
}

export interface StreamApplyResult {
	/** 本次新确认、需按语音原序进草稿的增补（一次事件最多 1 条）。 */
	commits: StreamCommit[];
	/** 当前段未确认预览（tentative 绝对量；final 后为空）。 */
	tentative: string;
	/** 本次事件所属段号（未知为 null）。 */
	segmentId: string | null;
	/** 服务端 committed / final 与已确认前缀不自洽（协议外）：已确认部分不重写、不重复追加。 */
	mismatch: boolean;
}

export interface VoiceStreamSegmentView {
	segmentId: string;
	index: number;
	committed: string;
	tentative: string;
	finalized: boolean;
}

interface SegmentState {
	id: string;
	index: number;
	committed: string;
	tentative: string;
	finalized: boolean;
	/** 最近一次应用的事件 seq（晚到 / 乱序事件据此忽略，不回滚）。 */
	lastSeq: number;
}

/**
 * 句段模型：按 `segmentId` 维护 committed（已确认、进草稿）与 tentative（就地预览）。
 *
 *  - `committed` **整体覆盖**（绝对量）；只把比上次**新增的前缀**作为 `commits` 返回（只增、不回退）；
 *  - `tentative` **整体替换**（绝对量），不做 substring / 口语去重（「你好你好」原样保留）；
 *  - `final` 冻结该段，只提交「未进过草稿的剩余部分」；同段重复 final / final 后晚到 partial 一律忽略；
 *  - 服务端 committed 不自洽（前缀回退 / 与 final 冲突且已有确认文本）→ `mismatch`，**不重写已进草稿的文本**。
 */
export class VoiceStreamModel {
	private segments = new Map<string, SegmentState>();
	private order: string[] = [];
	private activeId: string | null = null;

	private seg(id: string): SegmentState {
		let s = this.segments.get(id);
		if (!s) {
			s = { id, index: this.order.length, committed: "", tentative: "", finalized: false, lastSeq: -1 };
			this.segments.set(id, s);
			this.order.push(id);
		}
		return s;
	}

	apply(u: VoiceStreamUpdate): StreamApplyResult {
		if (u.kind === "endpoint") {
			return { commits: [], tentative: this.preview(), segmentId: u.segmentId, mismatch: false };
		}
		const st = this.seg(u.segmentId);
		this.activeId = u.segmentId;
		if (u.seq !== undefined) {
			if (u.seq < st.lastSeq) return { commits: [], tentative: this.preview(), segmentId: u.segmentId, mismatch: false };
			st.lastSeq = u.seq;
		}
		if (st.finalized) return { commits: [], tentative: this.preview(), segmentId: u.segmentId, mismatch: false };

		const commits: StreamCommit[] = [];
		let mismatch = false;
		if (u.kind === "committed") {
			if (u.text === st.committed || st.committed.startsWith(u.text)) {
				// 相同 / 服务端给出更短前缀（不可回退）：不产出增补。
			} else if (u.text.startsWith(st.committed)) {
				const delta = u.text.slice(st.committed.length);
				st.committed = u.text;
				commits.push({ index: st.index, segmentId: st.id, text: delta });
			} else {
				mismatch = st.committed.length > 0;
			}
		} else if (u.kind === "tentative") {
			st.tentative = u.text;
		} else {
			if (u.text.startsWith(st.committed)) {
				const delta = u.text.slice(st.committed.length);
				st.committed = u.text;
				if (delta) commits.push({ index: st.index, segmentId: st.id, text: delta });
			} else if (st.committed.length === 0) {
				st.committed = u.text;
				if (u.text) commits.push({ index: st.index, segmentId: st.id, text: u.text });
			} else {
				mismatch = true;
			}
			st.tentative = "";
			st.finalized = true;
		}
		return { commits, tentative: this.preview(), segmentId: u.segmentId, mismatch };
	}

	/** 当前段（最后活动且未冻结）的未确认预览；无则为空。 */
	preview(): string {
		if (this.activeId) {
			const s = this.segments.get(this.activeId);
			if (s && !s.finalized) return s.tentative;
		}
		for (let i = this.order.length - 1; i >= 0; i--) {
			const s = this.segments.get(this.order[i]);
			if (s && !s.finalized) return s.tentative;
		}
		return "";
	}

	/** 已确认文本（按段序拼接 committed；含已冻结段）。 */
	committedText(): string {
		return this.order.map((id) => this.segments.get(id)?.committed ?? "").join("");
	}

	snapshot(): VoiceStreamSegmentView[] {
		return this.order.map((id) => {
			const s = this.segments.get(id)!;
			return { segmentId: s.id, index: s.index, committed: s.committed, tentative: s.tentative, finalized: s.finalized };
		});
	}

	reset(): void {
		this.segments.clear();
		this.order = [];
		this.activeId = null;
	}
}

// ------------------------------------------------------------------ 会话层接口（线协议由 api.ts 接线）

/** 服务端创建会话时声明的上限（控制器据此切片 / 定时；缺省用契约默认值，不编造）。 */
export interface VoiceStreamLimits {
	maxChunkBytes: number;
	maxSessionMs: number;
	idleTimeoutMs: number;
	partialIntervalHintMs: [number, number];
	sampleRate: number;
}

export interface VoiceStreamOpenOptions {
	provider: string;
	model: string;
	language?: string;
	agentId?: string;
	conversationId?: string;
	/** 采集侧真实采样率（控制器已重采样成 16 k 再追加）。 */
	sampleRate: number;
	/** 归一化事件回调（api.ts 的 wire 实现解析 JSON 后调用）。 */
	onUpdate: (u: VoiceStreamUpdate) => void;
	/** 会话级错误（致命；控制器会停轨道并保存已确认文本）。 */
	onError: (e: unknown) => void;
}

/**
 * 流会话：由 `api.ts` 的 `openAsrStream` 实现（有界 seq append + ack、JSON 事件解析）。
 *  - `append` **串行调用**，resolve = 后端已 ack 该片；reject = 失败（会话终止）；
 *  - `finish` flush 服务端尾并等 final 事件；可被 `abort` 打断；
 *  - `abort` 断开连接、丢弃未 ack（不等待；best-effort 通知服务端 cancel）。
 */
export interface VoiceStreamTransport {
	append(pcm: Int16Array, seq: number): Promise<void>;
	finish(): Promise<void>;
	abort(reason?: string): void;
	/** 服务端声明的上限（缺省由实现给契约默认值）。 */
	readonly limits?: VoiceStreamLimits;
}

export type VoiceStreamOpen = (opts: VoiceStreamOpenOptions) => Promise<VoiceStreamTransport>;

// ------------------------------------------------------------------ 错误文案映射

/** 会话失败 → 可解释中文（按后端 code 分支，不靠文案猜）。 */
export function streamFailureInfo(e: unknown): VoiceError {
	const code = e instanceof AsrStreamError ? e.code : e && typeof e === "object" && "code" in e ? String((e as { code?: unknown }).code ?? "") : "";
	const detail = !code && e instanceof Error && e.message ? `（${e.message}）` : "";
	switch (code) {
		case ASR_STREAM_ERRORS.sourceChanged:
			return { code, message: "识别来源已变，请重新开始录音（已保留识别到的文字）" };
		case ASR_STREAM_ERRORS.expired:
			return { code, message: "本次录音已达时/上限，请重新开始（已保留识别到的文字）" };
		case ASR_STREAM_ERRORS.busy:
			return { code, message: "已有进行中的流式识别会话，请稍后再试" };
		case ASR_STREAM_ERRORS.notReady:
			return { code, message: "本地流式模型尚未准备好，请稍后再试；到设置 › 语音配置 可看准备进度" };
		case ASR_STREAM_ERRORS.forbidden:
			return { code, message: "当前设备不能操作这个识别会话，请重新开始录音" };
		case ASR_STREAM_ERRORS.scopeMismatch:
			return { code, message: "识别会话归属不一致，请重新开始录音" };
		case ASR_STREAM_ERRORS.backpressure:
			return { code, message: "识别引擎处理不过来，请稍后重试" };
		case ASR_STREAM_ERRORS.engineError:
			return { code, message: "本地流式识别引擎异常，请稍后重试" };
		default:
			return { code: code || "asr_stream_failed", message: `本地流式识别中断${detail}，已保留识别到的文字；未确认的尾句请重新录音` };
	}
}

/** 会话打开失败：区分超时 / 取消 / 未就绪 / 未配置，都给可解释中文；**不假装已开始录音**。 */
export function streamOpenError(e: unknown): VoiceError {
	if (e instanceof AsrStreamError) {
		if (e.code === "asr_stream_aborted") return { code: "asr_stream_aborted", message: "已取消" };
		if (e.code === ASR_STREAM_ERRORS.notReady) return { code: e.code, message: "本地流式模型还没准备好，请先等首次准备完成或在设置里重试" };
		if (e.code === ASR_STREAM_ERRORS.busy) return { code: e.code, message: "已有进行中的流式识别会话，请稍后再试" };
		return { code: e.code, message: e.message || "本地流式识别暂不可用，请稍后重试或换一个语音模型" };
	}
	const name = e && typeof e === "object" && "name" in e ? String((e as { name?: unknown }).name) : "";
	const message = e instanceof Error ? e.message : String(e ?? "");
	if (name === "AbortError" || message.includes("asr_stream_aborted")) return { code: "asr_stream_aborted", message: "已取消" };
	if (name === "TimeoutError" || message.includes("asr_stream_timeout")) return { code: "asr_stream_timeout", message: "本地流式识别启动超时，请重试" };
	if (message.includes("asr_not_configured")) return { code: "asr_not_configured", message: "请先在设置里选择语音识别模型" };
	return { code: "asr_stream_unavailable", message: message || "本地流式识别暂不可用，请稍后重试或换一个语音模型" };
}
