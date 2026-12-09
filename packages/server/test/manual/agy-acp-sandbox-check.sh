#!/usr/bin/env bash
# 反重力 ACP 的一次性沙箱自检。
#
# 这个脚本只做两件事：
#   1) 证明「系统层强制」真的生效（内核拒绝 vs 死代理，能区分）；
#   2) 用假 ACP 程序证明握手入口能完成、失败退出码能传出去。
#
# 它不启动本机正式 agy，不读真实 HOME，不联网到外部。
# 注意：脚本里的 PIA_ALLOW_START_AGY=1 只是脚本自己的开关，不构成任何项目审批；
#       真跑官方程序必须另行人工授权（见 README / agy-acp-macos-first-run.md）。
set -uo pipefail

# Node 解析：显式 NODE 环境变量 → PATH → 常见安装位置；都找不到就明确报先决条件（不自动安装）
resolve_node() {
  if [ -n "${NODE:-}" ]; then printf '%s' "$NODE"; return 0; fi
  local c
  if c="$(command -v node 2>/dev/null)" && [ -n "$c" ]; then printf '%s' "$c"; return 0; fi
  for c in /opt/homebrew/opt/node@24/bin/node /opt/homebrew/opt/node/bin/node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && printf '%s' "$c" && return 0
  done
  return 1
}
if ! NODE="$(resolve_node)"; then
  cat >&2 <<'EOF'
先决条件不满足：找不到 Node.js（>= 20）。

本脚本不安装依赖、不改 PATH、不动系统。请任选一种方式提供 Node：
  1) 把 Node 加进 PATH 再跑：export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
  2) 或直接指定：NODE=/opt/homebrew/opt/node@24/bin/node bash test/manual/agy-acp-sandbox-check.sh --selftest

其余先决条件：macOS（需要 /usr/bin/sandbox-exec，系统自带，免提权）、bash 3.2+。
EOF
  exit 3
fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROFILE_TEMPLATE="$HERE/agy-acp-macos.sb"
PROBE="$HERE/agy-acp-handshake.mjs"
FAKE="$HERE/fake-agy-acp.mjs"
REAL_HOME="$HOME"

MODE="selfcheck"
AGY=""
PID=""
while [ $# -gt 0 ]; do
  case "$1" in
    --selftest) MODE="selftest" ;;
    --handshake) MODE="handshake" ;;
    --agy) shift; AGY="${1:-}" ;;
    --pid) shift; PID="${1:-}" ;;
    -h|--help)
      sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
  shift
done

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "  ✓ $*"; }

[ "$(uname -s)" = "Darwin" ] || { echo "SKIP: 仅 macOS 有 sandbox-exec"; exit 0; }
[ -x /usr/bin/sandbox-exec ] || fail "找不到 /usr/bin/sandbox-exec"

SBX="$(mktemp -d "${TMPDIR:-/tmp}/pia-agy-sandbox.XXXXXX")" || fail "建不了一次性目录"
SBX="$(cd "$SBX" && pwd -P)"
cleanup() {
  [ -n "${LISTENER_PID:-}" ] && kill "$LISTENER_PID" 2>/dev/null
  rm -rf "$SBX"
}
trap cleanup EXIT
mkdir -p "$SBX/run" "$SBX/tmp" "$SBX/work"

# 两个受控端口：一个拿来放行并起监听，一个从不监听（应被内核拒绝）
free_port() { "$NODE" -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
ALLOW_PORT="$(free_port)" || fail "取不到放行端口"
DENY_PORT="$(free_port)" || fail "取不到拒绝端口"
[ "$ALLOW_PORT" != "$DENY_PORT" ] || fail "两个端口撞了"
[ -n "$ALLOW_PORT" ] && [ -n "$DENY_PORT" ] || fail "端口为空（unknown）"

PROFILE="$SBX/profile.sb"
sed -e "s|__SBX__|$SBX|g" -e "s|__REAL_HOME__|$REAL_HOME|g" -e "s|__PROXY_PORT__|$ALLOW_PORT|g" \
  "$PROFILE_TEMPLATE" >"$PROFILE" || fail "生成沙箱配置失败"
grep -q "$ALLOW_PORT" "$PROFILE" || fail "沙箱配置里没写上放行端口"
grep -q '__' "$PROFILE" && fail "沙箱配置还有未替换的占位符"

sandboxed() { ( cd "$SBX/work" && TMPDIR="$SBX/tmp" /usr/bin/sandbox-exec -f "$PROFILE" "$@" ); }

# 连接探测：把 errno 原样打出来，不做猜测
connect_probe() {
  local port="$1"
  sandboxed "$NODE" -e '
const net = require("node:net");
const port = Number(process.argv[1]);
const s = net.connect({ host: "127.0.0.1", port });
s.setTimeout(2000);
s.on("connect", () => { console.log("CONNECTED"); s.destroy(); });
s.on("timeout", () => { console.log("TIMEOUT"); s.destroy(); });
s.on("error", (e) => { console.log("ERR:" + (e.code || e.message)); });
' "$port"
}

echo "== 一次性目录：$SBX"
echo "== 放行端口：$ALLOW_PORT  拒绝端口：$DENY_PORT"

# 1) 真实 HOME 不可读
if sandboxed /bin/ls "$REAL_HOME" >/dev/null 2>&1; then
  fail "沙箱内仍能列真实 HOME"
else
  ok "真实 HOME 在沙箱内不可读"
fi

# 2) 一次性目录可写（排除「全都关了」的假通过）
if sandboxed /usr/bin/touch "$SBX/work/probe.txt" 2>/dev/null && [ -f "$SBX/work/probe.txt" ]; then
  ok "一次性目录可写"
else
  fail "一次性目录不可写（沙箱过严，结果不可信）"
fi

# 3) 放行路径：先起一个真监听，必须 CONNECTED
"$NODE" -e '
const net = require("node:net");
const s = net.createServer((c) => c.end());
s.listen(Number(process.argv[1]), "127.0.0.1", () => process.stdout.write("ready\n"));
process.on("SIGTERM", () => process.exit(0));
' "$ALLOW_PORT" >"$SBX/run/listener.log" 2>&1 &
LISTENER_PID=$!
for _ in $(seq 1 40); do grep -q ready "$SBX/run/listener.log" 2>/dev/null && break; sleep 0.05; done
grep -q ready "$SBX/run/listener.log" || fail "本地监听器没起来"
RES_ALLOW="$(connect_probe "$ALLOW_PORT")"
case "$RES_ALLOW" in
  CONNECTED) ok "放行端口可连（监听器在场）" ;;
  *) fail "放行端口不通：$RES_ALLOW" ;;
esac

# 4) 放行路径 + 无监听 = 死代理：必须是 ECONNREFUSED，CONNECTED 说明端口被别的东西占了
kill "$LISTENER_PID" 2>/dev/null; wait "$LISTENER_PID" 2>/dev/null; LISTENER_PID=""
for _ in $(seq 1 40); do connect_probe "$ALLOW_PORT" | grep -q ECONNREFUSED && break; sleep 0.05; done
RES_DEAD="$(connect_probe "$ALLOW_PORT")"
case "$RES_DEAD" in
  ERR:ECONNREFUSED) ok "放行端口无监听时报 ECONNREFUSED（死代理，不是隔离失败）" ;;
  CONNECTED) fail "放行端口仍有人监听（$ALLOW_PORT），无法当作死代理场景" ;;
  *) fail "放行端口无监听时的结果不可判定：$RES_DEAD" ;;
esac

# 5) 拒绝路径：必须是内核 EPERM（不能是 ECONNREFUSED，否则说明规则没生效）
RES_DENY="$(connect_probe "$DENY_PORT")"
case "$RES_DENY" in
  ERR:EPERM) ok "非代理端口被内核拒绝（EPERM）" ;;
  ERR:ECONNREFUSED) fail "非代理端口是 ECONNREFUSED 而不是 EPERM → 网络规则没生效" ;;
  CONNECTED) fail "非代理端口居然连通了" ;;
  *) fail "非代理端口结果不可判定：$RES_DENY" ;;
esac

# 6) 探测脚本必须放在一次性目录里（真实 HOME 在沙箱内不可读）
cp "$PROBE" "$SBX/probe.mjs" || fail "探测脚本拷不进去"
cp "$FAKE" "$SBX/fake-agy.mjs" || fail "假程序拷不进去"
ok "探测脚本与假程序已放进一次性目录"

# 假程序的启动包装：探针只接受「一个可执行文件」，所以把解释器和脚本包成一个小启动器
cat >"$SBX/fake-agy" <<EOF
#!/bin/sh
exec "$NODE" "$SBX/fake-agy.mjs" "\$@"
EOF
cat >"$SBX/fake-agy-fail" <<EOF
#!/bin/sh
exec "$NODE" "$SBX/fake-agy.mjs" --fail-auth "\$@"
EOF
chmod 755 "$SBX/fake-agy" "$SBX/fake-agy-fail"

# 7) 握手入口：假程序正常回包 → 探针退出码必须是 0，且回包结构合格
set +e
OUT_OK="$(sandboxed "$NODE" "$SBX/probe.mjs" --agy "$SBX/fake-agy" --timeout 8000 2>&1)"; RC_OK=$?
set -e
echo "$OUT_OK" | sed 's/^/    /'
[ "$RC_OK" -eq 0 ] || fail "握手自检应成功，实际退出码 $RC_OK"
echo "$OUT_OK" | grep -q 'protocolVersion=' || fail "成功输出里没有协议字段"
ok "握手入口能完成，且按回包结构判定成功"

# 8) 官方认证拒绝（-32000）→ 探针必须失败，退出码 1 能传出来
set +e
OUT_BAD="$(sandboxed "$NODE" "$SBX/probe.mjs" --agy "$SBX/fake-agy-fail" --timeout 8000 2>&1)"; RC_BAD=$?
set -e
echo "$OUT_BAD" | sed 's/^/    /'
[ "$RC_BAD" -eq 1 ] || fail "认证拒绝应退出 1，实际 $RC_BAD（把失败当成功了）"
echo "$OUT_BAD" | grep -q -- '-32000' || fail "失败输出里没有 -32000 证据"
ok "认证拒绝不会被当成功，退出码已传递"

# 9) 没收到请求时假程序不许假装成功
set +e
"$NODE" "$SBX/fake-agy.mjs" </dev/null >/dev/null 2>&1; FAKE_RC=$?
set -e
[ "$FAKE_RC" -eq 4 ] || fail "假程序空输入应退出 4，实际 $FAKE_RC"
ok "假程序空输入不假成功"

case "$MODE" in
  selfcheck|selftest)
    echo "SELFTEST PASS"
    ;;
  handshake)
    if [ "${PIA_ALLOW_START_AGY:-0}" != "1" ]; then
      echo "BLOCKED: 未设置 PIA_ALLOW_START_AGY=1（脚本开关，不等于项目审批）" >&2
      exit 2
    fi
    [ -n "$AGY" ] || fail "需要 --agy <官方程序路径>"
    [ -x "$AGY" ] || fail "不是可执行文件：$AGY"
    # 官方程序同样只允许在一次性目录里、沙箱内跑
    cp "$AGY" "$SBX/agy" && chmod 755 "$SBX/agy"
    echo "== 官方程序握手（仍不登录）"
    set +e
    OUT_REAL="$(sandboxed "$NODE" "$SBX/probe.mjs" --agy "$SBX/agy" --timeout 20000 2>&1)"; RC_REAL=$?
    set -e
    echo "$OUT_REAL" | sed 's/^/    /'
    echo "官方握手退出码：$RC_REAL"
    ;;
esac

# 9) 采样只在显式给 PID 时做；绝不按进程名找
if [ -n "$PID" ]; then
  PS_CMD="$(ps -o command= -p "$PID" 2>/dev/null || true)"
  case "$PS_CMD" in
    *acp*) ok "采样目标 PID=$PID（命令：$PS_CMD）" ;;
    "") fail "PID $PID 不存在" ;;
    *) fail "PID $PID 不是 acp 进程：$PS_CMD" ;;
  esac
  echo "  -- 单次快照（观察级，不等于全程无访问）"
  lsof -nP -p "$PID" 2>/dev/null | awk 'NR==1 || /TCP|Keychains/' | sed 's/^/    /'
fi

echo "== 结束：上面 '强制' 项只覆盖直连与 HOME 文件访问；系统服务、mach-lookup、浏览器等面不在结论内"
