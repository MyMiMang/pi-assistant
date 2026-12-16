# 第三方组件与许可证

Pi Assistant 使用了下列第三方项目。版本取自 `package-lock.json`、`apps/tray/src-tauri/Cargo.lock`、Dockerfile 和 [third-party.json](third-party.json)（运行时下载的组件在那里固定版本与 SHA256）。各组件的版权归原作者所有，按各自的许可证使用；完整许可证文本见各项目仓库，或安装后 `node_modules/<包>/LICENSE`、镜像内 `/usr/share/doc/<包>/copyright`。

这里列的是直接依赖和随产品分发 / 下载的组件；npm 与 Cargo 的传递依赖以 lockfile 为准。

设计研究另参考 [Rovai AI v0.4.12](https://github.com/murray17/rovai-ai/tree/80d11450bd042224a2b7de1405501925a27d7bbf)（MIT，Copyright (c) 2026 rovai-ai contributors）。仅只读评估交互与源码契约，未复制代码、未引入或分发其运行时；[评估与永久链接](docs/research/rovai-ai-group-design-review.md)。

## 用户按需安装的编程工具（候选，2026-11-10）

以下版本已核对官方 npm 元数据，私有安装接线开发中；不随 App 分发，不代表真实安装验证通过。

| 组件 | 固定版本 | 许可证 / 来源 |
|---|---|---|
| [Claude Code](https://www.npmjs.com/package/@anthropic-ai/claude-code) | 2.1.322 | 专有软件，使用条款以官方包 README / LICENSE 为准 |
| [Codex](https://www.npmjs.com/package/@openai/codex) | 0.167.0 | Apache-2.0 |
| [OpenCode](https://www.npmjs.com/package/opencode-ai) | 1.19.5 | MIT |
| [Antigravity CLI](https://antigravity.google/) | 1.5.4-5037094733742080 | Google 专有软件；用户点击后从 Google 官方存储下载，不随 App 分发 |

Antigravity CLI 的六平台官方资产及 SHA256 固定在 third-party.json；使用须遵守 Google 官方许可与服务条款。手动检查更新仅访问官方更新清单，未提供 SHA256 的新版只提示等待 App 更新固定清单，不直接安装。真实工具与账号未验证。

三家通过平台可选依赖供应二进制；Claude Code 的 install.cjs 与 OpenCode 的 postinstall.mjs 负责放置原生入口，Codex 由 bin/codex.js 启动平台二进制。安装保留 optional dependencies 与官方安装脚本；不会运行这些脚本进行本轮调研或自动化测试。

## 助理核心

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| [@earendil-works/pi-coding-agent](https://github.com/earendil-works/pi) | 1.10.0 | MIT | 智能体运行时（只经 `packages/server/src/pi-adapter` 使用） |
| [@earendil-works/pi-ai](https://github.com/earendil-works/pi) | 1.10.0 | MIT | 模型服务接入 |
| [@earendil-works/pi-mcp](https://github.com/earendil-works/pi) | 1.10.0 | MIT | MCP 工具接入 |
| [Node.js](https://nodejs.org/) | 22.23.3 | MIT | 安装包内置运行时 |
| [typebox](https://github.com/sinclairzx81/typebox) | 1.3.x | MIT | 工具参数模式 |
| [models.dev](https://github.com/sst/models.dev) 数据 | 快照 2026-10-14，运行时每周刷新 | MIT（Copyright (c) 2025 models.dev） | 模型参数库：上下文 / 最大输出 / 识图 / 推理 / 工具调用 / 价格（`packages/server/model-db.json`，由 `scripts/gen-model-db.mjs` 精简生成） |

## 本地服务（packages/server）

| 组件 | 版本 | 许可证 |
|---|---|---|
| [hono](https://github.com/honojs/hono) / [@hono/node-server](https://github.com/honojs/node-server) | 4.13.13 / 2.1.4 | MIT |
| [ws](https://github.com/websockets/ws) | 8.22.0 | MIT |
| [croner](https://github.com/Hexagon/croner) | 10.0.1 | MIT |
| [diff](https://github.com/kpdecker/jsdiff) | 8.0.4 | BSD-3-Clause |
| [qrcode](https://github.com/soldair/node-qrcode) | 1.5.4 | MIT |
| [web-push](https://github.com/web-push-libs/web-push) | 3.6.7 | MPL-2.0 |
| [tsx](https://github.com/privatenumber/tsx) | 4.23.15 | MIT |
| [playwright-core](https://github.com/microsoft/playwright) | 1.64.0 | Apache-2.0 |
| [imapflow](https://github.com/postalsys/imapflow) | 2.4.0 | MIT |
| [nodemailer](https://github.com/nodemailer/nodemailer) | 10.1.0 | MIT-0 |
| [mailparser](https://github.com/nodemailer/mailparser) | 3.9.38 | MIT |
| [@larksuiteoapi/node-sdk](https://github.com/larksuite/node-sdk)（飞书） | 1.74.0 | MIT |
| [dingtalk-stream](https://www.npmjs.com/package/dingtalk-stream)（钉钉） | 2.1.5 | MIT |
| [@wecom/aibot-node-sdk](https://www.npmjs.com/package/@wecom/aibot-node-sdk)（企业微信） | 1.0.7 | MIT |
| [@tencent-weixin/openclaw-weixin](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)（微信 ClawBot，只复用协议层） | 2.4.10 | MIT |
| [unpdf](https://github.com/unjs/unpdf)（附件：PDF 提取文字，内含 [PDF.js](https://github.com/mozilla/pdf.js)，Apache-2.0） | 1.8.1 | MIT |
| [fflate](https://github.com/101arrowz/fflate)（附件：解压 DOCX / XLSX / PPTX 提取文字） | 0.8.3 | MIT |
| [@silvia-odwyer/photon-node](https://github.com/silvia-odwyer/photon)（附件：图片缩放，经 Pi 的 resizeImage 使用） | 0.3.4 | Apache-2.0 |

## 原生编程工具（用户点击后单独安装）

| 组件 | 首发固定版本 | 许可证 | 来源 |
|---|---|---|---|
| [Gemini CLI](https://github.com/google-gemini/gemini-cli)（`@google/gemini-cli`） | 0.67.0 | Apache-2.0 | 官方 npm 发布包，完整性固定在 third-party.json |
| [CodeBuddy Code](https://cnb.cool/codebuddy/codebuddy-code)（`@tencent-ai/codebuddy-code`） | 2.181.0 | MIT（Copyright 2023 Tencent Cloud） | 以该版本发布包 [LICENSE.txt](https://unpkg.com/@tencent-ai/codebuddy-code@2.181.0/LICENSE.txt) 为准；npm 元数据写作 SEE LICENSE IN README.md |

第二批固定注册表快照为 `4e23bad29bbbcc0d4bf8ee4fa358b5f952b637c7`；完整版本、平台与配置证据见 [第二批来源表](docs/research/native-acp-batch2-sources.md)。以下均由用户按需下载，不随 App 再分发，不代表真实运行已验。

| 组件 / 包 | 固定版本 | 许可依据 |
|---|---|---|
| GitHub Copilot / @github/copilot | 1.0.107 | 专有；官方包 LICENSE.md |
| Grok / @xai-official/grok | 1.0.79 | 注册表 proprietary；npm 引导包元数据 Apache-2.0，不能推及原生运行程序 |
| Cursor | 2026.11.05 | 专有；Cursor 服务条款 |
| Amp ACP / tao12345666333/amp-acp | 0.12.0 | Apache-2.0，仅社区适配器 |
| Amp 官方 CLI runtime / amp-cli-runtime | 0.0.1794441653-gbe68d4 | © Sourcegraph Inc. All rights reserved；[Amp 条款](https://ampcode.com/terms)；用户按需从 static.ampcode.com 下载，不随 App 再分发 |
| Devin | 3000.12.32 | 专有；Devin 服务条款 |
| Goose / block/goose | 1.57.0 | Apache-2.0 |
| Auggie / @augmentcode/auggie | 0.37.0 | 专有；官方包 LICENSE.md |
| Autohand Code / autohandai/code-cli | 0.9.10 | Apache-2.0 |
| Cline / cline | 3.0.74 | Apache-2.0 |
| Factory Droid / droid | 1.6.0 | 专有；npm 元数据 UNLICENSED |
| Kilo Code / Kilo-Org/kilocode | 7.8.27 | MIT |
| Kimi Code / @moonshot-ai/kimi-code | 2.5.2 | MIT |
| Kiro | 3.0.0 | 专有；Amazon/Kiro 条款 |
| Mistral Vibe | 3.1.0 | Apache-2.0 |
| Qwen Code / @qwen-code/qwen-code | 0.27.0 | Apache-2.0（固定注册表；npm 元数据未列 license） |

Cursor / Devin 的 SHA256 为开发时从固定官方地址下载后计算，未声称为厂商独立发布的摘要；Amp runtime 五平台摘要来自官方固定版本的 `<platform>-amp.sha256`（未压缩 binary）；其余 binary 摘要来自固定 ACP 注册表，npm 使用 registry.npmjs.org 官方 integrity。没有执行真实安装脚本或二进制。只读参考了 Orca 的启动注册表（源码链接见来源表），未复制代码或引入其依赖。

App 随官方 Node 发布包保留其自带 npm 完整目录（Artistic-2.0，及 npm 目录内各依赖许可证），不单独选择或下载另一个 npm 版本。工具手动更新后的实际版本记录在私有安装目录；不代表已经经过 Pi 的真实工具验收。

## 记忆

| 组件 | 版本 | 许可证 |
|---|---|---|
| [Hindsight](https://github.com/vectorize-io/hindsight)（hindsight-embed、hindsight-api-slim，PyPI） | 1.3.0 | MIT |
| [@vectorize-io/hindsight-all](https://www.npmjs.com/package/@vectorize-io/hindsight-all) / [hindsight-client](https://www.npmjs.com/package/@vectorize-io/hindsight-client) | 1.3.0 | MIT |
| [FlashRank](https://github.com/PrithivirajDamodaran/FlashRank) | 0.2.10 | Apache-2.0 |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime)（Hindsight 的依赖） | 1.x | MIT |
| [uv](https://github.com/astral-sh/uv) | 0.13.0 | MIT OR Apache-2.0 |
| [intfloat/multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small)（默认向量模型，按需下载） | — | MIT |
| [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3)（可选向量模型，按需下载） | — | MIT |

## 网页界面（apps/web）

| 组件 | 版本 | 许可证 |
|---|---|---|
| [React](https://github.com/facebook/react) / react-dom | 19.3.0 | MIT |
| [Vite](https://github.com/vitejs/vite) / [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react) | 8.3.4 / 6.1.2 | MIT |
| [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) / @tailwindcss/typography | 4.3.3 / 0.5.20 | MIT |
| [zustand](https://github.com/pmndrs/zustand) | 5.0.15 | MIT |
| [react-markdown](https://github.com/remarkjs/react-markdown) / [remark-gfm](https://github.com/remarkjs/remark-gfm) / [rehype-highlight](https://github.com/rehypejs/rehype-highlight) | 10.1.0 / 4.0.1 / 7.0.2 | MIT |
| [highlight.js](https://github.com/highlightjs/highlight.js) | 11.x | BSD-3-Clause |
| [lucide-react](https://github.com/lucide-icons/lucide) | 1.55.0 | ISC |
| [@noble/ed25519](https://github.com/paulmillr/noble-ed25519) | 3.2.0 | MIT |
| [@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons)（设置 › 模型 里内置服务的品牌图标；只提取 `scripts/gen-provider-icons.mjs` 用到的图标，生成 `apps/web/src/components/provider-icons.ts`） | 1.95.1 | MIT |
| [@novnc/novnc](https://github.com/novnc/noVNC) | 1.7.0 | MPL-2.0 |
| [TypeScript](https://github.com/microsoft/TypeScript)（构建） | 5.9 / 7.0 | Apache-2.0 |
| [docx-preview](https://github.com/VolodymyrBaydalka/docxjs)（文件预览：Word） | 0.4.1 | Apache-2.0 |
| [read-excel-file](https://gitlab.com/catamphetamine/read-excel-file)（文件预览：Excel） | 9.3.13 | MIT |
| [pptxtojson](https://github.com/pipipi-pikachu/pptxtojson)（文件预览：PPT 解析） | 2.2.0 | MIT |
| [JSZip](https://github.com/Stuk/jszip)（文件预览：zip 列表、iWork 预览图；MIT OR GPL-3.0，按 MIT 使用） | 3.10.2 | MIT |

## 桌面程序（apps/tray）

| 组件 | 版本 | 许可证 |
|---|---|---|
| [Tauri](https://github.com/tauri-apps/tauri) 及插件 shell、autostart、updater、notification、single-instance、opener | 2.12 | Apache-2.0 OR MIT |
| [@tauri-apps/cli](https://github.com/tauri-apps/tauri) | 2.12.2 | Apache-2.0 OR MIT |
| [reqwest](https://github.com/seanmonstar/reqwest) | 0.12 | MIT OR Apache-2.0 |
| [tokio](https://github.com/tokio-rs/tokio) | 1 | MIT |
| [serde](https://github.com/serde-rs/serde) / serde_json | 1 | MIT OR Apache-2.0 |

## 运行时下载的组件（版本与 SHA256 固定在 third-party.json）

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| [cloudflared](https://github.com/cloudflare/cloudflared) | 2026.10.0 | Apache-2.0 | 远程访问隧道 |
| [Cua Driver](https://github.com/trycua/cua) | 0.76.3 | MIT | 截图与键鼠操作（本机固定 0.76.3；已发布的助理电脑镜像 `0.1.5` 仍为 0.70.7，待 GHCR 镜像重建后升级至 0.76.3）；[上游第三方声明](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.3/libs/cua-driver/rust/THIRD_PARTY_NOTICES.md) |
| [Lima](https://github.com/lima-vm/lima) | 2.2.1 | Apache-2.0 | macOS 助理电脑虚拟机 |
| [nerdctl-full](https://github.com/containerd/nerdctl)（containerd、nerdctl、runc、CNI、BuildKit） | 2.4.1 | Apache-2.0 | 虚拟机内容器引擎 |
| [Debian 12 genericcloud](https://cloud.debian.org/images/cloud/) | 20260923-2610 | DFSG 自由软件（各包许可证不同） | Lima 虚拟机系统盘 |
| pia-wsl-rootfs（本项目构建：Debian 12 slim + containerd / nerdctl / runc） | 0.1.0 | 各组件许可证 | Windows WSL2 发行版 |
| 微信 Linux 版（可选，用户主动开启才下载） | 4.1.13.23 | 腾讯专有软件 | 个人微信渠道 |

## 助理电脑镜像（packages/sandbox-desktop，基于 debian:bookworm-slim）

通过 Debian 软件源安装，许可证见镜像内 `/usr/share/doc/*/copyright`：

| 组件 | 许可证 |
|---|---|
| [Chromium](https://www.chromium.org/) | BSD-3-Clause 等 |
| [Xvfb](https://www.x.org/)（X.Org）、xdotool、x11-utils | MIT/X11 等 |
| [x11vnc](https://github.com/LibVNC/x11vnc) | GPL-2.0 |
| [noVNC](https://github.com/novnc/noVNC) / [websockify](https://github.com/novnc/websockify) | MPL-2.0 / LGPL-3.0 |
| [Xfce](https://www.xfce.org/)（xfce4-session、xfwm4、xfdesktop4、panel、terminal、Thunar） | GPL-2.0 等 |
| [Noto CJK / Noto Color Emoji](https://github.com/notofonts) 字体 | SIL OFL 1.1 |
| [tini](https://github.com/krallin/tini) | MIT |
| ImageMagick、socat、at-spi2-core、curl 等 | 各自许可证 |

## 桌宠

- 精灵图格式与动画行（8x9 格、每格 192x208、各行帧数与时长）、孵化流程的做法（先定角色再出各个动作、去底后检查透明、按固定格子校验）、风格提示词要求：参考 [openai/skills `hatch-pet`](https://github.com/openai/skills/tree/main/skills/.curated/hatch-pet)，Apache-2.0。我们没有复制它的脚本，`apps/web/src/pet/hatch.ts`、`scripts/pets/gen-presets.py` 是按它的规格自己写的。
- 点击穿透的思路（报告可点区域，按全局鼠标位置切换 `set_ignore_cursor_events`）：参考 [tauri-clickthrough-demo](https://github.com/Xinyu-Li-123/tauri-clickthrough-demo)，没有复制代码。
- 产品形态参考了 [CoPet](https://github.com/ChanceYu/CoPet)、[AgentPet](https://github.com/ntd4996/agentpet)、[UniPet](https://github.com/ydyangdan/UniPet)、[OpenPets](https://github.com/sergiobaiao/openpets)（均为 MIT），没有使用它们的代码和美术素材。
- 内置宠物喵喵、团子、小铁、啾啾是本项目用程序原创绘制的，和项目使用同样的许可。用户导入的第三方宠物包，许可由用户自己负责。社区里很多 Codex 宠物的美术素材是 CC BY-NC，不能商用。

## 其他

- [Docker](https://www.docker.com/) / [Podman](https://podman.io/)：Linux 上助理电脑使用用户自己安装的容器运行时，不随产品分发。
- [WSL](https://github.com/microsoft/WSL)：Windows 系统组件，由用户按需安装。
- 测试用：hoodiecrow-imap、smtp-server（MIT），不随产品分发。

## 本地语音识别（可选，按需下载 / 自行导入）

- [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（**Apache-2.0**）：本地 ASR 推理引擎，按需经 uv/pip 安装 `sherpa-onnx==1.13.8`（**不随产品分发**；轮子按平台 / CPython 版本分片，当前只 pin 版本号，未 pin 各轮子 SHA256）。
- [Paraformer 中文](https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14) 权重（**Apache-2.0**，上游 FunASR / ModelScope）：用户点「安装并使用」才经统一下载器下载，**不随产品分发、不镜像**。`csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14` revision `def02708…`（pin SHA），每个文件另有大小 + SHA256，下载后校验通过才启用。署名 `Paraformer by FunASR / ModelScope (Apache-2.0)`。
- [OpenAI Whisper](https://github.com/openai/whisper) base / small / turbo / large-v3 权重（**MIT**，sherpa-onnx 转换制品）：用户点「安装并使用」才经统一下载器下载，**不随产品分发、不镜像**。`csukuangfj/sherpa-onnx-whisper-{base,small,turbo,large-v3}`，各自 revision pin SHA（如 base `bb53ee20…`），每个文件另有大小 + SHA256，下载后校验通过才启用。署名 `Whisper by OpenAI (MIT)`。
- [Streaming Zipformer 中英双语](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20) 权重（HF card 写 `license: apache-2.0`，但**权重仓没有 LICENSE 文件**；上游训练代码在 icefall，训练数据 AIShell-1 / WenetSpeech 的许可未单独核）：**不随产品分发、不镜像**。作为「默认本地语音」在**首次使用时自动**经统一下载器下载（198,270,793 B，4 个文件逐文件大小 + SHA256 pin，revision `98590b7e…`），校验通过才启用；本地按需下载放行（selfServe），再分发 / 商用**未确认**，界面如实写「首次需联网、之后可离线」「输出无标点」。署名 `Streaming Zipformer by k2-fsa / icefall (Apache-2.0)`。真实验收证据 `evidence/local-asr-real-smoke/`。
- [SenseVoiceSmall](https://github.com/FunAudioLLM/SenseVoice) 权重（**FunASR Model Open Source License Agreement v1.1，不是 Apache-2.0**）：**不随产品分发、不镜像**。用户可从官方源**按需下载到用户自己的电脑个人自用**（`MODEL_LICENSE` §2.1 授予 use / copy；§2.2 须署名并保留模型名，界面显示 `SenseVoiceSmall by FunASR / FunAudioLLM`）；**不宣称已确认可商用**——商用 / 再分发的最终确认仍未给出（官方 issue [#334](https://github.com/QwenAudio/SenseVoice/issues/334) 仍 open），界面如实标注「本地自用可下载 / 不随 App 分发 / 商用未确认」。上游未要求「点击同意」，故不额外强制勾选框，只保留署名与用途提示。复核记录见 `research/sensevoice-weight-license-review.md`。
- 参考项目（未复制代码）：[Handy](https://github.com/cjpais/handy)（MIT）的「独立 worker + 可配置 idle 卸载 + 首按先开麦」思路、[OpenWhispr](https://github.com/OpenWhispr/openwhispr)（MIT）的组件级 idle 超时。
