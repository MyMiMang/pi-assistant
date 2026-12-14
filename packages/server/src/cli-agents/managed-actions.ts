/** 受管只借脑子渠道的安装、手动更新、认证状态；复用唯一安装器。 */
import { nativeInstaller, managedArgs, releaseFor } from "./managed-install.ts";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { activeCodexHome, codexAuthVersion, ensureCodexFileStoreConfig, readCodexAuth } from "../codex-accounts/cli-sync.ts";
import { codexVault } from "../codex-accounts/vault.ts";
import { runManagedLogin, type ManagedAuthInput } from "./managed-auth.ts";
import { prepareNativeAcpHome } from "./native-env.ts";
import { config } from "../config.ts";
import { agyAccountGate } from "./agy-account-gate.ts";
import { accountJournal, blockUnverifiedAccount, setActiveAgyRtAccount } from "./agy-account-journal.ts";

/** 测试通过模块 preload 注入假终端，生产入口不接受外部命令。 */
export const managedAuthRunner = { login: runManagedLogin };

/**
 * 官方档案登录的窄绑定：装配时（http.ts）注入唯一的 agyVault 控制器，
 * 避免模块循环依赖，也不产生第二份忙态。未绑定时反重力登录明确不可用，绝不回退旧登录流程。
 */
/** 托管安装/更新是否占用反重力（供 vault 侧反向互斥读取，不新增第二份 login 状态）。 */
export const managedBusy: { antigravity: () => boolean } = { antigravity: () => false };

export const agyOfficialLogin: {
	start?: () => unknown;
	cancel?: () => unknown;
	peek?: () => { operation: "login" } | null;
} = {};
import { compareAgyVersions } from "./agy-update-version.ts";
import type { NativeRelease } from "./native-install.ts";

/** 官方 CLI 直接写登录文件。已有账号时必须在独立目录登录，绝不借当前账号的目录。 */
async function loginCodex(input: ManagedAuthInput) {
 const vault = codexVault;
 const staging = !!vault?.snapshot().accounts.length;
 const home = staging ? join(input.dataDir, "cli-agents", "codex", "login-staging-" + randomUUID()) : activeCodexHome(input.dataDir);
 try {
  ensureCodexFileStoreConfig(home);
  const previous = codexAuthVersion(home);
  await managedAuthRunner.login({ ...input, codexHome: home });
  input.signal.throwIfAborted();
  const parsed = readCodexAuth(home, previous);
  if (!parsed?.idToken || !vault) return false; // 兼容仅创建登录标记的假 CLI
  await vault.ingestCliLogin(parsed);
  return true;
 } finally {
  if (staging) rmSync(home, { recursive: true, force: true });
 }
}

export function managedActions(id: "claude-code" | "codex" | "opencode" | "antigravity", envName: string, command: () => string | null, recheck: () => Promise<unknown>) {
 let operation: "install" | "update" | "login" | undefined;
 let loginPending = false;
 let controller: AbortController | undefined;
 let exclusiveRevision: number | undefined;
 let error: string | undefined;
 let latest: NativeRelease | undefined;
 function updateAvailable(current = nativeInstaller.installed(id)) {
  if (!latest || latest.updateBlocked) return false;
  const installed = current?.version;
  return !installed || (id === "antigravity" ? (compareAgyVersions(latest.version, installed) ?? 0) > 0 : latest.version !== installed);
 }
 function start(kind: typeof operation) {
  if (kind === "login" && id === "antigravity") {
   // 反重力登录一律走官方档案控制器；未绑定即明确不可用，不回退旧登录流程。
   if (!agyOfficialLogin.start) throw new Error("官方档案登录入口未就绪：请重启 Pi 后通过反重力账号登录");
   // 忙态只有一份：读 vault 的只读状态，不另设 login operation。
   if (loginPending || agyOfficialLogin.peek?.()?.operation === "login" || operation) return { started: false };
   if (managedBusy.antigravity()) throw new Error("正在安装或更新，请稍后再登录");
   loginPending = true;
   let task: unknown;
   try { task = agyOfficialLogin.start(); }
   catch (e) { loginPending = false; throw e; } // 同步抛错立即释放，可重试
   void Promise.resolve(task).catch(() => {}).finally(() => { loginPending = false; });
   return { started: true, mode: "official-cli" };
  }
  // 反向互斥：安装/更新不得与官方登录并发
  if (id === "antigravity" && agyOfficialLogin.peek?.()?.operation === "login") return { started: false };
  if (operation) return { started: false };
  if (kind === "update" && !latest) throw new Error("请先检查更新");
  if (kind === "update" && latest?.updateBlocked) throw new Error(latest.updateBlocked);
  if (kind === "update" && id === "antigravity" && !updateAvailable()) throw new Error("没有更新的 Antigravity 版本");
  operation = kind; error = undefined;
  if (id === "antigravity") managedBusy.antigravity = () => operation === "install" || operation === "update";
  const current = controller = new AbortController();
  void (async () => {
   const before = id === "antigravity" ? agyAccountGate.readRevision() : null;
   const acquiring = id === "antigravity" ? agyAccountGate.manage() : undefined;
   // manage marks the exclusive revision synchronously, including while retiring idle processes.
   if (before !== null && agyAccountGate.readExclusiveRevision() === before + 1) exclusiveRevision = before + 1;
   const release = await acquiring;
   if (id === "antigravity" && !release) throw new Error("Antigravity 仍有任务或账号操作，暂不能继续。");
   try {
   if (current.signal.aborted) return;
   if (id === "antigravity" && kind !== "login" && accountJournal()) {
    blockUnverifiedAccount();
   }
   if (id !== "codex" || kind !== "login") prepareNativeAcpHome(config.dataDir, id);
   if (kind === "login") {
    const executable = command();
    if (!executable) throw new Error("请先安装工具");
    const input = { id, command: executable, args: managedArgs(id, envName), dataDir: config.dataDir, signal: current.signal };
    if (id === "codex") {
     if (await loginCodex(input)) return; // 账号库的 afterSwitch 已触发重检，避免重复启动
    } else await managedAuthRunner.login(input);
    // 原 Google 登录完成后自动切回原登录环境，保留已导入的 RT 账号列表
    if (id === "antigravity") setActiveAgyRtAccount(null);
   } else await nativeInstaller.install(id, kind === "update" ? latest : undefined);
   } finally { exclusiveRevision = undefined; release?.(); }
   await recheck();
  })().catch(e => { if (!current.signal.aborted) error = e instanceof Error ? e.message : String(e); })
   .finally(() => { operation = undefined; controller = undefined; exclusiveRevision = undefined; });
  return { started: true };
 }
 return {
  busyRevision: () => exclusiveRevision !== undefined && agyAccountGate.readExclusiveRevision() === exclusiveRevision ? exclusiveRevision : undefined,
  extra: () => { const installed = nativeInstaller.installed(id); const issue = !operation && !installed ? nativeInstaller.installIssue(id) : undefined; return ({ ...(installed?.version ? { version: installed!.version } : {}), ...(operation ? { operation } : {}), ...((error ?? issue) ? { error: error ?? issue } : {}), latestVersion: latest?.version, updateBlocked: latest?.updateBlocked, updateAvailable: updateAvailable(installed), untestedVersion: !!installed && installed?.version !== releaseFor(id === "claude-code" ? "@anthropic-ai/claude-code" : id === "codex" ? "@openai/codex" : id === "antigravity" ? "antigravity-cli" : "opencode-ai").version }); },
  actions: {
   install: () => start("install"), login: () => start("login"), update: () => start("update"),
   "check-update": async () => { if (operation || (id === "antigravity" && agyOfficialLogin.peek?.()?.operation === "login")) throw new Error("请等当前操作完成"); latest = undefined; latest = await nativeInstaller.checkUpdate(id); return { ok: true }; },
   cancel: () => {
    if (id === "antigravity") agyOfficialLogin.cancel?.();
    controller?.abort(); nativeInstaller.cancel(id); return { ok: true };
   },
  },
 };
}
