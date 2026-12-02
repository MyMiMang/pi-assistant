// 按 third-party.json 固定的版本下载官方发布包，双源校验后只落盘目标文件。
// 用法：node scripts/fetch-cua-driver.mjs <linux-x64|linux-arm64|darwin|win-x64> <输出目录>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CUA_BINARY_NAME = "cua-driver";
const TAR_OPTIONS = { timeout: 60_000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: "" } };

/** 根据 tar 的普通/详细列表交叉校验；拒绝危险名字、链接、重复条目及歧义入口。 */
export function selectCuaArchiveMember(listing, verbose, binaryName = CUA_BINARY_NAME) {
	if (!/^[\w.-]+$/.test(binaryName)) throw new Error("非法目标文件名");
	const names = listing.split(/\r?\n/).filter(Boolean);
	const details = verbose.split(/\r?\n/).filter(Boolean);
	if (!names.length || names.length > 2048 || names.length !== details.length) throw new Error("归档成员列表无效");
	const seen = new Map(), candidates = [];
	for (let i = 0; i < names.length; i++) {
		const raw = names[i], detail = details[i];
		if (!/^[\w./+@ -]+$/.test(raw) || raw !== raw.trim() || raw.startsWith("/")) throw new Error(`归档含不安全路径：${JSON.stringify(raw)}`);
		const name = raw.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
		const type = detail[0];
		if (!detail.endsWith(` ${raw}`) || !["-", "d"].includes(type)) throw new Error(`归档含非普通文件或链接：${raw}`);
		if ((!name || name === ".") && type === "d") continue;
		if (!name || name.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`归档含不安全路径：${raw}`);
		const key = name.toLowerCase();
		if (seen.has(key)) throw new Error(`归档含重复成员：${raw}`);
		seen.set(key, type);
		if (basename(name) === binaryName && type === "-") candidates.push(raw);
	}
	for (const name of seen.keys()) {
		const parts = name.split("/");
		for (let i = 1; i < parts.length; i++) {
			if (seen.get(parts.slice(0, i).join("/")) === "-") throw new Error(`归档文件与目录冲突：${name}`);
		}
	}
	if (candidates.length !== 1) throw new Error(`归档目标缺失或不唯一：${binaryName}`);
	return candidates[0];
}

/** 从 stdout 获取唯一普通文件，绝不让 tar 根据归档路径写入文件系统。 */
export function extractCuaArchive(archive, out, binaryName = CUA_BINARY_NAME) {
	const list = execFileSync("tar", ["-tzPf", archive], { ...TAR_OPTIONS, encoding: "utf8" });
	const detail = execFileSync("tar", ["-tvzPf", archive], { ...TAR_OPTIONS, encoding: "utf8" });
	const member = selectCuaArchiveMember(list, detail, binaryName);
	const bytes = execFileSync("tar", ["-xzOf", archive, "--", member], { ...TAR_OPTIONS, maxBuffer: 512 * 1024 * 1024 });
	if (!bytes.length) throw new Error(`归档目标为空：${binaryName}`);
	return writeOutput(out, binaryName, bytes, 0o755);
}

function writeOutput(out, name, bytes, mode = 0o644) {
	if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new Error("非法输出文件名");
	const root = resolve(out);
	mkdirSync(root, { recursive: true });
	if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error("输出目录不能是符号链接");
	const destination = join(root, name);
	try {
		const st = lstatSync(destination);
		if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("输出目标不是独立普通文件");
	} catch (error) { if (error.code !== "ENOENT") throw error; }
	const staging = mkdtempSync(join(root, ".cua-unpack-"));
	try {
		const file = join(staging, "payload");
		writeFileSync(file, bytes, { flag: "wx", mode });
		chmodSync(file, mode);
		renameSync(file, destination);
		return destination;
	} finally { rmSync(staging, { recursive: true, force: true }); }
}

/** 官方校验文件及本仓固定摘要必须同时匹配，不能用文件名后缀冒充目标条目。 */
export function verifyCuaArchive(bytes, sums, asset, pinned) {
	const matches = sums.split(/\r?\n/).flatMap((line) => {
		const match = /^([a-fA-F0-9]{64})[ \t]+\*?(.+)$/.exec(line);
		return match && match[2] === asset ? [match[1].toLowerCase()] : [];
	});
	const got = createHash("sha256").update(bytes).digest("hex");
	if (matches.length !== 1 || matches[0] !== got) throw new Error(`官方 SHA256 不匹配或目标条目不唯一：${asset}`);
	if (typeof pinned !== "string" || !/^[a-fA-F0-9]{64}$/.test(pinned) || pinned.toLowerCase() !== got) throw new Error(`与 third-party.json 固定的 SHA256 不一致：${asset}`);
	return got;
}

async function main() {
	if (process.env.PIA_OFFLINE === "1") throw new Error("离线模式禁止下载；请仅调用离线归档辅助函数");
	const [target = "linux-x64", out = "packages/sandbox-desktop/vendor"] = process.argv.slice(2);
	const c = JSON.parse(readFileSync(new URL("../third-party.json", import.meta.url))).components.find((x) => x.name === CUA_BINARY_NAME);
	const a = c.assets[target];
	if (!a || typeof a !== "object" || !a.sha256) throw new Error(`目标平台未配置固定 SHA256：${target}`);
	const asset = a.file.replaceAll("{v}", c.version);
	if (!/^[\w.-]+$/.test(asset)) throw new Error("非法发布包文件名");
	const base = `https://github.com/${c.repo}/releases/download/${c.tagPrefix}${c.version}`;
	const get = async (url) => {
		const r = await fetch(url);
		if (!r.ok) throw new Error(`下载失败：HTTP ${r.status}`);
		return Buffer.from(await r.arrayBuffer());
	};
	const sums = (await get(`${base}/${c.checksums}`)).toString();
	const bytes = await get(`${base}/${asset}`);
	verifyCuaArchive(bytes, sums, asset, a.sha256);
	const file = writeOutput(out, asset, bytes);
	if (asset.endsWith(".tar.gz")) extractCuaArchive(file, out);
	console.log(`${CUA_BINARY_NAME} ${c.version} (${target}) → ${out}  sha256 ok`);
}

// 被离线测试 import 时无下载、无写盘、无可执行文件调用。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
