/**
 * 仅测试：用公开 `CredentialStore` 注入点启动**真实服务**，全程不构造走 OS 钥匙串的安全后端。
 * 用法：PIA_DATA_DIR=<临时目录> node --import tsx test/launch-memory.ts
 *
 * 模型凭据经 `initModels(memoryCredentialStore())` 注入，main.ts 内的初始化复用该后端。
 * 扩展等配置另走密钥封装，不经过模型凭据注入；启动前强制用临时数据目录中的文件密钥。
 *
 * 隔离底线（在最前面、任何动态 import（config / models / 内存凭据）之前执行）：
 *  - `PIA_DATA_DIR` 必须是可信临时目录（`os.tmpdir()`、`/tmp`、`/private/tmp`）；缺失或不可信时
 *    改用一个新的 `mkdtempSync` 临时目录，**绝不沿用用户真实数据目录**；
 *  - `PIA_WORKSPACE` 必须落在该临时数据目录内，否则强制覆盖为 `<DATA>/workspace`，绝不写用户真实工作区。
 *
 * 证据：用一个计数代理包住注入的内存后端，启动完成后把「内存后端被调用次数」写进
 * `PIA_TEST_STARTUP_FILE` 指定的 JSON，同时记录实际绑定端口和实例 ID。次数 > 0 说明凭据访问走了内存后端。
 * 是否调用 `security` 由测试方用 PATH 上的假 `security` 探测。
 * 只在测试里使用；生产仍走 `src/main.ts`，不读取本文件。
 */
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CredentialStore } from "@earendil-works/pi-ai";

// 在任何产品模块加载前覆盖继承值，扩展配置也不得触及系统钥匙串。
process.env.PIA_SECRETS = "file";
// fail-closed：测试进程默认拒绝打开真实终端；需要无头登录的用例必须在 preload 里显式覆盖。
{
	const { agyLoginLaunch, setAgyLoginLaunchForTests } = await import("../src/cli-agents/agy-login-hook.ts");
	// 已由 preload 注入无头启动器时保留它；否则 fail-closed，绝不开真实终端。
	if (!agyLoginLaunch()) {
		setAgyLoginLaunchForTests(() => {
			throw new Error("[test-guard] 禁止在测试中打开真实 macOS Terminal");
		});
	}
}
const statusFile = process.env.PIA_TEST_STARTUP_FILE;

/** 规范化到真实路径（跟随 macOS `/tmp` → `/private/tmp` 这类符号链接）；不存在时用最近的存在祖先。 */
const canonical = (p: string): string => {
	let abs = resolve(p);
	if (existsSync(abs)) return realpathSync(abs);
	const tail: string[] = [];
	while (!existsSync(abs) && dirname(abs) !== abs) {
		tail.unshift(basename(abs));
		abs = dirname(abs);
	}
	return join(existsSync(abs) ? realpathSync(abs) : abs, ...tail);
};
const isWithin = (child: string, parent: string): boolean => {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
/** 用 path.relative 精确判断，避免 `/tmpx`、`/tmpfoo` 被简单前缀误判。 */
const trustedRoots = [tmpdir(), "/tmp", "/private/tmp"].map(canonical);
const isTrustedTemp = (p: string): boolean => {
	const c = canonical(p);
	return trustedRoots.some((root) => isWithin(c, root));
};

const rawData = process.env.PIA_DATA_DIR?.trim() ?? "";
if (!rawData || !isTrustedTemp(rawData)) {
	const fresh = mkdtempSync(join(tmpdir(), "pia-launch-memory-"));
	process.stderr.write(`[launch-memory] 不可信/缺失的 PIA_DATA_DIR=${JSON.stringify(rawData)} → 改用临时目录 ${fresh}\n`);
	process.env.PIA_DATA_DIR = fresh;
}
const dataDir = process.env.PIA_DATA_DIR as string;
const rawWorkspace = process.env.PIA_WORKSPACE?.trim() ?? "";
if (!rawWorkspace || !isTrustedTemp(rawWorkspace) || !isWithin(canonical(rawWorkspace), canonical(dataDir))) {
	const safe = join(dataDir, "workspace");
	process.stderr.write(`[launch-memory] 越界/不可信的 PIA_WORKSPACE=${JSON.stringify(rawWorkspace)} → 覆盖为 ${safe}\n`);
	process.env.PIA_WORKSPACE = safe;
}

let storeCalls = 0;
// Only this isolated launcher accepts the local Codex protocol fixture; production
// never imports it. Its synthetic OAuth token and loopback URL cannot reach upstream.
const codexUrl = process.env.PIA_TEST_CODEX_URL;
const codexFixture = codexUrl ? await import("./fixtures/mock-codex-responses.ts") : undefined;
const base = (await import("./in-memory-credentials.ts")).memoryCredentialStore(codexFixture?.codexFixtureCredentials());
const countingStore = new Proxy(base, {
	get(target, prop, receiver) {
		const v = Reflect.get(target, prop, receiver) as unknown;
		if (typeof v !== "function") return v;
		return (...args: unknown[]) => {
			storeCalls++;
			return (v as (...a: unknown[]) => unknown).apply(target, args);
		};
	},
}) as CredentialStore;

const { initModels } = await import("../src/models.ts");
await initModels(countingStore);
// 动态导入 main.ts：它内部的无参 initModels() 复用上面注入的内存后端，不碰 OS 钥匙串。
const { httpServer } = await import("../src/main.ts");
export { httpServer };
if (codexUrl && codexFixture) await codexFixture.registerMockCodex((await import("../src/models.ts")).models, codexUrl);

if (statusFile) {
	if (!httpServer.listening) await once(httpServer, "listening");
	const address = httpServer.address();
	const { identity } = await import("../src/identity.ts");
	try {
		const pending = `${statusFile}.${process.pid}.tmp`;
		writeFileSync(pending, JSON.stringify({ storeCalls, port: typeof address === "object" ? address?.port : undefined, serverId: identity().serverId }));
		renameSync(pending, statusFile);
	} catch {
		/* 状态文件只是证据，写不进去不影响服务 */
	}
}
// HTTP 监听器保活；允许其他测试入口在启动完成后复用同一个服务进程。
