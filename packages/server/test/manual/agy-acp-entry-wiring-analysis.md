# 接正式入口前的最小改动与只读核对（2026-12-10）

只读梳理，未改任何默认入口。基线 `feat/agy-acp-adapter`。

## 1. 通用 ACP（`src/pi-adapter/cli-models/acp.ts`）现状：启动环境不会被重写

已具备、无需再改：

- `launchScope` 在 `await deps.launchEnv(req)` **之前**冻结（第 160 行附近），取完环境再比一次 `scopeChanged()`，期间切号直接抛错取消启动。
- 复用路径同样校验：`pool.take(..., (p) => scopes.get(p) === launchScope && …)`，`proc && scopeChanged()` 时丢弃，不会把旧进程绑到新档案。
- `done` 回调里先 `scopes.get(started) ?? launchScope` 取启动档案再 `scopes.delete`，空闲退出也带正确档案上报，且只上报一次。
- 环境来自 `launchEnv` 的返回值，作为 `baseEnv` 合并进子进程，不经由任何“当前账号”动态重算。

结论：启动票 + 代理门禁接进 `launchEnv` 后，通用 ACP 不会重写或重新继承启动环境。

## 2. 候选渠道（`src/cli-agents/agy-acp-candidate.ts`）仍有一处会绕过冻结快照

- `profile.prepare` 与 `profile.env` 内部各自调用 `o.accountScope()`（第 60、65、68 行附近），这是**动态读取当前账号**，不是启动时冻结的 `launchScope`。
- 后果：如果切号发生在 `launchEnv` 返回之后、`AcpProcess` 组装环境之前，隔离目录与环境可能按新账号生成，而进程/会话仍归旧档案。
- 最小改法（一处）：让 `launchEnv` 的返回值同时带上本次冻结的档案（或在候选内部用 `launchEnv` 回调把 scope 固定进一个 per-launch 的闭包），`prepare`/`env` 只读这份冻结值；`prepare` 里再核对一次当前 `accountScope()` 是否仍等于冻结值，不等就抛错（与 `acp.ts` 的 `scopeChanged` 同口径）。

## 3. 接原入口需要接上的四样东西（都不改 UI）

1. `launchEnv`：来自既有启动票（`agy-account-vault` 的 `withEgress({purpose:"cli"})` + 账号档案 HOME），失败即抛错，不降级直连。
2. `bridge`：`AgyGuardedBridge`（进程身份 + 实际 prompt 阶段闸门），不是默认 `toolBridge`。
3. `processHooks`：把 `exited` 接到会话登记（按启动档案 + pid 结清），`started` 记录进程身份。
4. `accountScope`：Pi 内的不透明账号档案 ID；会话映射键为「Pi 会话 + 档案」，切档案只换键、不删旧键。

另外：官方 ACP 没有额度通道，`quota` 必须显式标记不可用，禁止退回内部 HTTP 额度接口。

## 4. 仍需真实账号才能验证的项

- 真实 `agy acp` 的 `session/load` 是否回放历史事件（本仓库只用假命令验证过语义）。
- 真实 agy 若不声明 http MCP 能力，会走 stdio 桥，这条路径未验证。
- 真实双账号 A→B→A 的会话隔离与凭证隔离。
- 系统级出口与钥匙串访问面（需一次性系统 + 强制出口 + 账号本人在场）。
