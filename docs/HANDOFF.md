# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 最新已发布 [beta.99](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.99)（`487f2766`）：通用 CLI 区分用户输入与 MCP/RPC 回填，等待历史有界分页；SDK 默认尾部放不下时复用同一预算规划临时调整保留量，解决长工具轮中断后的整理死锁。完整检查本地 2,219 通过 / 11 跳过，云端 2,221 通过 / 9 跳过，均 0 失败；相关三模式浏览器回归通过。同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46937277654)、Secrets main/tag、[五平台构建及安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46937425743) 全绿，13 项公开资产、6 项更新平台签名、Linux SHA256 和公开更新入口核验通过；按用户明确授权通过内置更新将本机升至 beta.99，界面与服务版本一致，两位总管原历史及已保存摘要校验未变。
- beta.99 同步包含的升级恢复增量（`ed39b16b`，基于 `beta.97`）：① 升级后跨版本旧/孤儿 Cua 守护进程按数据目录端点精确回收（`host-control-reap.ts`）、macOS 启动显式透传 HOME 与 4 项安全开关（`macOpenDaemonArgs`）及开机重试退避加长至 43s；② 高级记忆 `hindsight-env` 按当前包哈希统一判定安装态（`sidecar.ts` 压回 600 行并从基线移出）与统一下载优先显示 `downloading` 进度；③ 已启用助理电脑开机零唤醒快检并在组件/镜像落后时后台自动拉齐、无人使用时自动休眠虚拟机（`autoUpgradeDesktopOnStartup`）。已完成总管逐段审查与独立验收：`check:static` / `typecheck` / `check:pi`、定向 6 组 97/97 及服务端全量 2,173 通过 / 11 跳过 / 0 失败；已推送并随 beta.99 发布；真实跨版本进程终止/网络抖动重试/真实虚拟机镜像拉取与休眠尚未专项实机验证。
- 上一已发布基线 [beta.97](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.97)（`21e7f09c`；`beta.96` 保留为未公开草稿）：① Pi 1.7.0 / Hindsight 1.3.0 与空闲保活独立记账适配及 `compat.json` 提升至 `1.7.0`；② 本机 Codex 命令行请求级 Fast（`serviceTierForTurn`）与双渠道回归；③ CUA 0.38.0 → 0.70.7 安全适配（平铺参数防绕过、3 新工具权限墙、遥测开关修正、大 `window_id` 字符串兼容与五平台 `SHA256SUMS` 核验）；④ 操作记录敏感字段脱敏修正、后台命令聊天摘要跳过环境前缀行及自定义渠道 SDK 默认思考档位继承修复（`sdkThinkingToLevels`）。本地 `npm test` 2,139 通过 / 10 跳过 / 0 失败、`check:static` / `typecheck` / `check:pi` / 构建 / 前端单测 139/139 及隔离浏览器回归（`bg-recall-ui`、`codex-ui`、`run.mjs` 63/63、`current-model-compaction-ui` 三模式）全绿；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46864302356)、[Secrets (main)](https://github.com/MyMiMang/pi-assistant/actions/runs/46864302553)、[Secrets (tag)](https://github.com/MyMiMang/pi-assistant/actions/runs/46864325315)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46864325029) 全绿，13 项公开资产、6 项平台签名、Linux SHA256 及匿名公开 `latest.json` 核验通过；在线保活、真实账单、真实本机 CUA 0.70.7 实机运行、助理电脑镜像重建与真机打包安装均未验证；beta.97 发布时未代为更新，本机现已升级至 beta.99。
- beta.99 发布期间遇到 GitHub 调度/下载故障及同标签重复草稿；已按同一提交与 SHA256 归并已有签名产物，原重复草稿仅改名归档保留，未改 Git 标签或重签名。后续发布应核对草稿唯一性，避免资产分散。
- 待排期跟进：上下文与记忆重构 v2 阶段 1–4 全部收官合入 main 未打包（阶段 1 工作视图单轮归档/大产物索引/闲置能力包回收/CLI 透明工具网关 248 项；阶段 2 块级内容寻址整理引擎 `pia-block-summary-v1`/自适应输出预算/跨模型零重复接力/单聊群聊阈值统一/Native ACP 降级交接 372 项；阶段 3 语义召回纠偏/回合终态 `agent_settled` 留存/分类索引定向切片防挤出/单聊交付与正式整理安全结构化沉淀 235 项；阶段 4 SQLite `channel_handles` 统一存储与旧 JSON 一次性幂等迁移/对话删除联动清理/渠道能力收口与全渠道矩阵验收 495 项）、前端 3 项现代 Web 体验优化已验收合入 main 未打包（IME 回车防误触含群聊 @ 选人、长对话屏幕外延迟渲染与重页按需分包、弹窗焦点锁/防拖拽误关与浏览器兼容基线，118 项前端单测及专项 UI/原生弹窗 E2E 全绿）、反重力切账号轻瘦身交接与多账号句柄隔离（开发中）、右侧栏浏览器批量提速（服务端开发中，前端接棒）、跨助理自动回执、开发人设约束；助理电脑镜像 `0.1.5`（内置 CUA `0.70.7`，run `46932252267` 双架构冒烟与匿名 GHCR manifest 校验全绿）已回填 `packages/server/desktop-image.json`（待随下一版统一发布）。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
