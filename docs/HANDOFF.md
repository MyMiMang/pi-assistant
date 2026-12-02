# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 当前修复（待 beta.99 发布）：通用 CLI 区分用户输入与 MCP/RPC 回填、等待历史有界分页；SDK 默认尾部放不下时复用同一预算规划临时调整保留量，解决长工具轮中断后的整理死锁。`npm run check` 2,219 通过 / 11 跳过 / 0 失败，跨渠道、断点与超长摘要三种浏览器回归通过；用户已授权打包、更新本机并确认两位总管恢复工作，画布总管只通知继续原项目。
- 本地 `main` 已合入未打包增量（`ed39b16b`，基于 `beta.97`）：① 升级后跨版本旧/孤儿 Cua 守护进程按数据目录端点精确回收（`host-control-reap.ts`）、macOS 启动显式透传 HOME 与 4 项安全开关（`macOpenDaemonArgs`）及开机重试退避加长至 43s；② 高级记忆 `hindsight-env` 按当前包哈希统一判定安装态（`sidecar.ts` 压回 600 行并从基线移出）与统一下载优先显示 `downloading` 进度；③ 已启用助理电脑开机零唤醒快检并在组件/镜像落后时后台自动拉齐、无人使用时自动休眠虚拟机（`autoUpgradeDesktopOnStartup`）。已完成总管逐段审查与独立验收：`check:static` / `typecheck` / `check:pi`、定向 6 组 97/97 及服务端全量 2,173 通过 / 11 跳过 / 0 失败；未推送远程、未打包发版，真实跨版本进程终止/网络抖动重试/真实虚拟机镜像拉取与休眠待后续打包实机验证。
- 最新已发布 [beta.97](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.97)（`21e7f09c`；`beta.96` 保留为未公开草稿）：① Pi 1.7.0 / Hindsight 1.3.0 与空闲保活独立记账适配及 `compat.json` 提升至 `1.7.0`；② 本机 Codex 命令行请求级 Fast（`serviceTierForTurn`）与双渠道回归；③ CUA 0.38.0 → 0.70.7 安全适配（平铺参数防绕过、3 新工具权限墙、遥测开关修正、大 `window_id` 字符串兼容与五平台 `SHA256SUMS` 核验）；④ 操作记录敏感字段脱敏修正、后台命令聊天摘要跳过环境前缀行及自定义渠道 SDK 默认思考档位继承修复（`sdkThinkingToLevels`）。本地 `npm test` 2,139 通过 / 10 跳过 / 0 失败、`check:static` / `typecheck` / `check:pi` / 构建 / 前端单测 139/139 及隔离浏览器回归（`bg-recall-ui`、`codex-ui`、`run.mjs` 63/63、`current-model-compaction-ui` 三模式）全绿；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46864302356)、[Secrets (main)](https://github.com/MyMiMang/pi-assistant/actions/runs/46864302553)、[Secrets (tag)](https://github.com/MyMiMang/pi-assistant/actions/runs/46864325315)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46864325029) 全绿，13 项公开资产、6 项平台签名、Linux SHA256 及匿名公开 `latest.json` 核验通过；在线保活、真实账单、真实本机 CUA 0.70.7 实机运行、助理电脑镜像重建与真机打包安装均未验证；未动用户本机运行中的 App，待用户自行更新体验。
- 上一已发布基线为 [beta.95](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.95)（`1a87ace2`）：彻底修复 beta.94 上下文容量估算虚胖、CLI 续接误杀与中文/小窗口整理死锁，新增本机 Codex 命令行 sandbox 实时权限跟随与降权重开、上下文圆圈额度首帧直出/内存缓存及反重力双接口并发提速。本地 `npm test` 2,061 通过 / 11 跳过 / 0 失败、`check:static` / `typecheck` / 前端单测与隔离浏览器回归全绿，并基于两条真实故障会话只读副本复核放行；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46719433941)、[Secrets (main)](https://github.com/MyMiMang/pi-assistant/actions/runs/46719433997)、[Secrets (tag)](https://github.com/MyMiMang/pi-assistant/actions/runs/46719441559)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46719441650) 全绿，13 项公开资产、6 项平台签名、Linux SHA256 及匿名公开 `latest.json` 核验通过；未动用户本机运行中的 App，待用户自行更新体验。
- 待排期跟进：上下文与记忆重构阶段 1–4、反重力切账号轻瘦身交接评估、跨助理自动回执、开发人设约束、右侧栏浏览器批量提速、助理电脑镜像重编对齐 CUA 0.70.7。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
