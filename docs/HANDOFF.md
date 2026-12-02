# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 最新已发布 [beta.95](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.95)（`1a87ace2`）：彻底修复 beta.94 上下文容量估算虚胖、CLI 续接误杀与中文/小窗口整理死锁，新增本机 Codex 命令行 sandbox 实时权限跟随与降权重开、上下文圆圈额度首帧直出/内存缓存及反重力双接口并发提速。本地 `npm test` 2,061 通过 / 11 跳过 / 0 失败、`check:static` / `typecheck` / 前端单测与隔离浏览器回归全绿，并基于两条真实故障会话只读副本复核放行；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46719433941)、[Secrets (main)](https://github.com/MyMiMang/pi-assistant/actions/runs/46719433997)、[Secrets (tag)](https://github.com/MyMiMang/pi-assistant/actions/runs/46719441559)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46719441650) 全绿，13 项公开资产、6 项平台签名、Linux SHA256 及匿名公开 `latest.json` 核验通过；未动用户本机运行中的 App，待用户自行更新体验。
- 上一已发布基线为 [beta.94](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.94)（`0010a429`）：包含① 上下文与记忆重构 Phase 0、整理留尾收紧与溢出红框柔和消除/旧记录兼容；② 唯一纯白/纯黑默认外观、服务端主题库持久化与刷新恢复、WS 底部预览条、助理主题工具与主题工作台；③ 模型与渠道左右分栏、两步向导、思考含 `off` 与原子 `PATCH`；④ 聊天上下文圆圈多渠道额度（反重力 5 小时/周额度排序与重置时间修正、Codex 主动查与卡片复用、订阅/Claude Code 被动限额、不支持隐藏）。本地 check 2,039 通过 / 10 跳过 / 0 失败、全量 `e2e/run.mjs` 与专项回归通过；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46657161330)、[Secrets (main)](https://github.com/MyMiMang/pi-assistant/actions/runs/46657161273)、[Secrets (tag)](https://github.com/MyMiMang/pi-assistant/actions/runs/46657168039)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46657168033) 全绿，13 项公开资产、6 项平台签名及公开更新清单核验通过；未动用户本机运行中的 App，待用户自行更新体验。
- 总管独验通过（分支 `chore/upgrade-pi-1.7-hindsight-1.3`，未合 main / 未打包）：Pi 1.7.0 / Hindsight 1.3.0 升级适配已完成 preflight 忙状态与队列、交互会话 idle 保活独立记账（不刷新活跃时间）、Codex 上限双路径回归并完成 `compat.json` 基线升级（`1.7.0`）。Node 24 `check:static` / `typecheck` / `check:pi` / `npm run build`、全量服务端测试 2,084 通过 / 11 跳过 / 0 失败、前端单测 139/139、全套隔离浏览器 `e2e/run.mjs` 全绿。在线保活请求、真实模型账单、真实在线 Hindsight 与真机打包安装未验证。
- 待排期跟进：上下文与记忆重构阶段 1–4、跨助理自动回执、开发人设约束、右侧栏浏览器批量提速、CUA 评估升级。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
