# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 最新已发布 [beta.88](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.88)（`b469cc24`）：通用整理断点续跑、分段预算和可见进度。发布证据见 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46288675530)、[Secrets](https://github.com/MyMiMang/pi-assistant/actions/runs/46288690780)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46288690839)。
- 底层重构阶段 1–4 已完成实现，待总管复核、合并及后续发布；未随 beta.88 发布。阶段 3 本地检查点 `68b4bce9`，阶段 4 在 `feat/core-arch-stage4`。不删除旧工作树或分支。
- 阶段 1：[可移植工作视图](decisions/0036-portable-working-context.md)、原文回查和 CLI 增量续接。阶段 2：[静态前缀、精准记忆与按需工具](decisions/0037-prompt-cache-memory-tool-packs.md)。阶段 3：[项目归档、会话生命周期与稳定性](decisions/0038-session-lifecycle-and-stability.md)。阶段 4：拆分模型目录、会话分支、主动性策略和任务等待，保留入口兼容。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
