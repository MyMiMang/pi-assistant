import { backend, engine as docker } from "./backend.ts";
import { imagePresent, installState } from "./image.ts";
import { containerName } from "./names.ts";
import { labelPorts } from "./network.ts";
import { desktopSettings, localImage } from "./settings.ts";
import { instanceResources as limaInstanceResources } from "./lima.ts";
import { checkDiskGrowOnly, resourceBounds, suggestResources } from "./resources.ts";

export interface DesktopStatus {
	/** 能不能启动（已开启 + 后端可用 + 镜像已下载） */
	available: boolean;
	reason?: string;
	/** 「给助理安装电脑」开关 */
	enabled: boolean;
	/** 镜像已下载 */
	installed: boolean;
	state: "none" | "stopped" | "starting" | "running";
	port?: number;
	/** 容器里浏览器调试端口（经 socat 转发）在宿主 127.0.0.1 上的映射 */
	cdpPort?: number;
	image: string;
	backend: string;
	install: ReturnType<typeof installState>;
	idleMinutes: number;
	/** 虚拟机 / 发行版后端（macOS Lima、Windows WSL）：运行时本身的状态与阶段说明，例如“正在启动虚拟机” */
	vm?: { running: boolean; phase: string; detail?: string };
	/** 这个助理用的电脑：shared = 和其他助理共用 */
	computer?: { id: string; shared: boolean; agents: { id: string; name: string }[] };
	/** 这个助理现在用的屏幕（main = 主屏幕）和这台电脑上的所有屏幕 */
	screen?: string;
	screens?: { key: string; label: string; agentId?: string; mine: boolean }[];
}

let availability: { ok: boolean; installed: boolean; reason?: string; at: number } | null = null;
export const resetAvailability = () => void (availability = null);
async function available() {
	if (availability && Date.now() - availability.at < 30_000) return availability;
	const d = await backend().detect();
	if (!d.ok) availability = { ok: false, installed: false, reason: d.reason, at: Date.now() };
	else {
		const installed = await imagePresent();
		availability = { ok: installed, installed, at: Date.now(), reason: installed ? undefined : "助理电脑还没下载完" };
	}
	return availability;
}
export const starting = new Set<string>();
export const desktopStarting = () => starting.size > 0;

/** 一台电脑（共用 / 单独）的状态 */
export async function computerStatus(agentId: string): Promise<DesktopStatus> {
	const s = desktopSettings();
	const common = { enabled: s.enabled, image: localImage(), backend: backend().id, install: installState(), idleMinutes: s.idleMinutes };
	if (!s.enabled) return { ...common, available: false, installed: false, state: "none", reason: "还没有安装助理电脑，去 设置 › 助理电脑 开启" };
	const a = await available();
	const base = { ...common, available: a.ok, installed: a.installed, reason: a.reason };
	if (!a.ok) return { ...base, state: "none" };
	if (backend().fixedPorts) {
		// 虚拟机关机时不为了查状态而开机：桌面一定是关着的
		const ph = backend().phase?.() ?? { phase: "idle" };
		const running = await backend().engineRunning();
		const vm = { running, phase: ph.phase, detail: ph.detail };
		if (!running) return { ...base, vm, state: starting.has(agentId) ? "starting" : "stopped" };
		Object.assign(base, { vm });
	}
	try {
		const { stdout } = await docker(["inspect", "-f", "{{.State.Running}} {{json .NetworkSettings.Ports}}", containerName(agentId)]);
		const out = String(stdout).trim();
		const running = out.split(" ")[0];
		const ports = JSON.parse(out.slice(running.length + 1) || "{}") as Record<string, { HostPort: string }[] | null>;
		const hp = (k: string) => (ports[k]?.[0]?.HostPort ? Number(ports[k]![0].HostPort) : undefined);
		if (starting.has(agentId)) return { ...base, state: "starting" };
		if (running !== "true") return { ...base, state: "stopped" };
		let port = hp("6080/tcp");
		let cdpPort = hp("9223/tcp");
		if (backend().fixedPorts && (!port || !cdpPort)) {
			const lp = new Map(await labelPorts(containerName(agentId)));
			port ??= lp.get(6080);
			cdpPort ??= lp.get(9223);
		}
		return { ...base, state: "running", port, cdpPort };
	} catch (e) {
		if (starting.has(agentId)) return { ...base, state: "starting" };
		const msg = String((e as { stderr?: string }).stderr ?? "");
		if (/No such object|No such container|no such container/i.test(msg)) return { ...base, state: "none" };
		return { ...base, state: "stopped" };
	}
}

/** 容器退出码的含义（给错误详情用；126/127 多半是镜像和本机架构不匹配或程序缺失） */
export function exitCodeMeaning(code: number): string {
	if (code === 126) return "程序无法执行（权限不足或二进制与本机 CPU 架构不匹配，如 Exec format error）";
	if (code === 127) return "找不到要运行的程序";
	if (code === 137) return "被强制结束（SIGKILL，常见于内存不足）";
	if (code === 139) return "程序崩溃（段错误）";
	if (code === 143) return "被正常结束（SIGTERM）";
	if (code > 128) return `被信号 ${code - 128} 结束`;
	if (code === 0) return "正常退出";
	return "程序出错退出";
}
export async function exitedMessage(name: string): Promise<string> {
	const code = await docker(["inspect", "--format", "{{.State.ExitCode}}", name], { timeout: 15_000 }).then(
		(r) => Number.parseInt(String(r.stdout).trim(), 10),
		() => Number.NaN,
	);
	const head = Number.isFinite(code) ? `助理电脑开机后又退出了（退出码 ${code}：${exitCodeMeaning(code)}）` : "助理电脑开机后又退出了";
	return `${head}\n${await logTail(name)}`;
}
export const logTail = (name: string) =>
	docker(["logs", "--tail", "40", name], { timeout: 15_000 }).then(
		(r) => `容器日志（末尾）：\n${String(r.stdout)}${String(r.stderr ?? "")}`.slice(-4000),
		(e) => `读取容器日志失败：${e instanceof Error ? e.message : e}`,
	);

/**
 * 虚拟机资源信息（只读，不开机）：用户选择、这台机器的建议值与可调范围、现有实例实际值。
 * 只有 macOS 自带虚拟机（Lima）能在这里调：Docker 由 Docker Desktop 管，WSL2 由 Windows 的 .wslconfig 管，
 * 在这些后端上显示“不可调”而不是假装能调。
 */
export function vmResourceInfo() {
	const b = backend();
	const supported = b.id === "lima";
	return {
		supported,
		choice: desktopSettings().resources,
		suggested: suggestResources(),
		bounds: resourceBounds(),
		applied: supported ? limaInstanceResources() : null,
		note: supported ? null : "只有 macOS 自带虚拟机（Lima）能在这里调 CPU / 内存 / 磁盘。用 Docker 时资源由 Docker Desktop 管，用 WSL2 时由 Windows 的 .wslconfig 管。",
	};
}
/** 用户选的磁盘比现有虚拟机小 → 中文错误（只扩不缩，避免重建丢数据） */
export const vmResourceDiskError = (choice: { diskGiB?: number }) => (backend().id === "lima" ? checkDiskGrowOnly(choice, limaInstanceResources()) : null);
/** 现有虚拟机的实际资源（校验时用来放行「保留现值」，不因宿主变小而阻止用户改其它字段） */
export const vmResourceApplied = () => (backend().id === "lima" ? limaInstanceResources() : null);
