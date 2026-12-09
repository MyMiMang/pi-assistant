#!/bin/bash
# 反重力 ACP：一次性隔离环境自检（macOS）
#
# 这个脚本只做两件事：
#   1) 验证「系统层强制」真的成立——沙箱里连非代理端口内核直接拒（EPERM），
#      连代理端口才是 ECONNREFUSED；真实 HOME（凭证所在）不可读。这是内核拒绝，不是「没观测到连接」。
#   2) 给人工登录前后的握手/采样留出固定入口，但默认不启动任何官方进程。
#
# 纪律：
#   - 不 pgrep 选进程：可能选到用户自己在用的登录进程。采样必须显式给 PID（--pid）。
#   - 单次 lsof / fs_usage 只是时点观察，不能当「没有访问」的证明；报告里只能标「观察」。
#   - 不读凭据内容、不登录、不连外网、不装依赖、不提权、不动生产代理。
#
# 用法：
#   bash agy-acp-sandbox-check.sh                 # 强制自检（安全，不启动 agy）
#   bash agy-acp-sandbox-check.sh --pid 1234      # 对一个你明确知道的 PID 做时点观察（可选）
#   PIA_ALLOW_START_AGY=1 bash agy-acp-sandbox-check.sh --handshake --agy /path/to/agy
#                                                 # 需人工明确同意后才用；隔离未证实前不要跑
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd -P)
PROFILE="$HERE/agy-acp-macos.sb"
MODE=self
PID=""
AGY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --handshake) MODE=handshake ;;
    --pid) MODE=sample; PID="${2:-}"; shift ;;
    --agy) AGY="${2:-}"; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '%s\n' "$*"; }
fail() { say "✗ $*"; }

if [ "$(uname -s)" != "Darwin" ]; then
  fail "本脚本只针对 macOS（sandbox-exec 是 macOS 专有）；其他平台见 README 的差异说明"
  exit 2
fi
if [ ! -x /usr/bin/sandbox-exec ]; then
  fail "找不到 /usr/bin/sandbox-exec：本机无法做系统层强制，只能退化为观察证据"
  exit 2
fi
NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ] && [ -x /opt/homebrew/opt/node@24/bin/node ]; then
  NODE_BIN=/opt/homebrew/opt/node@24/bin/node
  PATH="/opt/homebrew/opt/node@24/bin:$PATH"
fi
if [ -z "$NODE_BIN" ]; then
  fail "需要 node 做端口探测（只做本地 127.0.0.1 连接尝试）"
  exit 2
fi

SBX=$(mktemp -d "${TMPDIR:-/tmp}/pia-agy-sandbox.XXXXXX") || exit 2
SBX=$(cd "$SBX" && pwd -P)   # 沙箱里按真实路径匹配，/var 与 /private/var 要对齐
cleanup() {
  rm -rf "$SBX" 2>/dev/null || true
  [ -n "${LISTENER_PID:-}" ] && kill "$LISTENER_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 在沙箱里执行：cwd 必须在一次性目录内，否则 getcwd 会被拒
sandboxed() {
  ( cd "$SBX" && /usr/bin/sandbox-exec -D SBX="$SBX" -D REAL_HOME="$HOME" -D PROXY_PORT=9 -f "$PROFILE" "$@" )
}

say "== 环境 =="
say "系统：$(sw_vers -productName) $(sw_vers -productVersion) / $(uname -m)"
say "一次性目录：$SBX"
say "沙箱配置：$PROFILE（默认拒绝；真实 HOME 不可读写；出站只放行 localhost:9）"

if [ "$MODE" = "self" ] || [ "$MODE" = "handshake" ]; then
  say ""
  say "== 1. 系统层强制自检（不启动任何官方进程）=="

  # 1a 真实 HOME 不可读：里面就是凭证所在，沙箱一律拒绝，不点名具体文件
  if sandboxed /bin/sh -c 'ls "$HOME" >/dev/null 2>&1'; then
    fail "沙箱里仍能列真实 HOME —— 强制不成立，后面任何结论都不能用"
    exit 1
  else
    say "✓ 真实 HOME 在沙箱内不可读（凭证所在目录被内核拒绝）"
  fi

  # 1b 一次性目录可写（确认不是把整个文件系统都关了导致的假通过）
  if sandboxed /bin/sh -c 'touch ok.marker && [ -f ok.marker ]'; then
    say "✓ 一次性目录可写"
  else
    fail "一次性目录不可写：沙箱配置过严或路径未对齐，结果不可信"
    exit 1
  fi

  # 1c 出站：只放行代理端口（这里是死端口 9），其余端口必须内核拒绝（EPERM）
  say "· 端口探测（本地回环，只有 127.0.0.1，不出网）"
  OUT=$(sandboxed node -e '
    const net=require("net");
    const probe=(port)=>new Promise(r=>{
      const s=net.connect({port,host:"127.0.0.1"});
      s.on("connect",()=>{s.destroy();r("CONNECTED")});
      s.on("error",e=>r(e.code||"ERROR"));
    });
    (async()=>{
      const proxy=await probe(9);
      const other=await probe(47112);
      console.log(proxy+" "+other);
    })()' 2>&1)
  PROXY_RES=$(printf '%s' "$OUT" | awk '{print $1}')
  OTHER_RES=$(printf '%s' "$OUT" | awk '{print $2}')
  if [ "$OTHER_RES" = "EPERM" ]; then
    say "✓ 非代理端口 47112：EPERM（内核拒绝，绕不过去）"
  else
    fail "非代理端口得到 $OTHER_RES（期望 EPERM）：若为 ECONNREFUSED/CONNECTED 说明没有强制，结论全部作废"
    exit 1
  fi
  case "$PROXY_RES" in
    ECONNREFUSED|CONNECTED) say "✓ 代理端口 9：$PROXY_RES（放行路径通到网络栈，只是没人监听=死代理）" ;;
    EPERM) fail "代理端口也被拒：检查配置里的 PROXY_PORT；这会让「只走代理」无法区分" ;;
    *) say "? 代理端口：$PROXY_RES（记录即可，不作为通过条件）" ;;
  esac

  say ""
  say "== 2. 平台差异与未覆盖 =="
  say "· macOS：沙箱可拦网络与文件；但沙箱外由窗口服务器/系统守护进程代办的路径不受本配置约束，需用 fs_usage/log 观察补齐"
  say "· Linux：network namespace + seccomp/LSM 才能等价；Windows：AppContainer/防火墙规则另算"
  say "· 沙箱只约束本进程树，不拦用户已启动的其他 agy 会话（所以采样绝不能用 pgrep）"
fi

if [ "$MODE" = "handshake" ]; then
  say ""
  say "== 3. 无登录握手（受沙箱约束，需人工明确同意）=="
  if [ "${PIA_ALLOW_START_AGY:-}" != "1" ]; then
    fail "未设置 PIA_ALLOW_START_AGY=1：默认不启动官方进程（隔离未证实前不要跑）"
    exit 2
  fi
  [ -n "$AGY" ] || { fail "需要 --agy <可执行文件路径>，不接受从 PATH 猜"; exit 2; }
  [ -x "$AGY" ] || { fail "不可执行：$AGY"; exit 2; }
  say "· 版本（沙箱内、不联网）："
  sandboxed "$AGY" --version 2>&1 | sed 's/^/    /'
  say "· initialize 握手（沙箱内；网络被限制时，若它仍能握手说明该阶段不需要网络）："
  OUT=$(sandboxed node "$HERE/agy-acp-handshake.mjs" --agy "$AGY" 2>&1)
  printf '%s\n' "$OUT" | sed 's/^/    /'
  say "· 判定：握手成功且不产生会话文件 → 该阶段无网络依赖；握手报网络类错误 → 记录为「沙箱强制生效」的证据，不是产品缺陷"
fi

if [ "$MODE" = "sample" ]; then
  say ""
  say "== 3. 时点观察（可选，仅观察，不作证明）=="
  if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
    fail "需要明确、活着的 PID（--pid N）；不接受 pgrep 猜，避免选中用户自己的登录进程"
    exit 2
  fi
  CMD=$(ps -o command= -p "$PID" 2>/dev/null)
  say "PID $PID 命令：$CMD"
  case "$CMD" in
    *acp*) : ;;
    *) fail "这个 PID 看起来不是 acp 进程，拒绝采样"; exit 2 ;;
  esac
  say "下面两条只能说明「这一刻没看到」，不能说明「全程没发生」："
  say "  lsof -nP -p $PID -i | grep -v 127.0.0.1"
  say "  sudo fs_usage -w -f filesys | grep \"pid $PID\"   # 需人工执行，本脚本不提权"
  say "要拿「无旁路」结论，只能用上面第 1 节的系统层强制，不能靠这两行。"
fi

say ""
say "结论口径：默认拒绝 + 非代理端口 EPERM 才算「系统层强制」；单次 lsof/fs_usage 只标「观察」；"
say "真实账号登录、真实双账号切换、系统钥匙串访问面一律记为「未验证」，需账号本人的书面同意与一次性环境。"
