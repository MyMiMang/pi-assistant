import { db } from "../db.ts";
import { backend, engine as docker } from "./backend.ts";
import { computerFor, legacySeparate, SHARED } from "./computers.ts";
import { containerName, LABEL, safeId, volumeName } from "./names.ts";
import { desktopSettings, localImage, markLegacyMigrated, setSeparate } from "./settings.ts";

const agentRows = () => db.prepare("SELECT id, name FROM agents").all() as { id: string; name: string }[];
export const agentName = (id: string) => agentRows().find((a) => a.id === id)?.name ?? id;
/** 用某台电脑的助理 */
export const agentsOn = (computerId: string) => agentRows().map((a) => a.id).filter((id) => computerFor(id) === computerId);

// ---------------------------------------------------------------- 旧版（每个助理一台电脑）数据迁移
/**
 * 第一次在引擎可用时检查一次：已经有自己电脑家目录卷（pia-home-<助理id>）的现有助理，默认保留为“单独的电脑”，
 * 登录状态、文件都不丢；用户之后可以在设置里把它合并到共用电脑。
 */
export async function migrateLegacy() {
	if (desktopSettings().legacyMigrated) return [];
	const { stdout } = await docker(["volume", "ls", "--filter", "name=pia-home-", "--format", "{{.Name}}"]);
	const keep = legacySeparate(String(stdout).split("\n"), agentRows().map((a) => a.id));
	markLegacyMigrated(keep);
	if (keep.length) console.log(`[desktop] 共用电脑：${keep.length} 个助理已有自己电脑的数据，保留为单独的电脑（可在设置里合并）`);
	return keep;
}
async function volumeExists(name: string) {
	return docker(["volume", "inspect", name]).then(() => true, () => false);
}
/** 这个助理有没有单独电脑留下的数据（家目录卷） */
export async function hasSeparateData(agentId: string) {
	if (backend().fixedPorts && !(await backend().engineRunning())) return null; // 虚拟机关着：不为了查询而开机
	return volumeExists(volumeName(agentId));
}

/**
 * 把一个助理单独电脑的数据合并进共用电脑：两台电脑都要先关机。浏览器登录状态（Chromium 用户目录）和微信这类
 * “整个目录才有意义”的应用数据：共用电脑里还没有就整个搬过去，已经有了就放进 ~/旧电脑-<助理名>/ 里（不会把两份混在一起弄坏）；
 * 其他文件按“不覆盖已有文件”合并。成功后删掉单独电脑的容器和卷，这个助理改用共用电脑。
 */
export async function mergeVolumes(agentId: string, busy: (agentId: string) => boolean, stopComputer: (id: string) => Promise<void>) {
	// 数据源永远是这个助理的单独电脑卷（pia-home-<id>）。助理可能已经改回共用电脑，但卷还在（设置里「合并进共用电脑」就是这种情形）。
	const separateId = safeId(agentId);
	if (!(await volumeExists(volumeName(separateId)))) throw new Error("没有可合并的单独电脑数据");
	if (busy(agentId)) throw new Error("这个助理正在工作，等它做完再合并");
	const others = agentsOn(SHARED).filter(busy);
	if (others.length) throw new Error(`共用电脑正在被使用（${others.map(agentName).join("、")}），稍后再合并`);
	await backend().ensureEngine();
	await stopComputer(separateId);
	await stopComputer(SHARED);
	const label = agentName(agentId).replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 32) || safeLabel(agentId);
	const helper = containerName(`merge-${separateId}`.slice(0, 64));
	await docker(["rm", "-f", helper]).catch(() => {});
	await docker(["volume", "create", volumeName(SHARED)]);
	const { stdout } = await docker(["run", "--rm", "--name", helper, "--label", `${LABEL}=merge`, "-u", "0", "--entrypoint", "bash", "-v", `${volumeName(separateId)}:/from:ro`, "-v", `${volumeName(SHARED)}:/to`, localImage(), "-c", MERGE_SCRIPT, "merge", label], { timeout: 30 * 60_000 });
	setSeparate(agentId, false);
	await docker(["rm", "-f", containerName(separateId)]).catch(() => {});
	await docker(["volume", "rm", volumeName(separateId)]).catch(() => {});
	return String(stdout).trim().split("\n").pop() ?? "";
}
const safeLabel = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "助理";
/** 合并脚本（在一次性的辅助容器里跑，参数 $1 = 放旧数据的子目录名后缀）。纯 bash + tar/cp，单测检查语法 */
export const MERGE_SCRIPT = [
	"set -euo pipefail",
	'old="/to/旧电脑-$1"',
	"moved=(); kept=()",
	// 整个目录才有意义的应用数据：浏览器用户目录、Chromium 默认目录、微信（程序 + 聊天数据）
	"for d in .config/pia-browser .config/chromium .local/wechat .xwechat Documents/xwechat_files; do",
	'  [ -e "/from/$d" ] || continue',
	'  if [ -e "/to/$d" ]; then mkdir -p "$old/$(dirname "$d")"; cp -a "/from/$d" "$old/$d"; kept+=("$d"); else mkdir -p "/to/$(dirname "$d")"; cp -a "/from/$d" "/to/$d"; moved+=("$d"); fi',
	"done",
	// 其他文件：不覆盖已有的
	"cd /from && tar --exclude=./.config/pia-browser --exclude=./.config/chromium --exclude=./.local/wechat --exclude=./.xwechat --exclude=./Documents/xwechat_files -cf - . | (cd /to && tar --skip-old-files -xf -)",
	"chown -R 1000:1000 /to 2>/dev/null || true",
	'echo "merged moved=${#moved[@]} kept=${#kept[@]}"',
].join("\n");
