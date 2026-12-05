# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 最新已发布 [beta.108](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.108)（`bf2485fc`）：修复 beta.107 旧分支估算 20,033 但 SDK 切点保留全部导致无摘要前缀；复用实际切点与临时保留预算。14 项定向、页面自动 4 段整理/原文保留/重启续聊通过，完整检查 2,351 通过 / 11 跳过 / 0 失败；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47477549614)、两次 Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47477553310) 全绿，13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。未改用户会话指针或合并旧分支，真实模型未验证。
- 上一已发布 [beta.107](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.107)（`a242bcd5`）：统一上下文协调，修复重启恢复与用户发送并发创建双会话、手动整理漏忙及重复恢复；复用 Pi 公开会话/摘要提交、工作视图和渠道规划。29 项定向与浏览器并发/整理/重启通过，完整检查 2,348 通过 / 11 跳过 / 0 失败；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47417549684)、两次 Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47417557177) 全绿，13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实模型未验证，未安装或重启用户 App。
- 上一已发布 [beta.106](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.106)（`11eadc25`，修复 `6b498df5`）：修复已归档长工具轮中断后的 0/0 整理失败，复用公开工作视图、尾部规划与分段摘要。本地 `npm run check` 2,342 通过 / 11 跳过 / 0 失败，37 项定向单测及临时假 AGY 页面整理/原文保留/重启续聊通过；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47402424417)、Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47402432117) 全绿，13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实模型未验证，未改用户会话或安装、重启用户 App。
- 远程连接新方案尚未合入：后端改动留在总管 `ctx-v2-main` 与开发助理 `ctx-v2-phase0` 的未提交工作区，前端 `ctx-v2-phase0-web` 仍在收尾；聊天里的「阶段 1 合入主仓」仅指总管本地工作区，不能当作远端 main 或完整跨机验收。
- 上一已发布 [beta.105](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.105)（`a2b7d978`）：
  1. **通用跨助理自动回执**（`a5e86371`）：支持任意跨助理发送带 `receipt` 自动隐藏回执，内置自循环与递归 DAG 防环、后台/帮手/等待/下游防提前结算、幂等去重、退避重试与重启恢复（不含固定人设）；
  2. **聊天记录多词组合搜索与结果高亮 + 基础记忆 LIKE 转义**（`message-search.ts`、`ChatHistorySearch.tsx`、`search-highlight.ts`、`memory/basic.ts`）：支持半角/全角空白多词 AND 搜索、紧凑摘要窗口与防 XSS `<mark>` 高亮，修复基础记忆 `%`/`_`/`\` 通配符误匹配；
  3. **服务端长时运行内存隐患体检修复**（12 处常驻缓存/定时器/WS/群聊/会话释放有界闭环，`memory-bounds.test.ts` 覆盖）。
  本地 Node 24 隔离全量验收：2,350 项服务端测试（2,339 通过 / 11 跳过 / 0 失败）、170 项前端单测与 3 组聊天搜索浏览器 E2E 全绿；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47344380919)（6/6）、[Secrets](https://github.com/MyMiMang/pi-assistant/actions/runs/47344380818)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47349859570) 一次性全绿，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。跨助理自动回执真实付费模型/真崩溃端到端、Safari/WKWebView 真机高亮与 24h+ 生产长时挂机内存曲线待实机观察，未触碰用户运行中 App。
- 上一已发布 [beta.104](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.104)（`ee573ad0`）：
  1. **桌面 Pi 连接另一台 Mac**（`b1b4d2dc`）：复用 `d7381ff6` 独立配对/签名校验、Mac & Windows 桌面壳安全存储与前端左上角切换/邀请/批准界面，适配新版全屏设置与侧栏文件夹折叠并修稳关闭弹窗还焦（连续 5/5 浏览器回归通过）；
  2. **高级记忆（Hindsight）接入层 4 处硬伤校准**（`57e7c669`）：启用 `preferObservations: true` / `minScores: { semantic: 0.35 }` 并保留真实 `scores.final` 跨库排序、账本待同步保鲜与常规低权补位、心智模型全局总结受保护配额、默认项目事实收敛至 `agent`（52 项记忆专项全绿）。
  本地整合 170 项前端单测、桌面互访跨端单测、两条沙盒线路回归与 5/5 UI 回归全绿；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47273784504)（6/6）、Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47277717069)（第 2 次尝试全绿，第 1 次仅 macOS-arm64 `hdiutil verify` 瞬时抖动）全通过，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实两台电脑跨网异地配对（Mac→Mac、Windows→Mac）与真实 Hindsight 大模型抽取待用户升级后实测，未触碰用户运行中 App。
- 上一已发布 [beta.103](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.103)（`32615c4b`）：修复 Antigravity 搜工具误重开/假超限（`a616a664`）与 Gemini 5 小时+周额度缺失；补齐消息表 6 条核心索引与对话/上下文查询减负，新增超大已整理历史会话异步无损瘦身轮转（原档留存支持跨档分支）；前端单聊/群聊发消息即时乐观上屏与切助理并行加载消闪屏（含上滑分页真实锚点回填）。本地全量隔离验收 2,308 项（2,297 通过 / 11 跳过 / 0 失败）、前端 135 单测及分页连续 5/5 回归通过；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47191848893)、Secrets、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47258723807) 全绿，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实 Google 额度网络、生产大库实机升级与 Safari/WKWebView 真机未验证，未触碰用户运行中 App。
- 上一已发布 [beta.102](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.102)（`b69d2b05`）：修复 Antigravity 后台 MCP 在到达 Pi 前被自动拒绝、误称用户拒绝；按次仅允许 Pi 桥，复用现有权限与审批。本地 `npm run check` 2,289 通过 / 11 跳过 / 0 失败，46 项定向单测和 `agy-ui` 权限回归通过；同提交 CI、两次 Secrets、五平台构建与安装冒烟全绿，13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实模型与用户更新后恢复未验证，未安装或重启用户 App。
- 上一已发布 [beta.101](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.101)（`c43d4761`）：修复 Codex/Gemini 多图回传被误估成超大文本而拦截发送；后台命令结束唤醒空闲助理前补走上下文准入，失败时落系统错误并恢复空闲；上下文超限提示改为先引导点上下文圆环整理。本地 `npm run check` 2,289 通过 / 11 跳过 / 0 失败，同提交 CI（wsl-windows 一次云端卡死后单项重跑通过）、Secrets、五平台构建与安装冒烟全绿；13 项资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验。真实 Codex 多图真机与真实账号升级未验证，未触碰用户运行中 App。
- 上一已发布 [beta.100](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.100)（`9d288345`）：上下文与记忆重构 v2（阶段 1–4 按需归档/工具网关/分块续跑整理/分类记忆）、Antigravity 多账号平铺管理与免费轻瘦身交接/多账号句柄隔离、右侧栏浏览器前后端提速与导航稳态修复、Hindsight 删除 404 队列解阻、前端中文输入法/弹窗焦点锁/重页按需加载优化及助理电脑镜像 `0.1.5`（内置 CUA `0.70.7`）。本地 `npm run check` 2,286 通过 / 11 跳过 / 0 失败，同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/47048510794)、Secrets、[五平台构建及安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/47054229252) 全绿，13 项公开资产、6 项更新签名、Linux SHA256 与公开 `latest.json` 已核验；真实账号升级、真实模型/反重力双号/Hindsight 尚未真机验证，未触碰用户运行中 App。
- 上一已发布基线 [beta.99](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.99)（`487f2766`）：通用 CLI 区分用户输入与 MCP/RPC 回填，等待历史有界分页；长工具轮整理尾巴自适应防死锁，并含升级后孤儿 Cua 守护回收、高级记忆包哈希安装判定与助理电脑后台静默拉齐。发布期间遇到重复草稿，已归档保留未覆写标签。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
