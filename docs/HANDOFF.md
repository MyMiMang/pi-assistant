# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- beta.92 候选修复旧文件附录膨胀：完整清单留在整理元数据，复用 `history_read` 有界索引 / 分页回查；本地 check 1971 通过 / 11 跳过 / 0 失败，跨渠道重开续聊与断点续跑浏览器回归通过。仅临时合成数据 / Mock，未对真实长对话再次付费整理；远端发布验收待完成。
- 最新已发布 [beta.91](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.91)（`c92ea751`，跳过未公开的 `beta.89`/`beta.90` 草稿）：合并底层架构重构阶段 1–4、暖纸日夜双模式与全屏左右双栏设置、Antigravity 多账号实时额度、群聊纯附件与 `activate_tools` 修复；详见 [0036](decisions/0036-portable-working-context.md)、[0037](decisions/0037-prompt-cache-memory-tool-packs.md)、[0038](decisions/0038-session-lifecycle-and-stability.md)、[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md) 与 [beta.91 发布说明](release-notes/v0.1.0-beta.91.md)。发布证据见 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46467629654)、[Secrets](https://github.com/MyMiMang/pi-assistant/actions/runs/46467635391)（[main](https://github.com/MyMiMang/pi-assistant/actions/runs/46467629740)）、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46467635337) 及公开 `latest.json`（13 项资产、签名与下载链接核验通过）。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
