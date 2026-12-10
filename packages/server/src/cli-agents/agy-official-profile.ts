/**
 * 官方账号档案：登录探测（真实协议，不解析令牌）。
 *
 * 存取与目录解析拆到 `agy-official-store.ts`（轻量、无 ACP 依赖，供 accountScope 使用），这里只保留探测。
 */
import { spawn } from "node:child_process";
import { classifyAgyAcpError } from "./agy-acp-adapter.ts";

export {
	createProfileId,
	defaultProfileLabel,
	listOfficialProfiles,
	nextProfileLabel,
	officialProfileDirs,
	officialProfileOf,
	removeOfficialProfile,
	saveOfficialProfile,
	type AgyOfficialProfile,
} from "./agy-official-store.ts";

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
