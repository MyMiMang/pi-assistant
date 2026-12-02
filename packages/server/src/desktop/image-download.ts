/**
 * 助理电脑镜像接入统一下载管理（设置 › 下载与组件 / 助理电脑页同一个进度组件）。
 * 不改 image.ts 的下载流程：这里只观察 installState()，下载期间用 trackDownload 汇报进度。
 * 引擎（docker / nerdctl）不给字节数，按“已完成层 / 总层数 × 镜像压缩大小”估算字节，并显示“第 x/y 层”。
 */
import { downloadInfo, type Progress, registerDownload, trackDownload } from "../downloads.ts";
import { backend, type DesktopBackend } from "./backend.ts";
import { imagePresent, installState, startInstall } from "./image.ts";
import { customImage, desktopSettings, pinned } from "./settings.ts";

export const DESKTOP_IMAGE_ID = "desktop-image";
let present = false;
let tracking = false;

/** 重新查一次镜像在不在（下载完成 / 设置变化后） */
export async function refreshImagePresent() {
	present = await imagePresent().catch(() => false);
	return present;
}

function report(p: Progress) {
	const s = installState();
	const total = pinned.downloadBytes || null;
	const det = (s as { detail?: string }).detail;
	// macOS 虚拟机后端：installState 把“虚拟机组件 / 开机 / 镜像”合成一个进度；镜像段（后 50%）换算回镜像本身，其余阶段只显示说明（虚拟机组件有自己的条目）
	let frac: number | null = s.progress;
	if (det) frac = /桌面镜像/.test(det) ? Math.max(0, (s.progress - 0.5) * 2) : null;
	p.bytes(total && frac !== null ? Math.round(frac * total) : 0, frac === null ? null : total);
	p.detail(det ? (frac !== null && s.layersTotal ? `${det} · 第 ${s.layersDone}/${s.layersTotal} 层` : det) : s.layersTotal ? `第 ${s.layersDone}/${s.layersTotal} 层` : "正在准备…");
}

/** 下载进行中：一直汇报到结束；出错时抛出（下载管理显示“出错 · 重试”） */
function follow() {
	if (tracking) return;
	tracking = true;
	present = false;
	void trackDownload(
		DESKTOP_IMAGE_ID,
		(p) =>
			new Promise<void>((res, rej) => {
				const t = setInterval(() => {
					const s = installState();
					if (s.phase === "downloading") return report(p);
					clearInterval(t);
					if (s.phase === "error") rej(new Error(s.error ?? "下载失败"));
					else void refreshImagePresent().then(() => res());
				}, 500);
				report(p);
			}),
	)
		.catch(() => {})
		.finally(() => (tracking = false));
}

export function startImageDownload() {
	if (!desktopSettings().enabled) return Promise.reject(new Error("先在 设置 › 助理电脑 里开启"));
	const run = startInstall();
	follow();
	return run.then(() => {
		const s = installState();
		if (s.phase === "error") throw new Error(s.error ?? "下载失败");
	});
}

export interface DesktopStartupUpgradeDeps {
	settings: () => { enabled: boolean };
	isCustomImage: () => boolean;
	backend: () => Pick<DesktopBackend, "downloadId" | "fixedPorts" | "detect" | "engineRunning" | "stopEngine">;
	runtimeDownloadState: (id: string) => string | undefined;
	checkImagePresent: () => Promise<boolean>;
	runInstall: () => Promise<void>;
	refreshPresent: () => Promise<unknown>;
	isDesktopActive: () => Promise<boolean>;
	onChanged?: () => void | Promise<void>;
	warn: (message: string, error: unknown) => void | Promise<void>;
}

export type DesktopStartupUpgradeResult =
	| { status: "skipped"; reason: "disabled" | "custom_image" | "backend_unavailable" }
	| { status: "up_to_date" }
	| { status: "upgraded"; sleptVm: boolean }
	| { status: "failed"; error: string };

/** 随 App 固定版本补齐运行时与镜像；不在查询快路径唤醒虚拟机。 */
export async function autoUpgradeDesktopOnStartup(deps: Partial<DesktopStartupUpgradeDeps> = {}): Promise<DesktopStartupUpgradeResult> {
	const d: DesktopStartupUpgradeDeps = {
		settings: desktopSettings,
		isCustomImage: () => !!customImage(),
		backend,
		runtimeDownloadState: (id) => downloadInfo(id)?.state,
		checkImagePresent: imagePresent,
		runInstall: startImageDownload,
		refreshPresent: refreshImagePresent,
		// 不依赖 desktop.ts，未注入活动检查时保守保留 VM，不能假定无人使用。
		isDesktopActive: async () => true,
		warn: (message, error) => console.warn(message, error),
		...deps,
	};
	try {
		if (!d.settings().enabled) return { status: "skipped", reason: "disabled" };
		if (d.isCustomImage()) return { status: "skipped", reason: "custom_image" };
		const b = d.backend();
		const needsRuntime = !!b.downloadId && d.runtimeDownloadState(b.downloadId) !== "ready";
		const hasImage = await d.checkImagePresent();
		if (!needsRuntime && hasImage) return { status: "up_to_date" };
		const det = await b.detect();
		if (!det.ok) return { status: "skipped", reason: "backend_unavailable" };
		const wasRunning = await b.engineRunning();
		let sleptVm = false;
		try {
			await d.runInstall();
			await d.refreshPresent();
			await d.onChanged?.();
		} finally {
			// 安装失败也恢复原休眠状态；活动查询失败会直接进入外层 catch，绝不关机。
			if (b.fixedPorts && !wasRunning && !(await d.isDesktopActive())) {
				await b.stopEngine();
				sleptVm = true;
				await d.onChanged?.();
			}
		}
		return { status: "upgraded", sleptVm };
	} catch (error) {
		// 启动后台任务不能产生未处理拒绝，日志回调失败也不向外传播。
		try { await d.warn("助理电脑启动升级失败", error); } catch {}
		return { status: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}

registerDownload({
	id: DESKTOP_IMAGE_ID,
	name: "助理电脑桌面镜像",
	group: "助理电脑",
	size: pinned.downloadBytes || undefined,
	installed: () => present,
	start: () => startImageDownload(),
	hidden: () => !!customImage() || (!desktopSettings().enabled && !present),
});

// 其他入口（开启开关、开机前自动下载）直接调 startInstall：这里盯着状态，开始下载就接上进度
const watcher = setInterval(() => {
	if (installState().phase === "downloading") follow();
	else if (!present && installState().phase === "done") void refreshImagePresent();
}, 1000);
watcher.unref();
if (desktopSettings().enabled) void refreshImagePresent();
export const imageDownloadInfo = () => downloadInfo(DESKTOP_IMAGE_ID);
