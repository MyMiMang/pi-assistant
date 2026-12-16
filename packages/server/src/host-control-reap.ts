/** 仅回收同一数据目录端点上的旧守护进程；命令行判定纯函数与系统 IO 分离。 */
import childProcess from "node:child_process";
import { posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const DAEMON_BINARY_NAME = "cua-driver";
export const DAEMON_SUBCOMMAND = "serve";
type ProcessRow = { pid: number; args: string };

export function parsePsOutput(stdout: string): ProcessRow[] {
	return stdout.split(/\r?\n/).flatMap((line) => {
		const m = /^\s*(\d+)\s+(\S.*)$/.exec(line);
		const pid = Number(m?.[1]);
		return m && Number.isSafeInteger(pid) ? [{ pid, args: m[2].trim() }] : [];
	});
}

/** ps 不是 shell 转义文本：保留空格和反斜杠，按已知完整端点核对；引号内的伪选项不算。 */
function hasTargetSocket(args: string, sockets: string[]): boolean {
	let quote = "", count = 0, matched = false;
	for (let i = 0; i < args.length; i++) {
		const ch = args[i];
		if (quote) { if (ch === quote) quote = ""; continue; }
		if (ch === '"' || ch === "'") { quote = ch; continue; }
		if ((i > 0 && !/\s/.test(args[i - 1])) || !args.startsWith("--socket", i)) continue;
		const tail = args.slice(i + "--socket".length);
		const sep = /^(?:=|\s+)/.exec(tail);
		if (!sep) continue;
		count++;
		const value = tail.slice(sep[0].length);
		matched ||= sockets.some((sock) => {
			const wanted = value.startsWith('"') ? `"${sock}"` : sock;
			return !!sock && value.startsWith(wanted) && (value.length === wanted.length || /\s/.test(value[wanted.length]));
		});
	}
	return !quote && count === 1 && matched;
}

export function findStaleDaemonPids(rows: ProcessRow[], targetSockets: string[], opts: {
	selfPid?: number; platform?: NodeJS.Platform; binaryName?: string; subcommand?: string;
} = {}): number[] {
	const platform = opts.platform ?? process.platform;
	const base = platform === "win32" ? win32.basename : posix.basename;
	const name = (opts.binaryName ?? DAEMON_BINARY_NAME).toLowerCase().replace(/\.exe$/, "");
	const sub = (opts.subcommand ?? DAEMON_SUBCOMMAND).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const command = new RegExp(`\\s${sub}(?:\\s|$)`);
	const wrappers = /^(?:sh|bash|zsh|dash|fish|grep|ps|node|env|sudo|doas|nohup|xargs|cmd|powershell|pwsh|python[\d.]*|perl|ruby)(?:\.exe)?$/i;
	return [...new Set(rows.filter(({ pid, args }) => {
		if (!Number.isSafeInteger(pid) || pid <= 1 || pid === (opts.selfPid ?? process.pid)) return false;
		const m = command.exec(args);
		if (!m || /\s-(?:c|e|lc)(?:\s|$)/.test(args)) return false;
		const prefix = args.slice(0, m.index).trim();
		const exe = prefix.replace(/^(["'])(.*)\1$/, "$2");
		if (!exe || /["'`|;&<>\r\n]/.test(exe)) return false;
		if (wrappers.test(base(exe.split(/\s+/)[0]))) return false;
		if (prefix === exe && /\s+(?:[-/\\]|[a-z]:[\\/]|\.{1,2}[\\/])/i.test(exe)) return false;
		if (!posix.isAbsolute(exe) && !win32.isAbsolute(exe) && exe !== base(exe)) return false;
		const binary = base(exe).toLowerCase();
		return (binary === name || binary === `${name}.exe`) && hasTargetSocket(args.slice(m.index + m[0].length), targetSockets);
	}).map(({ pid }) => pid))].sort((a, b) => a - b);
}

/** 自定义依赖必须提供全部 IO，防止假进程列表意外落到真实 signal。 */
export interface ReapDeps {
	listProcesses: () => ProcessRow[] | Promise<ProcessRow[]>;
	signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => void | Promise<void>;
	isAlive: (pid: number) => boolean | Promise<boolean>;
	sleep: (ms: number) => Promise<void>;
	selfPid?: number;
	graceMs?: number;
	platform?: NodeJS.Platform;
}
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";

async function listSystemProcesses(): Promise<ProcessRow[]> {
	const windows = process.platform === "win32";
	const query = `Get-CimInstance Win32_Process -Filter "Name='${DAEMON_BINARY_NAME}' OR Name='${DAEMON_BINARY_NAME}.exe'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
	const args = windows ? ["-NoProfile", "-NonInteractive", "-Command", query] : ["-axo", "pid=,args="];
	const stdout = await new Promise<string>((resolve, reject) => {
		childProcess.execFile(windows ? "powershell.exe" : "ps", args, { timeout: 1200, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (error, out) => error ? reject(error) : resolve(out));
	});
	if (!windows) return parsePsOutput(stdout);
	const parsed = stdout.trim() ? JSON.parse(stdout) : [];
	return (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).flatMap((r) =>
		r && Number.isSafeInteger(r.ProcessId) && typeof r.CommandLine === "string" ? [{ pid: r.ProcessId, args: r.CommandLine }] : []);
}

export async function reapStaleDaemons(targetSockets: string[], deps?: ReapDeps, graceMs = 1500): Promise<{ reaped: number[]; failed: number[]; scanFailed?: boolean }> {
	const result: { reaped: number[]; failed: number[]; scanFailed?: boolean } = { reaped: [], failed: [] };
	if ((!deps && process.env.PIA_HOST_CONTROL_DRY_RUN === "1") || !targetSockets.length) return result;
	const d: ReapDeps = deps ?? {
		listProcesses: listSystemProcesses,
		signal: (pid, sig) => { process.kill(pid, sig); },
		isAlive: (pid) => {
			try { process.kill(pid, 0); return true; }
			catch (error) { if (errorCode(error) === "ESRCH") return false; throw error; }
		},
		sleep: delay,
	};
	let pids: number[];
	try { pids = findStaleDaemonPids(await d.listProcesses(), targetSockets, d); }
	catch (error) { console.warn("[host-control] 无法查询旧守护进程：", errorCode(error)); return { ...result, scanFailed: true }; }
	// 两个端点共用一个退出窗口。升级信号前再确认 PID 仍对应本目录，不动其他服务。
	let rescan: Promise<number[]> | undefined;
	await Promise.all(pids.map(async (pid) => {
		try {
			await d.signal(pid, "SIGTERM");
			let alive = await d.isAlive(pid);
			const grace = Math.max(0, d.graceMs ?? graceMs);
			for (let waited = 0; alive && waited < grace;) {
				const ms = Math.min(100, grace - waited);
				await d.sleep(ms);
				waited += ms;
				alive = await d.isAlive(pid);
			}
			if (alive) {
				rescan ??= Promise.resolve().then(() => d.listProcesses())
					.then((rows) => findStaleDaemonPids(rows, targetSockets, d))
					.catch((error) => { result.scanFailed = true; throw error; });
				if (!(await rescan).includes(pid)) {
					if (await d.isAlive(pid)) { result.failed.push(pid); return; }
				} else {
					await d.signal(pid, "SIGKILL");
					await d.sleep(100);
					if (await d.isAlive(pid)) {
						result.failed.push(pid);
						console.warn("[host-control] 旧守护进程仍未退出：", pid);
						return;
					}
				}
			}
			result.reaped.push(pid);
		} catch (error) {
			if (errorCode(error) === "ESRCH") result.reaped.push(pid);
			else { result.failed.push(pid); console.warn(`[host-control] 无法回收旧守护进程 ${pid}：`, errorCode(error)); }
		}
	}));
	result.reaped.sort((a, b) => a - b);
	result.failed.sort((a, b) => a - b);
	return result;
}
