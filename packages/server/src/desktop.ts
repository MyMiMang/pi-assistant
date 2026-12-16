/**
 * 助理电脑（sandbox desktop）：共用一个容器引擎（见 desktop/backend.ts）。
 * 默认所有助理共用一台电脑（容器 pia-desk-shared，家目录卷 pia-home-shared：同样的文件、浏览器登录状态、已装的应用）；
 * 选了“单独的电脑”的助理有自己的容器 / 家目录卷（按助理 id 命名，和旧版一样）。DESIGN §15.4。
 * 同一台电脑里每个助理可以有自己的屏幕（pia-screen：独立 X 显示器 + VNC + cua-driver 守护进程），默认大家在主屏幕上；
 * 浏览器是一个共用的 Chromium（主屏幕上，一个用户目录 → 共用 cookie），每个助理只操作自己的标签页。
 * 家目录是持久化卷，登录态长期保留。noVNC 端口只绑定到 127.0.0.1，由 pi-assistant-server 鉴权后反向代理（按 token 选屏幕）。
 */
import { backend, engine, engineCommand } from "./desktop/backend.ts";
import { IdleTracker } from "./desktop/idle.ts";
import { installState, startInstall } from "./desktop/image.ts";
import { computerFor, describeScreens, isSharedComputer, MAIN, mainScreenDecision, ownScreenKey, screenTransaction, SHARED, type Lease } from "./desktop/computers.ts";
import { containerName, LABEL, labelValues, volumeName } from "./desktop/names.ts";
import { desktopSettings, localImage, setSeparate } from "./desktop/settings.ts";
import { agentName, agentsOn, mergeVolumes, migrateLegacy } from "./desktop/volumes.ts";
import { closeBrowserGracefully } from "./desktop/browser.ts";
import { computerStatus, exitedMessage, logTail, resetAvailability, starting, type DesktopStatus } from "./desktop/status.ts";
import { boundPortsFree, containerImage, containerLabels, DISPLAY_LABEL, freePort, hasPort, labelPorts, probeComputer, reachable, runNetArgs, waitComputerReady } from "./desktop/network.ts";

export { agentsOn, hasSeparateData, MERGE_SCRIPT, migrateLegacy } from "./desktop/volumes.ts";
export { ensureDesktopBrowser, desktopChromiumArgs, DESKTOP_CHROMIUM_ARGS } from "./desktop/browser.ts";
export { desktopStarting, exitCodeMeaning, resetAvailability, vmResourceApplied, vmResourceDiskError, vmResourceInfo, type DesktopStatus } from "./desktop/status.ts";
export { freePort, hostNetArgs, parseReadyProbe, pickDisplay, probeDesktop, reachable, READY_PROBE, waitDesktopReady } from "./desktop/network.ts";

const docker = engine;
/** 这个助理用的电脑的容器名（共用电脑 = pia-desk-shared） */
export const containerOf = (agentId: string) => containerName(computerFor(agentId));
export { computerFor, SHARED };

/** 某个助理看到的状态：它的电脑的状态 + 它的屏幕 */
export async function desktopStatus(agentId: string): Promise<DesktopStatus> {
	const cid = computerFor(agentId);
	const st = await computerStatus(cid);
	const agents = isSharedComputer(cid) ? agentsOn(cid).map((id) => ({ id, name: agentName(id) })) : [{ id: agentId, name: agentName(agentId) }];
	const out: DesktopStatus = { ...st, computer: { id: cid, shared: isSharedComputer(cid), agents } };
	if (st.state === "running") {
		const scr = await screensOf(cid);
		const mine = screenOf(agentId);
		out.screen = mine;
		out.screens = scr.map((x) => ({ key: x.key, agentId: x.agentId, mine: x.key === mine, label: x.key === MAIN ? "主屏幕" : `${x.agentId ? agentName(x.agentId) : x.key} 的屏幕` }));
	}
	return out;
}
const inflight = new Map<string, Promise<DesktopStatus>>();
/** 按需启动（打开「电脑」标签 / 助理要用电脑工具时调用）：启动这个助理用的电脑；同一台电脑并发调用只启动一次 */
export async function startDesktop(agentId: string): Promise<DesktopStatus> {
	const cid = computerFor(agentId);
	await startComputer(cid);
	touchAgent(agentId);
	return desktopStatus(agentId);
}
function startComputer(cid: string): Promise<DesktopStatus> {
	const cur = inflight.get(cid);
	if (cur) return cur;
	const p = doStart(cid).finally(() => (inflight.delete(cid), starting.delete(cid), notify(cid)));
	inflight.set(cid, p);
	return p;
}
/** 状态变了：通知用这台电脑的所有助理的界面 */
function notify(cid: string) {
	if (!onChange) return;
	if (isSharedComputer(cid)) for (const id of agentsOn(cid)) onChange(id);
	else onChange(cid);
}
async function doStart(cid: string): Promise<DesktopStatus> {
	const st = await computerStatus(cid);
	if (!st.available) throw new Error(st.reason);
	if (st.state === "running") return (idle.touch(cid), st);
	starting.add(cid);
	notify(cid);
	await backend().ensureEngine();
	await migrateLegacy().catch((e) => console.warn(`[desktop] 旧版数据检查失败：${e instanceof Error ? e.message : e}`));
	const fixed = !!backend().fixedPorts;
	if (fixed) {
		// 虚拟机刚开机：重新看一次容器在不在
		starting.delete(cid);
		const again = await computerStatus(cid);
		starting.add(cid);
		if (again.state === "running" && again.port) return (starting.delete(cid), idle.touch(cid), again);
		st.state = again.state === "none" ? "none" : "stopped";
	}
	const name = containerName(cid);
	// 旧版容器没有发布浏览器调试端口 / 镜像版本变了 / （虚拟机后端）上次的宿主端口现在被 Mac 上别的程序占了：
	// 删掉容器重建（家目录在独立卷里，登录态不受影响）
	const hostNet = !!backend().hostNetwork;
	if (st.state !== "none" && (!(fixed ? (await labelPorts(name)).length === (hostNet ? 4 : 2) : await hasPort(name, "9223/tcp")) || (await containerImage(name)) !== localImage() || (fixed && !(await boundPortsFree(name))))) {
		await docker(["rm", "-f", name]).catch(() => {});
		st.state = "none";
	}
	forgetScreens(cid); // 开机后只有主屏幕
	if (st.state === "stopped") await docker(["start", name]);
	if (st.state === "none") {
		// 不设 --restart：空闲关机后不会被引擎自动拉起，下次按需再启动。共用电脑多给一些资源（几个助理同时用）
		const res = isSharedComputer(cid) ? ["--cpus", "4", "--memory", "6g"] : ["--cpus", "2", "--memory", "3g"];
		await docker(["run", "-d", "--name", name, "--shm-size", "2g", "--log-opt", "max-size=10m", "--log-opt", "max-file=2", ...res, ...(await runNetArgs(cid)), "-v", `${volumeName(cid)}:/home/agent`, "--label", `${LABEL}=${cid}`, localImage()], { timeout: 120_000 });
	}
	starting.delete(cid);
	return await waitStarted(cid, name, fixed);
}

/**
 * 等新开机的电脑真正可用。不靠 `logs --since`（虚拟机里的时钟可能和 Mac 差几秒到几分钟，会一直等不到 “ready”），
 * 直接探测桌面（VNC / noVNC / cua-driver / 屏幕非空白）。超时按进度算：每有新进展就再给 90 秒，总共最多 10 分钟；
 * 只有长时间卡在同一步才算超时，错误第一行是中文摘要，后面附卡住的步骤和容器日志末尾。
 */
async function waitStarted(cid: string, name: string, fixed: boolean): Promise<DesktopStatus> {
	const t0 = Date.now();
	const HARD = 10 * 60_000;
	let deadline = t0 + 120_000;
	let step = "等容器运行";
	const progress = (s: string) => {
		if (s !== step) (step = s), (deadline = Math.min(t0 + HARD, Math.max(deadline, Date.now() + 90_000)));
	};
	while (Date.now() < deadline) {
		const s = await computerStatus(cid);
		if (s.state === "running" && s.port) {
			const r = await probeComputer(cid);
			if (r.ready && (!fixed || (await reachable(s.port)))) {
				readyOnce.add(cid);
				return (idle.touch(cid), await computerStatus(cid));
			}
			progress(r.ready ? "等端口转发到本机" : r.reason);
		} else if (s.state === "stopped" || s.state === "none") {
			throw new Error(await exitedMessage(name));
		}
		await new Promise((r) => setTimeout(r, 700));
	}
	throw new Error(`助理电脑启动超时（卡在：${step}），可以再点一次开机\n已等 ${Math.round((Date.now() - t0) / 1000)} 秒，卡在：${step}\n${await logTail(name)}`);
}

/** 开 / 关“单独的电脑”。关掉时数据保留（以后再开回来还在），可以用 mergeIntoShared 合并到共用电脑 */
export async function setSeparateComputer(agentId: string, on: boolean) {
	const before = computerFor(agentId);
	setSeparate(agentId, on);
	const after = computerFor(agentId);
	if (before !== after) {
		invalidateScreen(agentId);
		// 离开原来的电脑：释放在那台电脑上的屏幕、记录
		await releaseScreen(agentId, before).catch(() => {});
		mainLease.get(before)?.agentId === agentId && mainLease.delete(before);
		if (!isSharedComputer(before)) await stopComputer(before);
		notify(before);
		notify(after);
	}
	return desktopStatus(agentId);
}

export async function mergeIntoShared(agentId: string, busy: (agentId: string) => boolean) {
	const result = await mergeVolumes(agentId, busy, stopComputer);
	notify(SHARED);
	onChange?.(agentId);
	return result;
}

/** 「电脑」标签里的关机：这个助理用的电脑（共用电脑会影响所有用它的助理，界面上会提示） */
export async function stopDesktop(agentId: string) {
	await stopComputer(computerFor(agentId));
	return desktopStatus(agentId);
}
async function stopComputer(cid: string) {
	// 先让浏览器正常退出（把 cookie / 登录状态写到磁盘），再关容器：直接 docker stop（或 SIGTERM）会丢掉最近的登录
	await closeBrowserGracefully(cid).catch(() => {});
	await docker(["stop", "-t", "5", containerName(cid)]).catch(() => {});
	readyOnce.delete(cid);
	idle.forget(cid);
	forgetScreens(cid);
	mainLease.delete(cid);
	await stopEngineIfIdle();
	notify(cid);
}

/** 当前桌面后端类型（docker / lima / wsl）；基准测试的助理电脑 fixture 网关按它推断 guest 可达别名。 */
export const desktopRuntimeKind = (): "docker" | "lima" | "wsl" => backend().id;

/** 正在运行的我们自己的电脑（按 pia.agent 标签过滤） → 电脑 id 列表（shared 或助理 id） */
export async function runningDesktops(): Promise<string[]> {
	// 虚拟机关机：一定没有在跑的桌面（不为了查询而开机）
	if (backend().fixedPorts && !(await backend().engineRunning())) return [];
	// {{.Labels}} 是 docker / podman / nerdctl 都支持的格式（k=v,k2=v2）
	const { stdout } = await docker(["ps", "--filter", `label=${LABEL}`, "--format", "{{.Labels}}"]);
	return labelValues(String(stdout), LABEL).filter((v) => v !== "merge");
}
async function allDesktops(): Promise<string[]> {
	if (backend().fixedPorts && !(await backend().engineRunning())) return [];
	const { stdout } = await docker(["ps", "-a", "--filter", `label=${LABEL}`, "--format", "{{.Names}}"]);
	return String(stdout).split("\n").map((s) => s.trim()).filter(Boolean);
}
async function stopEngineIfIdle() {
	try {
		if (!(await runningDesktops()).length) await backend().stopEngine();
	} catch {}
}

/** 关掉开关时：关机（全部电脑 + 虚拟机），登录状态保留 */
export async function shutdownAll() {
	try {
		for (const id of await runningDesktops()) await docker(["stop", "-t", "3", containerName(id)]).catch(() => {});
	} catch {}
	screens.clear();
	agentScreen.clear();
	mainLease.clear();
	await backend().stopEngine().catch(() => {});
}
/** 删除虚拟机和镜像释放空间：删我们的容器、家目录卷（登录状态清掉）、镜像，最后删虚拟机/发行版 */
export async function purgeAll() {
	await shutdownAll();
	const names = await allDesktops().catch(() => [] as string[]);
	for (const n of names) await docker(["rm", "-f", n]).catch(() => {});
	const { stdout } = await docker(["volume", "ls", "--filter", "name=pia-home-", "--format", "{{.Name}}"]).catch(() => ({ stdout: "" }));
	const vols = String(stdout).split("\n").map((s) => s.trim()).filter((v) => /^pia-home-/.test(v));
	if (vols.length) await docker(["volume", "rm", ...vols]).catch(() => {});
	await docker(["image", "rm", localImage()]).catch(() => {});
	await backend().destroyEngine().catch(() => {});
	resetAvailability();
}

// ---------------------------------------------------------------- 屏幕：同一台电脑里每个助理可以有自己的屏幕
interface Screen {
	key: string;
	display: number;
	port?: number;
	agentId?: string;
}
/** 电脑 id → 屏幕（不含主屏幕）；开机 / 关机时清空。服务重启后从容器里的 pia-screen ls 恢复 */
const screens = new Map<string, Map<string, Screen>>();
/** 助理 → 它在自己电脑上用的屏幕（没有 = 主屏幕） */
const agentScreen = new Map<string, string>();
// 切换前批准的坐标和元素不能在另一块屏幕上使用；浏览器自己的暂停代次不受切屏影响。
const screenEpoch = new Map<string, number>();
const invalidateScreen = (id: string) => screenEpoch.set(id, (screenEpoch.get(id) ?? 0) + 1);
function clearScreen(id: string) {
	if (agentScreen.delete(id)) invalidateScreen(id);
}
/** 电脑 id → 最近在主屏幕上操作的助理 */
const mainLease = new Map<string, Lease>();
/** 助理最近一次用电脑的时间（自己的屏幕空闲了自动收回） */
const agentLastUse = new Map<string, number>();
export const touchAgent = (agentId: string) => (agentLastUse.set(agentId, Date.now()), idle.touch(computerFor(agentId)));
function forgetScreens(cid: string) {
	const m = screens.get(cid);
	screens.delete(cid);
	for (const s of m?.values() ?? []) if (s.agentId) clearScreen(s.agentId);
	for (const id of [...agentScreen.keys()]) if (computerFor(id) === cid) clearScreen(id);
}
export const screenOf = (agentId: string) => agentScreen.get(agentId) ?? MAIN;
const ownerOfKey = (cid: string, key: string) => (isSharedComputer(cid) ? agentsOn(cid) : [cid]).find((id) => ownScreenKey(id) === key);
/** 这台电脑上的屏幕（主屏幕 + 现有的）；内存里没有记录时从容器里恢复 */
function screensOf(cid: string) {
	return screenTransaction(cid, () => loadScreens(cid));
}
async function assignScreen(cid: string, agentId: string, key: string) {
	await docker(["exec", containerName(cid), "pia-screen", "assign", safeKey(agentId), key], { timeout: 10_000 });
	if (computerFor(agentId) !== cid) throw new Error("助理已切换电脑，请重新观察");
	if (agentScreen.get(agentId) !== key) invalidateScreen(agentId);
	agentScreen.set(agentId, key);
}
async function loadScreens(cid: string): Promise<Screen[]> {
	let m = screens.get(cid);
	if (!m) {
		m = new Map();
		// ls 失败不能当成「没有屏幕」，否则会重用仍在占用的端口。
		const { stdout } = await docker(["exec", containerName(cid), "pia-screen", "ls"], { timeout: 10_000 });
		for (const line of String(stdout).split("\n")) {
			const [key, d, port] = line.trim().split(/\s+/);
			if (!key || key === MAIN) continue;
			const agentId = ownerOfKey(cid, key);
			m.set(key, { key, display: Number(d), port: Number(port), agentId });
			if (agentId) await assignScreen(cid, agentId, key);
		}
		screens.set(cid, m);
	}
	return [{ key: MAIN, display: -1 }, ...m.values()];
}
/** 主屏幕的显示器编号（host 网络的电脑各不相同，其余是 1） */
async function mainDisplay(cid: string) {
	return Number((await containerLabels(containerName(cid)))[DISPLAY_LABEL]) || 1;
}
/** 这个助理的屏幕的显示器编号 */
export async function displayOf(agentId: string) {
	const cid = computerFor(agentId);
	await screensOf(cid);
	const key = screenOf(agentId);
	const s = screens.get(cid)?.get(key);
	if (key !== MAIN && !s) throw new Error("指定的屏幕已失效，不能改用主屏幕");
	return s ? s.display : mainDisplay(cid);
}
/** 给这个助理开一块自己的屏幕（同一台电脑、同一个家目录），之后它的 cua 操作、截图都在这块屏幕上 */
export async function ensureOwnScreen(agentId: string): Promise<Screen> {
	const cid = computerFor(agentId);
	return screenTransaction(cid, () => allocateScreen(cid, agentId));
}
async function allocateScreen(cid: string, agentId: string): Promise<Screen> {
	const st = await computerStatus(cid);
	if (st.state !== "running") throw new Error("助理电脑没有运行");
	await loadScreens(cid);
	const key = ownScreenKey(agentId);
	const m = screens.get(cid)!;
	const cur = m.get(key);
	if (cur) {
		await assignScreen(cid, agentId, key);
		return cur;
	}
	// VNC 端口：host 网络（WSL）的电脑共用一个网络，由我们挑空闲的；其他情况在容器自己的网络里，按顺序取
	const used = new Set([...m.values()].map((s) => s.display));
	const taken = new Set([...m.values()].map((x) => x.port));
	let port = 5910;
	while (taken.has(port)) port++;
	if (backend().hostNetwork) port = await freePort();
	let display: number;
	try {
		const { stdout } = await docker(["exec", containerName(cid), "pia-screen", "add", key, String(port)], { timeout: 30_000 });
		display = Number(String(stdout).trim().split("\n").pop());
		if (!Number.isSafeInteger(display) || display <= 0 || used.has(display)) throw new Error("新屏幕没有启动起来");
		if (screens.get(cid) !== m) throw new Error("电脑已重启，请重新观察");
		await assignScreen(cid, agentId, key);
	} catch (error) {
		// add 可能在超时后成功；保留容器实况，下一次重新枚举，不能猜测端口未被占用。
		screens.delete(cid);
		throw error;
	}
	const s: Screen = { key, display, port, agentId };
	m.set(key, s);
	if (mainLease.get(cid)?.agentId === agentId) mainLease.delete(cid);
	notify(cid);
	return s;
}
/** 容器里 pia-screen / pia-cua-mcp 用的助理名（只留安全字符） */
const safeKey = (agentId: string) => agentId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "agent";
/** 删除助理：关掉它在共用电脑上的屏幕；单独的电脑关机并从列表里去掉（家目录卷和以前一样保留） */
export async function forgetAgentComputer(agentId: string) {
	const cid = computerFor(agentId);
	await releaseScreen(agentId, cid).catch(() => {});
	if (mainLease.get(cid)?.agentId === agentId) mainLease.delete(cid);
	agentLastUse.delete(agentId); paused.delete(agentId); pauseGeneration.delete(agentId); screenEpoch.delete(agentId);
	if (!isSharedComputer(cid)) {
		await stopComputer(cid).catch(() => {});
		setSeparate(agentId, false);
	}
}
/** 回到主屏幕：关掉这个助理自己的屏幕（上面的窗口会关掉） */
export async function releaseScreen(agentId: string, cid = computerFor(agentId)) {
	return screenTransaction(cid, async () => {
		const key = agentScreen.get(agentId);
		if (!key) return;
		await docker(["exec", containerName(cid), "pia-screen", "rm", key], { timeout: 15_000 });
		clearScreen(agentId);
		screens.get(cid)?.delete(key);
		notify(cid);
	});
}
/**
 * 会改变屏幕的电脑动作执行前（ext-computer 的 before）：主屏幕最近被另一个还在工作的助理用着 → 给这个助理开自己的屏幕，
 * 拦下这次动作让它先看新屏幕（之前算好的坐标 / 窗口在新屏幕上不成立）。单独的电脑只有它自己，不用管。
 */
export async function beforeComputerAction(agentId: string, busy: (agentId: string) => boolean): Promise<string | null> {
	touchAgent(agentId);
	const cid = computerFor(agentId);
	if (!isSharedComputer(cid)) return null;
	return screenTransaction(cid, async () => {
		await loadScreens(cid);
		if (computerFor(agentId) !== cid) throw new Error("助理已切换电脑，请重新观察");
		if (screenOf(agentId) !== MAIN) return null;
		const lease = mainLease.get(cid);
		if (mainScreenDecision(agentId, lease, Date.now(), busy) === "ok") {
			mainLease.set(cid, { agentId, at: Date.now() });
			return null;
		}
		await allocateScreen(cid, agentId);
		return `主屏幕现在正被「${agentName(lease!.agentId)}」操作，为了不抢鼠标键盘，已经给你开了一块自己的屏幕（同一台电脑：同样的文件、浏览器登录状态和已装的应用）。这次操作没有执行：先用 computer_screenshot 看看新屏幕，再在新屏幕上重新打开需要的应用继续。顺便告诉用户你换到了自己的屏幕。`;
	});
}
/** computer_screen 工具 */
export function screenTools(agentId: string) {
	const list = async () => {
		const cid = computerFor(agentId);
		const scr = await screensOf(cid);
		const head = isSharedComputer(cid) ? `你在用共用电脑（${agentsOn(cid).map(agentName).join("、")} 共用文件和登录状态）。` : "你在用自己单独的电脑。";
		return `${head}\n屏幕：\n${describeScreens(scr, agentId, screenOf(agentId), agentName)}`;
	};
	return {
		list,
		own: async () => {
			if (!isSharedComputer(computerFor(agentId))) return "你在用自己单独的电脑，主屏幕只有你在用，不需要另开屏幕。";
			await ensureOwnScreen(agentId);
			return `已切换到你自己的屏幕。之后的电脑操作和截图都在这块屏幕上（共用浏览器的窗口还在主屏幕上，浏览器操作照常用 browser_* 工具）。先用 computer_screenshot 看看。\n${await list()}`;
		},
		main: async () => {
			await releaseScreen(agentId);
			return `已回到主屏幕。\n${await list()}`;
		},
		separate: async (on: boolean, reason: string) => {
			if (on === !isSharedComputer(computerFor(agentId))) return on ? "你已经在用单独的电脑。" : "你已经在用共用电脑。";
			console.log(`[desktop] ${agentId} ${on ? "开启" : "关闭"}单独的电脑：${reason}`);
			await setSeparateComputer(agentId, on);
			return on
				? "已为你开启“单独的电脑”（自己的家目录和登录状态，和其他助理完全分开）。从用户的下一条消息开始生效；告诉用户你这样做的原因。之前在共用电脑里的登录状态在单独的电脑里没有，需要时重新登录。"
				: "已改回共用电脑（从下一条消息开始生效）。单独电脑里的数据保留着，用户可以在 设置 › 助理电脑 里合并到共用电脑。";
		},
	};
}

// ---------------------------------------------------------------- 按需启停：空闲自动关机（按电脑计时）
export const idle = new IdleTracker();
let vmIdleSince = 0;
const installBusy = () => installState().phase === "downloading";
let onChange: ((agentId: string) => void) | null = null;
/** 电脑忙：用它的任何一个助理在跑任务 */
const computerBusy = (busy: (agentId: string) => boolean) => (cid: string) => (isSharedComputer(cid) ? agentsOn(cid) : [cid]).some(busy);
export interface IdleWatcherDeps {
	busy: (agentId: string) => boolean;
	changed: (agentId: string) => void;
	intervalMs?: number;
	/** 以下可选参数供单测注入假时钟 / 假后端，不真睡眠、不碰真虚拟机 */
	now?: () => number;
	tracker?: IdleTracker;
	running?: () => Promise<string[]>;
	stop?: (cid: string) => Promise<void>;
	release?: (agentId: string) => Promise<void>;
	engineRunning?: () => Promise<boolean>;
	stopEngine?: () => Promise<void>;
	fixedPorts?: boolean;
	settings?: () => { enabled: boolean; idleMinutes: number };
}
/** main/http 启动时调用：每 30 秒检查一次；busy 由 runtime 提供（对话/后台任务/定时任务在跑）。返回 { stop, tick } 方便单测手动推进 */
export function startIdleWatcher(opts: IdleWatcherDeps) {
	onChange = opts.changed;
	const now = opts.now ?? Date.now;
	const tracker = opts.tracker ?? idle;
	const listRunning = opts.running ?? runningDesktops;
	const stopOne = opts.stop ?? stopComputer;
	const release = opts.release ?? releaseScreen;
	const engineRunning = opts.engineRunning ?? (() => backend().engineRunning());
	const stopEngine = opts.stopEngine ?? (() => backend().stopEngine());
	const fixedPorts = opts.fixedPorts ?? backend().fixedPorts === true;
	const readSettings = opts.settings ?? (() => {
		const s = desktopSettings();
		return { enabled: s.enabled, idleMinutes: s.idleMinutes };
	});
	const tick = async () => {
		const s = readSettings();
		if (!s.enabled || !s.idleMinutes) return;
		let running: string[];
		try {
			running = await listRunning();
		} catch {
			return;
		}
		// 虚拟机开着但一个桌面都没在跑（例如 App 重启前留下的、下载完镜像后的）：同样空闲时间后关掉虚拟机
		if (!running.length && !starting.size && fixedPorts) {
			if (!(await engineRunning())) vmIdleSince = 0;
			else if (!vmIdleSince) vmIdleSince = now();
			else if (now() - vmIdleSince >= s.idleMinutes * 60_000 && !installBusy()) {
				console.log(`[desktop] 虚拟机空闲超过 ${s.idleMinutes} 分钟，关机`);
				vmIdleSince = 0;
				await stopEngine().catch(() => {});
				opts.changed("");
			}
		} else vmIdleSince = 0;
		// 自己的屏幕：这个助理空闲超过设定时间就收回（电脑本身可能还有别的助理在用）
		for (const [agentId] of [...agentScreen]) {
			const last = agentLastUse.get(agentId) ?? 0;
			if (!opts.busy(agentId) && now() - last >= s.idleMinutes * 60_000) {
				console.log(`[desktop] ${agentId} 自己的屏幕空闲超过 ${s.idleMinutes} 分钟，收回`);
				await release(agentId).catch(() => {});
			}
		}
		for (const cid of tracker.due(running.filter((r) => !starting.has(r)), computerBusy(opts.busy), s.idleMinutes)) {
			console.log(`[desktop] ${cid === SHARED ? "共用电脑" : cid} 空闲超过 ${s.idleMinutes} 分钟，自动关机`);
			await stopOne(cid);
		}
	};
	const t = setInterval(() => void tick(), opts.intervalMs ?? 30_000);
	t.unref();
	return { stop: () => clearInterval(t), tick };
}
export { startInstall };

/** 这个助理的屏幕的整屏截图（PNG），给模型“看屏幕”或给手机推送扫码画面。 */
export async function screenshotDesktop(agentId: string, screenKey?: string): Promise<Buffer> {
	const cid = computerFor(agentId);
	// 刚开机（或别处启动）时先确认桌面已画出来，避免返回几百字节的纯色图
	if (!readyOnce.has(cid)) {
		await waitComputerReady(cid, 30_000).catch(() => {});
		readyOnce.add(cid);
	}
	let display: number;
	if (screenKey && screenKey !== screenOf(agentId)) {
		await screensOf(cid);
		const s = screens.get(cid)?.get(screenKey);
		if (!s && screenKey !== MAIN) throw new Error("指定屏幕不存在，不能改用主屏幕");
		display = s ? s.display : await mainDisplay(cid);
	} else display = await displayOf(agentId);
	const { stdout } = await docker(["exec", "-e", `DISPLAY=:${display}`, containerName(cid), "import", "-window", "root", "png:-"], { encoding: "buffer", timeout: 15_000 });
	touchAgent(agentId);
	return stdout as unknown as Buffer;
}
/** 本次服务运行期间确认过就绪的电脑（关机时清掉） */
const readyOnce = new Set<string>();
export const forgetReady = (agentId: string) => readyOnce.delete(computerFor(agentId));

/**
 * cua-driver 的 MCP stdio 命令：在这个助理用的电脑里运行中继 pia-cua-mcp，它按助理当前的屏幕连对应的 cua-driver 守护进程，
 * 换屏幕时自动切换（对 Pi 透明）。
 */
export function cuaMcpCommand(agentId: string): { command: string; args: string[] } {
	return engineCommand(["exec", "-i", containerOf(agentId), "pia-cua-mcp", safeKey(agentId)]);
}

// ---------------------------------------------------------------- 实时画面一次性票据（用于 WebSocket 代理）
export { _desktopTicketCount, issueTicket, useTicket } from "./desktop/tickets.ts";
export async function viewToken(agentId: string, screen?: string) {
	const cid = computerFor(agentId), scr = await screensOf(cid), want = screen ?? screenOf(agentId);
	if (!scr.some((s) => s.key === want)) throw new Error("指定屏幕已失效，请重新选择");
	return want;
}
/** 有人在看某个助理的电脑画面 */
export const viewerOpen = (agentId: string) => idle.viewerOpen(computerFor(agentId));
export const viewerClose = (agentId: string) => idle.viewerClose(computerFor(agentId));

// ---------------------------------------------------------------- 一键暂停（按助理）
const paused = new Set<string>(), pauseGeneration = new Map<string, number>();
export const desktopPause = {
	computerEpoch: (agentId: string) => (screenEpoch.get(agentId) ?? 0) + (pauseGeneration.get(agentId) ?? 0),
	isPaused: (agentId: string) => paused.has(agentId), version: (agentId: string) => pauseGeneration.get(agentId) ?? 0,
	set(agentId: string, v: boolean) {
		if (v) { paused.add(agentId); pauseGeneration.set(agentId, (pauseGeneration.get(agentId) ?? 0) + 1); }
		else paused.delete(agentId);
	},
};
