#!/usr/bin/env bash
# 反重力 ACP 沙箱自检：只用一次性环境 + 不需要登录的握手。
# 不登录、不读凭据、不碰真实钥匙串、不运行 App、不接生产代理、不调付费模型。
# 用法：bash test/manual/agy-acp-sandbox-check.sh [agy 可执行文件路径]
set -euo pipefail

AGY="${1:-$(command -v agy || true)}"
if [ -z "$AGY" ] || [ ! -x "$AGY" ]; then
	echo "找不到官方 agy（可以用第一个参数指定路径）；本机未安装就记为「未验证」。" >&2
	exit 2
fi

SBX="$(mktemp -d "${TMPDIR:-/tmp}/pia-agy-sandbox.XXXXXX")"
cleanup() { rm -rf "$SBX"; }
trap cleanup EXIT

# 一次性 HOME / XDG：与真实用户目录完全分开
export HOME="$SBX/home"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_STATE_HOME="$HOME/.local/state"
export TMPDIR="$SBX/tmp"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$TMPDIR"
chmod 700 "$SBX" "$HOME" "$TMPDIR"

# 死代理：不是系统级断网，只用来观察「进程环境里的代理是否被遵守」
export HTTPS_PROXY="http://127.0.0.1:9"
export HTTP_PROXY="http://127.0.0.1:9"
export ALL_PROXY="http://127.0.0.1:9"
export NO_PROXY=""
unset http_proxy https_proxy all_proxy no_proxy 2>/dev/null || true

echo "== 1. 版本（不联网）"
"$AGY" --version || true

echo
echo "== 2. 握手（initialize）：不登录，只看能力与登录缺口"
node --input-type=module - "$AGY" <<'NODE'
const { spawn } = await import("node:child_process");
const bin = process.argv[2];
const child = spawn(bin, ["acp"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: process.env.HOME } });
let out = "";
const done = new Promise((resolve) => {
	const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(undefined); }, 8000);
	const take = (chunk) => { out += String(chunk); if (out.includes("\n")) { clearTimeout(timer); try { child.kill("SIGKILL"); } catch {} resolve(true); } };
	child.stdout.on("data", take);
	child.stderr.on("data", take);
	child.on("exit", () => { clearTimeout(timer); resolve(undefined); });
});
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
await done;
const line = out.split("\n").find((l) => l.includes('"result"') || l.includes('"error"') || l.includes("auth")) || out.trim();
if (!line) console.log("没有收到回包（可能被代理拦住）——这不能证明 fail-closed，只能说明这次没通");
else console.log(line.slice(0, 600));
NODE

echo
echo "== 3. 目录隔离事实（本地可核对）"
echo "HOME=$HOME"
ls -ld "$HOME" "$TMPDIR" | sed 's/^/  /'
echo "  沙箱内 ~/.gemini：$([ -e "$HOME/.gemini" ] && echo "已由官方程序建在沙箱里（$HOME/.gemini）" || echo 未创建)"
echo "  真实用户 ~/.gemini：本脚本没有读写（只改了 HOME 环境变量，不改真实目录）"
echo "  真实用户目录有没有被引用：$(find "$SBX" -type l | wc -l | tr -d ' ') 个符号链接（应为 0）"

cat <<'TIPS'

== 4. 需要 sudo 的系统级证据（本脚本不执行，复制后自己跑）
  # a) 二进制会不会去碰系统凭证库（钥匙串）：真实运行时抓文件访问
  sudo fs_usage -w -f pathname "$(pgrep -f 'agy acp' | head -1)" | grep -i keychain
  # b) 出口有没有绕过代理：观察它实际连了谁
  sudo lsof -nP -p "$(pgrep -f 'agy acp' | head -1)" -i | grep -v 127.0.0.1
  # c) 统一的系统日志（登录 / 凭证相关）
  sudo log stream --predicate 'process == "agy"' --level debug

== 5. 平台差异（同一份 HOME 隔离挡不住的）
  - macOS：系统钥匙串是用户级共享；隔离 HOME 不等于不碰真实钥匙串，必须用 a) 证明。
  - Linux：Secret Service（gnome-keyring / libsecret）走 D-Bus 会话，跨进程共享，HOME 隔离拦不住。
  - Windows：Credential Manager 是用户级，HOME 隔离同样拦不住。
  哪个平台拿不到，就记「该平台未验证」。

== 6. 官方登录入口（只看，不登）
  "$AGY" acp --help   # 确认官方自己提供登录 / 认证参数，Pi 不实现 OAuth
  真正的登录需要账号本人授权，脚本不执行。

== 7. 真实双账号（人工前置，脚本不执行）
  - 前置：两个 Google 账号都已在各自隔离 app-data 目录里由官方程序完成登录（登录动作由账号本人完成）。
  - 验收记录：每次切号记录「会话 ID 是否变化 / 新账号会话里是否出现旧账号标记 / 旧账号迟到事件是否被丢弃 / 代理出口抓包结果」。
TIPS
