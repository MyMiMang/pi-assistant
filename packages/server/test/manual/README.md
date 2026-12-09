# 手工 / 沙箱验证（不进 CI、不碰真实账号）

这一目录放「需要一次性环境才能跑」的验证步骤。自动回归在 `test/agy-acp-*.test.ts`（全部用假 ACP 与本地 MCP，不联网、不登录）。

## 反重力 ACP 阶段一

- `bash test/manual/agy-acp-sandbox-check.sh`：一次性 HOME / XDG + 死代理，做官方 `agy --version` 与不登录的 `initialize` 握手，并打印目录隔离事实。
  它**不能**证明系统级 fail-closed，也不能证明官方二进制不读系统钥匙串——只说明进程环境里给了什么。
- 系统级证据（需 sudo，脚本不执行）：`fs_usage` 看钥匙串访问、`lsof -i` 看出口、`log stream` 看官方日志。
- 官方登录：只用 `agy acp --help` 确认官方自己提供登录参数；真正登录必须账号本人操作，Pi 不碰 OAuth，也不调用官方内部接口。
- 真实双账号 A→B→A：前置是两个账号各自在隔离目录里由官方程序登录完成；验收记录「会话 ID / 旧账号标记 / 迟到事件 / 出口抓包」四项。
- 平台：macOS 钥匙串是用户级共享；Linux Secret Service 走 D-Bus；Windows Credential Manager 用户级。三者都需要系统调用级证据，拿不到就记「未验证」。

## 自动回归对应关系

| 关注点 | 测试 |
| --- | --- |
| 启动票绑定账号 / 世代 / 进程，A→B 交错不串环境 | `agy-acp-adapter.test.ts` |
| 恢复重放不执行工具、旧桥在 B 轮被拒（真实 AcpProcess + 假 ACP 子进程 + 真 HTTP MCP） | `agy-acp-integration.test.ts` |
| 代理门禁拦截（缺绑定 / 节点失败 / 隔离建不起来） | 两个文件都有 |
| 额度：官方无通道就显式不可用 | `agy-acp-adapter.test.ts` |
