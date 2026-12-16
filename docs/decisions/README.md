# 决策记录（decisions）

用户拍板过的决定，一条一个文件：`NNNN-标题.md`，不超过 15 行。**AI 不能自己推翻或绕开已有决策**；想改先问用户，用户同意后新写一条「取代 NNNN」，旧的那条把状态改成「已被 NNNN 取代」。

模板：
```
# NNNN 标题
- 日期：YYYY-MM-DD
- 状态：有效 / 已被 NNNN 取代
- 决定：一句话
- 原因：一两句
- 不做什么：被否掉的方案
- 影响：相关代码 / 设计文档
```

| 编号 | 决定 |
|---|---|
| [0001](0001-reuse-first.md) | 复用优先，先搜再写，禁止重复实现 |
| [0002](0002-pi-via-adapter.md) | 不改 Pi 本体，只经 pi-adapter 接入 |
| [0003](0003-hindsight-via-adapter.md) | 不改 Hindsight 本体，只经适配层接入 |
| [0004](0004-release-only-on-dabao.md) | 只有用户说「打包」才发布，不自动安装 |
| [0005](0005-remove-laya.md) | 撤下 Laya 与电脑快速候选选择器 |
| [0006](0006-group-collaboration.md) | 群聊：一个管理者 + 自主模式，只检测不设次数上限 |
| [0007](0007-ui-standard.md) | 界面标准：名称 + 一行说明，「?」，「高级」折叠，列表折叠 |
| [0008](0008-agent-details-classic.md) | 助理详情经典布局，模型页复用 ModelPicker |
| [0009](0009-memory-reliability.md) | 记忆：先存基础再同步高级，故障必须让用户知道 |
| [0010](0010-artifacts-not-committed.md) | 截图 / 证据不入库 |
| [0011](0011-project-standards.md) | 项目规范化：AGENTS.md 唯一入口 + 自动检查 |
| [0012](0012-no-auto-upstream-updates.md) | Pi / Hindsight 不自动升级，开发时手动升级 |
| [0013](0013-local-voice-optional.md) | 本地语音识别是可选模块，默认不安装 |
| [0014](0014-task-and-helper.md) | 「任务」与「帮手」：任务类机制合并，帮手最多再派一层，核验通过记忆自动转正 |
| [0020](0020-composer-permission-button.md) | 输入栏「技能」按钮换成「权限」按钮 |
| [0021](0021-dev-live-testing.md) | 开发实测环境用真实模型渠道，只用测试助理和测试群 |
| [0022](0022-tidy-after-delivery.md) | 群项目交付后整理上下文，用户原话存进记忆（修订 0019 的「不提前整理」） |
| [0023](0023-cli-agents.md) | 在 Pi 助理里用本机已登录的 Claude Code、Codex：先当模型（工具仍由 Pi 执行），再当帮手；自己接，参考 Paseo |
| [0024](0024-html-preview-sandboxed.md) | HTML / SVG 文件在应用内隔离显示（页面脚本可运行，读不到 App 数据） |
| [0025](0025-proactive-autonomy.md) | 助理默认自动、敢做事：巡检看得见群、在群里推进，规则扩大授权，试运行只是可选 |
| [0026](0026-group-floor.md) | 群里只沟通：成员动手就让出发言位转后台，没 @ 人交给管理者，过程不刷屏，群会话按大小整理 |
| [0027](0027-one-helper-tool.md) | 后台任务并进帮手：只留 spawn_subagent，结束一律叫醒派它的会话推进，聊天里有帮手卡片可看过程 |
| [0028](0028-tier-enables-host-control.md) | 给助理设权限档位就开启「操作这台电脑」；「限定」没选应用的助理不挡开启、暂时不能操作 |
| [0029](0029-room-progress-not-project.md) | 群聊按「有没有新进展」决定停不停：有进展不受发言次数上限、没登记项目也自动接着推进；没进展照样停 |
| [0030](0030-native-acp-agents.md) | 新接的编程命令行工具按原本方式干活，Pi 单独安装、完全分开，按权限档位审批 |
| [0031](0031-persona-self-review.md) | 助理整理人设：手动触发、用户采用才生效 |
| [0032](0032-cli-context-ownership.md) | 编程工具渠道的上下文由工具自己管，Pi 只补发增量 |
| [0033](0033-unified-right-rail.md) | 标题栏保留一个工作区入口，助理详情和模型设置同页 |
| [0034](0034-current-model-compaction.md) | 切换后由当前模型分段整理并在原对话续聊，去掉备用摘要模型 |
| [0035](0035-resumable-compaction.md) | 超长整理保存断点、优化分段并展示进度，全部完成后一次提交 |
| [0036](0036-portable-working-context.md) | 保留原始记录，结算边界建可移植工作视图并支持只读回查 |
| [0037](0037-prompt-cache-memory-tool-packs.md) | 分离稳定前缀与瞬态回合提示，精准记忆注入与低频工具按需声明 |
| [0038](0038-session-lifecycle-and-stability.md) | 项目归档、空闲内存释放、每日 SQLite 热备与群会话轻量减负 |
| [0039](0039-claude-warm-fullscreen-and-agy-quota.md) | 默认暖纸日夜双模式、全屏双栏设置工作台与反重力多账号隔离实时额度 |
| [0040](0040-durable-summary-output.md) | 完整摘要先保存、超长只收短已存结果；整理直接开始，保留进度和暂停 |
| [0041](0041-conversation-context-coordination.md) | 对话会话唯一性与上下文恢复协调 |
| [0045](0045-one-agent-entry.md) | 一个 Agent 对接：只在独立分支先验证前端，内部执行按需展开 |
