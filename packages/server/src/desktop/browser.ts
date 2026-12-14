import { WebSocket } from "ws";
import { engine as docker } from "./backend.ts";
import { computerFor } from "./computers.ts";
import { containerName } from "./names.ts";
import { innerCdpPort } from "./network.ts";
import { computerStatus } from "./status.ts";

/**
 * 确保这个助理用的电脑里的 Chromium 在跑（主屏幕上有界面，出现在「电脑」实时画面里），并开着调试端口给 Playwright 连。
 * 一台电脑只有一个 Chromium 进程、一个用户目录（/home/agent/.config/pia-browser）：共用电脑上的助理共用登录状态，
 * 每个助理经自己的 CDP 连接只操作自己的标签页（ext-browser 的 shared 模式）。返回宿主上的 CDP 地址。
 */
export async function ensureDesktopBrowser(agentId: string): Promise<string> {
	const cid = computerFor(agentId);
	const st = await computerStatus(cid);
	if (st.state !== "running" || !st.cdpPort) throw new Error("助理电脑没有运行");
	const name = containerName(cid);
	const port = await innerCdpPort(name);
	const up = () => docker(["exec", name, "curl", "-sf", `http://127.0.0.1:${port}/json/version`], { timeout: 5000 }).then(() => true, () => false);
	if (!(await up())) {
		// 两个助理同时第一次用浏览器：只启动一次
		const key = `browser:${cid}`;
		let p = browserStarting.get(key);
		if (!p) {
			p = (async () => {
				// DISPLAY 继承容器环境 = 主屏幕（镜像默认 :1；host 网络的桌面在 run 时设了各自的编号）
				await docker(["exec", "-d", name, "chromium", ...desktopChromiumArgs(port)]);
				for (let i = 0; i < 40 && !(await up()); i++) await new Promise((r) => setTimeout(r, 250));
			})().finally(() => browserStarting.delete(key));
			browserStarting.set(key, p);
		}
		await p;
		if (!(await up())) throw new Error("助理电脑里的浏览器没有启动起来");
	}
	return `http://127.0.0.1:${st.cdpPort}`;
}
const browserStarting = new Map<string, Promise<void>>();
/** 容器即沙箱边界，Chromium 自带的沙箱在非特权容器里无法启用。几个助理的标签页同时在后台工作：不要因为窗口被挡住就降速 */
export const desktopChromiumArgs = (port = 9222) => DESKTOP_CHROMIUM_ARGS.map((a) => (a === "--remote-debugging-port=9222" ? `--remote-debugging-port=${port}` : a));
export const DESKTOP_CHROMIUM_ARGS = ["--user-data-dir=/home/agent/.config/pia-browser", "--remote-debugging-port=9222", "--remote-debugging-address=127.0.0.1", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-dev-shm-usage", "--start-maximized", "--lang=zh-CN", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "about:blank"];

/** 经 CDP 让电脑里的 Chromium 正常关闭（Browser.close 会把 cookie 写盘），最多等 8 秒 */
export async function closeBrowserGracefully(cid: string) {
	const st = await computerStatus(cid);
	if (st.state !== "running" || !st.cdpPort) return;
	const v = (await (await fetch(`http://127.0.0.1:${st.cdpPort}/json/version`, { signal: AbortSignal.timeout(2000) })).json()) as { webSocketDebuggerUrl?: string };
	if (!v.webSocketDebuggerUrl) return;
	// 调试转发把地址里的主机写成容器内的，换成我们连得到的端口
	const u = new URL(v.webSocketDebuggerUrl);
	u.hostname = "127.0.0.1";
	u.port = String(st.cdpPort);
	await new Promise<void>((resolve) => {
		const ws = new WebSocket(u.toString());
		const done = () => (clearTimeout(t), resolve());
		const t = setTimeout(() => (ws.terminate(), resolve()), 3000);
		ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
		ws.on("close", done);
		ws.on("error", done);
	});
	for (let i = 0; i < 25; i++) {
		const alive = await docker(["exec", containerName(cid), "pgrep", "-x", "chromium"], { timeout: 5000 }).then(() => true, () => false);
		if (!alive) return;
		await new Promise((r) => setTimeout(r, 200));
	}
}
