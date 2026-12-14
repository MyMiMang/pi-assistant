import { createConnection, createServer } from "node:net";
import { backend, engine as docker } from "./backend.ts";
import { computerFor } from "./computers.ts";
import { containerName, LABEL } from "./names.ts";

/**
 * 桌面容器的网络参数：
 * - docker：随机宿主端口，只绑定 127.0.0.1
 * - 虚拟机（Lima）：宿主端口由我们挑 Mac 上空闲的，虚拟机里发布同号端口，Lima 转发到 Mac 的 127.0.0.1（虚拟机网络只有本机能到）
 * - host 网络（WSL）：发行版里的所有桌面共用一个网络，noVNC / 浏览器调试转发 / VNC / Chromium 调试端口和 X 显示器编号
 *   都由我们分配并经环境变量交给 start.sh；全部只监听 127.0.0.1，WSL 自动转发到 Windows 的 127.0.0.1
 * 端口都记在标签里（关机的容器也能读到，不依赖各引擎 inspect 格式的差异）
 */
export async function runNetArgs(cid: string): Promise<string[]> {
	const b = backend();
	if (b.hostNetwork) {
		const [novnc, cdpProxy, vnc, cdp] = await freePorts(4);
		const display = pickDisplay(await usedDisplays(containerName(cid)));
		return hostNetArgs({ novnc, cdpProxy, vnc, cdp, display });
	}
	if (b.fixedPorts) {
		const [vnc, cdp] = await freePorts(2);
		return ["-p", `0.0.0.0:${vnc}:6080`, "-p", `0.0.0.0:${cdp}:9223`, "--label", `${PORTS_LABEL}=6080:${vnc},9223:${cdp}`];
	}
	return ["-p", "127.0.0.1::6080", "-p", "127.0.0.1::9223"];
}
/** host 网络的 run 参数（纯函数，单测） */
export function hostNetArgs(p: { novnc: number; cdpProxy: number; vnc: number; cdp: number; display: number }) {
	const env = { DISPLAY_NUM: p.display, DISPLAY: `:${p.display}`, NOVNC_PORT: p.novnc, CDP_PROXY_PORT: p.cdpProxy, VNC_PORT: p.vnc, CDP_PORT: p.cdp, BIND_ADDR: "127.0.0.1" };
	return [
		"--network", "host",
		...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
		"--label", `${PORTS_LABEL}=6080:${p.novnc},9223:${p.cdpProxy},5900:${p.vnc},9222:${p.cdp}`,
		"--label", `${DISPLAY_LABEL}=${p.display}`,
	];
}
/** 选一个其他桌面没用的 X 显示器编号（host 网络下 X 的抽象套接字按编号区分，必须错开），从 10 开始 */
export function pickDisplay(used: Set<number>) {
	for (let d = 10; d < 1000; d++) if (!used.has(d)) return d;
	throw new Error("没有可用的显示器编号");
}
async function usedDisplays(except: string): Promise<Set<number>> {
	const out = new Set<number>();
	try {
		const { stdout } = await docker(["ps", "-a", "--filter", `label=${LABEL}`, "--format", "{{.Names}}"]);
		for (const n of String(stdout).split("\n").map((x) => x.trim()).filter((x) => x && x !== except)) {
			const v = Number((await containerLabels(n))[DISPLAY_LABEL]);
			if (v > 0) out.add(v);
		}
	} catch {}
	return out;
}
/** 一次挑多个互不相同的空闲端口 */
async function freePorts(n: number) {
	const out: number[] = [];
	while (out.length < n) {
		const p = await freePort();
		if (!out.includes(p)) out.push(p);
	}
	return out;
}
export const DISPLAY_LABEL = "pia.display";
export async function containerLabels(name: string): Promise<Record<string, string>> {
	try {
		const { stdout } = await docker(["inspect", "-f", "{{json .Config.Labels}}", name]);
		return (JSON.parse(String(stdout)) ?? {}) as Record<string, string>;
	} catch {
		return {};
	}
}
/** 容器里 Chromium 调试端口（host 网络的桌面各不相同，其余是 9222） */
export async function innerCdpPort(name: string) {
	return new Map(await labelPorts(name)).get(9222) ?? 9222;
}

class DesktopNotReady extends Error {}
/**
 * 桌面就绪检查（一次 docker exec）：X 服务器能连上、窗口管理器（xfwm4）和桌面（xfdesktop）在跑、
 * VNC（5900）和 noVNC（6080）在监听、cua-driver 守护进程在跑，且整屏截图不是纯色（标准差 > 0.01）。
 * 输出 “ok <标准差>” 或 “wait <原因>”。
 */
export const READY_PROBE = [
	'export DISPLAY=":${DISPLAY_NUM:-1}"',
	"xdpyinfo >/dev/null 2>&1 || { echo 'wait X'; exit 0; }",
	"pgrep -x xfwm4 >/dev/null || { echo 'wait 窗口管理器'; exit 0; }",
	"pgrep -x xfdesktop >/dev/null || { echo 'wait 桌面'; exit 0; }",
	"(exec 3<>/dev/tcp/127.0.0.1/${VNC_PORT:-5900}) 2>/dev/null || { echo 'wait VNC'; exit 0; }",
	"(exec 3<>/dev/tcp/127.0.0.1/${NOVNC_PORT:-6080}) 2>/dev/null || { echo 'wait noVNC'; exit 0; }",
	"pgrep -f 'cua-driver serve' >/dev/null || { echo 'wait cua-driver'; exit 0; }",
	"sd=$(import -window root -colorspace gray -format '%[fx:standard_deviation]' info: 2>/dev/null)",
	"awk -v s=\"${sd:-0}\" 'BEGIN{ if (s+0 > 0.01) print \"ok \" s; else print \"wait 屏幕还是空白\" }'",
].join("; ");
export function parseReadyProbe(out: string): { ready: boolean; reason: string } {
	const line = out.trim().split("\n").pop() ?? "";
	return line.startsWith("ok") ? { ready: true, reason: line } : { ready: false, reason: line.replace(/^wait\s*/, "") || "未知" };
}
export async function probeComputer(cid: string) {
	try {
		const { stdout } = await docker(["exec", containerName(cid), "bash", "-c", READY_PROBE], { timeout: 15_000 });
		return parseReadyProbe(String(stdout));
	} catch (e) {
		return { ready: false, reason: e instanceof Error ? e.message.slice(0, 200) : String(e) };
	}
}
export const probeDesktop = (agentId: string) => probeComputer(computerFor(agentId));
/** 等到桌面真正可用（默认最多 60 秒） */
export async function waitComputerReady(cid: string, timeoutMs = 60_000) {
	const end = Date.now() + timeoutMs;
	let last = "";
	while (Date.now() < end) {
		const r = await probeComputer(cid);
		if (r.ready) return;
		last = r.reason;
		await new Promise((res) => setTimeout(res, 500));
	}
	throw new DesktopNotReady(`助理电脑桌面没有准备好（${last}）`);
}
export const waitDesktopReady = (agentId: string, timeoutMs = 60_000) => waitComputerReady(computerFor(agentId), timeoutMs);
/** Mac 上一个空闲的 127.0.0.1 端口 */
export function freePort(): Promise<number> {
	return new Promise((res, rej) => {
		const srv = createServer();
		srv.unref();
		srv.on("error", rej);
		srv.listen(0, "127.0.0.1", () => {
			const p = (srv.address() as { port: number }).port;
			srv.close(() => res(p));
		});
	});
}
/** 宿主端口现在能不能被我们用（没被别的程序占） */
function portFree(port: number): Promise<boolean> {
	return new Promise((res) => {
		const srv = createServer();
		srv.once("error", () => res(false));
		srv.listen(port, "127.0.0.1", () => srv.close(() => res(true)));
	});
}
export function reachable(port: number, timeout = 1500): Promise<boolean> {
	return new Promise((res) => {
		const s = createConnection({ host: "127.0.0.1", port, timeout });
		s.once("connect", () => (s.destroy(), res(true)));
		s.once("error", () => res(false));
		s.once("timeout", () => (s.destroy(), res(false)));
	});
}
const PORTS_LABEL = "pia.ports";
/** 容器标签里记的端口映射：[[容器端口, 宿主端口]] */
export async function labelPorts(name: string): Promise<[number, number][]> {
	const v = (await containerLabels(name))[PORTS_LABEL] ?? "";
	return v.split(",").map((x) => x.split(":").map(Number) as [number, number]).filter(([a, b]) => a > 0 && b > 0);
}
export async function boundPortsFree(name: string) {
	{
		const ports = (await labelPorts(name)).map(([, h]) => h);
		if (!ports.length) return false;
		for (const p of ports) if (!(await portFree(p))) return false;
		return true;
	}
}

export async function containerImage(name: string) {
	try {
		const { stdout } = await docker(["inspect", "-f", "{{.Config.Image}}", name]);
		return String(stdout).trim();
	} catch {
		return "";
	}
}

export async function hasPort(name: string, port: string) {
	try {
		const { stdout } = await docker(["inspect", "-f", "{{json .HostConfig.PortBindings}}", name]);
		return port in (JSON.parse(String(stdout)) ?? {});
	} catch {
		return false;
	}
}
