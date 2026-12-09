# 手工 / 沙箱验证（不进 CI、不碰真实账号）

这一目录放「需要一次性环境才能跑」的验证步骤。自动回归在 `test/agy-acp-*.test.ts`（全部用假 ACP 与本地 MCP，不联网、不登录）。

## 证据等级（先定口径，避免把观察当证明）

| 等级 | 含义 | 本目录里的例子 |
| --- | --- | --- |
| **强制** | 内核/沙箱直接拒绝，绕不过去 | `agy-acp-macos.sb` 里非代理端口返回 `EPERM`；真实 HOME 不可读 |
| **观察** | 某一时刻看到/没看到，随时可能漏 | 单次 `lsof -i`、单次 `fs_usage` 采样、官方日志 |
| **未验证** | 没有证据，不能推测 | 系统钥匙串实际访问面、真实账号 A→B→A、真实出口 IP |

规则：只有「强制」能支撑「不回落直连」这类结论；「观察」只能写「这一刻没看到」。

## 文件

- `agy-acp-macos.sb`：macOS 沙箱配置模板（占位符由脚本替换）。默认放行 + 精准拒绝：真实 `$HOME` 不可读不可写（凭证与系统钥匙串都在里面，配置不点名具体文件）；除 `localhost:<代理端口>` 外 TCP 出站被内核拒绝。
  为什么不是「默认全拒 + 白名单」：本机实测那样会把 dyld/系统缓存也挡住，二进制直接 Abort，测出来的“被拒”无法归因。代价是 mach-lookup、其余路径、系统服务**不在**保证范围内。
- `fake-agy-acp.mjs`：假 ACP 程序，只回 `initialize`；`--fail-auth` 时回 `-32000`，用来验证失败退出码能传出去。
- `agy-acp-sandbox-check.test.ts`（在 `test/`）：把 `--selftest` 纳入自动回归，非 macOS 跳过。
- `agy-acp-sandbox-check.sh`：`bash agy-acp-sandbox-check.sh` 做系统层强制自检（不启动任何官方进程）。
  自检通过标准：真实 HOME 被拒 + 一次性目录可写 + 现取舍行端口有监听时 `CONNECTED`、无监听时 `ECONNREFUSED` + **现取拒绝端口 `EPERM`** + 假程序握手退出码 0、认证拒绝退出码 1。
  端口每次现取，不依赖本机固定端口；出现 `CONNECTED` 与「应无监听」矛盾时直接判失败，不写成死代理。
- `agy-acp-handshake.mjs`：不登录的 `initialize` 探针，只打印官方公布的能力，不建会话。
- `agy-acp-macos-first-run.md`：macOS 首测的环境选择、可执行步骤、人工登录前后的证据/门禁矩阵。

## 为什么不 pgrep

`pgrep agy` 会选到用户自己已经登录、正在用的进程。采样一律要求显式 `--pid`，并核对命令确实是 `acp`；脚本里没有「按名字找进程」的路径。

## 平台差异

- macOS：沙箱可拦网络与文件；但沙箱外由系统守护进程代办的路径不受本配置约束，仍需观察补齐。
- Linux：等价手段是 network namespace + seccomp/LSM。
- Windows：AppContainer / 防火墙规则另算。
- 系统钥匙串：macOS 用户级共享、Linux 走 D-Bus、Windows 用户级凭据管理器。三者的实际访问面本次都没有证据，统一记「未验证」。

## 自动回归对应关系

| 关注点 | 测试 |
| --- | --- |
| 启动票绑定账号 / 世代 / 进程，A→B 交错不串环境 | `agy-acp-adapter.test.ts` |
| 恢复重放不执行工具、旧桥在 B 轮被拒（真实 AcpProcess + 假 ACP 子进程 + 真 HTTP MCP） | `agy-acp-integration.test.ts` |
| 代理门禁拦截（缺绑定 / 节点失败 / 隔离建不起来） | 两个文件都有 |
| 额度：官方无通道就显式不可用 | `agy-acp-adapter.test.ts` |
