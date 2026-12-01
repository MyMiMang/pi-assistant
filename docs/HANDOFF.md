# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史见 [2026-10-18 交接](history/HANDOFF-2026-10-18.md)、[路线图](ROADMAP.md)和 Git 记录。

## 当前状态
- 最新已发布 [beta.93](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.93)（`921e1afe`，0040）：完整摘要先保存、超长只收短已存结果、取消整理确认卡；复用现有检查点、渠道预算和进度卡。check 1984 通过 / 11 跳过 / 0 失败，三项相关浏览器回归通过；[CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46571407390)、[Secrets](https://github.com/MyMiMang/pi-assistant/actions/runs/46571415822)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46571415850) 同提交通过，13 项公开资产及更新清单核验通过；用户授权通过 App 更新，本机版本已核实。
- 当前集成分支 `stage/ux-v2`（待用户确认是否合并 `main` / 打包发布）：已完成三项并行主线合流与隔离验证——① 上下文与记忆重构 Phase 0（统一预算计量、前置准入、有界工作态投影、单卡状态机及中文整理留尾收紧）；② UX v2 外观与模型渠道重构（仅保留纯白/纯黑默认主题、主题库迁服务端持久化与 WS 底部实时预览条、助理主题工具、主题工作台、模型与渠道左右分栏与 2 步向导、思考档位含 `off` 与原子 `PATCH`、折叠高级能力范围与切页保草稿）；③ 聊天界面「上下文圆圈」多渠道额度展示（统一 `/api/quota` 与 `/api/quota/refresh`：Antigravity 与本机 Codex CLI 主动实时查/刷新、`openai-codex` / `anthropic` / `claude-code` 被动捕获最近限额、不支持渠道自动隐藏，并复用到设置页 Codex 卡片）。
- 现有基线包含 beta.91 的底层架构重构阶段 1–4、全屏设置、Antigravity 多账号额度与群聊附件修复；设计见决策 [0036](decisions/0036-portable-working-context.md)–[0039](decisions/0039-claude-warm-fullscreen-and-agy-quota.md)。
- 隔离基准复跑：在仓库根目录用 Node 24 执行 `bash scripts/core-arch-benchmark.sh`。证据在 `artifacts/stage4/`，仅用于本地回归，不代表真实服务的缓存命中、计费或性能。

## 接手说明
- 总管负责设计、审查与验收；开发助理按批准方案实施。先读 [AGENTS.md](../AGENTS.md)、[模块地图](MODULES.md) 和相关设计，不改依赖或上游。
- 用临时目录、Mock 与假 CLI；真实渠道只在 [开发实测环境](decisions/0021-dev-live-testing.md) 用专用助理与群验证。不触碰运行中的 App 或真实凭据。
- 近期历史参考：[整理断点](decisions/0035-resumable-compaction.md)、[当前模型整理](decisions/0034-current-model-compaction.md)、[群聊团队](decisions/0019-group-as-team.md)。欲复核老交接记录可查看阶段 3 检查点中的 `docs/HANDOFF.md`。

## 待真机 / 待用户
- 真实模型成本与效果、Antigravity 真实账号额度拉取与 macOS 桌面窗体红绿灯避让、CLI 和用户电脑控制、移动端与真实渠道账号；合并不等于发布。许可证及签名等事项见 [路线图](ROADMAP.md)。
- 真机步骤见 [历史交接](history/HANDOFF-2026-10-18.md)。Windows 服务日志位于 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`，macOS 位于 `~/Library/Logs/com.piassistant.app/server.log`。
