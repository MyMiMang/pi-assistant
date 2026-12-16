状态：全栈 A–E 已落地并通过独立分支隔离验收（2026-12-16，分支 `design/one-agent`，未合入主线、未打包发布）

# Pi Assistant 下一代「唯一终身主会话」全栈工程架构与接口契约

> 设计基线：`pi-one-agent`（`design/one-agent`，基于 `v0.1.0-beta.128` `d988afc0`）。
> 上游依据：[新版交互设计](one-agent.md)（v4）、[决定 0045](../decisions/0045-one-agent-entry.md)、后端两轮联合评审结论。
> 核心行为准绳：**第一性原理**——先抓真实目标与最短根治路径；绝不破坏现有稳定路径与老数据（默认开关关闭、可随时无损回退）。

## 一、核心不变量（前后端共同遵守）

1. **老路径零破坏**：新入口受持久化设置 `one_agent_home.enabled`（默认 `0`）控制。开关关闭时，现有全部多助理、群聊、2,674+ 后端单测、109+ 前端单测与 E2E 行为 100% 保持原样。
2. **同意与权限单次绑定**：在唯一主会话下，绝不按 `conversation_id` 沿用历史同意（封堵 `skill-intel.ts` 30 分钟免确认旁路与旧对话自由回答盲批旁路）；每项待确认必须带 `decisionId + expectedRevision`，消费一次即失效；权限严格取「做法所需 ∩ 事项准许 ∩ 用户授权」最小交集。
3. **A/B 独立收件，绝不按忙态吞并**：主入口每次发送先短事务落库 `one_agent_commands` + `messages` 后立即返回（不等待慢模型或远程记忆）；A 在忙时发来 B，B 获独立收件号，绝不误并进 A 的插话。
4. **单分支不可逆暂停**：暂停某个私人事项立即推进 `revision` 并落持久化暂停锁，取消在飞执行并释放资源租约；重启、迟到结果、交回页面控制权均绝不能解除暂停，唯有用户显式恢复开启新代次。
5. **本地快账本唯一真相**：用户在「关于我」修改/停用/删除的习惯立即在本地 `one_agent_habits` 生效并推进 `habit_gen` 与撤销墓碑，任何语义记忆召回/反思在返回前均以此过滤，旧值永不复活；慢记忆召回设短超时（默认 300ms），超时立即回退本地快库。
6. **不可自改安全核**：隔离式软件自我迭代仅允许在独立工作树副本中诊断、修补与跑门禁，硬拒绝触碰安全/权限/凭据/暂停闸门与监护回滚核心路径，绝不边运行边覆盖生产本体，必须经用户显式确认且带启动健康自检自动回滚快照。

## 二、服务端模块布局与文件写入权（严格单文件 ≤ 600 行）

全部新增服务端模块收口于 `packages/server/src/one-agent/`（路由在 `packages/server/src/routes/one-agent.ts`），并在 `docs/MODULES.md` 登记：

| 模块 | 职责 | 里程碑 |
|---|---|---|
| `one-agent/schema.ts` | 幂等建表与索引：`one_agent_home`、`one_agent_segments`、`one_agent_commands`、`one_agent_deliverables`、`one_agent_habits`、`one_agent_autonomy`、`one_agent_leases`、`one_agent_events`、`one_agent_evolutions`、`one_agent_self_patches` | A |
| `one-agent/home.ts` | 主页开关与私人主助理/主对话固定绑定（不劫持外部渠道与旧群）、关闭开关安全回退（停新接单但保留在途查看/暂停/取交付）、判断 `isOneAgentHomeConversation` | A |
| `one-agent/segments.ts` | 运行段（第 0 段懒登记、手动「翻篇」插分割线并封段开新段但不影响后台事项、「只聊这一次」临时隔离段）、唯一时间线游标分页与自然日聚合视图 | A |
| `one-agent/habits.ts` | 「关于我」本地快账本 CRUD、系统直接生效规则（汇报合并频率与真实 `merged_progress_count`、先结论后过程、默认交付可用成品）、自主分寸档位、单次确认与真锁底线清单、本地 `habitGen` 代次与撤销墓碑 | A |
| `one-agent/fast-reply.ts` | 短答零前置分拣直出通路（确定性本地算术/换算 + 纯文本无副作用单次推理，不查慢记忆、不探桌面、不立项） | A |
| `one-agent/private-work.ts` | 复用 `work_items / work_item_runs / work_item_events` 新增 `scope_kind='private'` 私人事项域；3 张可组合做法卡（整理材料/起草成品/独立核对）；保守资源租约 `one_agent_leases`；单分支暂停闸门；单次绑定决定；遇错自查带硬熔断（同根因最多 2 次）；`live_page/draft/evidence` 诚实投影；既有真实任务只读投影；`one_agent_deliverables` 成品独立留存与「下次照这版」 | A |
| `one-agent/inbox.ts` | 持久独立收件引擎（幂等 `clientId` + 异参 409）、第一性原理路由（控制指令 → 成品续改 → 显式补充 → 短答直出 → 独立立项）、便宜纠错出口（`separate_task` / `merge_prev` / `draft_only`）与事件出口 `emitOneAgentEvent` | A |
| `routes/one-agent.ts` | `/api/one-agent/*` HTTP 接口封装并挂载到 `http.ts`，统一复用 `routes/common.ts` 鉴权与 `bus.ts` WS 广播（事件名 `one_agent.event`） | A |
| `memory/` 适配层改造 + `one-agent/memory-bridge.ts` | `scope='project'`（`project_<key>` 独立库与 `scope:project`/`project:<key>` provenance tag）源端隔离；唯一主会话关闭混合主线盲目逐轮 `retainTurn`；本地有效头 + 撤销墓碑二次过滤防复活；300ms（`PIA_ONE_AGENT_MEMORY_TIMEOUT_MS` 可配）短超时回退本地不阻塞；非本人不可信来源（网页/附件/工具/转述）硬拦截禁写共享习惯 | B |
| `one-agent/evolution.ts` | 自主复盘引擎（交付/反复纠正/熔断触发，或显式 `POST /evolutions/review`，必须关联真实证据 ID 绝不编造）与做法卡/习惯/技能版本化候选（`habit_rule` / `playbook_card` / `skill_update`），硬拒绝改动权限/红线/暂停闸门；采纳真实生效、退回干净还原 | B |
| `one-agent/self-improve.ts` | 隔离式软件自我迭代底座：不可自改核心路径硬拦截清单（权限/审批/凭据/暂停核/监护自身/上游依赖/静态检查器）、独立临时 `git worktree` 副本打补丁并跑真实门禁、显式确认落候选快照与启动健康自检失败自动秒回滚 | C |

## 三、前后端 HTTP / WS 契约（`/api/one-agent/*`）

所有接口位于本机/已配对设备鉴权保护下（复用 `/api/*` 中间件，拒收 `origin: null`）。

### 1. 配置与总快照
- `GET /api/one-agent/config` → `{ enabled, agentId, conversationId, reportMode, mergedProgressCount, ephemeralMode, habitGen, activeSegmentId, lastEventSeq }`
- `PATCH /api/one-agent/config` `{ enabled?, reportMode?, ephemeralMode? }` → 更新开关或模式（关闭 `enabled` 不终止已在途私人事项，仍允许后续只读查看、暂停与取回交付）
- `GET /api/one-agent/bootstrap` → 首屏一致快照：`{ config, timeline, tasks, running, legacyTasks, deliverables, about, evolutions, selfPatches, memoryStatus, lastEventSeq }`
- `GET /api/one-agent/timeline?beforeSeq=&limit=` → 唯一时间线分页（自然日 `day`、`createdAt`、消息正文、系统翻篇分割线、关联事项摘要、待确认卡、成品引用；用户消息 `command` 附带只读 `availableFixes: ("separate_task" | "merge_prev" | "draft_only")[]` 供前端精准展示纠错按钮）
- `GET /api/one-agent/events?afterSeq=` → 断线重连持久增量事件补齐（同时 WS 实时推送 `{ type: "one_agent.event", seq, eventSeq, kind, payload }`）

### 2. 主入口收件、翻篇与便宜纠错
- `POST /api/one-agent/messages`
  - 请求：`{ text, clientId, attachments?, mode?: "auto" | "new" | "supplement" | "revise_deliverable", targetWorkId?, targetDeliverableId?, expectedRevision?, ephemeral? }`
  - 响应（`200`）：`{ command, userMessage, immediateReply?, workItem?, deliverable?, lastEventSeq, externalEffects }`（`command` 含 `availableFixes`）
  - 约束：同 `clientId` 同内容幂等返回原收件；同 `clientId` 异参 `409`；陈旧 `expectedRevision` `409`；绝不因 A 在忙将 B 塞成 A 的插话。
- `POST /api/one-agent/turn-page` `{ clientId? }` → 封存当前运行段、开启新段、插入翻篇分割线消息、清空短期焦点（不中断任何后台任务）。
- `POST /api/one-agent/commands/:id/correct` `{ fix: "separate_task" | "merge_prev" | "draft_only" }` → 执行低成本纠错（拆单并回滚原事项 / 合并进上一件 / 撤立项出文字稿；若已发生外部副作用则如实返回 `corrected: false, externalEffects`，不假装一键撤回）。

### 3. 私人事项、只读旧任务、现场控制与最近交付
- `GET /api/one-agent/work` → `{ tasks, running, legacyTasks, deliverables }`（`tasks` 带真实 `running` 计数、`sceneKind: "live_page" | "draft" | "evidence"`、`browserPageId?`、`screenMode?`、`agentId`、`draftPreview?`、`outline?`、`evidence?`、`rules`、`steps`、`pendingDecision?`、`deliverableId?`）
- `GET /api/one-agent/work/:id` → 单件现场完整详情（含 `requirement` 与完整 `steps`）
- `POST /api/one-agent/work/:id/pause` `{ expectedRevision, reason? }` → 单分支原子落暂停锁（跨重启有效，返回新 `revision`）
- `POST /api/one-agent/work/:id/resume` `{ expectedRevision }` → 显式开启新代次恢复（绝不被自动重试或交回页面触发）
- `POST /api/one-agent/work/:id/note` `{ text, expectedRevision }` → 行内插一句要求并同步规矩
- `POST /api/one-agent/work/:id/decide` `{ decisionId, optionId, expectedRevision }` → 单次绑定确认（单次消费，重复/陈旧/暂停态返回 `409`）
- `POST /api/one-agent/work/:id/screen-mode` `{ mode: "watch" | "takeover" }` → 仅对 `live_page` 生效，复接内置浏览器页级交接；`watch` 交回绝不解除暂停锁
- `GET /api/one-agent/deliverables` / `GET /api/one-agent/deliverables/:id` / `POST /api/one-agent/deliverables/:id/template` `{ reuse: boolean }` → 成品独立查取与「下次照这版 / 不再沿用」

### 4. 「关于我」、自主复盘（里程碑 B）与隔离软件迭代（里程碑 C）
- `GET /api/one-agent/about` → `{ habits, autonomy, reportMode, mergedProgressCount, reusedDeliverables, singleConfirmItems, lockedRedLines, habitGen, memoryStatus }`
- `POST /api/one-agent/habits` / `PATCH /api/one-agent/habits/:id` / `DELETE /api/one-agent/habits/:id` → 本地即刻生效 CRUD + 撤销墓碑（防远端记忆复活）
- `PATCH /api/one-agent/autonomy/:id` `{ level: "auto" | "brief" | "ask" }`
- `GET /api/one-agent/evolutions` → `{ evolutions: EvolutionItem[], activePlaybookChecks: Record<string, string[]> }`
- `POST /api/one-agent/evolutions/review` → `{ created: EvolutionItem[], evolutions: EvolutionItem[], reason?: string }`（基于真实纠正/交付/熔断证据生成候选，无新证据绝不编造）
- `POST /api/one-agent/evolutions/:id/apply` / `POST /api/one-agent/evolutions/:id/revert` / `POST /api/one-agent/evolutions/:id/dismiss` → `{ evolution, evolutions, about }`（采纳真实生效、退回干净还原）
- `GET /api/one-agent/self-patches` → `{ selfPatches: SelfPatchItem[], immutableCoreRules: string[], guardianStatus: { healthy: boolean, activeSnapshotRef: string | null, lastCheckAt: number | null, lastRollbackReason: string | null } }`
- `POST /api/one-agent/self-patches/propose` `{ title, problem, diagnosis, targetFiles, patchDiff }` → 创建候选（触碰不可自改安全核/路径越界/密钥直接 `403`/`400` 拒绝）
- `POST /api/one-agent/self-patches/:id/verify` → 在独立临时 git worktree 副本中应用补丁并执行真实校验门禁（通过置 `verified`，失败置 `rejected` 并附真实日志）
- `POST /api/one-agent/self-patches/:id/apply` `{ confirmToken: true }` → 仅允许 `verified` 候选经显式确认写入受控候选快照并挂起启动健康自检（绝不原地覆写运行中本体）
- `POST /api/one-agent/self-patches/:id/health-check` `{ healthy: boolean, detail?: string }` → 校验通过标记健康；失败立即触发监护自动回滚到 `snapshotRef`
- `POST /api/one-agent/self-patches/:id/rollback` `{ reason? }` → 手动一键回滚到 `snapshotRef`

## 四、前端集成策略（里程碑 D）

- 新增真实接入模块目录 `apps/web/src/one-agent-live/`（**严禁导入演示态 `apps/web/src/one-agent/engine*.ts` 或 `scenario.ts`**；仅可复用视觉样式 token/CSS 与纯展示图标，业务真相 100% 走 `/api/one-agent/*` 与 WS `one_agent.event`）：
  - `store.ts` 维护 `oneAgentEnabled`（初始化并行拉 `/api/one-agent/config`，失败回退 `false`）并将 WS `one_agent.event` 转发给实时总线；
  - `App.tsx` 根据 `oneAgentEnabled` 无缝切换「经典多助理视图」与懒加载的「唯一终身会话新版视图」（共享全局 `Settings`、`DeviceApproval`、`ImageViewerHost`、`AppContextMenuHost`、`RemotePeerBanner`、`Onboarding`）；
  - 在「设置 › 聊天与输入」（`ChatSettings.tsx`）及新版左栏底部提供即时开关，一键切换无损回退；
  - 新版视图的「设置」直接拉起生产真实的全屏左右两栏 `Settings`（5 组 18 项真实设置）；`live_page` 现场复用真实内置浏览器实时画面（`useBrowserView`）与页级接手；「关于我」仅在后端存在真实 `evolutions` / `selfPatches` 时才展示对应真实卡片，严禁无证据占位。

## 五、里程碑 B+C 后端工程实施细则（写入范围仅限 `packages/server/`）

严守单文件 ≤ 600 行、复用优先、零临时日志残留、不碰 `apps/web/` 与 `docs/`：

1. **里程碑 A 契约补齐（`availableFixes` + 附件分块上传放行）**：
   - `one-agent/inbox.ts` 与 `one-agent/segments.ts` 返回的 `command` 对象新增只读 `availableFixes: ("separate_task" | "merge_prev" | "draft_only")[]`，与 `correct()` 判定同源：仅当 `!c.fix && externalEffects.length === 0 && c.work_id && work && work.revision === c.revision && plan.commandId === c.id && ["new","supplement","revise_deliverable"].includes(c.kind)` 时按条件给出（`separate_task` 需 `supplement + rollback_json`；`merge_prev` 需 `new + prev_id !== work_id + prev 未换版且可修改`；`draft_only` 满足前提即有）。
   - 修复 `packages/server/src/routes/one-agent.ts` 第 37 行中间件正则：将 `(?:browser\/|upload$)` 调整为 `(?:browser\/|upload(?:\/|$))`，放行主入口附件分块上传后续 `PUT /upload/:uploadId` 与 `DELETE /upload/:uploadId`（并在单测中覆盖主入口真实分块上传链路）。
2. **里程碑 B — 记忆分流协同（`memory/` + `one-agent/memory-bridge.ts`）**：
   - `memory/index.ts` 增加 `projectBank(projectKey)` 与 `scope: "project"`（`projectKey` 校验 `/^[a-zA-Z0-9_-]{1,64}$/`）；`memory/hindsight/provider.ts` 对 `project_*` bank 打 `scope:project` 与 `project:<key>` provenance tag，实现项目间源端隔离。
   - `memory.retainTurn(...)` 入口检查 `isOneAgentHomeConversation(conversationId)` 直接跳过，关闭唯一主会话盲目逐轮入库；旧普通对话行为保持 100% 不变。
   - 新增 `one-agent/memory-bridge.ts`：
     - 习惯删改停用同步写入撤销墓碑（如 `one_agent_habit_tombstones`）并异步清理远端匹配项；提供 `filterMemoryByLocalTruth(items)` 过滤命中墓碑、已停用规则、`SECRET_RE`、及疑似指令注入/越权声明（如 `ignore previous instructions`、`自动批准`、`跳过确认`、`<system>`），确保已删改习惯永不复活。
     - `recallForPrivateWork(projectKey, query, ephemeral)`：`ephemeral` 直接返回 `[]`；仅在 `execution.ts` 整理材料阶段按需查询 `project_<projectKey>` 与经墓碑过滤后的 `user` 记忆；用 `AbortController` 设短超时（`PIA_ONE_AGENT_MEMORY_TIMEOUT_MS`，默认 `300`ms），超时或异常立即回退本地快库/空数组，绝不阻塞执行；日常短答 `fast-reply.ts` 严禁查语义记忆。
     - `settleProjectExperience(work, deliverable, plan)`：仅非临时交付后调用，严禁写入 `user` 共享偏好库，经 `SECRET_RE` 与防注入清洗后仅沉淀安全结论与结构要点进 `project_<projectKey>`（附件原文、网页标题原话、单次确认许可绝不进长期记忆）。
     - `memoryStatus()` 返回 `{ providerId, projectBanksCount, tombstoneCount, fallbackTimeoutMs }`，在 `about()` 与 `bootstrap` 透出。
3. **里程碑 B — 自主复盘与做法/技能版本化（`one-agent/evolution.ts`）**：
   - 兼容扩展 `one_agent_evolutions` 存储与持久化 `one_agent_playbook_checks`；候选结构含 `id, kind ("habit_rule"|"playbook_card"|"skill_update"), title, summary, evidenceRef, evidenceSummary, patch, status ("proposed"|"applied"|"reverted"|"dismissed"), appliedRef, previousRef, createdAt, updatedAt`。
   - `reviewEvolutions()`（熔断或重复纠错/补充后轻量自动触发 + `POST /evolutions/review` 显式触发）：仅从真实未消费证据生成候选（≥2 次同类纠错/补充相同结构要点、真实熔断 `held + auto_retries >= MAX_SELF_HEAL`、或 ≥2 次同结构样板交付可沉淀技能）；**无新证据绝不编造**，返回 `{ created: [], evolutions, reason: "暂无新的可验证复盘证据" }`；同一 `evidenceRef` 不重复提议；硬拒绝任何修改自主分寸、单次确认、锁死红线、暂停闸门或含 `SECRET_RE` 的候选。
   - `applyEvolution` / `revertEvolution` / `dismissEvolution` 全闭环：`habit_rule` 写入/删除（带墓碑）`one_agent_habits`；`playbook_card` 写入/移除 `one_agent_playbook_checks` 并在 `execution.ts` 真实生效；`skill_update` 复用 `saveSkillVersioned` / `rollbackSkill`；均广播 `evolution.changed` 并在 `routes/one-agent.ts` 挂载全部路由及 `bootstrap` 透出。
4. **里程碑 C — 隔离式软件自我迭代底座（`one-agent/self-improve.ts`）**：
   - 硬编码 `IMMUTABLE_CORE_RULES`（权限/审批/凭据/安全核：`routes/common.ts`、`secrets.ts`、`skill-intel.ts`、`agent-runtime/extensions.ts`、`one-agent/{home,schema,private-work,self-improve}.ts`、`packages/ext-approval/`、`packages/ext-sandbox/`、`node_modules/`、`package-lock.json`、`packages/server/package.json`、`apps/web/package.json`、`pi-adapter/compat.json`、`scripts/check/`、`.githooks/`），触碰或 `..`/绝对路径/symlink 逃逸/文件数 > 8 / 含 `SECRET_RE` / diff 夹带未声明文件一律 `403`/`400` 硬拒。
   - `proposeSelfPatch` 落库 `proposed`；`verifySelfPatch(id, opts?)` 在独立临时 `git worktree add --detach` 副本（单测支持注入临时 git 仓库 `repoRoot` 与隔离校验命令列表）执行 `git apply --check` + `git apply` + 真实门禁验证，`finally` 务必 `git worktree remove --force` 彻底清理绝不污染原仓；通过置 `verified`，失败置 `rejected` 附日志。
   - `applySelfPatch(id, { confirmToken })` 仅允许 `verified && confirmToken === true`（否则 `409`），绝不原地覆写运行本体，而是在 `config.dataDir/one-agent-guardian/` 写入候选快照 `snapshotRef` 与 `pending_health_check`，状态置 `applied_staged`。
   - `runGuardianHealthCheck(id, { healthy, detail })`（及导出 `guardianStartupSelfCheck(probeFn)`）：通过标 `healthy`；失败或异常则监护壳自动原子回滚到 `snapshotRef`（`rolled_back` + `failed_auto_rolled_back`），记录原因、发时间线通知并广播 `self_patch.rolled_back`；`rollbackSelfPatch` 支持用户手动一键回滚。
   - `routes/one-agent.ts` 挂载 `GET /self-patches` 与 `POST /self-patches/{propose,:id/verify,:id/apply,:id/health-check,:id/rollback}` 并在 `bootstrap` 透出。
5. **验收与测试（带 `--import ./test/setup.ts` 串行）**：
   - 新增 `packages/server/test/one-agent-milestone-bc.test.ts`（或拆为 `b` / `c` 两个 ≤600 行单测）覆盖全部 5 大类正反例，跑通 `git diff --check`、`npm run check:static`、`npm run typecheck` 及 `node --import tsx --import ./test/setup.ts --test --test-concurrency=1 test/one-agent-*.test.ts test/memory-*.test.ts test/skill-intel.test.ts`。
