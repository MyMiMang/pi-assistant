#!/usr/bin/env node
// 不登录的 ACP 握手探针：只发 initialize，按协议回包判定成功，不靠输出文本猜。
// 退出码：0=回包结构合格；1=回包是错误或结构不合格；2=进程起不来；3=超时；4=未发出请求。
// 用法：node agy-acp-handshake.mjs --agy <可执行文件> [--timeout 20000]
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const pick = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const agy = pick("--agy");
const timeoutMs = Number(pick("--timeout") ?? 20000);
if (!agy) {
  console.error("需要 --agy <可执行文件路径>");
  process.exit(2);
}

const child = spawn(agy, ["acp"], {
  stdio: ["pipe", "pipe", "pipe"],
  cwd: process.cwd(),
  env: { ...process.env, PIA_ACP_PROBE: "1" },
});
const stderr = [];
child.stderr.on("data", (b) => stderr.push(String(b)));

let out = "";
let settled = false;
const finish = (code, text) => {
  if (settled) return;
  settled = true;
  (code === 0 ? console.log : console.error)(text);
  try {
    child.stdin.end();
  } catch {}
  setTimeout(() => child.kill("SIGTERM"), 200).unref?.();
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1000).unref?.();
};

const timer = setTimeout(() => {
  finish(3, `✗ 握手超时（${timeoutMs}ms）；stderr：${stderr.join("").trim().slice(0, 400)}`);
}, timeoutMs);

child.on("error", (err) => {
  clearTimeout(timer);
  finish(2, `✗ 进程起不来：${err.message}`);
});

const checkResult = (msg) => {
  if (msg.error) {
    finish(1, `✗ 握手被拒（这是失败，不是成功）：${JSON.stringify(msg.error).slice(0, 300)}`);
    return;
  }
  const res = msg.result;
  if (!res || typeof res !== "object") {
    finish(1, "✗ 回包没有 result 对象");
    return;
  }
  if (typeof res.protocolVersion !== "number") {
    finish(1, "✗ 回包缺 protocolVersion（不是合格握手）");
    return;
  }
  if (!res.agentCapabilities || typeof res.agentCapabilities !== "object") {
    finish(1, "✗ 回包缺 agentCapabilities");
    return;
  }
  if (!Array.isArray(res.authMethods)) {
    finish(1, "✗ 回包缺 authMethods 数组");
    return;
  }
  clearTimeout(timer);
  const caps = res.agentCapabilities;
  const sess = caps.sessionCapabilities ?? {};
  const prompt = caps.promptCapabilities ?? {};
  console.log("✓ 握手回包结构合格");
  console.log(`  protocolVersion=${res.protocolVersion}`);
  console.log(`  loadSession=${caps.loadSession === true}`);
  console.log(`  sessionCapabilities=${Object.entries(sess).filter(([, v]) => v).map(([k]) => k).join(",") || "(空)"}`);
  console.log(`  prompt.image=${prompt.image === true} prompt.embeddedContext=${prompt.embeddedContext === true}`);
  console.log(`  authMethods=${res.authMethods.map((m) => m.id).join(",") || "(空)"}`);
  finish(0, "（探针结束：未登录、未建会话）");
};

child.stdout.on("data", (buf) => {
  out += String(buf);
  let idx;
  while ((idx = out.indexOf("\n")) >= 0) {
    const line = out.slice(0, idx).trim();
    out = out.slice(idx + 1);
    if (!line || settled) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id !== 1) continue;
    checkResult(msg);
    return;
  }
});

child.on("exit", (code, signal) => {
  if (settled) return;
  clearTimeout(timer);
  finish(1, `✗ 进程提前退出（code=${code ?? "null"} signal=${signal ?? "-"}）；stderr：${stderr.join("").trim().slice(0, 400) || "(空)"}`);
});

child.stdin.write(
  `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
  })}\n`,
);
