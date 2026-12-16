/** 只按 third-party 固定摘要准备当前平台的本机驱动。预装包和运行时共用，版本探测不联网。 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, realpathSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CUA_DRIVER_ENV } from "@pi-assistant/ext-computer";
import { config } from "./config.ts";
import { readZip } from "./memory/hindsight/zip.ts";
import { fetchWithProgress, registerDownload, trackDownload } from "./downloads.ts";
import { nativeLaunchEnvForChild, nativeLaunchEnvProblems } from "./native-launch-env.ts";
import { verifyDriverVersion, type DriverQuery } from "./host-control-daemon.ts";
const run = promisify(execFile);

/**
 * 原生驱动 / 浏览器用的环境：服务自己的合成 HOME（隔离启动时）**不传给原生进程**。
 * 规则与理由见 `native-launch-env.ts`；这里只管“生产上取 OS 账户家目录 + 数据目录算合成根 + 只记一次日志”。
 */
let nativeEnvNotice: string | null = null;
export function driverEnv(why?: string): NodeJS.ProcessEnv {
	const r = nativeLaunchEnvForChild(CUA_DRIVER_ENV, { syntheticRoots: [config.dataDir] });
	// 禁止 MCP 代理的「仅连接」标记污染独立 App 的授权身份。
	delete r.env.CUA_DRIVER_EMBEDDED;
	if (nativeEnvNotice === null) {
		const problems = nativeLaunchEnvProblems(r.env, { realHome: r.realHome, syntheticRoots: [config.dataDir] });
		// 只记录、不拒绝启动：隔离问题不该变成“电脑操作打不开”。
		// 取不到 OS 账户家目录时必须说实话：HOME 没被改写，原生进程仍会看到服务自己的 HOME。
		const unknown = r.homeSource === "unknown" ? "取不到 OS 账户家目录（os.userInfo 失败）：HOME 未改写，原生驱动仍会拿到服务自己的 HOME，隔离环境下的家目录问题**未解决**" : "";
		nativeEnvNotice = [
			r.diverged ? "服务的 HOME 不是登录用户家目录，原生驱动改用 OS 账户家目录" : "",
			r.stripped.length ? `已剥离 ${r.stripped.join(" / ")}` : "",
			problems.length ? `自检问题：${problems.join("；")}` : "",
			unknown,
		]
			.filter(Boolean)
			.join("，");
		if (nativeEnvNotice) console.warn(`[host] ${nativeEnvNotice}${why ? `（${why}）` : ""}`);
	}
	return r.env;
}

// ---------------------------------------------------------------- Cua 二进制
type Asset = { file: string; sha256: string };
export function cuaManifest(): { version: string; repo: string; tagPrefix: string; assets: Record<string, Asset> } {
	const j = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "third-party.json"), "utf8")) as { components: { name: string }[] };
	return j.components.find((x) => x.name === "cua-driver") as never;
}
export function cuaAssetKey(platform = process.platform, arch = process.arch) {
	if (!["darwin", "win32", "linux"].includes(platform) || !["x64", "arm64"].includes(arch))
		throw new Error(`Cua Driver 不支持这个平台：${platform}/${arch}`);
	if (platform === "darwin") return "darwin";
	if (platform === "win32") return arch === "arm64" ? "win-arm64" : "win-x64";
	return arch === "arm64" ? "linux-arm64" : "linux-x64";
}
const cuaDir = () => join(config.dataDir, "bin", `cua-driver-${cuaManifest().version}`);
/** 可执行文件（macOS 用 .app 里的那个，权限归属于 CuaDriver.app） */
export function cuaPaths() {
	const dir = cuaDir();
	if (process.platform === "darwin") {
		const sub = cuaManifest().assets.darwin.file.replace("{v}", cuaManifest().version).replace(/\.tar\.gz$/, "");
		const app = join(dir, sub, "CuaDriver.app");
		return { dir, app, exe: join(app, "Contents", "MacOS", "cua-driver") };
	}
	return { dir, app: null, exe: join(dir, process.platform === "win32" ? "cua-driver.exe" : "cua-driver") };
}
export function cuaInstalled() {
	const { exe, dir } = cuaPaths();
	try {
		return lstatSync(exe).isFile() && !lstatSync(dir).isSymbolicLink() &&
			realpathSync(exe) === join(realpathSync(dir), exe.slice(dir.length + 1));
	} catch { return false; }
}
export const queryDriver = (exe: string): DriverQuery => async (args, timeout, signal) =>
	String((await run(exe, args, { timeout, env: driverEnv(), signal, killSignal: "SIGKILL", windowsHide: true })).stdout);
async function checkedExe(exe: string) {
	if (!cuaInstalled()) throw new Error("Cua Driver 安装目录结构不正确");
	await verifyDriverVersion(queryDriver(exe), cuaManifest().version);
	return exe;
}

let installing: Promise<string> | null = null;
registerDownload({ id: "cua-driver", name: "Cua Driver（操作这台电脑）", group: "操作这台电脑", size: 30e6, installed: () => cuaInstalled(), start: () => ensureCua() });
export function ensureCua(onProgress?: (m: string) => void): Promise<string> {
	if (installing) return installing;
	if (cuaInstalled()) return checkedExe(cuaPaths().exe);
	installing ??= trackDownload("cua-driver", async (prog) => {
		const m = cuaManifest();
		const a = m.assets[cuaAssetKey()];
		if (!a) throw new Error(`Cua Driver 不支持这个平台：${cuaAssetKey()}`);
		const file = a.file.replaceAll("{v}", m.version);
		onProgress?.(`正在下载 Cua Driver ${m.version}…`);
		const buf = await fetchWithProgress(`https://github.com/${m.repo}/releases/download/${m.tagPrefix}${m.version}/${file}`, prog, { timeoutMs: 10 * 60_000 }).catch((e) => Promise.reject(new Error(`下载 Cua Driver 失败：${e instanceof Error ? e.message : e}`)));
		if (createHash("sha256").update(buf).digest("hex") !== a.sha256) throw new Error("Cua Driver 校验失败（SHA256 与 third-party.json 不一致），已丢弃");
		const dir = cuaDir();
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		if (file.endsWith(".zip")) {
			for (const e of readZip(buf)) if (!e.name.endsWith("/")) writeFileSync(join(dir, e.name.split("/").pop()!), e.data());
		} else {
			const tgz = join(dir, file);
			writeFileSync(tgz, buf);
			await run("tar", ["xzf", tgz, "-C", dir]);
			rmSync(tgz, { force: true });
		}
		const { exe } = cuaPaths();
		if (!existsSync(exe)) throw new Error("Cua Driver 解压后找不到可执行文件");
		if (process.platform !== "win32") chmodSync(exe, 0o755);
		await checkedExe(exe);
		onProgress?.(`Cua Driver ${m.version} 已就绪`);
		return exe;
	}).finally(() => (installing = null));
	return installing;
}
