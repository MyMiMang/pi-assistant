# 模块地图（MODULES）

**写代码前先在这里找到对应模块，再用 `rg` 搜关键词。** 能复用就复用，不再写一份同功能实现。
每个目录的顶层文件 / 子目录都必须登记在对应小节里（`npm run check:static` 会检查）；新增文件时在这里加一行。
数据流和组件关系见 [ARCHITECTURE.md](ARCHITECTURE.md)，设计细节见 [design/](design/)，已定的决策见 [decisions/](decisions/)。

## 共用工具清单（必须复用）

| 类别 | 现成的 |
|---|---|
| 前端基础组件 | `apps/web/src/components/ui.tsx`：Button、Modal、Badge、Input、Select（不用原生 select）、Avatar、Help（「?」说明气泡）、Fold（折叠/「高级」区）、ErrorBox、useConfirm、useEscLayer、useHoverTip、fmtSize、fmtTime、errorSummary、cleanLog |
| 模型 / 思考 / Fast 选择 | `ModelPicker.tsx`（输入框那一套，助理模型页、群成员、子代理、默认模型都复用）、`modelMenu.ts`（分组规则）、`ThinkingSlider.tsx` + `thinking-slider.ts`、`ModelOptions.tsx`（模型显示名） |
| 保存与草稿 | `latest-write.ts`（「最后一次为准」串行写入）、`composerDrafts.ts`、`replyDrafts.ts`、`DraftModelSettings.tsx` |
| 自适应标签 / 更多 | `ResponsiveTabs.tsx` |
| 复制 / 右键菜单 | `clipboard.ts`（copyText：所有「复制」都走它，手机局域网 http 也能复制；selectionBeforeRightClick）、`ContextMenu.tsx`（ContextMenu 小菜单 + 全局右键接管，不用浏览器自带菜单） |
| 附件与预览 | `Attachments.tsx`（单聊/群聊共用）、`FilePreview.tsx`、`ImageViewer.tsx`；服务端 `files.ts`、`attachments.ts` |
| 下载进度 | 服务端 `downloads.ts` + 界面 `Downloads.tsx` |
| 共享常量 / 纯逻辑 | `packages/shared`：thinking-levels（Pi 标准 7 档 `PI_THINKING_LEVEL_ORDER` + 原生扩展 `ultra`/`persistent` 共 9 档）、thinking（前后端共用思考标签拆解 `splitThinking`/`stripThinking`）、hard-guard、shell-lex、theme-manifest、model-limit-error（额度 / 限流 / 冷却报错→带恢复时间的中文）、品牌名 |
| 服务端通用 | `bus.ts`（推事件）、`requests.ts`（审批与提问唯一入口）、`interject.ts`（插话/停止词）、`rooms/followup.ts` 的 `wakeInRoom`（在群里叫醒某个成员发言）、`model-errors.ts`、`thinking.ts`（拆思考内容）、`native-launch-env.ts`（启动子进程环境）、`config.ts`（环境变量）、`db.ts` |
| Pi 接入（唯一入口） | `pi-adapter/index.ts`、`custom-providers.ts`、`relay-protocols.ts`、`model-limits.ts`、`fast-mode.ts`、`run-result.ts`（`lastAssistantError`：一轮跑完后判成败，同一轮前面已有可见输出时最后的空回复不算失败）、`mock-provider.ts`（e2e 脚本化回复）、`mock-room-provider.ts`（群聊部分的 Mock，从 mock-provider.ts 拆出来控制单文件行数）、`mock-collab-provider.ts`（成员直接协作的 Mock：任务要求含「先问一下」「上游有问题」，或看到提问编号时接管）、`mock-chat-plan-provider.ts`（单聊「大事走方案」的 Mock：用户消息含「做个大事」→ chat_plan 两阶段方案卡；用户说「可以」/ 点按钮确认后依次写文件、chat_stage_done ×2、chat_project_done；带「慢」的方案先 sleep 一下留出进行中的窗口；只在有 chat_plan 工具的单聊里接管） |
| 单测工具 | `packages/server/test/setup.ts`、`in-memory-credentials.ts`、`local-asr-harness.ts`（本地语音假环境 + 来源端口）、`channel-credentials.ts`、`test/fixtures/*`（fake-limactl、fake-wsl、mock-mcp、fake-codex：假 codex app-server（JSON-RPC，场景文件 FAKE_CODEX_SCENARIO_FILE 每轮重读；场景含 meta / one-tool / steer / hang / image-tool / server-requests / crash / not-logged-in / e2e-bash；「未登录」用 CODEX_HOME 下的 logged-out 文件表示）、fake-claude：假 claude，按 FAKE_CLAUDE_SCENARIO 出 stream-json 并调工具桥；场景含 meta 回报收到的参数、one-tool / tool-interject / image-tool、stall、resume-missing、think） |
| e2e 工具 | `e2e/fixtures/managed-cli-package.mjs`（三家受管 CLI 的本地假 npm 包、假登录与假终端，不联网）；`e2e/fixtures/temp-server.mjs`（makeTempRun / startTempServer / browserEnv / cleanupTempRun）、`upload.mjs`（顺序分块上传；`e2e/upload-chunks.mjs` 验证真实前端多块、进度、字节与清理）、`stable-shot.mjs`、`artifacts.mjs`、`fake-hindsight.mjs`、`mock-mcp.mjs`、`info-pane.mjs`、`page-checks.mjs`；`e2e/mock-openai.mjs`、`e2e/mock-images.mjs` |

## 原生 ACP（统一配置表驱动的 17 家工具）

Antigravity 当前生产接线以 [0042](decisions/0042-antigravity-official-acp.md) 为准：官方 ACP、独立档案、每轮新进程与桥、按档案恢复会话。下文旧 `agy-process` / RT / 内部额度解析器的介绍仅描述历史模块与测试兼容，不代表生产入口仍启用。

复用现有 ACP 渠道、进程池、HTTP 工具桥及 requests；第二段补充私有安装、Agent Auth 与手动更新管理。

| 路径（packages/server/ 下） | 职责 |
|---|---|
| `src/cli-agents/acp-inactivity.ts` | 原生轮次无事件保护（无工具 10 分钟、运行中原生工具 30 分钟宽限）；等待审批时不取消，可注入时钟 |
| `src/cli-agents/acp-diagnostics.ts` | 原生 ACP / MCP 桥就绪白名单诊断日志（记录 `initialize`/`tools/list`/`sessionReady`/`first-prompt` 时序与工具数，绝不输出路径/令牌/会话参数） |
| `src/cli-agents/native-env.ts` | 受管工具独立 home、白名单环境与 HTTP MCP 定义 |
| `src/cli-agents/managed-runtime-env.ts` | 全部受管 CLI 共用私有 npm prefix / 空配置 / cache；运行 PATH 按私有 Node、受管命令目录、原始用户 PATH 排序去重，安装 npm 保持精简 PATH；二次白名单保留最终边界 |
| `src/cli-agents/agy-account-gate.ts` | 受管 agy 进程与账号切换共用的进程内互斥；忙碌状态只读核对独占代际，不获取租约；回滚核对失败后禁止启动 |
| `e2e/agy-busy-status.mjs` | 真实回环 HTTP、合成登录验证 AGY 忙碌状态查询不探测，成功/失败/取消后恢复检测 |
| `src/cli-agents/agy-quota.ts`、`src/cli-agents/agy-quota-period.ts`、`packages/shared/src/agy-quota.ts` | 官方只读额度查询（通过官方 `antigravity usage --json` 隔离采集，不读凭据、不调用旧内部接口；固定代理启用时 fail-closed；过滤 1970 占位时间与敏感字段）、周期识别与稳定排序（5 小时在前、周额度在后）、本机路由响应契约、按账号缓存和并发限制 |
| `src/cli-agents/agy-account-vault.ts`、`agy-legacy-vault.ts` | 官方档案登录控制器、原地备注改名、切号及代理门禁内可取消后台校验；旧 RT 写入/切换生产禁用，测试兼容路径拆至 `agy-legacy-vault.ts` |
| `src/cli-agents/agy-acp-adapter.ts`、`agy-acp-errors.ts`、`agy-acp-session.ts` | ACP 适配、错误分类、会话身份与世代隔离 |
| `src/cli-agents/agy-acp-candidate.ts`、`agy-acp-profile.ts` | 正式渠道与测试共用 ACP 装配、冻结启动票、独立档案目录及环境隔离；AGY 独有无工具单次整理与输入预算接线 |
| `src/provider-quota/index.ts` | 统一额度装配；AGY 接入官方只读额度查询（未注入时明确降级），Codex 及被动额度保持原逻辑 |
| `src/cli-agents/agy-official-profile.ts`、`agy-official-store.ts`、`agy-login-hook.ts` | 官方协议登录判定、非敏感档案元数据（含备注名更新）与稳定目录、测试无头登录注入 |
| `src/routes/agy-rt-import.ts`、`src/cli-agents/agy-quota.ts` | 官方登录、备注改名、档案管理与官方只读额度 HTTP 入口，旧 RT 操作 410 |
| `src/cli-agents/agy-oauth-identity.ts` | 旧 RT 测试兼容模块：私有凭据读写及身份校验；官方档案生产路径不调用这些凭据操作 |
| `src/cli-agents/agy-rt-import.ts`、`src/routes/agy-rt-import.ts` | 旧 RT 显式注入测试兼容；生产添加与旧切换固定 410，官方档案管理复用 vault |
| `src/cli-agents/managed-env.ts` | 四家只借脑子渠道的私有环境，复用 native-env 强制覆盖 HOME / XDG；Antigravity 固定 AGY_CLI_DISABLE_AUTO_UPDATE=true |
| `src/cli-agents/managed-install.ts` | 全部受管 CLI 共用安装器实例与固定清单，区分开发测试命令覆盖和安装入口参数 |
| `src/cli-agents/native-amp.ts` | Amp 官方 runtime 的薄接线；复用 NativeInstaller 独立产物与固定清单，启动只取私有绝对路径，不扫描宿主 |
| `src/cli-agents/managed-auth.ts` | 官方登录命令与取消，不读取或记录凭据 |
| `src/cli-agents/terminal-auth.ts` | 官方终端登录的跨平台窗口命令与私有脚本 |
| `src/cli-agents/managed-actions.ts` | 三家共用安装、登录、取消和手动更新操作状态 |
| `src/cli-agents/native-install.ts` | npm / 官方 binary 共用私有安装、SHA 校验、原子 current、取消与下次启动清旧版；binary 仅提取固定入口，更新无 SHA256 仅提示；复用 downloads |
| `src/cli-agents/native-auth.ts` | initialize / session/new 登录检测与模型目录，Agent Auth 登录和取消；不读凭据 |
| `src/cli-agents/native-mcp.ts`、`tool-bridge-stdio.mjs` | 原生 ACP 按 initialize 协商 HTTP / 基础 stdio；stdio 用 App Node 转发既有 HTTP 工具桥，令牌在 0600 运行文件，不执行工具或决定审批 |
| `src/cli-agents/native-profile.ts`、`profiles/gemini.ts` | 配置表生成共用启动 profile、隔离环境与 CodeBuddy 回放参数；Gemini 空 `.gemini/.env` 和父规则边界是必要特例 |
| `src/cli-agents/native-binary.ts` | 固定 binary 地址、普通文件归档解压与静态启动方式识别；保留配套资源，拒绝路径越界和链接 |
| `src/pi-adapter/cli-models/native.ts` | 原生 ACP 通用渠道注册，显式配置命令路径 |
| `src/pi-adapter/cli-models/context-input.ts` | 编程工具共用记忆块拆分、Pi 公开摘要识别、期间对话增量渲染及输入预算；复用 convert 转录与图片转换 |
| `test/cli-context-input.test.ts`、`test/cli-models-limits.test.ts` | 上下文归属纯逻辑回归：记忆稳定指纹、消息锚点、跨模型工具转录、摘要补发/超限重开、Pi/models.dev 查表和未知回退 |
| `e2e/cli-context-ownership-ui.mjs` | 临时假 agy + Mock 中转反复切换，逐轮核验原对话/进程和增量不重复；fake-agy 的 FAKE_AGY_TRACE 独立观测输入 |
| `test/cli-models-core.test.ts` | 共用渠道离线回归：fresh 超限交 Pi 整理、中文普通输入按 token 检查、摘要保守预算、空输出错误保留续用及失效清理 |
| `test/cli-models-switch-session.test.ts` | 四家假 CLI 的真实协议与 Pi 会话串行切换、六段摘要和工具中止；重开后按 AGY stdin 核验首包；四家复用 `test/fixtures/working-handoff.mjs` 的合成交接单 |
| `src/pi-adapter/cli-models/session-context.ts` | 会话宿主、原生过程公开 hook、标题历史与清理 |
| `src/pi-adapter/session-events.ts` | 从 index 拆出的会话归一化事件与 entry 映射；组合原生展示事件；`cache_warm` usage 与正常回复共用用量归一化，交 `bind-session` 仅记账、不发消息 |
| `src/agent-runtime/native-acp-permission.ts` | 复用凭据判断和 requests，按一次性选项审批，暂停取消 |
| `src/agent-runtime/native-acp-messages.ts` | 原生工具步骤落库与停止收尾；不进入 Pi 工具执行 |
| `test/fixtures/fake-native-acp.mjs` | 原生 ACP 假进程，权限、步骤、HTTP MCP、load 和取消场景 |

`test/managed-runtime-env.test.ts` 逐工具模拟 macOS / Windows / Linux、恶意 extra / 大小写别名与二次白名单，并离线执行 App Node / npm；`test/native-amp.test.ts` 与 `test/fixtures/fake-amp-runtime.ts` 离线验证 Amp 双产物顺序、缺失、取消保旧及强制私有路径/禁更设置，不执行真实产物。`test/native-install-binary.test.ts` 验证官方 binary 假下载、SHA、tar 单入口、current、取消保旧及更新缺 / 有 SHA256；`test/managed-cli-env.test.ts` 验证既有四家私有环境与二次白名单不恢复用户 HOME；`test/managed-auth.test.ts` 验证假登录取消与跨平台终端命令拼装。相关单测使用 `native-acp-*` / `cli-models-native-*` 以及 `native-install.test.ts`、`native-auth.test.ts` 命名，全部只用临时数据和假程序。`test/native-catalog.test.ts` 逐家离线验证固定安装请求、启动参数、环境隔离及无 prompt 模型发现；`test/native-install-batch2.test.ts` 验证多格式归档、伴随文件和启动方式。`e2e/native-acp-ui.mjs` 覆盖 npm 安装、登录取消、更新、模型选择、原生步骤与批准；`e2e/native-acp-binary-ui.mjs` 为 Goose 假 binary 的独立流程，复用前者导出函数。源码详情见 [实施方案](design/native-acp-agents-impl.md)。

## 每类逻辑放在哪
- HTTP 接口：`packages/server/src/routes/*`（`http.ts` 只做组装和中间件）。
- 调 Pi：只在 `pi-adapter/`；工具（给模型用的）在 `packages/ext-*`，用 Pi 的公开扩展 API。
- 调 Hindsight：只在 `memory/hindsight/`，只用它官方 HTTP 接口和配置项。
- 纯逻辑（无 IO）单独成文件便于单测：如 `rooms/logic.ts`、`desktop/computers.ts`、web 的 `message-body.ts`、`replies.ts`。
- 前端通用组件进 `ui.tsx`；跨端共用常量进 `packages/shared`。

## 改动时要连带改的地方
- Mock 模型（`pi-adapter/mock-provider.ts`）按关键词脚本化回复，e2e 依赖它；群聊脚本 `roomReply`（`mock-room-provider.ts`：“派给X”“循环”“慢慢”“加个成员”“组个团队”“定个目标/立项”→ room_plan、“可以/就这么干”→ room_project_start；`mock-team-provider.ts`：阶段完成通知回进度、目标含「关键点」时第一阶段完成后 room_checkpoint、目标含「交付卡」时全部完成后 room_project_done）。改行为时同步改 e2e。
- 改价格格式要同时改 `model-db.ts` 和 `scripts/gen-model-db.mjs`。
- 内置宠物改动后跑 `python3 scripts/pets/gen-presets.py --preview /tmp/pet-previews`。
- `provider-icons.ts` 由 `node scripts/gen-provider-icons.mjs` 生成。
- 开发实测环境（真实模型）：`npm run dev:live` → `scripts/dev-live.mjs`（数据 `~/.pi-assistant-dev`、端口 8788、`PIA_SECRETS=file` 不碰钥匙串）。
- 升级 cua-driver 要重新核对 BROWSER.md、WORKFLOW.md 和工具参数格式。

## 仓库顶层 `packages/`、`apps/`

| 路径 | 负责 |
|---|---|
| `server` | 本机服务（Node 22 + Hono），见下节 |
| `shared` | 前后端共用常量和纯逻辑（含 index.ts 的附件 2GB 上限、32MB 分块大小）；`src/native-cli.ts`：原生 ACP 卡片公开状态；`src/native-acp-catalog.ts`：17 家原生工具唯一配置表（安装源、参数、隔离变量、认证与限制，不含认证秘密） |
| `ext-approval` | 审批闸门（有后果的工具调用）；含「不能用命令 / 写脚本直接调 cua」的 deny（`usesCuaDirectly`，所有档位） |
| `ext-sandbox` | 工作区命令 |
| `ext-computer` | 电脑操作（cua）；`screen-window.ts`：context 钩子里只留最近 3 张电脑截图（每 5 张一批清旧的，纯逻辑）；`structured.ts`：把 cua 的 structuredContent（tab_id / refs / elements / next_call）压成紧凑 JSON 追加给模型（上限 12K，纯逻辑）；`quick-steps.ts`：快速执行者的纯逻辑（候选解析 / 过滤排序 / 问题构造 / 判断 / 拼调用 / 核对 / 窗口只读文字摘要 windowTextRows / 变化行 changedText）；`quick-steps-tool.ts`：`computer_quick_steps` / `hostpc_quick_steps` 工具和共用执行函数 runQuickAction（问 classifier、走 `ctx.executeTool` 照常过审批；target 可省略用最近一次目标）；`words.ts`：敏感 / 危险动作的字样（审批与目标模式守门共用）；`quick-io.ts`：快速执行 / 快速打开共用的 textOf / observe / pageSummary；`quick-open.ts`：`computer_quick_open` / `hostpc_quick_open` 工具（开浏览器 / 应用、按窗口优先级找并绑定、打开网址、读页面；可同时传 steps / goal 直接执行）；`quick-goal.ts`：目标模式的纯逻辑（候选动作生成 / 剪枝 / 危险按钮守门 / 问题构造 / 动作转步骤）；`quick-goal-run.ts`：目标模式执行循环（问 classifier、执行、核对） |
| `ext-computer/src/batch-steps.ts` | 工具隐藏/输入/浏览器分类与批量步骤纯逻辑；兼容嵌套、平铺、别名和只读检查，冲突/未知整批拒绝；由 index 原接口导出 |
| `ext-computer/src/sensitive.ts` | 按窗口、快照与完整元素句柄索引文本和结构化观察；敏感动作与 shared 硬保护共用解析，未知标签请示 |
| `ext-computer/src/driver-env.ts` | 守护进程、MCP 启动器及扩展共用的遥测关闭与脚本禁用常量 |
| `ext-computer/src/quick-steps.ts`（窗口编号） | 公共 WindowId / parseWindowId：安全整数或纯数字字符串原样保留；快速打开、步骤与目标模式共用，不强转大整数 |
| `ext-browser` | 浏览器工具；`session.ts` 为宿主页身份/输入执行端口，移除扩展内部current/owned状态；导航/表单/上传复用宿主执行器和requests |
| `ext-connectors` | 邮箱等连接器工具 |
| `ext-delivery` | 发文件 / 提问 / 派帮手（spawn_subagent 等；后台任务工具已并进帮手，决策 0027） |
| `ext-delivery/src/wait-list.ts`、`server/test/task-wait-list.test.ts` | 等待列表默认当前状态、历史有界索引和按 ID 分页原文；复用 task-waits 账本，按助理隔离 |
| `ext-memory` | 记忆工具 |
| `ext-skills` | 技能工具 |
| `ext-routines` | 定时任务工具 |
| `ext-proactive` | 主动性工具 |
| `openclaw-shim` | 微信 ClawBot 官方插件需要的最小 OpenClaw SDK 垫片 |
| `sandbox-desktop` | 助理电脑镜像（Debian + Xfce + noVNC + cua-driver） |
| `wsl-rootfs` | Windows 助理电脑的 WSL2 发行版 |
| `web` | 唯一的界面（React PWA），见下节 |
| `tray` | Tauri 2 桌面程序（托盘、更新、悬浮条、桌宠） |
| `rendezvous` | 可选的 Cloudflare Worker（稳定入口） |

## `packages/server/src`

| 文件 / 目录 | 负责 |
|---|---|
| `main.ts` | 启动入口 |
| `http.ts` | 组装路由、中间件、压缩（具体接口在 `routes/`） |
| `routes/` | 全部 HTTP 接口：agents、agent-messages（单聊消息读写、派单与显式继续委派发送）、agent-receipts（委派列表/取消/续跑/补关联/补投/标记已处理）、channels、chat-projects（单聊项目：列项目 / 确认 / 先不做 / 停下，写法照 rooms 的项目路由）、common（共用 helper）、desktop、fast-executor（快速执行设置）、host-control、browser（同Page查看票据/WS/输入鉴权）、mcp、memory、models（含 `/api/models/:provider/limits` 编程工具上下文窗口读改重置）、quota（统一多渠道额度查询与刷新）、remote、rooms、routines、skills、system、tool-bridge（Claude Code 工具桥的 MCP 入口，不在 /api 下：只收 127.0.0.1 + 随机令牌）、work-items |
| `bus.ts` | 实时事件总线（WS） |
| `ws-events.ts` | 每连接 WebSocket 顺序保序与相邻同身份 `message.delta` 40ms/64KB 合帧、背压保护（非 delta 立即 flush） |
| `config.ts` | 环境变量（PIA_ 前缀） |
| `db.ts` | SQLite 基础表、PRAGMA 调优（32MB 缓存/内存临时表/128MB mmap）、`user_version=3` 迁移门禁、settings 内存缓存（TEMP 触发器失效与跨连接 `data_version` 检测）、高频/部分卡片索引及 `messages_fts`（trigram）与 `messages_unready_assistant` 部分索引 |
| `card-location.ts` | 任务/帮手卡片按会话索引定位、`subagents.card_message_id` 持久指针与内存缓存（TEMP 触发器自动失效） |
| `cli.ts` | 服务器版命令行 |
| `runtime.ts` | 运行时门面：对外导出（调用方只 import 它）、启动接线、启动恢复（bootstrap） |
| `agent-runtime/` | 运行时实现：`rows` 助理/任务表读写，`system-rules` 系统提示，`room-hooks` 群聊挂钩，`bind-session` Pi 事件写成消息，`extensions` 每个会话挂的扩展/工具与 MCP，`skill-suggest` 技能建议，`agent-runtime` 每个对话的会话（发消息/插话/停止/整理），`model-selection` 运行时模型与思考档解析，`turn-inputs` 每轮用户输入/插话消费与多委派独立结算隔离，`delegation-store` / `delegation-actions` / `delegation-delivery` / `delegation-evidence` 跨助理委派事务存储、发起/续跑/补关联/取消、代次隔离回执投递与终态/等待卡/依赖判定，`background-tasks` 后台 / 定时 / 巡检的帮手入口、旧 tasks 表迁移与降权即停，`subagent-driver` 子代理会话，`agent-session` 建助理会话（主会话 / 后台任务 / 子代理共用 `createAgentSession`），`bg-wiring` 长命令转后台的接线（只给用户看得见的对话：作业落 bg_jobs 表、结束通知、服务重启标「中断」） |
| `messages.ts` | 消息落库、引用快照、`clientId` 幂等回传（不泄漏内部 `client_id`）、`search_text`/`search_ready` 维护与可选 `compact` 工具详情裁剪；`lastContextTokens` 按索引倒序取最近助理消息读入量 |
| `routes/agent-folders.ts` | 个人助理文件夹管理及原子批量移动；解散仅清除归类 |
| `routes/compaction.ts` | 手动整理、取消及当前操作进度，不生成确认提问卡，不依赖聊天分页 |
| `message-search.ts`、`routes/message-search.ts` | 当前会话/群正文搜索（≥3 字符词走 FTS5 trigram 候选预筛 + 精准校验、1–2 字与未就绪行自动回落）、范围校验和稳定游标；不读取模型上下文或附件内容 |
| `conversations.ts` | 一个助理多个对话（`listConversations` 用 `EXISTS` 与 200 字截断预览避免万行扫描） |
| `fork.ts` | 从消息另开会话分支 |
| `replies.ts` | 引用回复解析与快照 |
| `interject.ts` | 插话与停止词（唯一实现） |
| `thinking.ts` | 薄重导出 `@pi-assistant/shared` 思考内容拆解 |
| `requests.ts` | 审批与提问（唯一入口） |
| `guard.ts` | 硬性保护路径上下文 |
| `pi-adapter/` | Pi SDK 唯一入口：index（会话/模型）、bg-shell（同名 bash：跑满 5 秒转后台；job_output / job_stop；结果 steer 进这一轮或开新一轮）、queue-recall（撤回排队中的插话：同一同步块里 peek → clearQueue → 原对象按原顺序排回）、session-tools（续接对话时补新扩展工具、已加载资源）、custom-providers（自定义中转）、relay-protocols（按模型识别协议与路径）、model-limits、fast-mode、mock-provider + mock-room-provider（群聊部分）、mcp-protocol（pi-mcp 协议类型 / 常量转出，给 cli-agents/tool-bridge 用）、compat.json（兼容基线）、`cli-models/`（把本机编程命令行当模型渠道，**四家（claude / codex / antigravity / opencode）共用一套骨架**：`channel-core.ts` 的 `createCliChannel(backend, store)` 管 `streamSimple` 入口 / 事件队列 / SegmentBuilder 收尾 / abort / 工具交回 Pi 后同一轮续接 / 对照表续用 / 对不上或续用失败就重开 / 单次请求 / 三个钩子；每家只实现 `CliBackend`：`label`、`composite`（续用指纹）、`launch`（启动并发首条输入，失败抛中文错误）、`resume`（交插话 + 回填工具结果）、`abort`、`step`（原生事件 → `Step`：content / usage / responded / tool_use / finish / fail）、`isResumeFailure`、可选 `release` / `dispose`；`provider.ts` 的 `registerCliProvider`（注册样板，cost 恒 0）、`thinkingMapOf`（思考档位 → Pi 的 thinkingLevelMap，codex / claude 共用）、`describeCliError`（报错中文说明）、`CLI_PROVIDER_IDS`（用量不按名字猜价）；`claude-code.ts` / `codex.ts` / `antigravity.ts` 各是一份 `CliBackend` + 注册入口（antigravity：每个 Pi 会话一个长驻 agy 进程池、模型家族 + 思考强度拼完整 id、插话附在工具结果后面，实验性）；`acp.ts` 是**通用 ACP 后端**（`createAcpChannel(AcpChannelConfig, deps)`：每个 Pi 会话一个长驻 ACP 命令行进程、系统提示 / 工具集变了弃用旧进程再 `session/resume`、模型和思考强度会话级切换、插话附在工具结果后面、用量只有最后一次调用的；每家命令行只给一份配置，不再手写 `CliBackend`），`opencode.ts` 是 OpenCode 的那份配置（Pi 渠道 id 叫 `opencode-cli`，因为 Pi 自带同名的 Zen 密钥渠道）+ 模型注册（名字标明 Zen 免费 / 按量、Go 套餐、其他 provider）；`process-pool.ts`（antigravity 和 ACP 共用：`ProcessPool` 每会话一个长驻进程的池、`resolveToolResults` 回填工具结果并把插话附在最后一个结果后、`releaseProc` 收尾）；convert 纯逻辑：`compactToolResult` 历史工具结果头尾压缩、`renderTranscript` 历史技能正文省略、`renderFreshInput` 可选字符预算从最早历史淘汰且保留当前输入（Antigravity backend 为 60000，planTurn 重开与失败重试共用）；Pi 内容 ↔ claude / codex / agy 输入 / 历史渲染 / 思考强度映射 / 同一轮续接判断 / `toolsPromptComposite`（codex 和 agy 共用的续用指纹）/ `blocksToPlainText` / `blocksToAcpPrompt`（统一内容块 → ACP 的 text / image）；sync-map 跨轮续用规划与消息锚点（保留旧 JSON 测试契约），handle-store 生产 SQLite 句柄与一次性迁移；segment 把事件拼成 Pi 的助理消息和事件流；event-queue 事件队列）；方案 docs/design/cli-models.md） |
| `pi-packages.ts` | Pi 扩展包（npm/git/本地） |
| `pi-adapter/models-registry.ts`、`pi-adapter/session-fork.ts`、`pi-adapter/session-trim.ts`、`pi-adapter/image-codec.ts`、`pi-adapter/packages.ts` | 模型 / 凭据 / 登录 / 分类器；会话分支与跨 `parentSession` 归档单次 `SessionManager.open` 复用回查；超大已整理 JSONL 异步流式无损瘦身轮转（保留 `header.id` 与原档）；图像编解码与 Pi 包管理收口转发（消除 `pi-adapter/` 外直接引用 Pi SDK） |
| `pi-adapter/fast-mode.ts` | 登录与本机 Codex 共用请求级 Fast 钩子和回显快照；均只标可请求、未核实，不把 default 回显当成已加速 |
| `pi-adapter/cli-models/handle-store.ts` | 渠道/会话/账号三元 SQLite 句柄、旧表与 JSON 幂等迁移；各账号独立淘汰、会话全账号删除；主库复用，临时目录独立 WAL |
| `test/agy-account-handoff.test.ts` | 字符超限先免费紧缩、仍超限按需整理，假 AGY A→B→A 账号句柄隔离与旧表迁移 |
| `test/browser-speed.test.ts`、`browser-route-speed.test.ts` | ACK滑窗/布局缓存失效/变更订阅与本地WS输入不阻塞标签标题读取 |
| `test/channel-handle-store.test.ts`、`context-v2-matrix.test.ts` | 句柄迁移/重开/隔离与上下文 v2 跨渠道、断点整理、审批及记忆闭环离线矩阵 |
| `pi-adapter/cli-models/channel-core.ts`、`codex.ts`、`codex-catalog.ts` | 将 service_tier 透传为本轮 serviceTierForTurn；支持原生 Codex `ultra`/`persistent` 扩展思考档、加速/升级提示与摘要排除；不改线程默认档或续用指纹，开关不清投影缓存 |
| `cli-agents/codex-hub.ts` | 共用 app-server 生命周期与模型目录；只读 serviceTiers 声明，兼容旧 additionalSpeedTiers 及缺字段 |
| `test/fast-mode.test.ts`、`test/cli-models-codex-channel.test.ts` | 合成登录 + 本地 SSE、假 Codex 的真实 Pi 会话，验证 Fast 开关、default 回显、同线程状态缓存、摘要排除及历史保护；目录与 HTTP 能力见 codex-service-http、cli-agents-codex 测试 |
| `scripts/core-arch-benchmark.sh`、`test/core-arch-benchmark.test.ts` | 复用隔离 Mock、假 CLI 和工作视图专项测试，汇总四阶段回归证据 |
| `pi-adapter/tool-guard.ts` | 扩展 factory 统一代理 registerTool：停止立即返回、累计执行十分钟放弃；等待用户不累计；单测 `test/tool-guard.test.ts` |
| `test/conversation-lifecycle.test.ts` | 真实运行时并发创建、失败重试及停止/释放中加载失效的临时 Mock 回归 |
| `pi-adapter/context-rejection.ts` | 本地发送容量拒绝的结构化原因与恢复资格，消息弱引用传递，不靠展示文字决定恢复 |
| `pi-adapter/context-ownership.ts` | CLI/原生 ACP 会话级关闭阈值整理；明确溢出复用公开手动整理后安全续跑，合并最终 settled；active run 同步占位覆盖 Pi 异步 preflight/准入/恢复忙状态，并经 `whenSessionReady`/`recallWaitingInput`/`sendContextMessage` 排队协调避免预检窗孤悬或提前死锁；上下文圆环只用当前工具报告用量。测试 `test/cli-context-ownership.test.ts` |
| `test/prompt-preflight.test.ts`、`test/cache-warming.test.ts` | Pi 1.7 离线回归：发送即忙、preflight 插话 FIFO/撤回与隐藏/后台队列；主/群对话 idle 保活、其他默认 streaming，公开 usage 事件经既有账本落账且不延长空闲寿命 |
| `pi-adapter/context-send-budget.ts` | 普通 API 发送沿用 Pi SDK 的估算与上游溢出处理；保留发送回调、取消与限额观察。CLI 发送与准入预测共用 sessionCodexSandbox 与完整延迟工具集合（`piaDeferredTools`），并在字符受限渠道提供仅作用于内存的 fresh `tight` 工作视图折叠回调（不改写 JSONL），权限参与线程指纹，变更即重开；单次摘要保持只读，适配层不反向依赖宿主权限模块。摘要独立使用保守 UTF-8 预算，不把字节当成普通消息的 token。原生渠道仍约束自己的字符或帧上限。 |
| `pi-adapter/compaction-fallback.ts` | 四类整理入口共用的当前模型摘要 hook（文件名沿用历史）：无工具分段、取消/切换保护、一次提交；校验真实线路与非缩窗容量，兼容运行期 CLI 扩窗校准/他模型重注册而不中断本轮整理；SDK 准备与摘要 hook 共用持久化尾部预算，通过公开设置临时适配小历史或超限长工具尾轮并最终恢复；无备用模型选择与重试，兼容 Codex 登录协议 |
| `test/fixtures/compaction-archived-history.ts`、`test/compaction-adaptive.test.ts`、`e2e/compaction-archived-tail.mjs` | 已归档长工具轮中断与 20,033 token 空前缀边界的合成夹具；真实 SDK 三种整理入口、页面整理（--cut-boundary 为发送前自动整理）与重启续聊共用，验证投影切点、原文保留和配置恢复 |
| `pi-adapter/channel-capabilities.ts` | 共用渠道上下文归属、原生能力、单聊/群聊容量与整理阈值、线路限额 |
| `pi-adapter/working-context.ts`、`working-context-extension.ts`、`ext-delivery/src/history.ts` | 结算水位归档（单次投影复用与已触发短路估算）、超限发送前 tight 免费紧缩（保护最近四组/锚点/新输入）、compact 全量折叠、当前分支按 ID 回查原文 |
| `pi-adapter/tool-packs.ts` | 按组延迟声明、SDK 搜索、已完成回合闲置回收；CLI 启用包或 `query`/`tool_search` 新启用非包延迟工具时附目录与 `run_pack_tool` 指引，沿用原审批 |
| `pi-adapter/cli-models/tool-gateway.ts` | CLI 稳定工具投影与协议解包纯逻辑（能力包与非包 `deferred`/`codemode` 工具统一收口至 `run_pack_tool`，保留 `computer_open` 为核心工具）；目标调用交 Pi 原生审批执行 |
| `pi-adapter/working-context-artifacts.ts` | 历史附件摘录和超巨结果的可回查预览，原文不变 |
| `test/cli-tool-gateway.test.ts`、`test/fixtures/gateway-flow.mjs` | 三家假 CLI 的透明网关（含非包延迟工具 `query` 启用）、原生审批与闲置后同线程回归 |
| `test/working-context-phase1-session.test.ts`、`test/tool-packs-lifecycle.test.ts` | 单轮归档原文回查、包闲置回收与稳定目录提示 |
| `pi-adapter/turn-context.ts` | 将动态提供者的回合快照附到起始消息的发送视图，不改系统提示和原始记录 |
| `pi-adapter/compaction-tail.ts` | 整理前后按持久化尾部核验，AGY 按实际文字和图片占位核验；保护最终用户入口和完整工具组，只从原始分支附加已成功配对的文件事实 |
| `pi-adapter/compaction-files.ts`、`test/compaction-files.test.ts` | 文件清单保存在整理元数据，模型只携带有界索引；迁移旧中文 / SDK 附录，复用 history_read 按分支分页回查 |
| `pi-adapter/compaction-output.ts`、`compaction-runner.ts`、`test/compaction-output.test.ts` | 通用摘要格式和长度约束；完整结果先持久保存，超长只收短摘要一次，失败/停止/重启恢复不重读已处理历史 |
| `pi-adapter/compaction-checkpoint.ts`、`test/compaction-checkpoint.test.ts` | 旧 v3 断点兼容读取与新旧检查点锚点排除；取消不提交半成品 |
| `pi-adapter/compaction-blocks.ts`、`test/compaction-blocks.test.ts` | 纯文本标准块、模型无关内容哈希、历史/重点隔离和 Map-Reduce 规划 |
| `test/native-acp-degrade.test.ts`、`test/compaction-thresholds.test.ts` | 假原生 ACP 免费归档/正式摘要续聊/超窗零启动与群聊阈值统一 |
| `test/compaction-fallback.test.ts`、`test/bind-session-compaction.test.ts` | 五种 API 共用整理 hook 的失败续跑、切换失效与通知故障保护；持久进度卡更新及操作/对话隔离 |
| `agent-runtime/compaction-selection.ts` | 助理与默认模型保存，通知进行中的整理停止使用旧选择 |
| `agent-runtime/compaction-effects.ts` | 整理终止、逐段进度卡和摘要用量落盘；手动弹窗按操作读取同一卡片，复用消息与用量账本 |
| `work-state`（`work-state/projector.ts`） | 单聊与群聊共用有界工作态：一个主聚焦项目，其余项目索引，以及当前会话的紧凑运行句柄 |
| `pi-adapter/budget-meter.ts`、`compaction-budget.ts`、`context-send-budget.ts` | 附件、工作视图和摘要共用 token 计量与协议感知输出预留；estimateContextTokens 是准入、整理请求、CLI 续接与非实时圆圈的唯一请求口径，系统/工具仅计一次，排除签名密文及本地账本；保留线路观测上限、AGY 字符限制和最终发送校验 |
| `pi-adapter/preflight-admission.ts`、`stream-limit-learning.ts` | 发送前先免费归档、再判断是否整理；复用 CLI 帧预测，公开模型流边界学习上下限与处理 CLI 额度错误 |
| `channels/compaction-notices.ts` | 外部 IM 整理超时轻提示、失败通知去重及溢出中间错误过滤 |
| `test/codex-login-compaction.test.ts`、`test/fixtures/mock-codex-responses.ts`、`e2e/current-model-compaction-ui.mjs` | 真实 Codex 登录编码器 + 合成 OAuth / 本地 SSE：长历史分段与失败保留，反重力→登录→本机 Codex 携带长中文和完整工具集原对话续聊；复用 Responses 流格式 |
| `e2e/resumable-compaction-flow.mjs` | 复用上述页面夹具的进度/刷新/取消/重启续跑场景（`--resume` / `--oversized`），桌面与窄屏截图 |
| `models.ts` | 统一凭据存储接口 |
| `secrets.ts` | 本地凭据加密存储；按文件元数据缓存解密结果，读写返回隔离副本 |
| `model-registry.ts` | 统一模型服务注册表（只读视图） |
| `egress/` | 统一固定代理池与共享防泄露底座（`pool-store.ts` 加密节点池/旧 Claude 无感迁移/渠道与单账号绑定、`proxy-config.ts` 解析校验、`socks-bridge.ts` 纯 TCP 远程 DNS 桥与无鉴权登录桥/fetchThroughBridge、`environment.ts` 共享代理环境变量装配、`probe.ts` 双渠道体检、`profile-prefs.ts` 与 `isolated-browser.ts` 6 项防泄露独立浏览器底层、`runtime.ts` 桥复用/出口熔断/并发槽位、`antigravity-browser.ts` 反重力隔离浏览器，路由 `routes/egress.ts`） |
| `claude-egress/` | Claude Code 专属固定代理与防泄露保护（`config.ts` 加密配置与解析、`socks-bridge.ts` 零依赖本机 HTTP→SOCKS5 远程解析桥及登录专用回环桥、`probe.ts` 出口 IP 体检与历史、`guard.ts` 四入口启动熔断/时区对齐/并发排队、`profile-prefs.ts` 独立隔离目录与 WebRTC/DNS/DoH/定位/语言安全偏好合并、`login-browser.ts` 同代理独立隔离 Chrome/Edge 登录拦截与手动专属浏览器管理，路由 `routes/claude-egress.ts`） |
| `codex-accounts/` | 共用 Codex 多账号加密库（`vault.ts` 含缺失 `id_token` 后台自愈与 CLI 登录回灌、`oauth.ts` 保留 `id_token` 的 PKCE/设备码登录与代理/错误分类共享请求、兼容官方/CPA/sub2api 批量 JSON 导入 `import-parser.ts`、受管 CLI 独立 `CODEX_HOME` 与文件凭据同步 `cli-sync.ts`，路由 `routes/codex-accounts.ts`，双通道限流自动切号 `pi-adapter/codex-failover.ts`） |
| `provider-quota/` | 统一多渠道额度服务（共享契约 `packages/shared/src/provider-quota.ts`，路由 `routes/quota.ts`）：`codex.ts`（Codex app-server 主动查 + 全局通知稀疏合并 + 空闲回收）、`agy-adapter.ts`（复用 AGY 账号额度按当前模型排序）、`passive.ts`（`openai-codex` / `anthropic` 响应头与 `claude-code` `rate_limit_event` 被动限额捕获）、`index.ts`（统一装配） |
| `pi-adapter/relay-capabilities.ts` | 中转渠道能力范围、证据及共用有效规格；sdkThinkingToLevels 显式补齐 SDK 默认档位 |
| `pi-adapter/relay-directory-effort.ts` | 已确认网关 Chat Completions 公开目录的逐型号档位枚举，严格按端点、协议和值校验 |
| `pi-adapter/relay-add-preview.ts` | 已有渠道新增前的只读候选视图，复用有效能力投影，不保存展示字段 |
| `pi-adapter/send-intent.ts` | 已知视觉走 SDK 原生图块并按活会话/接收者保留；未知仅在已验证编码协议一次试送。公开流函数过滤历史、组合适用中转的思考合同与 Fast 钩子 |
| `model-db.ts` | models.dev 模型参数库 |
| `model-errors.ts` | 判断模型请求失败类型 |
| `model-picks.ts` | 常用模型排序 |
| `model-profile.ts` | 模型擅长标签与打分 |
| `llm-proxy.ts` | 给附属进程（如 Hindsight）用的本机 OpenAI 兼容网关 |
| `local-models.ts` | 本地模型服务运行状态缓存 |
| `managed-weights/` | 模型权重校验 |
| `local-asr/` | 本地语音识别（可选模块，用户显式安装）：目录、下载、运行、流式、类型定义（`manager-types.ts`）与运行环境（`runtime-env.ts`） |
| `voice/` | 语音识别来源与接口 |
| `memory/` | 记忆：basic（SQLite + FTS）、context-select（中文分词与分层回合配额）、index（选择后端）、types、`hindsight/`（sidecar 安装启动、provider 账本与按库故障隔离同步队列、bootContext 有界超时/单飞/作用域短缓存、settings 三模型） |
| `memory/category.ts`、`category-schema.ts` | 记忆分类规范化、旧账本幂等增列/回填与 bank-category 索引；basic/Hindsight 共用有界 listContext |
| `memory/settlement.ts` | 交付与正式整理纯结构化沉淀，复用来源分层与密钥护栏、按来源去重，不额外调用模型 |
| `test/memory-category.test.ts`、`memory-settled.test.ts`、`memory-settlement.test.ts` | 语义召回、分类常驻与索引、重试终态留存和交付/整理分层离线回归 |
| `memory/hindsight/model-filter.ts` | 记忆候选纯生图过滤、显式已选项保留；自动选择复用过滤，不沿用已选豁免 |
| `test/memory-model-filter.test.ts`、`test/model-settings-backend.test.ts` | 记忆候选、自动选择、渠道快照复用与登出广播的离线回归 |
| `memory/hindsight/sidecar.ts` | hindsightEnvHash / hindsightEnvInstalled：按当前包哈希统一核验安装与下载完成状态 |
| `memory/hindsight/limits.ts` | 本地重排分级候选数（low 15 / mid 30）与反思最大迭代（5）官方环境变量常量 |
| `memory/turn-filter.ts` | 回合自动入库过滤（拦系统事件/纯寒暄、清系统注入块与召回回声、1500/2000 截断） |
| `memory/recall-rank.ts` | 上下文相关记忆 0.2 最低相关性门槛与 14 天半衰期旧对话流水账时间衰减 |
| `skills.ts` | 技能库（Pi Agent Skills）；内置技能在 `packages/server/skills/<名字>/SKILL.md`（只读，要在助理上显式启用；`team-onboarding` 是「全能培训师」模板用的组建团队与入职强化） |
| `skill-assignments.ts` | 每个助理启用哪些技能（唯一事实来源） |
| `skill-scope.ts` | 技能有效选集（唯一实现） |
| `skill-import.ts` | 技能导入；同名仅在完整文件集和字节一致时复用 |
| `skill-export.ts` | 按库存来源和名称导出单个已保存技能，不能经现有导入器无损还原时拒绝 |
| `skill-files.ts` | 技能文件导入限制、相对路径与不跟随链接的文件树读取 |
| `skill-intel.ts` | 技能提议等智能逻辑 |
| `subagents.ts` | 子代理状态与通知 |
| `subagent-routes.ts` | 子代理接口 |
| `subagent-resume.ts` | 失败分类与续跑：重启安全判定 `sessionResumeSafety`、续跑提示 `RESTART_RESUME_PROMPT` / `verifyResumePrompt`（子代理与后台任务共用） |
| `subagent-supervision.ts` | 子代理事件监督规则与回报文案 `subagentNotifyText` |
| `stuck.ts` | 卡住检测共用规则（没进展 `stallStep` / 反复卡在同一处 `fingerprint`+`repeatLevel` / 只聊不干活 `chatterStep`），群任务、群对话、单聊帮手共用 |
| `subagent-stuck.ts` | 帮手卡住处理：先诊断（慢但在动不打断），真卡住由主会话按阶梯自己解决（带纠正重启 → 换做法 → 失败总结），同一原因第 3 次起拒绝原样续跑；只为批准 / 凭据等找用户 |
| `subagent-models.ts` | 帮手的模型候选池、思考强度与 Fast 设置读写（从 subagents.ts 拆出） |
| `helper-scope.ts` | 群里的帮手：角色范围说明（代表谁、职责、不归它管的角色，下一层继承）、别的成员列帮手只给概况、点名查才给完整过程、群里人人能看的帮手概况、上一层收下一层结果 |
| `subagent-resume-info.ts` | 帮手行 + 能否续跑的摘要（subagent_list / 接口用，从 subagents.ts 拆出） |
| `task-waits.ts`、`task-wait-github.ts`、`task-wait-wake-claims.ts` | 等待调度、GitHub Actions 状态与错误翻译、帮手终态唤醒认领；原接口由 `task-waits.ts` 转发 |
| `agent-receipts.ts`、`routes/agent-receipts.ts`、`routes/agent-messages.ts` | 跨助理委派全生命周期与 HTTP 契约：执行代次（`execution_gen`）与单调版本（`state_version`）原子流转、旧库撕裂自愈、审批/提问/方案卡与 `meta.delegated` 授权隔离、后台作业/帮手/等待/下游依赖判定、按代次补投（`/redeliver`）、持久化已处理（`/handle`）、显式续跑发送（`continueDelegationId`）与目标侧唯一补关联（`/attach-message`）；回归见 `test/delegation-lifecycle.test.ts`、`test/agent-receipts.test.ts` |
| `agent-delegation-fsm.ts` | 跨助理显式委派状态机（8 态流转、失败分类与直查建议 `delegationFailureAdvice`、重试上限、旧回执状态回填）；纯函数，不碰库 |
| `agent-runtime/delegation-tools.ts` | 内置跨助理委派工具：派单（按名字/ID 解析、防自环与活环）、查看委派现场、插话/返工/续跑、取消并中止目标 |
| `one-agent/` | 唯一私人入口：`schema.ts` 表与索引、`home.ts` 绑定/开关、`segments.ts` 分段时间线、`habits.ts` 本地偏好、`events.ts` 提交后事件、`inbox.ts` 独立收件与纠错、`fast-reply.ts` 无工具短答、`private-work.ts` 私人事项与单次决定、`execution.ts` 租约/调度/交付、`work-view.ts` 任务、成品及真实页面投影、`memory-bridge.ts` 记忆分流/墓碑防复活/短超时回退、`evolution.ts` 自主复盘与做法/技能版本化候选、`self-improve.ts` 隔离式软件自我迭代与监护回滚 |
| `routes/one-agent.ts` | 主会话 HTTP 契约（隔离验收：`packages/server/test/one-agent-milestone-a.test.ts`、`one-agent-milestone-bc.test.ts`） |
| `work-items.ts` | 长期任务入口（只做 re-export） |
| `work-items/` | 长期任务：store（表/摘要/看板分组/boardDigest）、guard（看板分组、重复指纹等纯逻辑）、deps（任务依赖：解析 after/编号或名字、防环 wouldCycle、哪些下游可以自动开始 readyDependents、取消时标受阻的下游）、ports（RoomPort：群聊和任务之间唯一接口）、exec（在负责人自己的会话里执行、提交、重复卡点检测、交接单+文件拼进下游执行提示）、watch（停滞检测、上报管理者/用户、等你决定）、actions（新建/编辑（含 after/stage）/改派/暂停/全部暂停等动作、reopenWorkItem 负责人被点名时可重开自己的任务）、launch（launch 开始一次执行、retryLimitReached、前置核验通过后下游自动开始 advanceDependents / 放行暂缓的 startReleased）、verify（核验：通过 / 退回 / 这条路走不通）、lifecycle（成员移出 / 删群时任务的衔接 onRoomWorkEvent）、rework（resumeWithNote 带着回答接着做、reworkByOwner 负责人重做自己的成果）、upstream（上游重新通过核验后把新版本交给下游：在跑的插话、已完成的叫醒管理者）、correction（群里纠正任务的上下文）、tools（管理者/成员/执行会话的 work_* 工具） |
| `bg-jobs.ts` | 长命令转后台的纯逻辑：5 秒门槛、作业缓冲（末尾 128KB）、30 分钟上限、按所有者整批结束、withBackground 包 BashOperations |
| `agent-runtime/bg-wiring.ts`、`test/bg-jobs.test.ts` | summarizeBgCommand 跳过前置环境行；回归消息摘要与原通知前缀 |
| `recall.ts` | 撤回还没送达的消息的统一入口（单聊走 pi-adapter/queue-recall.ts，群走 rooms/recall.ts），撤回后消息改 system + meta.recalled；e2e `e2e/bg-recall-ui.mjs`（长命令转后台 + 撤回，独立脚本 `node e2e/bg-recall-ui.mjs`，不在 run.mjs 的步骤里） |
| `proactive.ts`、`proactive-policy.ts` | 主动巡检、群跟进及稳定入口（关闭拒登、免打扰顺延如实返回、启动确认后再标 `fired` 与退避、重启清理孤儿 `running`）；策略模块负责等级、时间窗口、预算和提醒投递；回归见 `test/proactive.test.ts`、`test/routines.test.ts` |
| `proactive-rules.ts` | 主动做事的纯逻辑：模式 auto / trial / off、「可以放心做的事」规则清单、研判校验 judgeRules、放行 gate（明确交代 / 已有事情里能帮上 helpful / 命中规则）、提示词里「做事 vs 打扰」advanceRules（决策 0025） |
| `proactive-judge.ts` | proactive_advance 的研判入口：模式、规则校验、放行或转提醒、记判断；试运行卡片「就这么做」confirmTrial /「这类以后别做」vetoTrial |
| `proactive-advance.ts` | 主动推进：单聊 advanceConversation（队列、持久记录、停止、恢复）、群里 advanceRoom |
| `proactive-log.ts` | 判断记录表 proactive_judgments、用户否掉的做法清单 |
| `proactive-room.ts` | 巡检里的群：「你在的群」摘要（有字数上限）、群成员算巡检对象、RoomHandler 注册点（rooms/followup.ts 注册） |
| `routines.ts` | 定时与 Webhook 触发（启动清理孤儿 `running` 占位）；单测 `test/routines.test.ts` |
| `chat-projects/` | 单聊也走方案流程（docs/design/group-team.md §13）：store（表 chat_projects，字段和 room_projects 对齐、用 conversation_id；propose / confirm / dismiss / stop / 标阶段完成 / 交付，方案卡沿用 room-plan + conversationId、交付卡沿用 project-delivery）、progress（纯逻辑：已完成阶段名 → 和群聊同形状的 ProjectProgress、findStage、阶段进度文字）、rules（CHAT_PLAN_RULE 大事门槛与流程 + 这个对话里的方案 / 进度，agent-runtime 建单聊会话时拼进系统提示；confirmWakeText 点按钮确认后叫醒助理）、tools（chat_plan / chat_project_start / chat_stage_done / chat_project_done，只挂在用户可见的单聊主会话，免审批） |
| `rooms/` | 群聊：ask-logic（可追踪提问的纯逻辑：askStep / MAX_ASK_ROUNDS / ASK_TIMEOUT_MS / findByName / askIntro）、asks（表 room_asks、asksOfItem 给任务详情）、ask-flow（发问 / 追问 / 回答 / 上游有问题 / 交给管理者 / 超时检查 / 提问回合里用工具回答过就不再把结尾短话发群 dropAnsweredTail）、ask-tools（ask_colleague / answer_colleague / report_upstream / work_rework，任务会话和群会话共用）、logic（@ 解析、发言规则、只聊不干活检测，纯逻辑；INTENT_PLAN_RULE / PROJECT_NEXT_STEP / MANAGER_WAKE_RULE / PROJECT_IDLE_WAKE / WORK_IDLE_WAKE；进展指纹 progressSig、到上限停不停 capOrProgress（决策 0029）；交付记忆内容 deliveryMemory、整理要求 tidyInstructions；让位规则 DETACH_TOOL_STEPS / DETACH_MS / shouldDetach / interjectsCurrent）、plan（ProjectPlan 规范化 / 校验 checkPlan（solo = 单聊，分工可不写）/ 渲染 planText、ProjectError，纯逻辑；单聊项目共用）、plan-schema（出方案卡的工具参数 PLAN_FIELDS，room_plan / chat_plan 共用）、file-refs（文件引用解析 resolveFileRefs / findRoomFile，群聊关键点 / 交付卡和单聊交付卡共用）、progress（项目进度清单纯逻辑：projectProgress 按阶段分组 / renderProgress 渲染文字 / projectSig 进展指纹 / projectStallStep 卡住阶梯 / newlyDoneStages 刚完成的阶段 / stageDoneReason 阶段通知原因）、after-delivery（项目交付后：用户原话 + 交付摘要写进管理者记忆、群空闲且没有别的项目时按 provider 串行与全局上限 2 有界并发整理成员群会话，整理期间下一轮先等 tidyingOf；决策 0022；成员回合结束后 maybeTidyMember 按大小只整理这一位，决策 0026）、followup（在群里叫醒成员发言 wakeInRoom：跟进到点 fireRoomFollowup reason=timer、主动推进 fireRoomAdvance reason=proactive，都先插可见提示，群已停止只留说明，成员离开返回 null 退回后台巡检；roomMemberOfConversation / followupNotice；经 proactive-room.ts 的 setRoomHandler 接入）、stages（阶段完成通知：任务核验通过后 stageMaybeDone，每阶段只通知一次）、checkpoint（关键点确认：room_checkpoint 复用提问卡，项目表 waiting；用户答复发回群里）、hold-logic（关键点前暂缓的纯逻辑：shouldHold 阶段刚完成且方案有关键点时别的阶段下游暂缓 / splitHeld 放行时分出该开始的）、hold（暂缓的落地：RoomPort.holdForCheckpoint 记 room_projects.held、管理者回合结束 / 服务重启后放行，调 work-items 的 startReleased）、deliver（resolveFiles 在群附件里找、找不到按管理者工作区路径登记（实现在 file-refs.ts），postFiles 发到群里，关键点和交付卡共用）、projects（表 room_projects：propose / confirm / dismiss / stop / resume / finish / replan，项目级卡住计数 checkProjectStall，迁移旧 rooms.autonomy）、store（群/成员读写）、scheduler（调度/停止/恢复；成员回合做完 3 步 / 跑满 60 秒 / 没 @ 人要交给管理者就让出发言位在后台跑完再收尾 finishTurn，同一成员排到时改插话，停止一起中止，决策 0026；有 active 项目时不按每轮发言次数暂停；没有项目时到上限先比进展指纹，有进展清零接着跑，决策 0029）、queue（发言队列与状态：RoomState / states / enqueue 去重认领 / 撤回排队；已让出发言位转后台的回合 bgOf / setBg / clearBg，stateOf.background 给前端）、recall（群里撤回还没被读到的用户消息：取消排队回合、从正在发言成员的插话队列拿掉）、turn-prompt（群回合给模型的提示：按原因的说明 REASON_LINE、群附件 roomFiles、群进展指纹 roomProgressSig（上限和兜底共用）、没看过的群消息转录）、collab（唤醒管理者（暂停中也唤醒）、兜底唤醒 idleWake（有项目，或没有项目但用户上次发话以来成员交回过活）、项目级进度检查、定时巡检、成员互相 @）、crud（建群/改群/删群）、proposals（建群/加成员提议）、tools（room_assign 含附件交给负责人 findRoomFile / handOverFiles、room_propose_member）、project-tools（room_plan / room_project_start / room_project_resume / room_project_replan / room_checkpoint / room_project_done 发交付卡）、index（入口、群规则、钩子）、copy、model-pick、permissions |
| `channels/` | 渠道：index（入站、镜像、卡片转发）、media、caps、types、飞书/钉钉/企微/ClawBot 各自实现 |
| `mirror.ts` | 助理主动消息选哪些渠道镜像 |
| `wechat.ts` | 个人微信（实验） |
| `email.ts` | 邮箱连接器 |
| `email-oauth.ts` | Gmail OAuth |
| `push.ts` | Web Push |
| `files.ts` | 工作区路径与上传；Buffer 入站与分块收尾共用安全命名、重名和登记 |
| `uploads.ts` | 单聊/群聊共用顺序分块上传、流式追加、失败/取消与一天过期清理；`test/uploads.test.ts` 覆盖多块、边界、错误与清理；`test/upload-helper.ts` 供 HTTP 回归共用新协议 |
| `routes/uploads.ts` | 两种对话共用上传创建/分块/取消接口 |
| `attachments.ts` | 附件 → 模型输入 |
| `persona-review.ts` | 人设整理纯逻辑：最近单聊消息裁剪（80 条 / 3 万字）、提示词、JSON 容错与结构校验；`routes/persona-review.ts` 复用运行时模型解析与单次补全，只返回不写库；单测 `test/persona-review.test.ts`，页面闭环 `e2e/persona-review-ui.mjs` |
| `vision.ts` | 识图能力判定与调用 |
| `vision-ext.ts` | 识图 Pi 扩展 |
| `agy-tool-images.ts` | 只适配反重力实时工具回包：逐张总览、坐标换算和原图局部；复用 SDK 锁定图像库 |
| `image-gen/` | 图片生成（providers / routes / extension） |
| `browser.ts` | 助理浏览器会话与固定运行环境；browserPagesFor 为工具/UI 共用 registry 唯一入口，查看不启动浏览器 |
| `browser-pages.ts` | 服务端 runtime/context/page 明确身份、owned/popup/isolated/current；变更订阅推状态，共用输入租约与上下文切换屏障 |
| `browser-control.ts` | 页级串行输入与接管有界 drain，超时锁定、显式重读恢复/交还 |
| `browser-frames.ts` | 每Page单CDP流、最新帧背压、同尺寸8帧ACK滑窗、单次 base64 解码尺寸校验与 opt-in 二进制 JPEG 帧封装（`?binary=1`）；布局短窗复用遇尺寸/导航立即失效，退订不关业务页 |
| `desktop.ts` | 助理电脑开关机、端口、截图；desktopStarting 只读暴露启动中状态 |
| `desktop/` | backend（后端选择）、computers（谁用哪台，纯逻辑）、lima、wsl、names（容器名保护）、image、image-download、idle、resources、settings、browser、network、status、tickets、volumes |
| `desktop/image-download.ts` | 统一镜像进度；开机零唤醒快检、后台升级、升级临时唤醒且无人使用才休眠 |
| `test/desktop-image-download.test.ts` | 镜像下载登记与开机升级/失败休眠的纯内存假后端回归 |
| `sandbox.ts` | 沙箱驱动（工作区 / Docker） |
| `host-control.ts` | 操作用户电脑；持久暂停和授权代次，守护进程与 macOS 授权共用 HOME 与固定安全开关 |
| `host-control-daemon.ts` | 启停串行和代次作废、就绪期限、版本及目标端点身份验证、按实例获取并缓存权限 |
| `host-control-install.ts` | host-control 内部安装与查询：固定平台、目录、摘要和版本，原生环境与打包预装共用 |
| `host-control-reap.ts` | 同数据目录端点的旧守护进程识别、优雅退出与兜底回收；IO 可注入，演练跳过真实扫描 |
| `test/host-control-reap.test.ts` | 回收范围、假进程终止、未安装时兜底及 macOS 显式环境参数回归 |
| `test/host-control-hardening.test.ts` | 暂停跨进程、审批作废、启停竞态、实例探针及端点隔离回归 |
| `test/computer-hardening.test.ts` | 两台电脑隔离、延迟审批、结构化敏感操作、安全工具分类及分屏互斥回归 |
| `test/sandbox-desktop-cua-relay.test.ts` | 真 Python 中继与临时假驱动：切屏、在途回执、握手超时及拒绝重放写入 |
| `fast-executor.ts` | 快速执行（computer_quick_steps）的设置：开关、用哪个决策模型（复用 Pi 的 classifier 目录，只取已配置的）、实际生效的那个 |
| `action-log.ts` | 电脑操作记录；redactActionInput 递归脱敏、精确保留 CUA 控件句柄；复用 pruneActions 强制清理 |
| `test/action-log.test.ts` | 临时库与假截图验证脱敏、动作生命周期、历史隔离及记录 / 截图保留边界 |
| `cli-channel-service.ts` + `cli-services.ts` + `routes/models.ts` 里的 `/api/models/<渠道名>`（`/recheck`） | 本机命令行模型渠道（claude-code / codex / antigravity / opencode-cli）的**通用服务**：注册失败按 30秒/1分/2分/5分后台重试（定时器 unref，成功/关闭/明确卸载或退出登录时停）；`cliServiceFor` / `resolveCliModel` / `cliModelError` 统一识别本机渠道、等待或触发注册（最多60秒）与中文错误，主会话/帮手/工作项共用，缺失时绝不改用默认模型；回归 `test/cli-model-registration.test.ts`、`test/work-items-cli-registration.test.ts`（复用 work-items-harness，验证 queued 等待→running 派发及失败受阻）。`createCliChannelService(adapter)` 的 check 默认缓存 30 秒，同目录/命令并发合并，busy 旁路与 recheck 失效；管启动注册（找得到命令才注册，codex / antigravity 还要已登录；Mock/单测默认关，`PIA_CLAUDE_COMMAND` / `PIA_CODEX_COMMAND` / `PIA_AGY_COMMAND` / `PIA_OPENCODE_COMMAND` 指定或置空）、检测与重新检测（装好后就地注册、已注册则刷新模型列表）、关闭时 disposeAll；`cli-services.ts` 是适配表（每家一份 `CliChannelAdapter`：find / detect / register / refresh / requireLogin / extra），models.ts、main.ts、路由都遍历 `cliServices`（启动注册走 `startCliChannels`：后台并行不阻塞，`models.ts` 的 `cliChannelsReady()` / `waitCliForDefaultModel()` 可等；`cliProviderReady(provider)` 只等某一家，助理运行时用；注册上就发 `models.changed`，前端 store 收到后 `loadSystem()` 触发模型列表重拉；同一家并发的 `ensure` 合并成一次）；加新的一家 = 在适配表加一项。界面卡片 `apps/web/src/components/CliAgentCard.tsx`（四家共用，`KINDS` 放每家文案，挂在 ModelServices 里；`loginOptional` = 没登录也能用的 OpenCode）；e2e `e2e/claude-code-ui.mjs`、`e2e/codex-ui.mjs`、`e2e/agy-ui.mjs`、`e2e/opencode-ui.mjs`（独立脚本，`node e2e/<名>.mjs`，不在 run.mjs 的步骤里），单测 `test/claude-code-service-http.test.ts`、`test/cli-models-claude-list.test.ts`、`test/cli-channels-startup.test.ts`、`test/codex-service-http.test.ts`、`test/agy-service-http.test.ts`、`test/opencode-service-http.test.ts` |
| `cli-agents/` | 把本机已登录的编程命令行（claude、codex、agy、opencode）当模型用的底层，与 Pi 无关（docs/design/cli-models.md）：launch（拼 claude 参数和白名单环境，复用 native-launch-env）、events（stream-json 一行 → 简单事件，用量取法见 §4.3）、tool-bridge（最小 MCP 服务：每次运行一个随机令牌，tools/call 按配对键挂起、外部回填，取消 / 结束时全部取消；配对键可换 `callKey`：claude 用 toolUseId、agy 用 progressToken 末段的 step_index；tools/list 每个工具带 `_meta antigravity/alwaysLoad`）、claude-models（`listClaudeModels`：向 claude 发 `initialize` 控制请求取 `/model` 完整清单，超时 30 秒）、claude-models-parse（回包 → 模型信息的纯函数：命名 / 重名 / 1M / 思考档位 + 退回的三个别名 + 内置「更多模型」清单 `CLAUDE_EXTRA_MODELS` + `mergeClaudeModels`（别名在前、清单、自定义，按 id 去重）+ `validateClaudeModelId`）；`claude-custom-models.ts`（用户自定义模型 ID 的设置存取，接口 `/api/models/claude-code/custom-models`，界面在 CliAgentCard 的「自定义模型」）、claude-process（ClaudeRun：起进程、读事件、写 stdin 插话、回填工具结果、abort）、detect（找 claude / codex / agy、版本、`claude auth status` / `codex login status` 只看退出码、agy 看 `agy models` 是否成功，不读凭证）、launch 里的 `buildCliEnv`（白名单环境，claude / codex 共用）；codex：codex-launch（`codex app-server` 的 `--disable` / `-c` 参数 + MCP 逐个按名字关 + 环境）、codex-events（通知 / 服务端请求 → 事件，和 claude 同形；审批一律拒绝、提问回不可用）、jsonrpc-stdio（通用 JSON-RPC over stdio 客户端 `RpcClient`：codex app-server 和 ACP 命令行共用，`label` 用在报错里）、codex-hub（全局唯一 app-server：按需起、空闲 10 分钟退、崩溃下次重启、起前用 `config/read` 取用户 MCP 名字、`model/list`）；agy（Antigravity，实验性，方案 §5b）：agy-launch（参数 / 白名单环境 / 运行目录里的代理文件 pia.md + 插件 + 带令牌的 mcp_config.json / 配对键 / 工具名前缀，纯函数）、agy-models（`agy models` 解析成模型家族、思考强度映射 id 后缀，纯函数）、agy-events（stream-json 一行 → 事件，文字和用量与 claude 同形）、agy-process（AgyProcess：长驻进程，每轮一行 stdin，0700 运行目录结束必删，并行工具调用等 300 毫秒收齐，SIGINT 中止，空闲 10 分钟退）；**ACP（OpenCode 等，方案 docs/design/acp-cli-models.md）**：acp-events（`session/update` 通知 → 文字 / 思考增量、「模型报告了我们的工具」计数信号；`session/prompt` 回包用量；思考强度挑选 `pickEffort`；权限选项，纯函数）、acp-process（`AcpProcess`：长驻进程，`initialize` → `session/new` / `session/resume`（带 http 类型 `mcpServers` 指向工具桥，令牌放 Authorization 头）→ `session/set_config_option` 设模型 / 思考强度 → `session/prompt`；`session/request_permission` 一律回「允许一次」；`session/cancel` 中止；**工具调用只认工具桥收到的 MCP `tools/call`，配对键 = MCP 请求 id**，并行收齐 = 桥收到的数量 ≥ ACP 报告的我们的工具数且安静 50 毫秒，最多等 300 毫秒；空闲 10 分钟退；运行目录 0700 / 配置文件 0600 结束必删；`AcpProfile` = 每家命令行的启动方式）、opencode-launch（`opencode acp --cwd <固定工作目录>`、白名单环境 + `OPENCODE_DISABLE_*` 开关 + `XDG_CONFIG_HOME` 指到 `<dataDir>/cli-models/opencode-config` 隔离用户全局配置和 AGENTS.md、`OPENCODE_CONFIG` 指向运行目录里的配置文件：`permission` 全 deny 只放行 `pia_*`、`agent.build.prompt` 放系统提示、关标题请求、`mcp_timeout` 写大；`opencodeProfile`；`opencodeAuthPath` 只判断 auth.json 在不在）、opencode-models（`opencode models --verbose` 解析：只留支持工具调用的，名字标明来源，思考强度取自 `variants`）、detect 里的 `findOpencodeCommand` / `detectOpencode` / `listOpencodeModels`；测试用假 opencode `test/fixtures/fake-opencode.mjs`，单测 `test/cli-agents-acp.test.ts`（纯函数）、`test/cli-models-opencode-channel.test.ts`、`test/cli-models-opencode-session.test.ts`；测试用假 agy `test/fixtures/fake-agy.mjs`，单测 `test/cli-agents-agy.test.ts`、`test/cli-models-agy-channel.test.ts`、`test/cli-models-agy-session.test.ts`；Pi 渠道在 `pi-adapter/cli-models/` |
| `cli-model-limits.ts` | 本机编程工具上下文窗口策略与持久化学习/覆盖层：白名单区分可调能力（`codex` 窗口+自动压缩、`claude-code` 仅自动压缩阈值、`opencode-cli` 窗口+最大输出、`antigravity` 与全部原生 ACP 严格只读拒绝写入），落实 `user > official > learned > known > default` 严格优先级、防回显污染与无子进程就地重应用；路由 `/api/models/:provider/limits`，回归见 `test/cli-model-limits.test.ts` |
| `test/cli-channel-cache.test.ts` | 通用 CLI 状态短时缓存、同目录并发合并、忙碌/失效/关闭与旧探针竞态回归 |
| `native-cli-service.ts` | 配置表驱动的原生 ACP 安装、认证、平台状态、模型发现与服务注册；复用通用渠道服务与 NativeInstaller |
| `native-launch-env.ts` | 原生子进程启动环境 |
| `mcp-env-launcher.mjs` | 原生 MCP 启动器 |
| `mcp.ts` | MCP 服务器配置 |
| `mcp-install.ts` | MCP 包预装 |
| `app-node-npm.ts` | App 自带 Node/npm 绝对路径与共享 npm bin 定位，MCP 与原生安装共用 |
| `downloads.ts` | 统一下载（断点续传、校验）；下载中优先于已安装状态，保留真实进度 |
| `cloudflared-bin.ts` | cloudflared 下载与校验 |
| `tunnel.ts` | 远程访问隧道 |
| `named-tunnel.ts` | 固定地址命名隧道 |
| `cloudflare.ts` | 一键部署 Rendezvous |
| `identity.ts` | 服务身份密钥 |
| `auth.ts` | 访问控制与配对 |
| `remote-peers.ts`、`routes/remote-peers.ts` | 本机已连接远端电脑表与密封令牌存取、统一远程配对领取/轮询/撤销、Ed25519 验签 Rendezvous 地址刷新（不暴露明文凭证给前端） |
| `remote-peer-proxy.ts` | 本机 `/peer/:id/*` 全量流式 HTTP（含上传/下载/Range/签名预览）与 WebSocket（`/ws`、`/desktop/ws`、`/browser/ws`）透明代理与自动重连 |
| `setup-code.ts` | 服务器版首次设置码 |
| `login-flows.ts` | Pi 登录交互桥接到网页 |
| `onboarding.ts` | 首次向导状态 |
| `housekeeping.ts`、`subagent-retention.ts` | 定期清理日志、过期终态帮手和孤立会话目录，不删除聊天或交付文件 |
| `db-backup.ts`、`db-backup-worker.ts` | SQLite 热备（`worker_threads` 独立只读连接后台 `VACUUM INTO`、0600 预建、完整性校验、单飞与停机中止回收）及每日轮转 |
| `agent-runtime/idle-reaper.ts` | 定期释放空闲对话运行时，保留磁盘记录与持久工作 |
| `cli-agents/agy-update-version.ts` | Antigravity 官方显示版本与完整数字构建身份校验、比较，阻止重复提示和降级 |
| `cli-agents/agy-usage.ts` | Antigravity 按会话累计快照和本轮单步来源计算尾段兜底用量，由 `AgyProcess` 持有；单测 `test/agy-usage.test.ts`，假 CLI 落账回归见 `test/cli-models-agy-session.test.ts` |
| `usage/` | 用量、价格、费用与 `usage_calls_daily` 纯 SQLite 触发器增量预汇总表（`usageSummary` 与 `/api/usage` 兼容视图读取） |
| `themes/` | 主题与 AI 设计主题；`store.ts`：校验、原子持久化、幂等迁移与目录监听；`actions.ts`：预览/应用事件与校验；`agent-tools.ts`：延迟主题工具包；`routes.ts`：主题库、schema、迁移与预览 REST 接口。复用 shared `theme-manifest.ts` 的安全校验、起点模板及中文 schema |
| `pet/` | 桌宠状态、宠物包、孵化 |
| `types/` | 第三方类型声明 |

## `apps/web/src`

- `one-agent/`：仅设计分支的单 Agent 离线交互预览，独立入口；不由正式应用导入业务引擎。见[设计与验收](design/one-agent.md)。
- `one-agent-live/`：正式应用内「唯一终身主会话」真实接入视图与状态层（直连 `/api/one-agent/*` 与 WS `one_agent.event`，复用全屏设置与真实内置浏览器画面，受 `one_agent_home.enabled` 开关控制无损切换）。见[全栈架构契约](design/one-agent-architecture.md)。

> **前端兼容性基线**：目标兼容 macOS 12+ WKWebView（Safari 15.4+）与现代 Chromium/Edge/Firefox。
> 禁用无降级 ES2023+ 无拷贝数组方法（`toSorted`/`toReversed`/`with`）及未广泛支持的实验控件（`<input switch>`、`field-sizing` 等）。
> 渐进增强特性必须有明确降级策略：`content-visibility: auto` 与 `overscroll-behavior: contain` 由不支持的旧版 Safari 自动忽略而不影响功能；IME 回车防误触统一走 `composer.ts` 的 `isComposing || keyCode === 229` 及 `CompositionGuard` 窗口。
> 弹窗保持 `createPortal(..., document.body)` + `useModalLayer` / `modal-focus.ts` 栈与焦点锁（不改原生 `<dialog>.showModal()`，避免顶层遮挡设置内 portal 气泡）。

| 文件 / 目录 | 负责 |
|---|---|
| `main.tsx` | 入口（按路径 `React.lazy` 拆分 `App` / `HostFloatBar` / `PairPage` / `PetWindow`，复用 `theme-apply.ts`） |
| `theme-apply.ts` | 轻量主题读取与 DOM 应用（零 `store`/API 依赖，供入口在拆包前直出皮肤与明暗） |
| `App.tsx` | 应用外壳（Settings / Onboarding 按需 lazy 拆包） |
| `egress-api.ts` | 统一固定代理池、Claude/反重力绑定与反重力隔离浏览器客户端 API 及纯逻辑工具（对齐 `/api/egress`） |
| `claude-egress-api.ts` | Claude Code 专属代理 API 封装、快捷粘贴拆填、IP 打码脱敏与体检状态映射 |
| `codex-accounts-api.ts` | Codex 共用多账号 API 封装、批量 JSON 校验、友好错误映射与状态格式化 |
| `api.ts` | 接口调用与连接管理 |
| `upload.ts` | 单聊/群聊共用 32MB 顺序分块（逐块 `Uint8Array` 发送）、已确认字节进度、POST/PUT/DELETE 超时保护与失败/取消清理 |
| `recall-api.ts` | 撤回的前端适配：canRecall、recallActions（气泡按钮 / 右键菜单共用） |
| `store.ts` | 全局状态（zustand） |
| `model-save-queue.ts` | 助理模型/思考强度/Fast 的目标代次隔离串行保存队列（切电脑丢弃旧目标排队写入） |
| `read-visibility.ts` | 区分「当前选中」与「实际可阅读会话」的六态已读判定与延迟 `/read` 调度 |
| `room-history.ts` | 群聊切群单飞去重、`roomWindow` 清理与带 `AbortController`/代次保护的向前/向后分页 |
| `types.ts` | 前端类型 |
| `i18n.ts` | 极简多语言 |
| `latest-write.ts` | 「最后一次为准」写入守卫（必须复用） |
| `composer.ts` | 输入栏按钮标签、发送快捷键偏好与共用 IME 防误触守卫（`useComposerKeys` / `useImeEnter` / `isImeComposing`） |
| `slowStep.ts` | 一步跑太久时的提示文字（可能在等系统权限弹窗） |
| `clock.ts` | 消息时间显示纯函数：`fmtClock(ts, todayPrefix)`（今天只显示时分 / 昨天 / M月D日 / 往年带年份）、`fmtFullTime`（悬停完整时间）；每条消息下方的时间（`MessageReply.tsx` 的 `MessageActions`）和单聊、群聊的日期分隔共用；单测 `test/clock.test.ts` |
| `room-group.ts` | 群聊消息分组纯逻辑 `groupRoom`、`quietThinking` 及长对话屏幕外延迟渲染判定 `isOffscreenMsgRow`（决策 0026；`RoomChat.tsx` 与 `Chat.tsx` 共用） |
| `member-status.ts` | 助理工作状态纯逻辑（群成员条和单聊顶部共用）：`memberActivity` 群成员（等你 > 在群里说话 > 在后台干活 > 帮手做任务 > 排队 > 空闲）、`agentActivity` 单聊、`roomSummary` 群总状态（几人在干活 / 有人等你 / 都停下了）、`pendingCardOf` 没处理的审批 / 提问卡 |
| `composerDrafts.ts` | 输入框草稿 |
| `attachmentDrafts.ts` | 已完成上传的轻量附件引用草稿（按目标电脑+对话分桶，切电脑自动清空防错投） |
| `subagent-drafts.ts` | 帮手单活动查看器的有界 40 条 LRU 轻量内存缓存（按目标代次分桶保存草稿与滚动位置） |
| `settings-search.ts` | 全屏设置页 5 组 18 项纯本地即时搜索元数据与俗称关键词过滤（零预加载） |
| `settings-dirty.ts` | 设置页纯内存脏态离开守卫（不写 localStorage、不拦截安全动作） |
| `device-access.ts` | 设备审批弹窗与设置页共用的授权请求（日常使用 / 完全控制、免确认配对与平台标签） |
| `remote-peers.ts` | 本机远端电脑列表、刷新恢复、整界面切换、重命名、移除与未授权错误监听 |
| `store-reset.ts` | 切换目标电脑时的请求代次失效与全局服务端快照清理（保留按目标隔离的草稿） |
| `replyDrafts.ts` | 引用草稿 |
| `replies.ts` | 引用回复纯逻辑 |
| `replies-api.ts` | 引用回复接口 |
| `fork-api.ts` | 会话分支接口 |
| `message-body.ts` | 助手消息正文显示规则 |
| `modelMenu.ts` | 模型菜单分组 |
| `thinking.ts` | 薄重导出 `@pi-assistant/shared` 思考内容拆解 |
| `thinking-slider.ts` | 思考强度滑块纯逻辑 |
| `fast-mode.ts` | Fast 状态文案 |
| `selection.ts` | 助理/对话选择持久化，以及 HTTP/WS 乐观消息幂等收敛（`reconcileMessage` / `mergeMessages`）；`e2e/perf-optimistic-frontend.test.mjs` 覆盖 |
| `workspace-state.ts` | 右工作区纯状态转换、会话scope、12项容量拒绝；`test/workspace-state.test.ts` 覆盖去重/关闭/收起/清理 |
| `search-highlight.ts` | 聊天记录搜索摘要多词拆词与安全无重叠高亮切分纯函数（兼容 Safari 15.4+，长词优先）；单测 `apps/web/test/search-highlight.test.ts` |
| `workspace.ts` | 当前会话唯一内容注册表：稳定对象键、owner/scope校验、容量提示与注销清理；无浏览器业务页状态 |
| `browser-view.ts` | 网页查看连接/已确认帧与输入串行通道（支持 `?binary=1` 二进制 JPEG 帧与文本帧回退）；绘制即ACK、同表面复用服务端8帧确认滑窗，沿用api票据鉴权，失效不重放 |
| `browser-frame.ts` | 二进制帧头解析、`Uint8Array` 直出 `Blob` 与 JPEG bitmap/Image 降级、尺寸去重、绘制/确认帧分离与资源释放；`e2e/browser-view-frontend.test.mjs` 覆盖 |
| `browser-wheel.ts` | 40ms 滚轮累计/限幅、与普通操作互斥；断线/失权/失败清队列，复用查看连接通道 |
| `layout.ts` | 布局偏好（含文件预览侧栏 `PREVIEW` 宽度与 `previewDocked` 停靠判定；单测 `packages/server/test/layout.test.ts`） |
| `viewport.ts` | 手机可视高度 |
| `esc-layer.ts` | Esc 关闭顺序 |
| `modal-stack.ts` | 全局弹窗 / 全屏覆盖层 Esc 与顶层判定栈（`useModalLayer` / `isModalTop`，`Modal` 与全屏 `SettingsShell` 共用） |
| `modal-focus.ts` | 弹窗初始聚焦、栈顶 Tab 焦点锁（豁免外部 portal 气泡）、关闭还焦与遮罩防拖拽误关共用工具 |
| `externalLinks.ts` | 聊天外链优先路由右侧内置浏览器，其余外链交给系统默认浏览器（含 Tauri opener 与兜底） |
| `browser-links.ts` | 聊天链接默认内置打开设备偏好（`pia.openLinksInBuiltInBrowser`）、网址规范化与协议白名单校验 |
| `browser-workspace.ts` | 右侧「网页」工作区宿主桥接、助理 `browser.opened` 自动展开判定（尊重手动收起与窄屏）与外链定向开页状态 |
| `clipboard.ts` | 复制文字（带非安全上下文兜底）、右键前的选区 |
| `macosWindow.ts` | macOS 标题栏 |
| `desktopChrome.ts` | Windows / Linux 桌面：所有滚动区域统一细滚动条（.pa-classic-sb）、窗口标题栏跟 App 明暗走（set_theme） |
| `migrate.ts` | 旧存储键迁移 |
| `appearance-migration.ts` | 外观存储迁移 |
| `preview.ts` | 文件预览纯逻辑（类型判定含 html / svg / docx / xlsx / pptx / iwork / zip / ipynb、老格式提示、二进制嗅探、CSV、上限常量） |
| `office-preview.ts` | Office 等预览的纯逻辑（单测）：PPT 富文本白名单清洗、幻灯片坐标 / 填充换算、Excel 单元格格式化、zip 条目整理、iWork 预览图挑选、ipynb 解析；设计见 `docs/design/office-file-preview.md` |
| `routine-schedule.ts` | 定时计划可编辑识别；`idleLabel` 空闲关机时间文案（设置下拉和电脑页共用） |
| `voice-input.ts` | 语音输入控制器与对外导出门面（拆分底层子模块见 `voice/`） |
| `voice-stream.ts` | 原生流式语音会话控制器与对外导出门面（拆分底层子模块见 `voice/`） |
| `voice/` | 语音纯逻辑子模块：`audio.ts`（能力/错误/音量计/重采样/WAV）、`segmenter.ts`（停顿分段 VAD）、`draft.ts`（锚点草稿装配与本地 ASR 租约）、`stream-protocol.ts`（流式线协议归一化与句段模型）、`stream-pacer.ts`（流式重采样与有界分片器） |
| `voice-pref.ts` | 本地语音模块状态归一化 |
| `local-asr-api.ts` | 本地语音目录接口 |
| `local-asr-intent.ts` | 本地语音 intent 守卫 |
| `novnc.d.ts` | noVNC 类型 |
| `styles.css` | 全局样式入口 |
| `hooks/` | useVoiceInput、useDefaultVoicePrep、useLocalAsrCatalog、useBlobUrl（有界 64 条 LRU + 引用计数 + 切目标清理的附件 Blob URL 缓存） |
| `themes/` | 主题 CSS 与注册表（唯一默认主题为纯白浅色 / 纯黑深色 `default`，支持本机自定义主题库同步与非破坏性全局预览） |
| `pet/` | 桌宠页面与孵化 |
| `components/` | 见下节 |

## `apps/web/src/components`

| 文件 | 负责 |
|---|---|
| `ui.tsx` | 通用基础组件（见共用工具清单）；Help焦点转入portal链接不失焦关闭，外移关闭、Tab/独立Esc回归见e2e/help-links-ui.mjs |
| `Chat.tsx` | 单聊页与输入框工具栏 |
| `DelegationBar.tsx` | 单聊顶部调用方跨助理委派状态条（单调 `stateVersion` 合并、409 冲突自动刷新、回执未送达提醒与「重新通知」、处理建议、持久化「标记已处理」、看现场一次性卡片定位、续跑与行内确认取消） |
| `IncomingDelegationBar.tsx` | 目标侧来单状态条、输入框显式继续委派武装条（`ContinueDelegationBar`）与普通发送唯一匹配非阻塞补关联确认条（无来单零渲染；绝不静默自动关联）；回归见 `apps/web/test/incoming-delegation.test.ts` |
| `delegation-helpers.ts` | 跨助理委派状态条纯逻辑（8 态与 5 类失败中文映射、版本单调合并与列表收敛、调用方/目标侧分区筛选、不乱猜补关联判定、一次性跨对话定位队列与相对时间） |
| `ChatMessages.tsx` | 共用消息展示（工具折叠步支持 `detailCompact` 按需拉取 `/api/messages/:id` 详情并缓存） |
| `ToolStepDetail.tsx` | 工具步骤手动展开后的按需结构化详情（bash/edit DiffView/read，折叠态零预解析，保留原始参数折叠区） |
| `RoomChat.tsx` | 群聊页（消息流与状态栏；转出 `NewRoom` / `StackedAvatars` / `memberOf`） |
| `RoomComposer.tsx` | 群聊输入框（@ 成员弹出/底部面板、引用条、附件上传、语音输入与 FIFO 串行发送） |
| `RoomModals.tsx` | 群聊相关弹窗（`NewRoom` 新建群聊、`RoomSettings` 群设置、`DeleteRoom` 删除群聊与成员勾选） |
| `ChatHistorySearch.tsx` | 单聊与群聊共用的历史搜索入口、结果面板和原文往返 |
| `RoomCards.tsx` | 群提议卡片、方案卡 `RoomPlanCard`（room-plan：就这么干 / 先不做；带 conversationId 的是单聊方案卡，按钮走单聊接口）、方案正文 `PlanBody`（方案卡和项目面板共用）、项目状态文字 `PROJECT_STATUS`、旧版群目标确认卡（room-goal，新的不再产生，历史卡片只读显示目标和完成标准，没有输入框和按钮） |
| `ChatProjects.tsx` | 单聊顶部的项目入口 `ChatProjectsButton`：取 /api/conversations/:cid/projects，复用 `RoomWork` 的 `ProjectsPanel`（solo）；消息一变就重新取（只认最后一次请求），不另开推送事件 |
| `RoomDelivery.tsx` | 交付卡 `ProjectDeliveryCard`（群消息 meta.kind=project-delivery）：做成了什么 / 交付的文件（复用 `Attachments` 预览下载）/ 怎么用 / 还没做的；长文字超 6 行折叠；不显示花费 |
| `RoomProjectFilter.tsx` | 群里 ≥2 个进行中项目时的「按项目看」：顶部筛选 `ProjectFilter`（复用 `Select`，按群记在 localStorage）、`useProjectRows` / `filterByProject`（只留该项目消息 + 用户自己的消息）、`ProjectTagged`（气泡上的项目名小标签） |
| `RoomPeer.tsx` | 成员之间的提问 / 回答（群消息 peer-ask / peer-answer）：`PeerWrap` 加「提问 / 回答 · 第 n 轮」标签、「问 @对方」、回答回指提问（点了跳过去，复用 `.pa-quoted`）；`WorkAsks`：任务详情的「在等同事回答」 |
| `MemberStatus.tsx` | 工作状态显示：`RoomMembers` 群顶部成员条（最左总状态 + 每个成员状态圆点和在做什么）、`AgentStatusLine` 单聊顶部名字下那行、`ActDot` 状态圆点；规则在 `member-status.ts`，帮手列表用 `Subagents.tsx` 的 `useHelperBriefs`（和「执行」入口共用同一个轮询） |
| `WorkItems.tsx` | 群任务看板（等你决定/卡住/进行中/已完成·已停止、全部暂停）、任务提交卡 |
| `RoomWork.tsx` | 群聊顶部干活入口 `RoomWorkButtons`（任务看板 + 项目筛选 + 项目）；项目有 waiting 时 chip 标「等你看一眼」、面板里 `WaitingBlock` 显示关键点；`ProjectsPanel`：待确认 / 进行中项目的 chip + 面板（看方案、停下项目、展开已结束的项目），群聊 `ProjectsButton` 和单聊 `ChatProjectsButton` 共用（solo = 单聊：说话对象是「我」，没有关键点等待 / 任务清单 / 接着做） |
| `WorkItemDetail.tsx` | 任务详情、新建任务、等你决定回答框 |
| `Sidebar.tsx` | 侧边栏，复用个人助理行、更多菜单和新建助理入口 |
| `SidebarPersonalFolders.tsx` | 个人助理文件夹展示、设备内折叠、批量整理与文件夹操作；拖放复用现有移动接口 |
| `useAgentFolderDrag.ts` | 个人助理拖放手势、高亮、边缘滚动及取消（桌面鼠标不抢 pointer capture，含 `buttons===0`/blur/contextmenu/mouseup/visibility 兜底与点击抑制自动清零），不负责保存；回归见 `apps/web/test/gesture-and-scope-isolation.test.ts` |
| `SidebarRoomSection.tsx` | 群聊列表的独立展开状态与新建按钮；折叠不切换会话 |
| `Conversations.tsx` | 对话菜单 |
| `CompactDialog.tsx` | 整理上下文弹窗（整理中允许关闭回后台继续，切对话自动清理旧态） |
| `CompactionProgress.tsx` | 聊天与整理弹窗共用进度卡：已完成/总段数、恢复段数、暂停和完成；刷新/重启复用持久消息状态，存在更新整理卡时旧暂停卡自动隐藏「继续整理」 |
| `ContextRing.tsx` | 上下文圆环；ContextDetails 共用用量详情与整理入口（圆环、助理模型页）；e2e `member-context-ui.mjs` 覆盖群 / 单聊模型页 |
| `ModelPicker.tsx` | 模型 + 思考 + Fast 选择（全应用唯一一套） |
| `ModelPoolPicker.tsx` | 模型候选池多选与管理弹窗（从 `ModelPicker.tsx` 拆出，保持组件 ≤ 600 行） |
| `ModelOptions.tsx` | 模型显示名 |
| `ThinkingSlider.tsx` | 思考强度滑块 |
| `VoiceInput.tsx` | 语音输入按钮 |
| `Attachments.tsx` | 附件上传与托盘 |
| `FilePreview.tsx` | 多文件按授权地址登记统一工作区；`PreviewContent` 复用工具栏和各格式视图、取数与卸载清理 |
| `SidePanel.tsx` | 唯一右工作区：SidePanel注册现有业务内容、SidePanelDock固定宿主按CSS切换并排/放大/手机；ResponsiveTabs与Resizer复用，右栏单排标签及控制。主题布局在 `themes/workspace.css`；设计见 `design/side-panel-views.md`，e2e `side-panel-views.mjs` 和文件预览fixture |
| `WorkspaceStart.tsx` | 标题栏唯一工作区入口与新标签起始页（共用 Input 本地筛选四入口）；复用助理详情栏目和显式打开的网页查看器；`e2e/workspace-entries-ui.mjs` 定向入口回归 |
| `BrowserWorkspace.tsx` | 同Page工作区：空白态直接输网址开页、接管交还/导航/中文输入、一键转系统浏览器打开；非阻塞滚轮；WS在线15s可见页兜底、断线1.5s发现轮询；主题语义色复用 |
| `FilePreviewViews.tsx` | 文件预览的各类视图和共用件：`ModeBar`（渲染/源码等模式切换条，Markdown / HTML / SVG 共用）、`loadText`（按上限拉文本）、`CodeView` / `CsvView` / `TableView`（CSV 与 Excel 共用） / `loadBinary`（≤30MB 整份读取） / `MarkdownScroll` / `SvgView` / `HtmlView`（sandbox iframe，无 allow-same-origin） / `Notice`；设计见 `docs/design/html-file-preview.md` |
| `OfficeViews.tsx` | Word / Excel / iWork / zip / Jupyter 预览视图（整体按需加载，库都用 `import()`）；表格复用 `FilePreviewViews` 的 `TableView` |
| `OfficeSlides.tsx` | PPT 预览：pptxtojson 解析 + 自己渲染幻灯片（Shadow DOM） |
| `OfficeParts.tsx` | Office 预览共用件：`useParsed`（异步解析状态）、`ParseFail`、`ShadowHost`（Shadow DOM 容器 + 链接拦截） |
| `MediaPlayer.tsx` | 视频 / 音频播放器（聊天附件 + 文件预览共用，签名播放链接） |
| `ImageViewer.tsx` | 图片查看器 |
| `Markdown.tsx` | Markdown 渲染 |
| `MessageReply.tsx` | 引用 / 复制按钮与消息右键菜单 |
| `JumpToLatest.tsx` | 单聊 / 群聊「回到最新」圆按钮（翻上去超过一屏出现，带新消息数） |
| `ContextMenu.tsx` | 通用右键小菜单 + 应用级右键接管（选了字给复制、链接给复制链接，输入框 / 图片保留系统菜单） |
| `Cards.tsx` | 审批/提问/任务卡片 |
| `Tasks.tsx` | 任务展示共用件 |
| `Subagents.tsx` | 子代理入口与详情 |
| `InfoPane.tsx` | 单聊/群成员共用的助理详情标签和入口：每位助理一个实例，经典八分类，资料和模型状态保留 |
| `AgentEditor.tsx` | 助理资料编辑；新建助理的模板 `PRESETS`（模板可带 `skills`，新建时一并启用，如全能培训师 → `builtin/team-onboarding`） |
| `AgentSkills.tsx` | 助理技能 |
| `AgentExtensions.tsx` | 助理扩展 |
| `AgentComputer.tsx` | 助理单独电脑 |
| `MemoryTab.tsx` | 助理记忆 |
| `RoutinesTab.tsx` | 助理定时任务 |
| `Proactive.tsx` | 主动跟进（试运行卡片的「就这么做 / 这类以后别做」） |
| `ProactiveAutonomy.tsx` | 主动做事：模式下拉、「可以放心做的事」规则清单、判断记录 |
| `DraftModelSettings.tsx` | 创建/编辑表单的模型草稿 |
| `ModelSettingsContent.tsx` | 助理详情模型分类（ModelPicker/ContextDetails/画图/帮手），使用明确的助理身份及原即时保存队列；e2e `workspace-model-theme-ui.mjs` |
| `ResponsiveTabs.tsx` | 自适应标签 + 更多 |
| `Resizer.tsx` | 拖动调栏宽（仅左键启动，全路径 `pointercancel`/`lostpointercapture`/`blur`/`buttons===0`/卸载强制清除 `body.pa-resizing`） |
| `Settings.tsx` | 设置各页组装与远程/入口/关于面板 |
| `RemotePeerBanner.tsx` | 控制远端电脑时的顶部常驻本机状态条（目标名称、权限徽章、快捷切换与一键切回本机） |
| `RemotePeerSwitch.tsx` | 侧栏与状态条共用的「切换电脑」弹出面板（切本机/远端、改备注、移除、新增连接） |
| `RemotePeerConnectModal.tsx` | 粘贴配对链接或手动输入地址与 8 位短码连接另一台电脑及待批准轮询/取消弹窗 |
| `SettingsShell.tsx` | 全屏左右双栏设置外壳、5 组 17 项导航元数据与旧深链别名 |
| `AppearanceTab.tsx` | 设置 › 外观（纯白/纯黑/跟随系统、强调色、默认主题与我的主题管理、引导助理设计入口） |
| `ChatSettings.tsx` | 设置 › 聊天与输入 |
| `Models.tsx` | provider 列表、登录、默认模型 |
| `ModelServices.tsx` | 设置 › 模型与渠道 Master-Detail 左右分栏工作台（顶部默认模型条、左侧已配置渠道与本机工具栏、右侧渠道工作台） |
| `OfficialChannelDetail.tsx` | 官方内置渠道与独立生图渠道右栏详情，及共用 `ServiceIcon` / 生图适配 / 语音适配组件 |
| `CustomChannelDetail.tsx` | 自定义/中转渠道右栏（模型与能力 2 页签、多选批量原子操作、直接可点识图/思考/上下文胶囊） |
| `CustomChannelConnection.tsx` | 自定义渠道「连接与高级」页签（地址/协议/Key 与单层折叠请求头、协议地址、生图/语音/分类器及能力范围） |
| `RelayCapabilityScope.tsx` | 渠道高级设置的能力范围、默认值及精确例外表单 |
| `ChannelAddWizard.tsx` | 统一「+ 添加渠道」引导弹窗（自定义中转 2 步向导、常用服务商快捷模板、官方登录与独立生图入口，Onboarding 共用） |
| `ChannelAddModels.tsx` | 模型能力预览胶囊与已有自定义渠道追加/获取模型弹窗 |
| `EgressProxySettings.tsx` | 全屏设置左侧「固定代理」工作台（多固定代理节点池总览、增删改、各自体检/锁定与使用情况一览） |
| `EgressProxyNodeForm.tsx` | 固定代理池节点新增/编辑表单（快捷粘贴拆填、保存前体检与清空密码） |
| `EgressProxyNodeCard.tsx` | 单个固定代理节点卡片（脱敏展示、体检/锁定/解锁、被哪些渠道和账号使用及编辑/行内确认删除） |
| `EgressPoolProbeSummary.tsx` | 代理池节点通用防泄露体检结果摘要（脱敏出口 IP、协议版本、地区、线路与 Claude/Google 可达性） |
| `EgressBindingControls.tsx` | 渠道共用代理下拉选 IP 与防泄露防护开关组件（IP 锁定、拦截不支持地区、时区语言同步、并发上限） |
| `EgressChannelSection.tsx` | Claude 与反重力共用的「选固定代理 + 防泄露防护 + 隔离浏览器」折叠/展开区块壳 |
| `IsolatedBrowserCard.tsx` | Claude 与反重力共用的防泄露专属隔离浏览器控制卡（保护项展示、多目标直达、关闭窗口与行内确认清空数据） |
| `AgyEgressSection.tsx` | 反重力（Antigravity）专属代理绑定、默认出口与专属防泄露隔离浏览器面板 |
| `ClaudeEgressProbeCard.tsx` | 内嵌 Claude 出口 IP 防泄露体检结果卡、隐藏 IP 联动打码与历史记录列表 |
| `ClaudeEgressSection.tsx` | Claude Code 专属固定代理配置、防护熔断开关与一键体检面板 |
| `ClaudeIsolatedBrowserCard.tsx` | Claude 专属隔离浏览器控制卡（防泄露保护展示、官网/账单快捷打开、关闭窗口与行内确认清空隔离目录） |
| `CodexAccountImportPanel.tsx` | 内嵌万能 JSON 批量导入区（多选/拖拽文件 + 文本粘贴 + 逐条结果与告警明细） |
| `CodexAccountsSection.tsx` | OpenAI Codex 直连与 Codex 命令行共用的多账号管理面板（在线加号、切号、冷却、续期与限流自动切号开关） |
| `AgyAccountRow.tsx` | Antigravity 单个账号行（官方档案展示、含当前账号的行内备注改名、隔离代理绑定、只读历史 RT 与单号额度卡片） |
| `AgyAccountsSection.tsx` | Antigravity 官方 Google 登录、备注改名编排、档案切换与移除确认；旧 RT 账号只读提示，不提供导入；兼容官方额度展示与降级提示 |
| `CliAgentCard.tsx` | 复用 AgyAccountsSection 平铺账号管理；本机命令行模型卡片（Claude Code / Codex / Antigravity / 原生 ACP 共用；已注册时挂 `CliModelLimitsSection`；`cliTitle`、`useCliStatuses`、`CLI_KINDS` 供左侧渠道栏分组） |
| `CliModelLimitsSection.tsx` | 本机编程工具「上下文窗口」默认折叠设置区：复用 `CustomProvider` 的 `fmtTokens`/`LimitField`，按后端能力模式严格区分只读展示（Antigravity 与全部原生 ACP 零编辑入口）与条件可调（Codex / Claude Code 压缩阈值 / OpenCode）及「恢复官方自动」；回归见 `apps/web/test/cli-model-limits-ui.test.ts` |
| `AgyQuotaPanel.tsx` | Antigravity 额度展示与兼容降级（卡片摘要、双周期重置时间与 1970 占位时间过滤、`useAgyQuota`；不支持时明确显示「官方暂未提供额度查询」） |
| `ProviderQuotaSection.tsx` | 聊天上下文弹窗与 Codex 卡片共用的多渠道额度/限额展示区块（active 实时刷新/折叠，passive 最近对话限额，其他 unsupported 隐藏；AGY 官方不支持时保留明确原因） |
| `CustomProvider.tsx` | 自定义渠道共用工具：常用服务商兜底预设、`useCustomProviders`、原子批量更新 `patchCustomModels`、`LimitField` 与 `deleteImpact` |
| `provider-icons.ts` | 自动生成的服务图标（勿手改） |
| `ModelStrengths.tsx` | 模型擅长标签 |
| `ImageModels.tsx` | 图片生成模型 |
| `HindsightSettings.tsx` | 高级记忆设置（含三态健康分级、`speedBadgeMeta` 测速快慢提示、重排序取舍指引） |
| `MemoryHealthDot.tsx` | 高级记忆健康角标（正常 / 慢 / 出错） |
| `VoiceSettings.tsx` | 语音配置 |
| `LocalAsrModels.tsx` | 本地语音模型 |
| `DefaultVoicePrep.tsx` | 本地语音识别可选模块卡（安装 / 进度 / 取消 / 设为来源） |
| `DesktopSettings.tsx` | 设置 › 助理电脑 |
| `DesktopView.tsx` | 「电脑」标签画面 |
| `HostControl.tsx` | 操作这台电脑（设置 + 档位）；输入栏「权限」按钮 `HostTierButton`（复用助理档位那块内容）；里面放 `FastExecutorSetting` |
| `FastExecutorSetting.tsx` | 设置 › 操作这台电脑 › 快速执行：开关、决策模型（自动 / 指定）、带不带截图 |
| `HostFloatBar.tsx` | 托盘悬浮条 |
| `Channels.tsx` | 渠道设置 |
| `Email.tsx` | 邮箱设置 |
| `ExtensionsTab.tsx` | MCP / Pi 扩展包设置 |
| `SkillsTab.tsx` | 技能库 |
| `Usage.tsx` | 用量 |
| `usage-fmt.ts` | 币种与汇率 |
| `PetSettings.tsx` | 桌宠设置 |
| `ThemeStudio.tsx` | 主题工作台（可视化调色 / AI 生成 / 开发者 JSON 三页签 + 浅深双模式实时缩略预览 + 全屏实时预览） |
| `ThemeStudioVisual.tsx` | 主题工作台「可视化调色」分组取色器与圆角/字体/装饰/动效微调面板 |
| `ThemePreviewBanner.tsx` | 全局实时主题预览底部浮动条（助理推送或工作台全屏预览时显示，支持切浅深、保存并应用、取消恢复） |
| `ThemeImagePicker.tsx` | 主题图片选择 |
| `ThemePreview.tsx` | 主题预览 |
| `Downloads.tsx` | 统一下载状态 |
| `AppUpdate.tsx` | 版本与更新 |
| `Onboarding.tsx` | 首次运行向导 |
| `PairPage.tsx` | 手机配对页 |
| `DeviceApproval.tsx` | 确认新设备配对 |

## `e2e/fixtures`

`no-terminal-guard.mjs`：临时服务默认拒绝真实终端启动，登录测试须显式注入无头启动器。

`channel-model-add.mjs`：已有渠道新增模型的临时服务、合成目录与回环测试夹具。`channel-model-add-directory-fetch.mjs`：仅测试使用，将指定网关请求限定到临时回环服务。

`e2e/agy-exact-effort-ui.mjs` 用临时 Mock、真实浏览器和假 agy 验证精确档位、旧选择、同会话续用和拒绝时不发推理请求；构建 Web 后用 `node e2e/agy-exact-effort-ui.mjs` 单独运行。

`packages/server/test/launch-memory.ts` 在加载产品模块前强制使用临时文件密钥后端；`e2e/test-startup-isolation.mjs` 核对高级记忆设置与扩展保存回读均不访问系统后端。`e2e/attachment-alignment-ui.mjs` 核对桌面和窄屏附件缩略图的右对齐。

| 文件 | 负责 |
|---|---|
| `managed-cli-package.mjs` | 三家受管 CLI 的本地假包安装、官方登录命令形状和假终端，不联网 |
| `managed-agy-binary.mjs` | Antigravity 本地假 binary 压缩包、SHA 下载、终端登录与更新清单；捕获检测 / 登录 / 对话隔离环境，禁止外网 |
| `browser-workspace.mjs` | 临时服务真实浏览器e2e夹具；本次临时目录指令驱动公开extension/requests/registry，无产品调试路由 |
| `temp-server.mjs` | 临时数据 + Mock 的测试服务（makeTempRun / startTempServer / browserEnv / cleanupTempRun；服务进程不继承 *_API_KEY / *_TOKEN / ANTHROPIC_* 等真实服务商凭据环境变量） |
| `apps/web/test/remote-peers-ui.mjs` | 整界面远端接管的前端真实浏览器回归（切换、草稿隔离、全屏设置布局、401/离线恢复、配对轮询与完全控制审批） |
| `stable-shot.mjs` | 稳定截图 |
| `upload.mjs` | 共用新上传协议的创建、顺序分块及失败清理 |
| `agent-attachment-send.mjs` | 主 E2E 延迟文档上传，核对单聊按钮、回车、取消、失败和双附件原序发送 |
| `artifacts.mjs` | 截图与日志写 artifacts/ |
| `fake-hindsight.mjs` | 假 Hindsight |
| `chat-history-search.mjs` | `e2e/chat-history-search-ui.mjs`（搜索）与 `e2e/chat-history-search-jump-ui.mjs`（原文定位与往返）共用的临时 Mock 数据和浏览器操作 |
| `page-checks.mjs` | 弹出菜单溢出检查、群聊发言 / 等空闲 / 按成员取消息、等本地语音模型区（openLocalAsrModels）、选本地模型 / 取安装按钮（先选再装与装后两种界面通用：pickLocalAsrModel / localAsrInstallButton） |
| `default-voice-backend.mjs` | default-voice-flow 的可控语音后端（来源视图、本地语音模块状态、窄接口安装 / 取消、目录补丁、流式会话脚本） |
| `safe-memory-server.mjs` | 安全记忆测试服务 |
| `mock-mcp.mjs` | 假 MCP 服务 |
| `info-pane.mjs` | 助理设置面板操作 helper；infoPane 按 aside.pa-info 明确作用域，一级/任务标签复用该定位，菜单沿用 portal |
| `office-files.mjs` | Office 预览 e2e 的测试文件（docx / xlsx / pptx / pages / zip / ipynb，运行时用 jszip 现生成） |
| `office-section.mjs` | `file-preview.mjs` 的 Office 段（桌面 + 390 窄屏断言） |
| `side-panel-section.mjs` | `file-preview.mjs` 的预览侧栏段（停靠、调宽、换文件、放大、Esc、切换对话、1100 窄窗口退回弹窗；含 noir 深色 / glass 浅色截图） |
| `seed-subagent.mjs` | 预置子代理数据 |
| `native-launch-env.mjs` | 原生启动环境测试 helper |
| `native-acp-package.mjs` | 离线原生 ACP e2e 本地假 npm / binary 包、认证与一次性审批程序；native-acp-ui / native-acp-binary-ui 共用 |
| `csp-probe.mjs` | CSP 探测 |
| `agy-inline-accounts.mjs` | 设置工作台内联账号隔离 UI 回归、额度去重与浅深色/窄屏截图；context-ring-quota-ui 复用 |
| `context-ring-quota-instant.mjs` | `context-ring-quota-ui.mjs` 复用的首帧直出、冷加载占位、内存缓存秒显及 running 切换不卸载验证段 |
| `demo-pi-package` | 示例 Pi 扩展包 |
| `chat-generated-image.png` | 图片查看器测试用的示例图 |
