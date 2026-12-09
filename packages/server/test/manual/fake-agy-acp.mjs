#!/usr/bin/env node
// 只用于验证「握手入口」本身：一个最小的假 ACP 进程，绝不联网、不读写真实 HOME。
// initialize → 正常回包；带 --fail-auth 时回官方同款认证拒绝（-32000），用来验证失败退出码能传出去。
// 用法：node fake-agy-acp.mjs [--fail-auth] [--version]
const args = process.argv.slice(2);
const failAuth = args.includes("--fail-auth");
if (args.includes("--version")) {
  console.log("fake-agy 0.0.0-selftest");
  process.exit(0);
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
let pending = "";
let served = 0;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let idx;
  while ((idx = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, idx).trim();
    pending = pending.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method !== "initialize") continue;
    served += 1;
    if (failAuth) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "Authentication required: please sign in with your Google account" },
      });
      continue;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: true, close: true, additionalDirectories: true },
          promptCapabilities: { image: true, embeddedContext: true },
        },
        authMethods: [
          { id: "google", name: "Sign in with Google", type: "browser" },
          { id: "google-enterprise", name: "Sign in with Google (enterprise)", type: "browser" },
        ],
      },
    });
  }
});

process.stdin.on("end", () => process.exit(served > 0 ? 0 : 4));
