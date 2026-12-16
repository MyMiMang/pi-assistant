/** 本机 CUA 生命周期。串行变更服务，不串行等待用户审批；暂停/关闭同步作废旧代次。 */
import { setTimeout as sleep } from "node:timers/promises";
import type { DaemonKind } from "./host-control.ts";
import { DAEMON_BINARY_NAME } from "./host-control-reap.ts";

export type DaemonState = "off" | "starting" | "running" | "paused" | "error";
/**
 * 启动失败的原因分类：只有“还没起来 / 下载中断”这两类值得重试；
 * 权限计划已变化、校验失败、以及任何没认出来的错误都必须立即停，等用户或人来看（不能靠“消息里出现某个词”猜）。
 */
export type DaemonFailReason = "permissions_changed" | "not_ready" | "download" | "other";
export class HostDaemonError extends Error {
	constructor(
		message: string,
		readonly reason: Exclude<DaemonFailReason, "other">,
	) {
		super(message);
		this.name = "HostDaemonError";
	}
}
export function daemonFailReason(e: unknown): DaemonFailReason {
	if (e instanceof HostDaemonError) return e.reason;
	const msg = e instanceof Error ? e.message : String(e);
	// 兼容未带类型的历史抛出点：只认确切文案，不做“含权限 / 含失败”这类模糊匹配
	if (msg.startsWith("权限设置已变化")) return "permissions_changed";
	if (/没有在 (?:10|15) 秒内就绪$/.test(msg)) return "not_ready";
	if (msg.startsWith("下载 Cua Driver 失败")) return "download";
	return "other";
}
/** 是否值得（再一次性地）重试启动：每次失败都要重新判，不能沿用上一次的结论 */
export function retryableDaemonFailure(e: unknown) {
	const r = daemonFailReason(e);
	return r === "not_ready" || r === "download";
}

export type DriverQuery = (args: string[], timeout: number, signal?: AbortSignal) => Promise<string>;
export async function verifyDriverVersion(query: DriverQuery, version: string, signal?: AbortSignal, timeout = 2500) {
	const actual = (await query(["--version"], timeout, signal)).trim();
	if (actual !== DAEMON_BINARY_NAME + " " + version) throw new Error("本机驱动版本与固定版本 " + version + " 不符，已停止启动");
}

/** 0.76.3 serve.rs::run_status_cmd：仅检查退出码会把 pending 或错误权限模式当成就绪。 */
export function readyPid(stdout: string, socket: string, kind: DaemonKind): number | null {
	const lines = stdout.split(/\r?\n/).map((s) => s.trim());
	const field = (key: string) => {
		const matches = lines.filter((s) => s.startsWith(key + ": "));
		return matches.length === 1 ? matches[0].slice(key.length + 2) : "";
	};
	if (!lines.includes("Cua Driver daemon is running") || field("socket") !== socket || field("tool calls") !== "open") return null;
	if (field("permission mode").split(" ")[0] !== (kind === "bounded" ? "bounded" : "unrestricted")) return null;
	if (kind === "bounded" && field("capability manifest") !== "configured=true, approved_at_startup=true, valid=true") return null;
	const pid = Number(field("pid"));
	return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}
const READY_MS = 15_000;
export async function waitForDaemon(query: DriverQuery, kind: DaemonKind, socket: string, signal: AbortSignal, deadline = Date.now() + READY_MS) {
	while (Date.now() < deadline) {
		signal.throwIfAborted();
		const remaining = Math.max(1, deadline - Date.now());
		// 子进程即使不遵守自己的 timeout，也不能把整个启动窗口拖长。
		const limit = new AbortController();
		const probe = AbortSignal.any([signal, limit.signal]);
		const timeout = Math.min(remaining, 1500);
		const timer = setTimeout(() => limit.abort(), timeout);
		const out = await Promise.race([
			new Promise<string>((resolve) => probe.addEventListener("abort", () => resolve(""), { once: true })),
			query(["status", "--socket", socket], timeout, probe).catch(() => ""),
		]).finally(() => { clearTimeout(timer); limit.abort(); });
		signal.throwIfAborted();
		const pid = readyPid(out, socket, kind);
		if (pid && Date.now() <= deadline) return pid;
		await sleep(Math.max(0, Math.min(250, deadline - Date.now())), undefined, { signal });
	}
	throw new HostDaemonError("Cua Driver（" + kind + "）没有在 15 秒内就绪", "not_ready");
}

type Reap = { failed: number[]; scanFailed?: boolean };
export interface DaemonOps {
	stop(): Promise<Reap>;
	revoke(): Promise<void>;
	launch(plan: string, signal: AbortSignal): Promise<string>;
	state(value: DaemonState, detail: string): void;
	paused(): boolean;
}

/** 只有启动可被取代；已排队的停止 / 撤销必须执行完。停机复用正在进行的回收。 */
export class DaemonQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private current?: AbortController;
	private draining?: Promise<Reap>;
	private drain() {
		this.draining ??= this.ops.stop().finally(() => { this.draining = undefined; });
		return this.draining;
	}
	private generation = 0;
	constructor(private ops: DaemonOps) {}
	invalidate() {
		this.current?.abort();
		this.generation++;
		invalidatePermissions();
	}
	private enqueue<T>(op: () => Promise<T>) {
		const next = this.tail.then(op, op);
		this.tail = next.catch(() => {});
		return next;
	}
	start(plan: string) {
		this.invalidate();
		const gen = this.generation;
		const controller = this.current = new AbortController();
		const signal = controller.signal;
		this.ops.state(this.ops.paused() ? "paused" : "starting", this.ops.paused() ? "已暂停" : "正在启动 Cua Driver…");
		return this.enqueue(async () => {
			if (signal.aborted) return;
			try {
				const old = await this.drain();
				if (signal.aborted) return;
				if (old.scanFailed || old.failed.length) throw new Error("未能确认原驱动已退出，已阻止重复启动");
				if (this.ops.paused()) return;
				const detail = await this.ops.launch(plan, signal);
				if (gen === this.generation && !this.ops.paused()) this.ops.state("running", detail);
			} catch (e) {
				if (signal.aborted) return;
				this.ops.state("error", e instanceof Error ? e.message : String(e));
				throw e;
			}
		});
	}
	stop(quiet = false) {
		this.invalidate();
		const gen = this.generation, draining = this.draining;
		return this.enqueue(async () => {
			const result = await (draining ?? this.drain());
			if (gen !== this.generation || quiet) return;
			if (result.scanFailed || result.failed.length) this.ops.state("error", "已禁用操作，未确认旧服务完全退出");
			else this.ops.state("off", "未开启");
		});
	}
	pause() {
		this.invalidate();
		this.ops.state("paused", "已暂停");
		return this.enqueue(() => this.ops.revoke());
	}
}

const PERM_CACHE_MS = 15_000;
export type MacPermissions = { accessibility: string; screenRecording: string; instance: DaemonKind | null; capturable?: boolean };
let permCacheAt = 0;
let permCacheValue: MacPermissions | null = null;
let permProbe: Promise<MacPermissions | null> | null = null;
const permCacheValid = (now = Date.now()) => permCacheAt > 0 && now - permCacheAt < PERM_CACHE_MS;
/**
 * 最近一次探测结果（过期或没探测过返回 null，调用方按“未知”处理，不额外起进程）。
 * 注意：null 也是“有效结果”（例如非 macOS / 未安装 Cua），所以缓存时刻单独记，不能拿 null 当“没探过”。
 */
export function hostPermissionsCache(now = Date.now()): MacPermissions | null {
	return permCacheValid(now) ? permCacheValue : null;
}
/** 上次只读探测的时间（0 = 从未探测）；供状态提示 / 测试判断“有没有重复起进程” */
export const lastMacPermissionProbeAt = () => permCacheAt;
/**
 * 系统授权状态只有三值：明确有、明确没有、未知。`unknown` / 空 / 认不出的值一律不得当“已授权”。
 */
export type MacPermissionState = "granted" | "denied" | "unknown";
export function macPermissionState(v: string | null | undefined): MacPermissionState {
	const s = String(v ?? "").trim().toLowerCase();
	if (["granted", "true", "yes", "authorized", "allowed", "ok"].includes(s)) return "granted";
	if (["denied", "false", "no", "not_granted", "not granted", "missing", "revoked"].includes(s)) return "denied";
	return "unknown";
}

let probeEpoch = 0;
function invalidatePermissions() {
	probeEpoch++;
	permCacheAt = 0;
	permCacheValue = null;
	permProbe = null;
}
export function cachedPermissions(probe: () => Promise<MacPermissions | null>, force = false) {
	if (!force && permCacheValid()) return Promise.resolve(permCacheValue);
	if (permProbe && !force) return permProbe;
	const id = ++probeEpoch;
	permProbe = probe().then((result) => {
		if (id !== probeEpoch) return null;
		permCacheAt = Date.now();
		return permCacheValue = result;
	}).finally(() => { if (id === probeEpoch) permProbe = null; });
	return permProbe;
}

export const unknownPermissions = (): MacPermissions => ({ accessibility: "unknown", screenRecording: "unknown", instance: null });

/**
 * 上游 0.76.3 permissions status 会忽略 --socket。直到其真正按端点查询前，
 * 只用不自动拉起服务的 call，前后核对本次启动登记的 PID，不向默认服务降级。
 */
export async function instancePermissions(query: DriverQuery, kind: DaemonKind, socket: string, pid: number): Promise<MacPermissions> {
	const check = async () => readyPid(await query(["status", "--socket", socket], 1200), socket, kind) === pid;
	try {
		if (!await check()) return unknownPermissions();
		const output = await query(["--socket", socket, "call", "check_permissions", JSON.stringify({ prompt: false, probe_direct_capture: false })], 3500);
		const data = JSON.parse(output);
		const info = data?.structuredContent ?? data;
		if (data?.isError || info?.source?.attribution !== "driver-daemon" || !await check()) return unknownPermissions();
		const flag = (v: unknown) => v === true ? "granted" : v === false ? "denied" : "unknown";
		return { accessibility: flag(info.accessibility), screenRecording: flag(info.screen_recording), instance: kind,
			...(typeof info.screen_recording_capturable === "boolean" ? { capturable: info.screen_recording_capturable } : {}) };
	} catch { return unknownPermissions(); }
}
