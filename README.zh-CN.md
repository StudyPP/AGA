<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="build/icon.png"><img src="build/icon-light.png" width="96" alt="AGA 图标" /></picture>

# AGA · Agent for Agents

**给电脑上已经装好的 Claude Code、Codex 和 Antigravity 编排工作流：在同一个桌面应用里分工计划、执行、互相审查，不通过就循环到通过。**

[English](README.md) · 简体中文

![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![版本](https://img.shields.io/badge/version-0.8.3-002FA7)
![许可证](https://img.shields.io/badge/license-MIT-yellow)

<img src="docs/screenshots/main-zh.png" alt="AGA 主界面：Sonnet 出方案，Codex 执行，Claude Code 审查，右侧预览结果" width="900" />

</div>

## 为什么做这个

很多人同时用好几个 AI 写代码，还会让它们互相检查，结果就是在三个软件之间来回切换，把计划、diff 和审查意见复制来复制去。AGA 把这个习惯变成**工作流**：你说清楚谁出计划、谁动手、谁审查，AGA 就一步步把活交下去，直到审查通过。

- **不接 API，不代理订阅。** AGA 只启动你装好的桌面软件自带的引擎，沿用它们各自的登录状态，自己不保存任何账号或密钥。
- **纯本地。** 界面和服务都在本机，任务记录存在 `~/.aga/state.json`。
- **软件轻量，运行方式可以很重。** AGA 本身只是一层外壳，真正干活的是各家官方引擎。

## 工作流

一个工作流就是几步串起来。每一步是一个 agent（也可以指定模型、思考强度和加速），担任一个角色：

| 角色 | agent 做什么 | AGA 交给下一步的内容 |
|---|---|---|
| **计划** | 读代码、写方案，不改文件 | 方案本身，执行者照着做（也可以先送去审查） |
| **执行** | 改文件、跑命令、回答问题 | 任务描述和改完之后的 `git diff` |
| **审查** | 只读。给出结论（`pass` / `changes`）和逐条意见，标明“必须修”或“建议”，并指到具体文件和行 | 未处理的意见交回循环指向的那一步 |

<p align="center"><img src="docs/screenshots/flow-zh.png" alt="AGA 画布上的流程：Claude Code（Opus）计划，Antigravity 审查计划，Codex 加速执行，Claude Code（Sonnet）审查，不通过就交回 Codex" width="900" /></p>

AGA 画布上的一个真实流程：Opus 用高强度出方案，Antigravity（Gemini）检查方案，Codex 用加速模式动手，最后 Sonnet 审查代码，不通过就交回 Codex 重做（最多 2 次）。

### 三种开始方式

1. **直接说。** 在消息里写出分工，比如“先用 opus 出方案，然后 Codex 实现，Claude 审查，不通过就改到通过为止”。AGA 能识别 agent、模型名（`opus`、`sonnet`、`gpt-5.5` 等）、顺序词（然后、之后、最后）、“加速”和“直到通过”。识别出的流程在运行前显示在输入框上方：可以照此发送，也可以忽略、只发给一个 agent，或者在画布里打开修改。
2. **画出来。** 在 **流程** 页把软件拖到画布上：框决定角色（计划 / 执行 / 审查），连线决定顺序，连回前面节点的线就是审查不通过时的循环。右键节点选模型、强度、加速。也可以用一句话描述流程，点 **画出来**：先按规则立即画好，再由 AI（Claude Haiku，只读）细化。
3. **反复用。** 流程会保存下来，并按步骤自动命名（“Sonnet 计划 → Codex 执行 → Claude 审查 ↻2”）。在输入框上方的 **已保存的流程** 里选一个，或者在流程页点 **用这个流程开始任务**。

日常最常用的情况什么都不用设置：选一个 agent 干活，再选一个审查。轻量的任务可以一键关掉审查，AGA 会记住你的选择。

### 运行时会发生什么

- **每个 agent 只做自己那一步。** AGA 会告诉每个 agent 它负责哪一步、后面还有谁，Claude 不会自己跑去找 Codex，审查者也不会动手改代码。
- **计划跟着任务走。** 执行和计划不是同一个 agent 时，完整的方案会交过去；是同一个 agent 时，它在自己的会话里接着做。
- **审查看的是真实改动。** 审查者拿到任务描述和 `git diff`；没有 diff 时（审查计划，或者文件夹不是 git 仓库），就审查上一步的输出。
- **循环会自己停。** 结论是 `changes` 时，未处理的意见交回循环指向的那一步——执行者改代码，计划者改方案——然后再审一次。最多循环几次（0–5）可以在每个流程或设置里改。
- **意见由你决定。** 没有画循环时，每条审查意见是一张卡片，可以逐条交回修复或忽略；改完之后可以让审查者再审一次。
- **agent 可以问你。** agent 需要你拍板时，会给出可点的选项；流程停在这一步，你回答后从同一步继续。
- **每个 agent 一个会话。** 每个 agent 在多步和多轮循环之间保持自己的对话；Codex 的会话也会出现在 Codex 桌面应用里。

### 并行对比

如果是问问题而不是改代码，可以让三个 agent 同时回答（只读），再让它们互相看、互相点评，最后选一个方案交给那个 agent 执行，执行完照样审查。

<table>
<tr>
<td width="50%"><img src="docs/screenshots/flows-zh.png" alt="流程页" /></td>
<td width="50%"><img src="docs/screenshots/usage-zh.png" alt="用量页" /></td>
</tr>
<tr>
<td align="center">流程：拖拽、连线，或者用一句话描述</td>
<td align="center">用量：三个软件各自报告的额度</td>
</tr>
</table>

## 其他功能

| | |
|---|---|
| **模型、强度、加速** | 每个 agent 单独选，流程里每一步也可以单独选。Claude 的模型列表从装好的 CLI 读取。设置里决定选择器显示哪些模型和强度；⚡ 切换加速。 |
| **授权档位** | 每次询问 / 帮我判断 / 完全访问。Codex 需要批准的操作会出现在聊天里，由你允许或拒绝。审查和并行对比始终只读。 |
| **用量** | 侧栏的圆环显示每个软件的额度用了多少；点一下看它的 5 小时、每周额度和重置时间，或者打开 **用量** 页看 AGA 累计的 token、费用和时长。读取额度不调用模型。Codex 赠送的“额度全部重置”可以在这里使用。 |
| **右侧面板** | 变更（带审查意见的行内标注）；PDF、Word、PowerPoint、Excel、Markdown、图片、CSV、HTML、代码预览；网页预览。回复里提到的文件都可以点开。 |
| **文件和编辑** | agent 新建的文件在聊天里显示成卡片；**文件** 按钮打开项目文件树，标出新建和修改过的文件。在面板里编辑 Markdown、LaTeX、代码、CSV 等文本文件，旁边实时预览，Ctrl+S 保存。 |
| **批注** | 在 PDF、Office 文档、Markdown 或代码里选中文字写意见，批注随下一条消息交给 agent。 |
| **附件** | “+”按钮、Ctrl+V 粘贴截图，或者直接拖进来。Claude Code 和 Codex 直接看图。 |
| **聊天** | 代码块显示语言和复制按钮；鼠标悬停在自己的消息上可以编辑或复制。每次运行结束 agent 会给出一句下一步建议，在空输入框里按 Tab 填入。会话由 agent 按正在做的事命名。 |
| **任务** | 右键任务可以置顶、重命名、复制，或在某个 agent 的桌面应用里打开。复制出来的任务会分叉每个 agent 的会话，两份都保留完整上下文。 |
| **插件** | 三个软件各自的插件、技能、MCP 服务器放在一个列表里，标出属于谁，可以启用、停用、移除。 |
| **项目** | 新建项目文件夹（可选 `git init`）或添加已有文件夹；同时在 Codex 和 Antigravity 里建同名项目，AGA 的会话归到这个项目下。 |
| **WSL 项目** | 项目在 WSL 里（`\\wsl.localhost\<发行版>\…`）时，AGA 用发行版里装好的 Linux 版 Claude Code、Codex、Antigravity，agent 用的是 WSL 里的 git、python、npm。 |
| **SSH 项目** | 添加 SSH 连接（沿用 `~/.ssh/config`、密钥和 ssh-agent，只支持密钥登录），把项目放在远程机器上。远程装好的 agent 在远程运行，git、文件树、预览、编辑和附件都走 ssh。**测试连接** 会显示这台机器上有哪些 agent。 |
| **外观** | 亮色 / 暗色 / 跟随系统，字号，Ctrl +/- 缩放，简体中文 / English。 |

## 需要什么

- Windows 10 / 11、Apple 芯片的 macOS（预览版），或 Linux x64（glibc 2.28+；Ubuntu 22.04+ / Debian 12+）
- 至少装好并**登录**下面一个桌面软件：
  - [Claude](https://claude.ai/download)（使用其中的 Claude Code 引擎）
  - [Codex](https://openai.com/codex)
  - [Antigravity](https://antigravity.google)
- Git（Git for Windows，或 WSL 里的 git），用来查看变更和自动审查
- 可选：Microsoft Office，用来预览 Word 和 PowerPoint（由 Office 自己转成 PDF；没装时 `.docx` 用内置的渲染）
- 从源码构建：Node.js 20+（在 WSL 或 Linux 里构建即可，Windows 上不用装别的）

## 开始使用

### 下载

在 [Releases](https://github.com/StudyPP/AGA/releases/latest) 下载最新版：

- **macOS（Apple 芯片）：** `AGA-mac-arm64.dmg`，打开后把 AGA 拖进“应用程序”。AGA 没有经过 Apple 公证，第一次打开时到 **系统设置 → 隐私与安全性** 里点 **仍要打开**。
- **Windows：** `AGA-win-x64.zip`，解压后运行 `AGA.exe`。
- **Linux x64：** `AGA-linux-x64.deb`（`sudo apt install ./AGA-linux-x64.deb`）、`AGA-linux-x64.AppImage`（`chmod +x` 后直接运行，需要 FUSE）或 `AGA-linux-x64.tar.gz`（解压后运行 `./aga.sh`）。

推送 `v*` 标签时，GitHub Actions（`.github/workflows/release.yml`）会自动构建并发布。

### macOS（预览版，Apple 芯片）

在 Mac 上从源码构建并安装（需要 Node.js 20 或更新）：

```bash
git clone git@github.com:StudyPP/AGA.git && cd AGA
npm install
npm run build:mac
```

`npm run build:mac` 会做本地签名，装到 `/Applications/AGA.app`（想放到别处，设置 `AGA_INSTALL_DIR`），然后打开。AGA 正在运行时会先让它退出，所以改了代码（或 `git pull` 之后）再跑一次同一条命令就会重新构建并重启。加 `-- --dist` 则改为生成 `.dmg` 和 `.zip`（发布流程就是这样用的）。

在 Linux 或 WSL 里构建，`npm run build:mac` 只生成没有签名的 `release/AGA-mac-arm64.zip`，需要在 Mac 上做一次本地签名：

```bash
xattr -cr /Applications/AGA.app
codesign --force --deep --sign - /Applications/AGA.app
```

在 macOS 上，Claude Code 从 Claude 应用的数据目录（`~/Library/Application Support/Claude/claude-code/…`）里找，Codex 从 Codex 或 ChatGPT 应用里（或 `PATH` 上）找，Antigravity 在 `~/.gemini/bin/agy`。Word、PowerPoint 预览需要装 LibreOffice；没装时 `.docx` 用内置的渲染。

### Linux（x64）

从源码构建（需要 Node.js 20 或更新）：

```bash
npm install
npm run build:linux
```

在原生 Linux 桌面上，`npm run build:linux` 会装到 `~/.local/share/aga/app`（想放到别处，设置 `AGA_INSTALL_DIR`），加上应用菜单项、图标和 `~/.local/bin/aga`，然后打开；AGA 正在运行时会先让它退出。在 WSL 里只构建不安装：在 WSLg 里运行 `release/AGA-linux-x64/aga`。每次都会生成 `release/AGA-linux-x64/`、`release/AGA-linux-x64.tar.gz`，装了 `dpkg-deb` 时还有 `release/AGA-linux-x64.deb`。

参数（写在 `--` 后面）：`--deb`、`--tar`、`--appimage` 只生成这些格式（AppImage 需要 `AGA_APPIMAGE_RUNTIME` 指向 AppImage 的 type2 runtime 文件，并且装了 `mksquashfs`）；`--no-install` 不安装；`--dist` 为发布构建（不安装，选中的格式都必须成功）。

在 Linux 上从应用菜单启动时，AGA 会读取登录 shell 的 `PATH`，所以通过 nvm、npm、pnpm、bun、volta 或 `~/.local/bin` 装的 agent 都能找到。Claude Code 先在 `PATH` 上找，再找 `~/.local/bin/claude` 和 `~/.claude/local/claude`；Codex 先在 `PATH` 上找，再到 VS Code、Cursor 或 Windsurf 的扩展里找；Antigravity 先找 `~/.gemini/bin/agy`，再在 `PATH` 上找。设置 `AGA_SHELL_ENV=0` 可以不读登录 shell。Word、PowerPoint 预览需要装 LibreOffice。在 WSLg 里开发时，设置 `AGA_PLATFORM=linux` 可以让 AGA 按原生 Linux 的方式运行。

### 从源码构建

```bash
npm install
npm run build:desktop   # 生成 Windows 应用；在 WSL 里会自动复制到 C:\Users\<你>\AGA
```

想放到别处，设置 `AGA_INSTALL_DIR`（Windows 路径或 WSL 路径都可以）。

### 第一次运行

1. 打开 **设置**，给每个 agent 点 **测试连接**。
2. 只有 Claude 需要：桌面应用的登录不会带给它自带的引擎。在终端运行一次那个 `claude.exe`（路径在设置里能看到），输入 `/login`。
3. 在侧栏选择或新建一个项目，放在 `C:` 等 Windows 盘上。

### 试一个工作流

```text
写一个 poems.html，把 md 文件里的诗做成卡片网页，之后让 codex 评价一下
```
```text
先用 sonnet 出方案，然后 codex 实现一个深色模式切换按钮；做完 claude 审查，有问题就修直到通过
```
```text
我想给这个项目加一个 README，但还没想好用中文还是英文，先别动手，问我用哪个
```

## 工作原理

| Agent | 引擎位置（Windows） | 驱动方式 | 续聊 |
|---|---|---|---|
| Claude Code | `%LOCALAPPDATA%\Claude-Data\…\claude-code\<版本>\…\claude.exe` | `claude -p --output-format stream-json` | `--resume` |
| Codex | `%LOCALAPPDATA%\OpenAI\Codex\bin\<哈希>\codex.exe` | `codex app-server`（JSON-RPC，与 Codex 桌面应用相同） | `thread/resume` |
| Antigravity | `%USERPROFILE%\.gemini\bin\agy.exe` | `agy -p --output-format stream-json` | `--conversation` |

<details>
<summary>授权档位</summary>

| | 每次询问 | 帮我判断 | 完全访问 |
|---|---|---|---|
| Claude Code | `acceptEdits`（改文件，不运行命令） | `auto` | `bypassPermissions` |
| Codex | 可写沙箱，需要越界时在聊天里请求批准 | 可写沙箱，由 Codex 自动审核风险 | 不限制 |
| Antigravity | `accept-edits` | 默认自动模式 | `--dangerously-skip-permissions` |

审查和“三个一起问”始终是只读的。
</details>

<details>
<summary>用量、加速和附加说明</summary>

| | 额度 | 单次运行的用量 |
|---|---|---|
| Claude Code | `claude -p -- /usage`（不调用模型），以及运行中的 `rate_limit_event` | 结果里的 token 和 `total_cost_usd` |
| Codex | app-server 的 `account/rateLimits/read` 与 `account/rateLimits/updated` | `thread/tokenUsage/updated` |
| Antigravity | `agy usage --json`（报告的是剩余比例） | 结果里的 `usage` |

- **加速：** Codex 传 `serviceTier: "priority"`（关掉时传 `"default"`，因为 `config.toml` 里可能默认开着）。Claude 每次运行传 `--settings {"fastMode":…}`，需要账号开通额外用量。Antigravity 没有加速。
- **附加说明**（agent 负责哪一步、怎样提问）：Claude 用 `--append-system-prompt`，Codex 用 `developerInstructions`，Antigravity 放在任务前面。
- **项目：** Codex 用 app-server 的 `project/create` 建项目，开会话时带上 `projectId`；Antigravity 的项目是 `~/.gemini/config/projects/<id>.json`，运行时用 `agy --project <id>`；Claude 没有项目列表，用 `claude://resume?session=<id>` 导入会话。
</details>

<details>
<summary>插件、技能、MCP 怎么管理</summary>

尽量用各软件的官方命令；没有命令时才改配置文件，改之前先备份到 `~/.aga/backups`。

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 插件 启用 / 停用 / 移除 | `claude plugin …` | 改 `config.toml` / `codex plugin remove` | `agy plugin …` |
| MCP 启用 / 停用 | 不支持 | 改 `config.toml` | `agy mcp enable/disable` |
| MCP 移除 | `claude mcp remove` | `codex mcp remove` | `agy mcp remove` |
| 技能 | 只能移除用户自己装的；移到 `~/.aga/trash`，可以找回 | 同左 | 同左 |

内置、账号同步、在线插件自带的内容只读。读取 MCP 配置时会去掉 `env`、`headers` 等可能含密钥的字段。
</details>

## 开发

```bash
npm start           # 不打包，直接在浏览器里运行
npm run dev         # 同上，带热更新
npm test            # 单元和流程测试（用假引擎，不调用真实 agent）
npm run typecheck
python3 scripts/render-icon.py   # 从 build/icon.svg（藏青底，应用图标）和 build/icon-light.svg（白底）重新生成图标
```

```
electron/  桌面应用外壳（主进程、preload）
server/    本地服务：引擎适配、编排（流程、循环、提问）、agent 之间传话的提示词、用量、插件管理、文件预览、WSL 和 SSH、图标
shared/    界面和服务共用的数据结构；router.ts（任务描述理解）、flow.ts（画布 ⇄ 步骤）
web/       界面（React + Vite）
scripts/   打包脚本、图标生成
test/      测试（含假引擎）
spike/     最早的可行性验证脚本
```

## 已知限制

- 只有 Codex 能在 AGA 里请求批准；Claude Code 和 Antigravity 按选定的授权档位运行。
- 没有内置终端。
- 流程按顺序执行，暂不支持并行分支。
- SSH 项目只支持密钥登录，每个 agent 需要在远程机器上装好并登录。
- “在桌面软件中打开”支持 Claude（`claude://` 链接）和 Antigravity（打开文件夹）；Codex 的会话本身就会出现在 Codex 应用里。
- WSL 里的 agent 有自己的登录：在 WSL 终端里各运行一次登录。Claude Code 用 Claude 桌面应用部署到 WSL 的那份；Codex 用 PATH 里的 codex，或 VS Code 扩展自带的那份。
- 应用没有代码签名，第一次运行时 Windows 可能会提示来源未知。

## 声明

AGA 是独立项目，与 Anthropic、OpenAI、Google 没有关联，也未获得它们的认可。Claude、Codex、Antigravity 是各自所有者的商标。AGA 只启动你自己安装的软件，使用的是你自己的账号，并遵守这些软件各自的条款。

## 许可证

[MIT](LICENSE)
