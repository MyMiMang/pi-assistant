/** 官方命令认证：不记录输出、凭据或账号；取消结束进程。 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { terminalAuth } from "./terminal-auth.ts";
import { buildNativeAcpEnv, type ManagedCliId } from "./native-env.ts";
import { ensureCodexFileStoreConfig } from "../codex-accounts/cli-sync.ts";
import { managedCliEnv } from "./managed-env.ts";
import { buildOpencodeEnv } from "./opencode-launch.ts";

export interface ManagedAuthInput {
 id: Extract<ManagedCliId, "claude-code" | "codex" | "opencode" | "antigravity">;
 command: string;
 args?: string[];
 dataDir: string;
 signal: AbortSignal;
 baseEnv?: NodeJS.ProcessEnv;
 /** 仅由受管宿主指定，不能从宿主环境、调用参数或用户 HOME 继承。 */
 codexHome?: string;
 claudeLoginOptions?: {
  endpoints?: NonNullable<Parameters<typeof import("../claude-egress/guard.ts").prepareClaudeEnv>[1]>["endpoints"];
  chromePath?: string | null;
 };
 terminalLaunch?: (script: string) => { command: string; args: string[] };
}
export async function runManagedLogin(input: ManagedAuthInput): Promise<void> {
 // 不只改 CODEX_HOME：HOME、XDG、npm 目录和 Windows 别名也要随本次登录隔离。
 const home = input.id === "codex" ? input.codexHome : undefined;
 let env = home ? buildNativeAcpEnv({ ...input, homeOverride: home, realHome: null }, { CODEX_HOME: home })
  : input.id === "opencode" ? buildOpencodeEnv(input) : managedCliEnv(input.dataDir, input.id, input);
 if (input.id === "codex" && !home) ensureCodexFileStoreConfig(env.CODEX_HOME!);
 let browser: Awaited<ReturnType<typeof import("../claude-egress/login-browser.ts").prepareClaudeLoginBrowser>> | undefined;
 if (input.id === "claude-code") {
  const { prepareClaudeEnv } = await import("../claude-egress/guard.ts");
  const prepared = await prepareClaudeEnv(env, { login: true, signal: input.signal, endpoints: input.claudeLoginOptions?.endpoints });
  env = prepared.env;
  if (prepared.loginProxy) {
   const { prepareClaudeLoginBrowser } = await import("../claude-egress/login-browser.ts");
   browser = await prepareClaudeLoginBrowser({ dataDir: input.dataDir, env, proxy: prepared.loginProxy, timezone: prepared.loginTimezone, signal: input.signal, chromePath: input.claudeLoginOptions?.chromePath });
   env = browser.env;
  }
 }
 // Google 官方 CHANGELOG 1.5.0：acp --login 为 Terminal Auth，交互登录后退出。
 const args = input.id === "antigravity" ? ["acp", "--login"] : input.id === "codex" ? ["login"] : ["auth", "login"];
 if (input.id === "opencode" || input.id === "antigravity") return terminalAuth({ command: input.command, args: [...(input.args ?? []), ...args], env, root: join(input.dataDir, "cli-agents", input.id, "auth-runs"), signal: input.signal, launch: input.terminalLaunch });
 const signal = browser?.signal ?? input.signal;
 try {
  return await new Promise<void>((resolve, reject) => {
   signal.throwIfAborted();
   const child = spawn(input.command, [...(input.args ?? []), ...args], { env, windowsHide: true, stdio: "ignore" });
   let timer: NodeJS.Timeout | undefined;
   const cancel = () => { child.kill(); timer = setTimeout(() => child.kill("SIGKILL"), 2000); timer.unref(); };
   signal.addEventListener("abort", cancel, { once: true });
   const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); };
   child.once("error", e => { cleanup(); reject(e); });
   child.once("close", code => {
    cleanup();
    if (signal.aborted) reject(new Error("登录已取消"));
    else if (code === 0) resolve();
    else reject(new Error(`官方登录命令未完成（退出码 ${code ?? "未知"}）`));
   });
  });
 } finally { await browser?.close(); }
}
