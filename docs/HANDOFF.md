# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 主线已完成（未打包，待用户确认发版方式）：
  1. **桌面 Pi 连接另一台 Mac（代码迁回最新主线）**：复用 `d7381ff6` 的独立配对与加密身份校验、Mac / Windows 桌面壳安全存储（`apps/tray/src-tauri`）、前端左上角切换/邀请/批准界面（适配新版全屏设置工作台与侧栏文件夹折叠）；待全量主仓整合验收、云端 Mac / Windows 原生编译检查及用户两台电脑跨网真机实测。
  2. **高级记忆（Hindsight）接入层 4 处硬伤校准**（`57e7c669`）：`recall` 显式启用 `preferObservations: true` 与保守检索底线 `minScores: { semantic: 0.35 }` 并保留真实 `scores.final` 跨库排序（剔除 `<=0`、兼容无分数旧服务）；`mergeLedgerHits` 区分待同步保鲜与普通字面低权重补位不再跨库压过语义结果；`context-select` 将心智模型全局总结提前至受保护配额；默认写入 `scope` 按分类收敛（项目事实落 `agent`、仅全局 `profile`/`rule` 与显式 `user` 进共享库）且保持非主来源草稿隔离；隔离 52 项记忆专项全绿（真实 Hindsight 进程与大模型检索未验证）。
- 最新已发布 [beta.103](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.103)（`32615c4b`）：修复 Antigravity 搜工具误重开/假超限（`a616a664`）与 Gemini 5 小时+周额度缺失；补齐消息表 6 条核心索引与对话/上下文查询减负，新增超大已整理历史会话异步无损瘦身轮转（原档留存支持跨档分支）；前端单聊/群聊发消息即时乐观上屏与切助理并行加载消闪屏（含上滑分页真实锚点回填）。本地全量隔离验收 2,308 项（2,297 通过 / 11 跳过 / 0 失败）、前端 135 单测及分页连续 5/5 回归通过；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47191848893)、Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47258723807) 全绿，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实 Google 额度网络、生产大库实机升级与 Safari/WKWebView 真机未验证，未触碰用户运行中 App。
- 上一已发布 [beta.102](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.102)（`b69d2b05`）：修复 Antigravity 后台 MCP 在到达 Pi 前被自动拒绝、误称用户拒绝；按次仅允许 Pi 桥，复用现有权限与审批。本地 `npm run check` 2,289 通过 / 11 跳过 / 0 失败，46 项定向单测和 `agy-ui` 权限回归通过；同提交 CI、两次 Secrets、五平台构建与安装冒烟全绿，13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实模型与用户更新后恢复未验证，未安装或重启用户 App。
- 上一已发布 [beta.101](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.101)（`c43d4761`）：修复 Codex/Gemini 多图回传被误估成超大文本而拦截发送；后台命令结束唤醒空闲助理前补走上下文准入，失败时落系统错误并恢复空闲；上下文超限提示改为先引导点上下文圆环整理。本地 `npm run check` 2,289 通过 / 11 跳过 / 0 失败，同提交 CI（wsl-windows 一次云端卡死后单项重跑通过）、Secrets、五平台构建与安装冒烟全绿；13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实 Codex 多图真机与真实账号升级未验证，未触碰用户运行中 App。
- 上一已发布 [beta.100](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.100)（`9d288345`）：上下文与记忆重构 v2（阶段 1–4 按需归档/工具网关/分块续跑整理/分类记忆）、Antigravity 多账号平铺管理与免费轻瘦身交接/多账号句柄隔离、右侧栏浏览器前后端提速与导航稳态修复、Hindsight 删除 404 队列解阻、前端中文输入法/弹窗焦点锁/重页按需加载优化及助理电脑镜像 `0.1.5`（内置 CUA `0.70.7`）。本地 `npm run check` 2,286 通过 / 11 跳过 / 0 失败，同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47048510794)、Secrets、[五平台构建及安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47054229252) 全绿，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验；真实账号升级、真实模型/反重力双号/Hindsight 尚未真机验证，未触碰用户运行中 App。
- 上一已发布基线 [beta.99](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.99)（`487f2766`）：通用 CLI 区分用户输入与 MCP/RPC 回填，等待历史有界分页；长工具轮整理尾巴自适应防死锁，并含升级后孤儿 Cua 守护回收、高级记忆包哈希安装判定与助理电脑后台静默拉齐。发布期间遇到重复草稿，已归档保留未覆写标签。
- 后续待排期：跨助理自动回执、开发人设约束。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
