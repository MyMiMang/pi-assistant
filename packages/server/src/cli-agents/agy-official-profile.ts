/**
 * 官方账号档案：真实生命周期（不透明 id、稳定私有目录、只存非敏感元数据）
 *
 * 硬约束：
 * - Pi 不读取、不复制、不迁移 OAuth 令牌；不调用 userinfo / 刷新接口；
 * - 登录 / 探测 / models / 聊天使用同一个档案目录（与 ACP 候选同源）；
 * - 只有官方 ACP 对 session/new 返回有效 sessionId 才算已登录；
 * - 任何 error、空 result、未知 id、握手异常都判失败，并按认证/资格/网络分类。
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { classifyAgyAcpError } from "./agy-acp-adapter.ts";
import { prepareAgyAcpProfile, type AgyAcpProfile } from "./agy-acp-profile.ts";

export interface AgyOfficialProfile {
	profileId: string;
	label: string;
	state: "ready" | "invalid";
	createdAt: number;
	lastUsedAt: number;
	/** 官方 CLI 自己报出的邮箱（没有就省略），绝不由令牌推导。 */
	email?: string;
}

interface ProfileFile {
	version: 1;
	profiles: AgyOfficialProfile[];
}

const FILE = "official-profiles.json";

export function createProfileId(): string {
	return `p_${randomBytes(9).toString("hex")}`;
}

export function defaultProfileLabel(createdAt: number, ordinal: number): string {
	const d = new Date(createdAt);
	return `账号 ${ordinal} · ${d.getMonth() + 1}月${d.getDate()}日`;
}

function filePath(dataDir: string): string {
	return join(dataDir, "cli-agents", "antigravity", FILE);
}

/** 官方档案与聊天候选共用的隔离目录（同一份计算，避免两套路径漂移）。 */
export function officialProfileDirs(dataDir: string, profileId: string): AgyAcpProfile {
	return prepareAgyAcpProfile(dataDir, profileId);
}

export function listOfficialProfiles(dataDir: string): AgyOfficialProfile[] {
	try {
		const raw = JSON.parse(readFileSync(filePath(dataDir), "utf8")) as ProfileFile;
		if (raw?.version !== 1 || !Array.isArray(raw.profiles)) return [];
		return raw.profiles.filter(p => typeof p?.profileId === "string" && p.profileId.length > 0);
	} catch {
		return [];
	}
}

function writeAll(dataDir: string, profiles: AgyOfficialProfile[]): void {
	const dir = join(dataDir, "cli-agents", "antigravity");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const target = filePath(dataDir);
	const tmp = `${target}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify({ version: 1, profiles } satisfies ProfileFile), { mode: 0o600 });
	renameSync(tmp, target);
	try {
		chmodSync(target, 0o600);
	} catch {
		/* 文件系统不支持时忽略 */
	}
}

export function saveOfficialProfile(dataDir: string, profile: AgyOfficialProfile): void {
	writeAll(dataDir, [...listOfficialProfiles(dataDir).filter(p => p.profileId !== profile.profileId), profile]);
}

export function removeOfficialProfile(dataDir: string, profileId: string): void {
	writeAll(dataDir, listOfficialProfiles(dataDir).filter(p => p.profileId !== profileId));
}

export function nextProfileLabel(dataDir: string, now: number): string {
	return defaultProfileLabel(now, listOfficialProfiles(dataDir).length + 1);
}

export type OfficialLoginReason = "auth_required" | "entitlement_restricted" | "network" | "handshake_failed" | "cancelled";

export interface OfficialLoginVerdict {
	loggedIn: boolean;
	/** 只有官方 CLI 在协议里自己报出时才填。 */
	email?: string;
	reason?: OfficialLoginReason;
}

/** 资格受限（地区/套餐）与认证拒绝要分开：前者重新登录没用。 */
export function classifyLoginFailure(text: string): OfficialLoginReason {
	if (/not available in your (country|region)|location is not supported|ineligible|not entitled|permission_denied|no access/i.test(text)) return "entitlement_restricted";
	const kind = classifyAgyAcpError(text);
	if (kind === "auth") return "auth_required";
	if (kind === "network") return "network";
	return "handshake_failed";
}

interface RpcMessage {
	id?: number;
	method?: string;
	result?: { sessionId?: unknown; [key: string]: unknown };
	error?: { code?: number; message?: string };
}

/**
 * 用官方 ACP 判定「这个档案是否已登录」。
 * 只有 session/new（id=2）返回非空 sessionId 才算成功；其余一律失败。
 */
export function probeOfficialLogin(input: {
	command: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<OfficialLoginVerdict> {
	const timeoutMs = input.timeoutMs ?? 20_000;
	if (input.signal?.aborted) return Promise.resolve({ loggedIn: false, reason: "cancelled" });
	return new Promise(resolve => {
		let settled = false;
		let stderrTail = "";
		const child = spawn(input.command, [...input.args, "acp"], {
			cwd: input.cwd,
			env: input.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const finish = (verdict: OfficialLoginVerdict) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			input.signal?.removeEventListener("abort", onAbort);
			try {
				child.stdin.end();
			} catch {
				/* 已关闭 */
			}
			try {
				child.kill("SIGTERM");
			} catch {
				/* 已退出 */
			}
			// 等进程真正退出再返回：调用方要在这之后才释放代理租约、清理监听。
			const done = () => resolve(verdict);
			if (child.exitCode !== null) done();
			else {
				child.once("exit", done);
				setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						/* 已退出 */
					}
					done();
				}, 2_000).unref();
			}
		};
		const fail = (reason: OfficialLoginReason) => finish({ loggedIn: false, reason });
		const onAbort = () => fail("cancelled");
		input.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => fail("handshake_failed"), timeoutMs);
		child.on("error", () => fail("network"));
		child.stdin.on("error", () => fail("handshake_failed"));
		// stderr 必须排空，否则管道写满会把子进程卡死
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderrTail = (stderrTail + chunk).slice(-4096);
		});
		child.on("exit", code => {
			if (!settled) fail(classifyLoginFailure(stderrTail) ?? "handshake_failed");
			else if (code === null) fail("handshake_failed");
		});
		const send = (payload: Record<string, unknown>) => {
			try {
				child.stdin.write(`${JSON.stringify(payload)}\n`);
			} catch {
				fail("handshake_failed");
			}
		};
		let buffer = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (!line) continue;
				let msg: RpcMessage;
				try {
					msg = JSON.parse(line) as RpcMessage;
				} catch {
					continue;
				}
				if (msg.method) continue;
				if (msg.error) {
					fail(classifyLoginFailure(`${msg.error.message ?? ""} ${stderrTail}`));
					return;
				}
				if (msg.id === 1) {
					send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: input.cwd, mcpServers: [] } });
					continue;
				}
				if (msg.id === 2) {
					const sessionId = msg.result?.sessionId;
					if (typeof sessionId === "string" && sessionId.trim()) finish({ loggedIn: true });
					else fail("handshake_failed");
					return;
				}
				// 未知 id / 无 id：不据此判定成功
			}
		});
		send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
	});
}
