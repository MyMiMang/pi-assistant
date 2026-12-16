import "./setup.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { CUA_DRIVER_ENV } from "../../ext-computer/src/driver-env.ts";

type ArchiveHelpers = {
  CUA_BINARY_NAME: string;
  selectCuaArchiveMember(listing: string, verbose: string, binaryName?: string): string;
  extractCuaArchive(archive: string, out: string, binaryName?: string): string;
  verifyCuaArchive(bytes: Buffer, sums: string, asset: string, pinned: string): string;
};
const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = new URL("../../../scripts/fetch-cua-driver.mjs", import.meta.url);
const helpers = await import(script.href) as ArchiveHelpers;
const { CUA_BINARY_NAME: binary, selectCuaArchiveMember, extractCuaArchive, verifyCuaArchive } = helpers;
const source = (path: string) => readFileSync(join(root, path), "utf8");
const sandbox = "packages/sandbox-desktop";
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pia-sandbox-cua-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 只生成归档字节，不创建/执行同名驱动；支持构造 tar 本身不肯打包的恶意条目。
type Entry = { name: string; type?: string; content?: string; link?: string };
function tarFixture(dir: string, entries: Entry[]) {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? (entry.type ? "" : "fixture bytes, never executable"));
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100); header.write("0000755\0", 100, 8);
    header.write("0000000\0", 108, 8); header.write("0000000\0", 116, 8);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12);
    header.write("00000000000\0", 136, 12); header.fill(32, 148, 156);
    header.write(entry.type ?? "0", 156, 1); header.write(entry.link ?? "", 157, 100);
    header.write("ustar\0", 257, 6); header.write("00", 263, 2);
    header.write(`${header.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, "0")}\0 `, 148, 8);
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  const archive = join(dir, "fixture.tar.gz");
  writeFileSync(archive, gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)])));
  return archive;
}
function shellAssignments(text: string, prefix: "ENV" | "export") {
  return text.replace(/\\\r?\n[\t ]*/g, " ").split("\n")
    .filter((line) => line.trimStart().startsWith(`${prefix} `))
    .flatMap((line) => line.trim().slice(prefix.length + 1).split(/\s+/));
}

test("容器 Dockerfile 与主/副屏导出完全复用四项 CUA_DRIVER_ENV 安全值", () => {
  assert.equal(Object.keys(CUA_DRIVER_ENV).length, 4);
  for (const [file, prefix] of [["Dockerfile", "ENV"], ["start.sh", "export"], ["pia-screen", "export"]] as const) {
    const assignments = shellAssignments(source(`${sandbox}/${file}`), prefix);
    for (const [key, value] of Object.entries(CUA_DRIVER_ENV)) {
      assert.deepEqual(assignments.filter((item) => item.startsWith(`${key}=`)), [`${key}=${value}`], `${file}: ${key}`);
    }
  }
  assert.match(source(`${sandbox}/start.sh`), /telemetry disable/);
});

test("Python 中继对子进程环境注入完全一致的四项安全值", () => {
  const text = source(`${sandbox}/pia-cua-mcp`);
  for (const [key, value] of Object.entries(CUA_DRIVER_ENV)) {
    assert.match(text, new RegExp(`os\\.environ\\[["']${key}["']\\]\\s*=\\s*["']${value}["']`), key);
  }
  assert.match(text, /os\.environ|env\s*=/);
});

test("固定官方 0.76.3 的五个平台归档及独立核验过的 SHA256，冒烟路径可用", () => {
  const c = JSON.parse(source("third-party.json")).components.find((item: { name: string }) => item.name === binary);
  assert.equal(c.version, "0.76.3");
  assert.equal(c.checksums, "SHA256SUMS");
  assert.equal(c.tagPrefix, "cua-driver-rs-v");
  assert.ok(existsSync(join(root, c.smoke)));
  const expected: Record<string, string> = {
    "linux-x64": "51961012e8789e25049085e0c2190c6d2ebda5eef2b8215e4260cb7a99c020fc",
    "linux-arm64": "643bdd302a45a47abc7f9d92376060f39f977ecb6d10c05c50cd0547eb263f18",
    "darwin": "75152a94d69f0fd3577aeb0c49049e4912af0e5e59c4976cddede0938c7f6bbb",
    "win-x64": "be2aee04a0cb2b9167910f1a34e5a42c7d01d6493dd3123de315cd63ad0899a4",
    "win-arm64": "7c56a0191809dc0ad43db84d7d2d4c77151236d3025cbcd9d549cd47d91e2b44",
  };
  assert.deepEqual(Object.keys(c.assets).sort(), Object.keys(expected).sort());
  for (const [key, sha] of Object.entries(expected)) assert.equal(c.assets[key].sha256, sha);
});

test("归档脚本 import 不联网、不运行 CLI、不写默认输出", async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof globalThis.fetch>[0]) => { calls.push(String(input)); throw new Error("离线禁止请求"); });
  const module = await import(`${script.href}?offline-contract`) as ArchiveHelpers;
  assert.equal(typeof module.extractCuaArchive, "function");
  assert.deepEqual(calls, []);
});

test("归档成员解析保留顶层、点前缀和子目录原始成员名", () => {
  for (const name of [binary, `./${binary}`, `bundle/linux/${binary}`, `./with space/${binary}`]) {
    assert.equal(selectCuaArchiveMember(`${name}\n`, `-rwxr-xr-x 0 0 1 Jan 1 00:00 ${name}\n`), name);
  }
  assert.equal(selectCuaArchiveMember(`./\n${binary}\n`, `drwxr-xr-x 0 0 0 Jan 1 00:00 ./\n-rwxr-xr-x 0 0 1 Jan 1 00:00 ${binary}\n`), binary);
});

test("归档成员解析拒绝危险路径、重复、缺失、链接及列表歧义", () => {
  const line = (name: string, type = "-") => `${type}rwxr-xr-x 0 0 1 Jan 1 00:00 ${name}\n`;
  for (const bad of ["../evil", "/evil", "dir/../evil", "C:/evil", "dir\\evil", "a//evil", "a/./evil", " trailing", "trailing ", "a\tevil"]) {
    assert.throws(() => selectCuaArchiveMember(`${bad}\n${binary}\n`, line(bad) + line(binary)), /不安全|列表/);
  }
  assert.throws(() => selectCuaArchiveMember("README\n", line("README")), /缺失/);
  assert.throws(() => selectCuaArchiveMember(`${binary}\n./${binary}\n`, line(binary) + line(`./${binary}`)), /重复/);
  assert.throws(() => selectCuaArchiveMember(`a/${binary}\nb/${binary}\n`, line(`a/${binary}`) + line(`b/${binary}`)), /不唯一/);
  for (const type of ["l", "h", "b", "c", "p"]) assert.throws(() => selectCuaArchiveMember(`${binary}\n`, line(binary, type)), /链接/);
  assert.throws(() => selectCuaArchiveMember(`${binary}\n`, line("different")), /链接/);
  assert.throws(() => selectCuaArchiveMember(`${binary}\n`, ""), /列表/);
});

for (const name of [binary, `./${binary}`, `bundle/linux/${binary}`, `with space/${binary}`]) {
  test(`归档离线提取：${name} 只落盘到固定目标`, (t) => {
    const dir = temporary(t), out = join(dir, "output with space");
    const archive = tarFixture(dir, [{ name, content: "synthetic ELF payload" }, { name: "README", content: "not extracted" }]);
    const dest = extractCuaArchive(archive, out);
    assert.equal(dest, resolve(out, binary));
    assert.equal(readFileSync(dest, "utf8"), "synthetic ELF payload");
    assert.equal(lstatSync(dest).mode & 0o111, 0o111);
    assert.deepEqual(readdirSync(out), [binary]);
    assert.equal(existsSync(join(out, "README")), false);
  });
}

test("官方 Wayland 伴随目录含 @ 时只安全提取目标二进制", (t) => {
  const dir = temporary(t), out = join(dir, "out");
  const archive = tarFixture(dir, [
    { name: binary, content: "synthetic payload" },
    { name: "wayland-helper/", type: "5" },
    { name: "wayland-helper/winrects@cua/", type: "5" },
    { name: "wayland-helper/winrects@cua/metadata.json", content: "{}" },
  ]);
  assert.equal(readFileSync(extractCuaArchive(archive, out), "utf8"), "synthetic payload");
  assert.deepEqual(readdirSync(out), [binary]);
});

for (const unsafe of ["../evil", "/evil", "nested/../../evil"]) {
  test(`归档离线提取拒绝越界成员 ${unsafe}`, (t) => {
    const dir = temporary(t), out = join(dir, "out");
    const archive = tarFixture(dir, [{ name: binary }, { name: unsafe }]);
    assert.throws(() => extractCuaArchive(archive, out), /不安全路径/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(join(dir, "evil")), false);
  });
}

test("归档离线提取拒绝符号链接、硬链接、缺失与重复入口，保留原文件", (t) => {
  const dir = temporary(t), out = join(dir, "out"); mkdirSync(out);
  const dest = join(out, binary); writeFileSync(dest, "original");
  for (const entries of [
    [{ name: binary, type: "2", link: "../outside" }],
    [{ name: binary, type: "1", link: "../outside" }],
    [{ name: "README" }],
    [{ name: binary }, { name: `./${binary}` }],
    [{ name: `one/${binary}` }, { name: `two/${binary}` }],
    [{ name: binary }, { name: `${binary}/nested` }],
    [{ name: binary, content: "" }],
  ] as Entry[][]) {
    assert.throws(() => extractCuaArchive(tarFixture(dir, entries), out));
    assert.equal(readFileSync(dest, "utf8"), "original");
    assert.deepEqual(readdirSync(out), [binary]);
  }
});

test("归档提取拒绝输出目录/目标软链接与硬链接，不能改写外部文件", (t) => {
  const dir = temporary(t), outside = join(dir, "outside"), out = join(dir, "out");
  mkdirSync(out); mkdirSync(outside);
  const victim = join(outside, "untouched"); writeFileSync(victim, "original");
  const archive = tarFixture(dir, [{ name: binary }]);
  const linkedDir = join(dir, "linked-dir"); symlinkSync(outside, linkedDir, "dir");
  assert.throws(() => extractCuaArchive(archive, linkedDir), /符号链接/);
  symlinkSync(victim, join(out, binary));
  assert.throws(() => extractCuaArchive(archive, out), /普通文件/);
  rmSync(join(out, binary)); linkSync(victim, join(out, binary));
  assert.throws(() => extractCuaArchive(archive, out), /普通文件/);
  assert.equal(readFileSync(victim, "utf8"), "original");
  assert.deepEqual(readdirSync(outside), ["untouched"]);
});

test("官方 SHA256SUMS 与 third-party 固定 SHA256 必须同时成立", () => {
  const bytes = Buffer.from("offline archive bytes"), hash = createHash("sha256").update(bytes).digest("hex");
  const asset = `${binary}-fixture.tar.gz`, sums = `${hash}  ${asset}\n`;
  assert.equal(verifyCuaArchive(bytes, sums, asset, hash), hash);
  assert.equal(verifyCuaArchive(bytes, `${hash.toUpperCase()} *${asset}\r\n`, asset, hash.toUpperCase()), hash);
  assert.throws(() => verifyCuaArchive(bytes, sums, asset, "0".repeat(64)), /third-party/);
  assert.throws(() => verifyCuaArchive(bytes, sums, asset, ""), /third-party/);
  assert.throws(() => verifyCuaArchive(Buffer.from("tampered"), sums, asset, hash), /官方/);
  assert.throws(() => verifyCuaArchive(bytes, `${hash}  prefix-${asset}\n`, asset, hash), /官方/);
  assert.throws(() => verifyCuaArchive(bytes, sums + sums, asset, hash), /不唯一/);
});

test("Python 中继强制覆盖四项安全设置，保留无关环境，子进程继承", () => {
  const python = `import ast,json,sys,types
payload=json.load(sys.stdin); tree=ast.parse(payload['source']); expected=payload['expected']; selected=[]
for n in tree.body:
    if not isinstance(n,ast.Assign) or len(n.targets)!=1: continue
    target=n.targets[0]
    if not isinstance(target,ast.Subscript) or ast.unparse(target.value)!='os.environ': continue
    key=ast.literal_eval(target.slice)
    assert ast.literal_eval(n.value)==expected[key]
    selected.append(n)
assert len(selected)==len(expected)==4
calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call) and ast.unparse(n.func)=='subprocess.Popen']
assert len(calls)==1 and not any(k.arg=='env' for k in calls[0].keywords)
code=compile(ast.Module(body=selected,type_ignores=[]),'defaults-only','exec')
results=[]
for prior in ({},{**dict.fromkeys(expected,'unsafe'),'UNRELATED':'retained'}):
    scope={'os':types.SimpleNamespace(environ=dict(prior))}; exec(code,scope)
    results.append(scope['os'].environ)
print(json.dumps(results))`;
  const [missing, explicit] = JSON.parse(execFileSync("python3", ["-c", python], {
    input: JSON.stringify({ source: source(`${sandbox}/pia-cua-mcp`), expected: CUA_DRIVER_ENV }), encoding: "utf8", timeout: 10_000,
  }));
  assert.deepEqual(missing, CUA_DRIVER_ENV);
  assert.deepEqual(explicit, { ...CUA_DRIVER_ENV, UNRELATED: "retained" });
});

test("nerdctl 新版环境门禁必须显式启用，旧镜像路径零新增调用", (t) => {
  const text = source("scripts/smoke-desktop-nerdctl.sh");
  const block = text.match(/^if \[ "\$\{PIA_EXPECT_CUA_ENV:-\}" = 1 \]; then\n[\s\S]*?^fi$/m)?.[0];
  assert.ok(block, "新版环境断言必须受独立显式开关控制");
  const log = join(temporary(t), "calls.log");
  const body = `set -euo pipefail
fake_engine() {
  [ "$#" = 3 ] && [ "$1" = exec ] && [ "$2" = pia-desk-nerdctl-ci ] && [ "$3" = env ] || return 90
  printf 'env\\n' >> "$FAKE_LOG"
  printf '%s\\n' "$FAKE_CUA_ENV"
}
N=fake_engine
${block}`;
  const all = Object.entries(CUA_DRIVER_ENV).map(([k, v]) => `${k}=${v}`).join("\n");
  const run = (flag: string | undefined, envText: string) => {
    writeFileSync(log, "");
    const env = { ...process.env, FAKE_CUA_ENV: envText, FAKE_LOG: log, PIA_EXPECT_CUA_ENV: flag };
    if (flag === undefined) delete env.PIA_EXPECT_CUA_ENV;
    return () => execFileSync("bash", ["-c", body], { cwd: root, env, timeout: 10_000, stdio: "pipe" });
  };
  for (const flag of [undefined, "0"]) { run(flag, "OLD_IMAGE=0.1.4")(); assert.equal(readFileSync(log, "utf8"), ""); }
  run("1", all)(); assert.equal(readFileSync(log, "utf8"), "env\n");
  for (const key of Object.keys(CUA_DRIVER_ENV)) {
    const missing = all.split("\n").filter((line) => !line.startsWith(`${key}=`)).join("\n");
    assert.throws(run("1", missing));
    assert.throws(run("1", missing + `\n${key}=incorrect`));
  }
});

test("新镜像工作流检查实际环境并穿过 sudo 传开关，常规 CI 不强制升级旧镜像", (t) => {
  const workflow = source(".github/workflows/desktop-image.yml");
  assert.match(workflow, /env:\s*\{\s*PIA_EXPECT_CUA_ENV:\s*"1"\s*\}/);
  assert.match(workflow, /sudo env PATH="\$PATH" PIA_EXPECT_CUA_ENV="\$PIA_EXPECT_CUA_ENV"/);
  assert.doesNotMatch(source(".github/workflows/ci.yml"), /\bPIA_EXPECT_CUA_ENV\s*[:=]/);
  const raw = workflow.match(/      - name: 核验新镜像的四项桌面驱动安全开关\n        run: \|\n([\s\S]*?)(?=      - name:)/)?.[1];
  assert.ok(raw);
  const block = raw.split("\n").map((line) => line.replace(/^          /, "")).join("\n");
  const log = join(temporary(t), "docker-env.log");
  const body = `set -euo pipefail
docker() {
  [ "$#" = 3 ] && [ "$1" = exec ] && [ "$2" = pia-desk-ci ] && [ "$3" = env ] || return 90
  printf 'env\\n' >> "$FAKE_LOG"; printf '%s\\n' "$FAKE_CUA_ENV"
}
${block}`;
  const all = Object.entries(CUA_DRIVER_ENV).map(([k, v]) => `${k}=${v}`).join("\n");
  const run = (value: string) => execFileSync("bash", ["-c", body], {
    cwd: root, env: { ...process.env, FAKE_LOG: log, FAKE_CUA_ENV: value }, timeout: 10_000, stdio: "pipe",
  });
  run(all); assert.equal(readFileSync(log, "utf8"), "env\n");
  assert.throws(() => run("OLD_IMAGE=0.1.4"));
});

test("启动与冒烟 shell、Python 中继均可离线语法检查且不在仓库产出 pycache", (t) => {
  for (const path of [`${sandbox}/start.sh`, `${sandbox}/pia-screen`, "scripts/smoke-desktop-nerdctl.sh"]) {
    execFileSync("bash", ["-n", join(root, path)], { timeout: 10_000, stdio: "pipe" });
  }
  const dir = temporary(t), relay = join(dir, "relay.py");
  writeFileSync(relay, source(`${sandbox}/pia-cua-mcp`));
  const bytecode = join(dir, "out.pyc");
  execFileSync("python3", ["-c", "import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)", relay, bytecode], { timeout: 10_000, stdio: "pipe" });
  assert.equal(existsSync(bytecode), true);
  assert.equal(existsSync(join(root, sandbox, "__pycache__")), false);
});
