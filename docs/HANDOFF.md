# 交接文档（HANDOFF）
只写**当前状态**，保持一屏到两屏。历史进度在 [history/HANDOFF-2026-10-18.md](history/HANDOFF-2026-10-18.md)，不要再往这里追加长段落。
## 当前版本（2026-11-30）
- 已发布 [beta.88](https://github.com/MyMiMang/pi-assistant/releases/tag/v0.1.0-beta.88)（`b469cc24`）：通用上下文整理断点续跑、分段预算及可见进度；同提交 [CI](https://github.com/MyMiMang/pi-assistant/actions/runs/46288675530)、[Secrets](https://github.com/MyMiMang/pi-assistant/actions/runs/46288690780)、[五平台构建与安装冒烟](https://github.com/MyMiMang/pi-assistant/actions/runs/46288690839) 全过，13 项资产、更新签名及 Linux 校验和独立核验通过，公共自动更新已指向 beta.88；未自动安装或重启用户 App。
- 开发分工：**pi助理开发总管**接替 Claude 负责规划、代码审查与验收；**Pi 开发助理**按批准方案实施代码，模块化、复用和可维护性同为验收要求。
- 2026-11-04 Pi 1.3.0 → 1.5.0（未打包）：适配层不用改；唯一变化是 codemode 第 3 个并发脚本从「报上限错误」变成排队，测试改名 `pi-codemode-worker-queue.test.ts`。Jev 分类器从此能传图，快速执行者设计已按此更新（草稿，待实现）。
- 2026-11-05 快速执行者第二、三版 + 开启流程简化（决策 0028）+ 复核修复已合 main，随 beta.51 发布：通用三项真机测速见 `design/fast-executor.md` 末尾（计算器 246.5→54.4 秒）；目标模式改用 OpenRouter 的 Jev 真机走通（商店任务 125.7→62.5 秒）；不做「快模型」；设置页测试 C 段过时待重写。beta.50 打了 tag 后取消（GitHub 留一个未公开草稿），跳号。
- 2026-11-05 群聊按进展推进（决策 0029，已随 beta.53 发布；beta.52 因 GitHub 停用 macos-14 构建机没发出来，构建机已换 macos-15）：用户「苏折竹ai短剧」群在做活但登记的项目已结束，每轮做完就停、8 次上限连两波派活都容不下；改成到上限看进展（看板 + 群文件数，派活次数不算）、没项目时成员交回活也兜底叫醒管理者。单测 + 群聊 e2e 过，真机未验证。
- 2026-11-04 快速执行者已合 main：`computer_quick_steps` / `hostpc_quick_steps`，设置在 设置 › 操作这台电脑 › 快速执行。当前开发分工见上；本轮在主仓库 main 收尾，助理旧工作树保留，禁止覆盖其未提交成果。
- 发布小坑：Intel Mac 那一路偶尔在上传时和别的平台并发撞车（`Not Found - delete-a-release-asset`），构建本身成功；`gh run rerun <id> --failed` 只重跑这一路即可（beta.34 遇到过，beta.35 没遇到）。
- 已随 beta.37 发布：群聊按「AI 团队」重做第 1 步「项目与方案」（[决策 0019](decisions/0019-group-as-team.md)，取代决策 0018 的「自主推进」开关）：管理者先立项出方案卡（room_plan），用户确认（按钮或群里说「可以」→ room_project_start）后项目才开始，进行中可改方案、完成用 room_project_done、用户可随时停下；服务端 + 界面都已实现。真实模型下方案质量 / 按方案推进得怎样，待真机。第 2 步只做了「看板没变不重复发」。第 3 步已实现：任务依赖（after / stage）、前置核验通过后自动开始并带交接单和文件、项目进度清单（面板 + chip「阶段 n/m」）、验收第三种结果「这条路走不通」、项目级卡住计数（只认提交和完成为进展，到 3 要求 room_project_replan，改过 2 次再卡就报告用户）、停下后 room_project_resume / 「接着做」。第 4 步已实现：任务会话里 ask_colleague 找同事（群里可见，回答直接送回提问者正在跑的执行，没在跑就带着回答重新开始）、answer_colleague、report_upstream + work_rework（只有上游负责人能决定重做，重新通过后新版本自动交给下游）、3 轮 / 20 分钟交给管理者；任务执行说明里带群成员名单；协作工具免审批。第 5 步已实现：阶段完成通知、room_checkpoint 关键点卡片、交付卡、消息带 projectId 与按项目筛选。方案有关键点时，阶段完成后下一阶段任务先暂缓（rooms/hold.ts），管理者回合结束且没有关键点卡片在等用户才放行。group-collab-ui 之前一次中途报错，推测是旧 [G2] 手动 pause 撞上非法状态，已删掉那段，之后连跑三次都通过。第 6 步已实现：单聊遇到多步骤大事也出方案卡 → 确认 → 阶段进度 → 交付卡（`chat-projects/`）；清理了旧自主推进、提问气泡重复的 @X、工具回答后多发的短话、Mock「可以」确认不稳定（断言已改回严格）；临时服务器和单测会去掉继承的模型密钥环境变量。6 步全部做完，待用户说「打包」后真机实测。新建助理加了「全能培训师」模板（启用内置技能 team-onboarding）。单聊输入栏「技能」按钮换成了「权限」按钮（决策 0020）。
## 正在做
- 2026-11-30 通用整理断点与进度已随 beta.88 发布（0035）：复用 Pi custom entry、消息/bus 与卡片；五种 API、登录编码器、四家 CLI 停止续跑及浏览器刷新/取消/重启通过，check 1913 通过/11 跳过/0 失败。已按用户批准停止画布开发总管重复整理；旧版本未保存的中间进度无法恢复，真实账号未实测。
- 已随 beta.73 发布：统一右栏入口与筛选（决策 0033）、中转能力按合同与原选择发送、附件对齐、测试入口使用文件凭据后端。不含桌面启动重试改动，正式运行期间弹窗仍未归因。
- beta.72 发布后 CI 收尾：原 tag 仍指向 `576dd7f7`，原 ci `44216533493` 失败不改写；仅修旧 e2e 信息面板作用域、按名称取拖动条及含空格的假 MCP 参数。六症状独立临时 Mock 验证 + 原 run.mjs 定向九项串行通过，复用 info-pane 夹具；本轮未跑本机全量 check/e2e，后续 main CI 状态另记，发布资产由总管核验。
- beta.72 发布整合：统一右工作区阶段二/三及模型推理共用修复已获总管验收，发布状态以 GitHub release run 为准；复用固定 SidePanel 宿主、模型设置内容、主题/DIY及原 Playwright Page，保留最终 WS 控制代际守卫。Mac 临时 Chromium 同页/接管/断线保状态/主题窄屏已验，真实 sandbox、Windows/Linux/Tauri/PWA 交互未验（[设计](design/side-panel-views.md)）。
- 模型推理保留未知/false/true；现有模型编辑共用三态与用户档位映射，用户来源优先，恢复自动清除覆盖。临时 Mock 实际请求已验；生产中转 6.2-astra/sol 的接受档位与支持承诺未验证，不自动改写生产配置（[设计](design/model-settings-unified.md)）。
- 编程工具上下文归属：已合 `6afab502`，随 beta.71 发布（决策0032）。假 agy / Mock 增量切换已验；dev:live 的 Claude Sonnet 来回切换、缓存增长及无自动整理已验，Gemini hydrogen / argon 当时受地区限制未验（见设计实测节）。
- 六家禁更补齐（已合 `3ca03381`）：Gemini 私有 system 双开关、CodeBuddy/Kimi 固定变量、Cursor 全局参数已接入；Goose 保留已审计 ACP 链，Kiro 写官方私有 setting 并明说固定控制流未知。native-catalog 57/57、相关七文件111/111、typecheck/check:static 通过；来源表/Help 已纠错；最终 check 1731项（1720通过/11跳过/0失败）、六个编程工具 UI 均通过，真实工具未验（实施方案「六家禁更补齐」）。
- no-self-update 通用兜底（已合 `3ca03381`）：17 原生 + 四家 brain 的运行 / 安装环境强制私有 npm prefix、空 user/global npmrc、cache；本次单点修正运行 PATH 为私有 App Node bin + 受管命令目录 + 白名单输入中的用户原始 PATH，顺序去重（Windows 不分大小写），不混入 buildCliEnv 补的 common dirs；安装器 npm 仍用原精简 PATH，Claude/Codex 二次白名单保持固定值。本轮定向112/112、完整 check 1742项（1731通过/11跳过/0失败）、网页构建一次通过；六个 UI 串行6/6通过（实施方案与 artifacts/runtime-path-*）；旧轮次结果留 no-self-update-*。真实工具、Windows/Linux 实机未验证。
- ACP 第二批：已合 main（b2cfe939），15 家新增 + Gemini/CodeBuddy 共用配置表、安装/登录/模型发现/卡片；Cursor/Devin 十二平台官方文件已静态下载实算 SHA。Amp 已补官方五平台私有 runtime，Cline/Vibe 共用标准 stdio 转发现有工具桥；真实工具未验；最终 check 1642项（1631通过/11跳过/0失败）、六个假包 UI 脚本通过。检查记录见 [实施方案 §11](design/native-acp-agents-impl.md)，逐家版本/隔离/auth/自更新/许可见[来源表](research/native-acp-batch2-sources.md)。已合入，真实安装登录未验证；历史检查结果不等同当前 CI 状态。
- 四家 CLI 私有安装迁移：三家已合 main b1dc632d；Antigravity 已合 `7598bdea`。复用 NativeInstaller 官方 binary 来源、独立 HOME、官方 acp --login 终端流程与 AGY_CLI_DISABLE_AUTO_UPDATE=true；假包安装→登录 / 取消→选模型→对话、缺 / 有 SHA 更新及五家 UI 回归已通过。最终检查结果见实施方案 §10 与 artifacts/agy-* 日志；真实安装登录 / 终端 / 跨平台未验证，未重启8787。
- 原生 ACP（已随 beta.56 发布）：Gemini CLI / CodeBuddy 原生干活 + App 自带 npm 私有安装 + 浏览器官方登录 + 手动更新（c43a40e4、496f0594）。真实工具安装 / 登录 / 干活未验证，用户之后用发布版实测；第二批十五家（含 Cursor/Grok）的最新候选与限制见上一条；本条保留第一批发布状态。
- 上游升级（未打包）：Hindsight 0.10.3 → 1.2.0（反思改用 JSON Schema 请求，网关原本就会把格式要求写进提示词，Mock 已适配；真机冒烟全过；真实模型回想效果未验证；记忆用量统计把回想算进「抽取」，小问题未改）；lima 2.3.0（含两个安全修复）、cloudflared 2026.10.7、nerdctl 2.4.2、uv 0.13.7、Node 22.23.4。lima 真机启动未在本机验证。
- 工具卡死保护（已随 beta.55 发布）：全部内联扩展统一停止 / 十分钟卡死保护，agent-runtime 按当前对话 pending requests 暂停计时；项目同一轮卡住只报告一次，有进展回退后可再次报告。check、插话 / 停止 / 群聊 e2e 通过。
- 群成员上下文入口（已随 beta.54 发布）：详情模型页复用 ContextDetails 展示群隐藏会话或单聊用量并手动整理；未加载会话复用 messages.lastContextTokens。相关单测 21/21、check:static、member-context-ui e2e 通过；完整 check：1465 通过、11 跳过、0 失败。截图 artifacts/screenshots/member-context/，日志 artifacts/member-context-*.log。
- 助理电脑空闲关机：默认 60 分钟，可选档位或自定义 1–1440 分钟、从不；已存的设置不迁移（老用户仍是 10 分钟，自己去设置改）。check、相关 e2e 通过，自定义输入框临时环境手动点过；已随 beta.54 发布。
- 手动整理修复（已随 beta.54 发布）：摘要 4xx（不含 429）经公开扩展用默认模型重试一次；无须整理不插红字；群两个入口共享失败后增长 20,000 token 的重试门槛。相关六文件测试 32/32 通过，check:static、完整 npm run check 通过（1462 通过、11 跳过、0 失败）；e2e/真实中转未验证，由用户运行。
- 后台任务并进帮手（[0027](decisions/0027-one-helper-tool.md)）：已随 beta.48 发布；去掉 `spawn_task` 工具，主会话派帮手由 `background-tasks.ts` 的 `announceHelper` 插卡片（复用 TaskCard / `syncTaskCard`），Mock 的「后台…」改派帮手。
- 群里只沟通、干活转后台（[设计](design/group-floor.md)、[0026](decisions/0026-group-floor.md)）：已随 beta.48 发布；成员群回合做完 3 步 / 跑满 60 秒 / 没 @ 人要交给管理者就让出发言位，同一成员排到时改插话，过程消息合并进有文字的消息，群会话按大小整理。单测、check 全过，group-collab-ui（修了第 3 步换宽度时的偶发）、room-member-status-ui、group-helpers-ui 通过；真实模型未验证。另：Claude Code 模型列表并入内置更多版本 + 自定义模型 ID（claude-code-ui e2e 通过，完整 ID 真实可用性未验证）；后台任务卡片加「查看过程」。
- 已随 beta.47 发布：电脑操控提速第一步：发给模型前只留最近 3–7 张电脑操控截图，更早的换成一句提示（`ext-computer/src/screen-window.ts`，Pi 公开 `context` 钩子，会话里存的原图不动，每 5 张一批清以保住提示缓存）。起因：用户 App 里一次 Runway 操作每步要重读约 44.5 万 token、步间等 30–90 秒，其中 51 张是旧截图；用真实会话离线估算，图片 58 → 8 张。没在真实操控里测过提速后的耗时。之后又照官方 SKILL / WORKFLOW / BROWSER 重写了操作说明（先读结构、query 定向读、run_steps 成批做、只在检查点核对、上传用 browser_set_input_files、浏览器连接被拒按官方恢复、全屏截图最后手段），读窗口默认 include_screenshot:false；批量里认不出的工具名整批拦下（以前信任档会放行）。再修两处：cua 放在 structuredContent 里的关键字段（tab_id、refs、next_call 等）Pi 不发给模型，现在由 `ext-computer/src/structured.ts` 在 tool_result 里追加给模型（上限 1.2 万字，和正文重复的长文本不重发）；命令 / 写脚本直接调 cua 套接字绕过权限闸门，`ext-approval` 的 `usesCuaDirectly` 所有档位都拒绝（只提到 cua-driver 这个词不算）。dev:live 用户同意后真机实测（测速助理 + gpt-6.1-sol + 本地测试表单，填名称 / 选下拉 / 传 3 张图 / 提交）：修前 482 秒、约 45 步、绕路写脚本直连；修后 121 秒、14 步、0 截图。剩下的时间主要是每步约 8 秒的模型思考。测完已关开关、档位调回限定。Jev 当快速执行者另写设计。
- 已随 beta.46 发布：让助理真的主动做事（[0025](decisions/0025-proactive-autonomy.md)、[设计](design/proactive-observe-mode.md)）：巡检看得见「你在的群」（`proactive-room.ts`），群成员也巡检；`proactive_advance` 可填 roomId 在群里叫醒自己发言（`rooms/followup.ts` 的 `wakeInRoom`，回合原因 `proactive`）；研判入口 `proactive-judge.ts`：用户交代的（explicit）、已有事情里能帮上的一步（helpful）直接做，全新的事要对上「可以放心做的事」规则，否则转提醒；模式 自动（默认）/ 试运行 / 关；判断记录；巡检卡住 3 分钟直接结束不重启。dev:live 真实模型只验证了巡检看得见群（没事时答「无」）；在群里推进只有 Mock 单测。
- 已随 beta.46 发布：长命令跑满 5 秒自动转后台（[设计](design/background-commands.md)）：只在用户看得见的单聊 / 群成员会话（帮手、后台任务、巡检照旧等命令跑完）；`bg-jobs.ts` + `pi-adapter/bg-shell.ts` + `agent-runtime/bg-wiring.ts`。dev:live 真实模型（deepseek）实测：20 秒命令期间插话 3 秒内送达、助理先答插话、命令结束后接着汇报。docker 路径没跑真实容器。
- 已随 beta.46 发布：撤回还没送达的消息（[设计](design/recall-pending-message.md)）：`recall.ts` + `pi-adapter/queue-recall.ts`（Pi 只有整体清队列，同一同步块里 peek → clear → 原对象按原顺序排回）+ `rooms/recall.ts`；e2e `e2e/bg-recall-ui.mjs`（独立脚本）跑 4 次过 3 次，失败那次是刚构建完第一次跑超时，可能不稳。
- 已随 beta.46 发布：群里约的跟进（`followup_schedule`）到点后直接在群里叫醒该成员发言（新回合原因 `timer`，`rooms/followup.ts`，由 `proactive.ts` 的 `setRoomFollowupHandler` 接入），群里先插「⏰ … 约好的跟进到点了」；群已停止只留说明不发言；成员已离开 / 单聊仍走后台巡检。单测 `room-followup.test.ts`（Mock）；dev:live 实测群用真实模型通过（到点先出「⏰」提示，管理者在群里回报）。群里约的跟进不受免打扰时段顺延（用户决定），单聊的照旧顺延。
- 已随 beta.45 发布：通用 ACP 后端 + OpenCode 当模型（[设计](design/acp-cli-models.md)「实现要点」「待验证」）：`cli-agents/acp-*.ts` + `opencode-*.ts` + `pi-adapter/cli-models/acp.ts`/`opencode.ts`，渠道 id `opencode-cli`；`codex-client.ts` 改名 `jsonrpc-stdio.ts`；dev:live 真实冒烟通过（工具、续用、插话、停止）；真实并行工具调用未验证。另修：停止时红色 `This operation was aborted`（Pi 把中止记成 error，各渠道都有）改按「已中断」，用量为 0 不显示。
- 已随 beta.44 发布：通用侧栏 `SidePanel.tsx`（用法同 Modal，宽窗口进聊天右边、窄屏仍弹窗、可放大）：文件预览、执行概览、任务看板 / 详情、项目、提醒都走它（[设计](design/side-panel-views.md)）。聊天报错：收尾空回复不再报「未收到回复」；Pi 自动重试成功的断线改成灰字「已自动重试」（`bind-session.ts` + `pi-adapter/run-result.ts`）。`work-items-ui.mjs` 在改动前基线也失败（核验流程超时），未查；`mcp-install` 的真实 uvx 用例联网慢，全量时超时、单跑通过。
- 已随 beta.44 发布：文件预览改成聊天右边的侧栏（[设计](design/file-preview-side-panel.md)）：`FilePreviewDock.tsx` 外壳 + 和弹窗共用的 `PreviewContent`；窗口放不下（聊天 < 520 或侧栏 < 360）仍是弹窗；侧栏开着时信息面板隐藏不卸载。warm / pixel 主题和 macOS 桌面程序顶部留白没截图看过。
- 已随 beta.44 发布：Office 等常用文件应用内预览（[设计](design/office-file-preview.md)）：Word（docx-preview）、Excel（read-excel-file）、PPT（pptxtojson + 自绘）、iWork 预览图、zip 列表、Jupyter；按需加载，主包基本不变。python-docx/pptx/openpyxl 生成的真实文件在真实服务端 + 真 Chrome 联调通过。偶发：`claude-code-service-http.test.ts`「问模型列表卡住」那条在全量跑时出现过一次 3!==0，单跑 5 次和重跑全量都过，原因未查。
- 已随 beta.44 发布：HTML / SVG 文件在应用内显示（[设计](design/html-file-preview.md)、[决策 0024](decisions/0024-html-preview-sandboxed.md)）：HTML 在不给 allow-same-origin 的 sandbox iframe 里渲染（10 分钟签名链接，响应 CSP 自带 sandbox、只放行 https:），SVG 用 img 显示，都能切源码；/api 拒 Origin: null。真实服务端 + 真 Chrome 联调：CDN 图表能画、页面脚本能跑、连不上 App 接口和存储。Office 第二期没做。
- 已随 beta.42 发布：本机编程命令行当模型（[设计](design/cli-models.md)、[决策 0023](decisions/0023-cli-agents.md)）：Claude Code、Codex、Antigravity（实验性）三家共用骨架 `pi-adapter/cli-models/channel-core.ts` + 通用服务 `cli-channel-service.ts`/`cli-services.ts` + 通用卡片 `CliAgentCard.tsx`；加一家只写 `CliBackend`。dev:live 三家都用真实命令实测过工具调用、跨轮续用、停止，三家都测过群聊（Antigravity 要走地区受支持的固定出口节点，见设计文档 §9）；装好的 App 从程序坞启动时 PATH 很短，已补命令目录和常用目录（模拟短 PATH 实测三家都能起）；Claude 订阅 OAuth、Windows 未实测；Antigravity 的 Gemini 本机受地区限制没测。第三期「当帮手」没做。
- 已随 beta.43 发布：Claude Code 模型列表改为向本机 claude 发 initialize 问 /model 清单（问不到退回三个别名）；三家本机渠道启动时后台并行注册，不挡服务启动，注册完发 models.changed，助理用的渠道在注册中时先等那一家（最多 60 秒）。dev:live 实测：界面立刻可用，Claude/Codex 约 3 秒、Antigravity 约 16 秒出现，`claude-fable-5-1[1m]` 建文件读文件正常。
- 已随 beta.38 发布：beta.37 真机实测发现的群聊问题：群里不再出只有名字的空行；管理者自己负责、直接做完的任务能用 work_verify 收尾，有任务没收尾不让 room_project_done；交付卡带文件，不再先逐个 deliver_file；交付后不再补一句重复的话（项目结束后排着的阶段提醒作废，不再叫醒管理者）；一步跑超过 1 分钟时提示可能在等系统权限弹窗。都在 dev:live 用真实模型 + 测试助理验证过（[决策 0021](decisions/0021-dev-live-testing.md)）。
- 已随 beta.38 发布：第二轮实测打磨：分工名字带「（管理者）」或 @ 也认得出；群顶部「等你回答」和「等待审批」分开；项目进行中不弹「存成技能？」，技能提议内部轮模型多说的话不留；单聊运行中状态条下的「已经 1 分钟」提示不再被输入框挡住；管理者自己核验让阶段完成时提醒随核验结果回给它，不另叫醒；在等用户回答关键点 / 提问 / 审批时不兜底叫醒管理者（免得把「等你回复」说好几遍）；管理者自己直接收尾任务时停掉还在做同一任务的帮手。除「停掉帮手」只有单测外，其余都在 dev:live 用真实模型验证过。
- 已随 beta.39 发布：群项目交付后自动整理群会话（决策 0022，[设计](design/context-growth.md)）：唤醒消息不再重复群规则；交付时用户原话写进管理者记忆（只对 Hindsight 生效）；交付后读入超 15 万时整理，小结带真实项目状态和用户原话，群规则写明已交付项目。dev:live 用真实模型实测过三次整理和「上次那件事 / 上次那份 / 上次口味」。
- 已随 beta.39 发布：助理工作状态：群成员条每人一个状态（在群里回复 / 做任务「X」/ 等你审批 / 空闲）+ 最左群总状态（全停下明说「都停下了」），单聊顶部名字下同样一行；`member-status.ts` + `MemberStatus.tsx`，e2e `room-member-status-ui`。没在真实模型 / 真机上看过。
- 已随 beta.39 发布：每条消息加「复制」按钮；右键不再弹浏览器自带菜单，改成程序自己的（`ContextMenu.tsx`）；所有复制统一走 `clipboard.ts`（手机局域网 http 也能复制）。message-replies-ui e2e 通过；桌面程序（Tauri）里的右键还没真机看过。
- 已随 beta.40 发布：聊天里每个代码块（提示词黑框）右上角加「复制」，只复制这一块原文，点后显示「已复制」；复用 `MessageReply.tsx` 的 `CopyButton` + `clipboard.ts`，单聊群聊共用 `Markdown.tsx`。message-replies-ui e2e 覆盖。
- 已随 beta.40 发布：群顶部「N 人等你」和单聊顶部「等你审批 / 等你回答」可点：跳到等你处理的卡片并高亮，多张时每点一次跳下一张（最早的先）；复用 `useMessageJump`（没加载的会定位加载）。审批 / 提问卡外层加了 `data-mid`。e2e `room-member-status-ui`。
- 已随 beta.40 发布：单聊 / 群聊往上翻超过一屏时，输入框上方正中出现「回到最新」圆按钮，翻上去期间来的新消息显示条数，在历史窗口里点它等于「回到最新」；`JumpToLatest.tsx` 只读滚动位置、不改 stick。e2e：message-replies-ui（群聊 1440 深色 / 390）、room-member-status-ui（单聊新消息条数）。
- 已随 beta.41 发布：beta.40 装在测试机实测高级记忆后修两处：召回时账本里字面命中的原话固定留最多 3 个位置（之前 Hindsight 凑满 8 条就不补，刚写入的「车牌」等查不到）；每轮写入记忆前去掉原样列出的召回结果（之前每次「回忆」都把旧记忆再存一遍、层层嵌套）。单测在 hindsight.test.ts。
- 已随 beta.41 发布：真实模型（中转 deepseek）实测高级记忆后再修两处：只查了记忆（recall / reflect / review）没做别的事的一轮不再自动写入（之前「搜了记忆、找到几条」会被抽成新事实，越搜越多）；召回里账本原文和 Hindsight 抽出的同一句话只留一条。单测在 hindsight.test.ts、memory-health.test.ts。试过在每轮写入的 context 里加「别记检索」说明，没效果且让助理状态多挂 2 分钟，已放弃。
- 已随 beta.41 发布：记了 / 删了记忆的一轮只写用户原话（不写助理的「已记下」）；回合结束写入用 setImmediate 交给宿主，agent_end 立即返回（之前「工作中」卡约 2 分钟是试验性的 TURN_CONTEXT 提示行导致，已撤掉，beta.40 和现在都复现不了）；测试连接带一个最小工具；额度 / 限流 / 冷却报错走 `packages/shared` 的 `modelLimitText`，带恢复时间，原文放「?」；备用记忆模型和主模型同渠道时设置里提醒。真实中转实测：记住不再多出「助理确认」条目；群聊里告诉的事记成草稿，单聊能答并提示未核验。
- 助理设置八页实现（工作树 `agent-settings-redesign`）。高级记忆健康已合入（[设计](design/memory-health.md)），待真机验证。进度看 [ROADMAP.md](ROADMAP.md) 和提交信息。
- 群聊协作已实现（未打包，[设计](design/group-collaboration.md)）：任务由负责人派的帮手在它自己的任务会话里执行，管理者按事件唤醒，三种卡住检测，等你决定，停群不停任务；work-items / rooms 已拆到 600 行以下。单聊入口还没接（核心与来源无关，单聊只需在入口调 setWorkSourceProvider + workItemTools）。
- 任务类机制合并（[决策 0014](decisions/0014-task-and-helper.md)，[设计](design/task-architecture-analysis.md) §5.5 / §7，未打包）：6 步全部做完（第 6 步：界面改名 + 旧 `/api/tasks` 下线）。剩余事项见下面「接手说明」。
- 本地语音已改为可选模块（[设计](design/local-voice-optional.md)，未打包）。

## 接手说明（2026-10-19，给接手的 AI）
**最近提交（main，都已推送）**
- `51acf88` 第 1 步：建会话合成 `createAgentSession`，前端状态词一张表。
- `04695e5` 第 2 步：后台任务重启加安全判定（不安全标「中断待核验」）。
- `b047144` 第 3 步：卡住检测共用规则 `stuck.ts`。
- `fb63378` 第 4 步：后台 / 定时 / 巡检的每次运行都是帮手（subagents.kind），旧 tasks 表启动时迁移。
- `9643651` 第 3 步按用户反馈重做：卡住由主会话自己解决（先诊断、按阶梯处理），只为批准 / 凭据找用户，删掉「继续等 / 停止」卡片；加派帮手成本规则。
- `31cee03` 修 `downloads.ts` 统计时临时文件被删导致的偶发崩溃（CI 里 uvx MCP 测试）。
- `7350689` 第 5 步：群任务执行跑在负责人的帮手上（kind=work）；帮手最多再派一层（上一层等下一层并整合）；群角色范围自动写进帮手规则（`helper-scope.ts`）；可见性设置 `groupHelperDetail`（默认 owner = 派它的助理 + 用户能看完整步骤，群里只看概况和结果）；核验通过后执行记忆草稿自动转正。顺带恢复了后台任务的聊天卡片（第 4 步后丢了）。
- 第 6 步（两个提交）：① 界面上「子代理」改叫「帮手」（帮手详情、执行概览、帮手模型 / 候选池 / 任务上限、工具步骤名、记忆来源、删除服务提示），`taskTitle` 去前缀两个词都认，e2e 选择器同步。② 旧兼容层下线：删 `GET /api/agents/:id/tasks`、`/api/tasks/:id/{messages,cancel,resume}`、`tasks.list/cancel/resume`、`getTask` 和 `task.updated` 事件；前端「后台任务」列表改读 `/api/subagents?agent=` 并听 `subagent.updated`（只取 kind=task/routine），聊天里后台任务卡片的取消 / 继续改调 `/api/subagents/:id/stop|resume`（旧任务迁移时 id 没变，老卡片照样能用）。

**还要做**
1. 模型对用户也说「帮手」已按用户决定做完（决策 0014 补充）：给模型看的文字全改，事件标记新旧都认；Mock 的假台词和触发词（「派个子代理」「子代理回报」）没改，e2e 依赖它们。
2. 测试不再碰 Mac 钥匙串：直接启动 `src/main.ts` 的 13 个 e2e、`server-setup.test.ts` 和 3 个 smoke 改走 `test/launch-memory.ts`（之前在 Mac 上会用真实 App 的钥匙串主密钥，曾差点用 `-U` 覆盖，已拦下，条目未改）。待做：规范检查加一条「测试禁止直接启动 src/main.ts」；主密钥读不到时停下、不覆盖已按用户决定做完（[0015](decisions/0015-master-key-never-overwrite.md)；单测 + 假 `security` 实启 `main.ts` 演练过，真机 Mac / Windows 未验证）；单测 `setup.ts` 在 PATH 上放假的 `security`。
2b. 原来就失败的 e2e：`subagent-composer-navigation.mjs` 已修（只取档位刻度，Fast 开关不是档位）；`send-shortcut-ui.mjs` 第 3 步偶发等不到主会话发送键，复跑两次都过，原因未查明；`file-preview.mjs` 手机 390 宽时预览框量到 388.8（像进场动画没走完），待查。`voice-input-ui.mjs`「配置 ASR：录音 → 停止」偶发等不到停止键（2026-10-20 子代理连跑两次失败，主会话在同一份代码上连跑两次都过，改动前也过，判为时机偶发）；`run.mjs`「首次运行向导」在 Mac 上等不到密码输入框，还没在改动前的代码上对照，待查。`room-member-model-settings-ui.mjs`「按两个已配置服务分组」断言失败，在第 1 步改动前的代码上同样失败（2026-10-22 对照过），待查。
3. 拖文件到聊天框：`main.rs` 那一行没在本地编译过（Mac 没装 Rust，CI 不编译桌面程序），下次打包时 release 构建才会编译；装好新版后要在 Mac / Windows 上真拖一次确认。
4. 群任务卡住 / 反复退回改由管理者自己处理已按用户决定做完（[0016](decisions/0016-group-stuck-manager-handles.md)，已发布 beta.35）；真实模型下管理者会不会按规则换做法、向用户说明得清不清楚，待真机。
5. 群里帮手查看方式已按用户决定改完：没有开关，别的成员列表只看概况、点名查看完整过程（决策 0014 补充）。
6. 群成员每次调用读入 20–37 万 token（2026-10-20 只读查看用户真实数据：导演当天 213 次调用、平均 23.5 万，靠缓存命中压着花费），会话历史越攒越长，要单独查清给方案；那个群里两个分镜任务的负责人都是导演自己，没交给「分镜」成员，原因待看；同一次派活在 work_item_runs 里出现 3 条相同 run（服务端子代理在测试里看到），待查。
7. 没在真机验证过：Web Push（真手机）、真实模型下的帮手嵌套 / 角色范围效果、Mac 上的整套行为。

**规矩（必须遵守）**
- 只在用户说「打包」时打包 / 发版；绝不在用户的 Mac 上安装或重启任何东西（只读）。
- 推送前 `git pull --rebase`，绝不 force-push、不改写历史；每步一个提交，提交信息一行简短中文。
- 不改 Pi SDK、Hindsight、node_modules 和依赖版本（要升级由人手动做）。
- 测试只用临时数据目录 + mock 模型，测试串行跑；不碰生产数据、真实付费模型、用户的 Chrome 配置和真实电脑驱动；仓库里不放密钥。
- 复用现有代码（见 MODULES.md 必须复用清单），界面遵守 UI 标准（AGENTS.md / design/settings-ia.md），单文件不超过 600 行（`npm run check:baseline` 收紧基线），新文件登记到 MODULES.md。
- 每次推送前 `npm run check` 必须通过。
- 只用中文回复用户。改架构前先画清楚现状和方案，等用户批准再动手。

**怎么跑**
- Linux 开发机：`export PATH=~/.nvm/versions/node/v22.23.3/bin:$PATH`（Node 22），`export CHROME=/usr/bin/google-chrome`。
- 用户的 Mac（`~/Documents/AI/pi-assistant`）：用已装的 Homebrew Node 24（`export PATH=/opt/homebrew/opt/node@24/bin:$PATH`），e2e 默认用 /Applications 里的 Chrome（无头、临时配置），跑时加 `HOME=$(mktemp -d)`；Mac 没有 `timeout` 命令。用户装的 App 占着 8787，e2e 都用随机端口。
- 全量：`npm run check`；只做静态检查：`npm run check:static`。
- 单个单测（在 `packages/server` 里）：`node --import tsx --import ./test/setup.ts --test test/X.test.ts`。
- e2e：先 `npm run build -w @pi-assistant/web`，再 `node e2e/X.mjs`（整套：`npm run e2e`）。
- 截图放 `artifacts/screenshots/`（第 5 步：`group-helpers-overview.png`、`group-helpers-detail.png`）。

## 交付标准
见 [AGENTS.md](../AGENTS.md)「交付清单」。偶发 `deserialize cloned data` 是测试运行器 IPC 抖动，单独重跑该文件确认。

## 待真机 / 待用户
- 真机：Mac Lima / Windows WSL2 助理电脑、用户电脑 cua 控制、渠道真实账号（飞书/钉钉/企业微信/ClawBot）、Web Push、真实模型 Fast/计费、物理手机 / WebKit。
- 待用户决定：许可证（建议 MIT）、代码签名证书、Paseo 式共用中转（暂缓）。完整清单见 [ROADMAP.md](ROADMAP.md)。

## 已知问题 / 限制
- **Windows 日志位置**：托盘和服务日志在 `%LOCALAPPDATA%\com.piassistant.app\logs\server.log`（超过 5MB 轮转为 `server.old.log`）；数据目录 `%APPDATA%\Pi Assistant`。macOS：`~/Library/Logs/com.piassistant.app/server.log`。
- 端口被占改用 8788… 时，网页的本地偏好（布局、语言，存在浏览器 localStorage，按端口区分）会回到默认；本机访问不需要登录，所以不会掉登录。端口记在配置目录 `port.txt`，之后一直用同一个。
- 安装包**没有签名**：macOS 第一次打开要右键选「打开」，Windows 会有 SmartScreen 提示（§5.2）。
- 群聊：复制群专属助理时不会复制它工作区里的文件。管理者派活做得好不好，取决于用的是什么模型。
- 附件：单个文件上限 2GiB，共用 32MiB 顺序分块上传（隧道单请求限制不等于文件总上限）；文档摘录最多约 2 万 token；扫描版 PDF 不做 OCR。
- cua-driver：用户电脑侧 2026-11-03 升到 0.38.0（`third-party.json`，0.36–0.38 无破坏性改动；开放 get_guide、browser_select，隐藏 history_status / history_query）；助理电脑镜像仍是 0.35.4（助理电脑镜像 `0.1.4`，digest `sha256:6cc5c119…d54a42`）。0.35.0 是 breaking change，适配点见本文 2026-10-22「CUA 0.34.1 → 0.35.4 适配」一条。以后再升级要重新核对 BROWSER.md、WORKFLOW.md 和工具参数格式。
- macOS 系统沙箱档没做。MCP 服务器经 npx 第一次下载时没有字节进度。
- Hindsight 运行环境 / 向量模型的下载百分比是估算的。远程 Hindsight 换不同维度的向量模型时，要对方实例自己迁移。
- 共用中转远程访问（Paseo 式）用户决定暂缓（§15.1）。

## 代码地图
见 [MODULES.md](MODULES.md)（每个文件负责什么 + 必须复用的共用工具清单）。

## 真机测试步骤
见 [history/HANDOFF-2026-10-18.md](history/HANDOFF-2026-10-18.md) 第 8 节。
