// 把 macOS 沙箱自检纳入自动回归：只跑假程序与本地回环，不启动官方 agy、不联网、不登录。
// 非 macOS 平台直接跳过（sandbox-exec 是 macOS 专有）。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

test("macOS 沙箱自检：强制项可判定、握手入口能区分成功与认证拒绝", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("仅 macOS 提供 sandbox-exec");
    return;
  }
  const script = path.join(here, "manual", "agy-acp-sandbox-check.sh");
  const { stdout } = await run("bash", [script, "--selftest"], {
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, PIA_ALLOW_START_AGY: "0" },
  });

  assert.match(stdout, /SELFTEST PASS/, "自检应整体通过");
  assert.match(stdout, /真实 HOME 在沙箱内不可读/);
  assert.match(stdout, /放行端口可连（监听器在场）/);
  assert.match(stdout, /放行端口无监听时报 ECONNREFUSED/);
  assert.match(stdout, /非代理端口被内核拒绝（EPERM）/);
  assert.match(stdout, /握手入口能完成，且按回包结构判定成功/);
  assert.match(stdout, /认证拒绝不会被当成功/);

  // 反例守护：不能出现「端口连通却被记成死代理」这种自相矛盾的结论
  const deadIdx = stdout.indexOf("放行端口无监听时报 ECONNREFUSED");
  assert.ok(deadIdx > 0, "死代理判定应在输出里出现");
  assert.doesNotMatch(stdout.slice(deadIdx, deadIdx + 200), /CONNECTED/, "死代理结论里不许出现 CONNECTED");
  assert.doesNotMatch(stdout, /FAIL:/, "不应有失败项");
});
