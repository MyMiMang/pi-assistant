#!/usr/bin/env node
// 不登录的 ACP 握手探针：只发 initialize，打印官方公布的能力，然后关掉 stdin 结束进程。
// 不登录、不建会话、不写真实 HOME（配合 agy-acp-macos.sb 在一次性目录里跑）。
// 用法：node agy-acp-handshake.mjs --agy /path/to/agy [--timeout 20000]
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
  env: { ...process.env, PIA_ACP_PROBE: "1" },
});
const stderr = [];
child.stderr.on("data", (b) => stderr.push(String(b)));

let out = "";
let finished = false;
const send = (msg) => {
  try {
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  } catch (err) {
    console.error("写入失败：", err.message);
  }
};
const finish = (code, text) => {
  if (finished) return;
  finished = true;
  console.log(text);
  try {
    child.stdin.end();
  } catch {}
  setTimeout(() => child.kill("SIGTERM"), 300).unref?.();
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1200).unref?.();
};

const timer = setTimeout(() => {
  finish(1, `✗ 握手超时（${timeoutMs}ms）；stderr：${stderr.join("").trim().slice(0, 500)}`);
}, timeoutMs);

child.on("error", (err) => {
  clearTimeout(timer);
  finish(2, `✗ 进程起不来：${err.message}`);
});

child.stdout.on("data", (buf) => {
  out += String(buf);
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id !== 1) continue;
    clearTimeout(timer);
    if (msg.error) {
      finish(1, `✗ 握手被拒：${JSON.stringify(msg.error).slice(0, 400)}`);
      return;
    }
    const res = msg.result ?? {};
    const caps = res.agentCapabilities ?? {};
    console.log("✓ 握手成功");
    console.log(`  协议版本：${res.protocolVersion ?? "(未提供)"}`);
    console.log(`  会话恢复 loadSession：${caps.loadSession === true}`);
    const sess = caps.sessionCapabilities ?? {};
    console.log(`  会话能力：${Object.entries(sess).filter(([, v]) => v).map(([k]) => k).join(", ") || "(无)"}`);
    const prompt = caps.promptCapabilities ?? {};
    console.log(`  提示能力：图片=${prompt.image === true} 内嵌上下文=${prompt.embeddedContext === true}`);
    console.log(`  登录方式：${(res.authMethods ?? []).map((m) => `${m.id}(${m.name ?? m.type ?? "?"})`).join(", ") || "(未提供)"}`);
    finish(0, "（探针结束：未登录、未建会话）");
    return;
  }
});

child.on("exit", (code, signal) => {
  if (finished) return;
  clearTimeout(timer);
  const tail = stderr.join("").trim().slice(0, 500);
  finish(
    code === 0 ? 0 : 1,
    `✗ 进程提前退出（code=${code ?? "null"} signal=${signal ?? "-"}）；stderr：${tail || "(空)"}`,
  );
});

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  },
});
