<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="build/icon.png"><img src="build/icon-light.png" width="96" alt="AGA 图标" /></picture>

# AGA · Agent for Agents

**给电脑上已经装好的 Claude Code、Codex 和 Antigravity 编排工作流：在同一个桌面应用（或 VS Code）里分工计划、执行、互相审查，不通过就循环到通过。**

[English](README.md) · 简体中文

[官网](https://agentforagents.dev/zh/) · [下载](https://agentforagents.dev/zh/download) · [文档](https://agentforagents.dev/zh/docs) · [更新日志](https://agentforagents.dev/zh/changelog)

有 Windows、macOS、Linux 桌面应用，也有 [VS Code 插件](#vs-code-插件)，Cursor、Windsurf、VSCodium 里也能装。

[![官网](https://img.shields.io/badge/website-agentforagents.dev-002FA7)](https://agentforagents.dev/zh/)
![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20VS%20Code-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![版本](https://img.shields.io/badge/version-0.8.7-002FA7)
[![许可证：MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/main-zh-dark.png"><img src="docs/screenshots/main-zh.png" alt="AGA 主界面：Opus 计划，Antigravity 审查计划，Codex 执行，Sonnet 审查；右侧是源代码管理和改动" width="900" /></picture>

</div>

## 为什么做这个

很多人同时用好几个 AI 写代码，还会让它们互相检查，结果就是在好几个软件之间来回切换，把计划、diff 和审查意见复制来复制去。AGA 把这个习惯变成**工作流**：你说清楚谁出计划、谁动手、谁审查，AGA 就一步步把活交下去，直到审查通过。

- **免费开源（MIT）。** 不用注册账号，AGA 自己不收任何费用。
- **不接 API，不代理订阅。** AGA 只启动你装好的桌面软件自带的引擎（或各 agent 自己的命令行工具），沿用它们各自的登录状态，自己不保存任何登录信息。唯一会存下来的密钥，是你自己添加 agent 时选择填的环境变量。
- **纯本地。** 界面和服务都在本机，任务记录存在 `~/.aga/state.json`（数据位置可以在 设置 › 通用 里改）。
- **软件轻量，运行方式可以很重。** AGA 本身只是一层外壳，真正干活的是各家官方引擎。

## 支持的 agent

内置三个 agent：**Claude Code**、**Codex** 和 **Antigravity**。另外六个可以在 **设置 › Agent** 里添加，通过各自的命令行运行：**Gemini CLI**、**Cursor CLI**、**GitHub Copilot CLI**、**OpenCode**、**Qwen Code** 和 **WorkBuddy**。设置 › Agent 里每个 agent 都有 **登录** 按钮，会打开对应的终端或软件，**测试连接** 可以检查是否可用。

| Agent | 安装 | 登录 |
|---|---|---|
| Claude Code | Claude 桌面应用（Windows、macOS），或 claude 命令行。Linux 上：`curl -fsSL https://claude.ai/install.sh \| bash` | 在终端运行那个 `claude`（路径在设置里能看到），输入 `/login` |
| Codex | Codex 应用，或 `npm install -g @openai/codex` | `codex login`，然后在浏览器里完成登录 |
| Antigravity | 从 [antigravity.google](https://antigravity.google) 安装 Antigravity 应用 | 打开 Antigravity，用 Google 账号登录 |
| Gemini CLI | `npm install -g @google/gemini-cli` | 运行 `gemini`，按提示登录 |
| Cursor CLI | 从 [cursor.com/cli](https://cursor.com/cli) 安装 | `cursor-agent login` |
| GitHub Copilot CLI | `npm install -g @github/copilot` | 运行 `copilot`，按提示登录 |
| OpenCode | `npm install -g opencode-ai` | `opencode auth login` |
| Qwen Code | `npm install -g @qwen-code/qwen-code` | 运行 `qwen`，按提示登录 |
| WorkBuddy | `npm install -g @tencent-ai/codebuddy-code` | 运行 `codebuddy`，按提示登录 |

**引擎选择。** Claude Code、Codex 和 Antigravity 装了桌面软件时，用软件里自带的引擎。其他 agent（包括 WorkBuddy）一律通过各自的命令行工具运行。

## 工作流

一个工作流就是几步串起来。每一步是一个 agent（也可以指定模型、思考强度和加速），担任一个角色：

| 角色 | agent 做什么 | AGA 交给下一步的内容 |
|---|---|---|
| **计划** | 读代码、写方案，不改文件 | 方案本身，执行者照着做（也可以先送去审查） |
| **执行** | 改文件、跑命令、回答问题 | 任务描述和改完之后的 `git diff` |
| **审查** | 只读。给出结论（`pass` / `changes`）和逐条意见，标明“必须修”或“建议”，并指到具体文件和行 | 未处理的意见交回循环指向的那一步 |

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/flow-zh-dark.png"><img src="docs/screenshots/flow-zh.png" alt="AGA 画布上的流程：Claude Code（Opus）计划，Antigravity 审查计划，Codex 加速执行，Claude Code（Sonnet）审查，不通过就交回 Codex" width="900" /></picture></p>

AGA 画布上的一个真实流程：Opus 用高强度出方案，Antigravity（Gemini）检查方案，Codex 用加速模式动手，最后 Sonnet 审查代码，不通过就交回 Codex 重做（最多 3 次）。

### 三种开始方式

1. **直接说。** 在消息里写出分工，比如“先用 opus 出方案，然后 Codex 实现，Claude 审查，不通过就改到通过为止”。AGA 能识别 agent、模型名（`opus`、`sonnet`、`gpt-5.5` 等）、顺序词（然后、之后、最后）、“加速”和“直到通过”。识别出的流程在运行前显示在输入框上方：可以照此发送，也可以忽略、只发给一个 agent，或者在画布里打开修改。
2. **画出来。** 在 **流程** 页把 agent 拖到画布上：框决定角色（计划 / 执行 / 审查），连线决定顺序，连回前面节点的线就是审查不通过时的循环；一步连出几条线，后面几步就并行。选中节点可以设置模型、强度、加速、Ultracode 和评估目标；**预演** 用文字预览整个流程。也可以用一句话描述流程，点 **画出来**：先按规则立即画好，再由 AI（默认是 Claude Haiku，只读；可以在 设置 › 画布 里换）细化。
3. **反复用。** 流程会保存下来，并按流程的形状自动命名（如“规划后审查返工”“规划后二选一再打磨”）；你自己起的名字会保留。在输入框上方的 **已保存的流程** 里选一个，或者在流程页点 **用这个流程开始任务**。

日常最常用的情况什么都不用设置：选一个 agent 干活，再选一个审查。轻量的任务可以一键关掉审查，AGA 会记住你的选择。

### 运行时会发生什么

- **每个 agent 只做自己那一步。** AGA 会告诉每个 agent 它负责哪一步、后面还有谁，Claude 不会自己跑去找 Codex，审查者也不会动手改代码。
- **计划跟着任务走。** 执行和计划不是同一个 agent 时，完整的方案会交过去；是同一个 agent 时，它在自己的会话里接着做。
- **审查看的是真实改动。** 审查者拿到任务描述和 `git diff`；没有 diff 时（审查计划，或者文件夹不是 git 仓库），就审查上一步的输出。审查也可以对照你给这一步设的目标打分，再按得分决定继续、返工、问你还是停下。
- **并行实现。** 一步后面接两个以上执行者时，每个执行者在自己的 git worktree 里做，接下来的审查者比较之后留下最好的那份。
- **循环会自己停。** 结论是 `changes` 时，未处理的意见交回循环指向的那一步——执行者改代码，计划者改方案——然后再审一次。最多循环几次（0–5）可以在每个流程或设置里改，画布上每个循环也可以单独设次数，最多 5 次。
- **意见由你决定。** 没有画循环时，每条审查意见是一张卡片，可以逐条交回修复或忽略；改完之后可以让审查者再审一次。
- **agent 可以问你。** agent 需要你拍板时，会给出可点的选项；流程停在这一步，你回答后从同一步继续。
- **可以停下再继续。** 流程运行时“发送”会变成“停止”；停下的运行可以从停下的那一步继续。
- **进度一眼看清。** 任务顶部的接力轨道标出正在进行的那一步，输入框上方的流程图可以展开成完整的流程。同一个任务里每跑一次流程就是一轮；再跑一次，可以用 ‹ n › 在几轮之间切换。
- **每轮结束后可以总结。** 打开 设置 › 工作方式 › 每轮结束后总结，多于一步的运行做完后，会有一个 agent 只读地写一段简短总结：做了什么、审查发现了什么、还有什么没解决。审查下面的“总结”角色可以把这件事放进流程里，作为其中一步。
- **每个 agent 一个会话。** 每个 agent 在多步和多轮循环之间保持自己的对话；Codex 的会话也会出现在 Codex 桌面应用里。运行要把某个会话换成别的模型时（会清掉缓存），AGA 会先提醒你；这个提醒可以在 设置 › 工作方式 里关掉。

### 并行对比

如果是问问题而不是改代码，可以让你添加的所有 agent 同时回答（只读），再让它们互相看、互相点评，最后选一个方案交给那个 agent 执行，执行完照样审查。

<table>
<tr>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/flows-zh-dark.png"><img src="docs/screenshots/flows-zh.png" alt="流程页" /></picture></td>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/usage-zh-dark.png"><img src="docs/screenshots/usage-zh.png" alt="用量页" /></picture></td>
</tr>
<tr>
<td align="center">流程：拖拽、连线，或者用一句话描述</td>
<td align="center">用量：Claude Code、Codex 和 Antigravity 报告的额度</td>
</tr>
</table>

## 其他功能

| | |
|---|---|
| **模型、强度、加速** | 每个 agent 单独选，流程里每一步也可以单独选。模型菜单显示真实的模型名，“默认”会标出实际要用的模型；对某个 agent 不适用的选项会隐藏。Claude 的模型列表从装好的 CLI 读取。设置里决定选择器显示哪些模型和强度；⚡ 切换加速。**Ultracode**（Claude Code）在模型菜单里是一个开关，画布上每一步也能单独开：由 Claude Code 编排多个子 agent；不需要额外用量，但会消耗多得多的 token。 |
| **授权档位** | 每次询问 / 帮我判断 / 完全访问。Codex 需要批准的操作会出现在聊天里，由你允许或拒绝。审查和并行对比始终只读。 |
| **用量** | 侧栏的圆环显示每个软件的额度用了多少；点一下看它的 5 小时、每周额度和重置时间，或者打开 **用量** 页（每个软件一行，长条显示）看 AGA 累计的 token、费用和时长。读取额度不调用模型。Codex 赠送的“额度全部重置”可以在这里使用。 |
| **终端** | 内置终端，每个任务一组标签页，支持 WSL 和 SSH shell；可以放在聊天下方，也可以作为右侧面板里的“终端”标签页，用 Ctrl+` 显示或隐藏。shell、字体和位置在 设置 › 终端 里改。 |
| **Git** | “源代码管理”视图：暂存、提交、推送、拉取、获取、分支、历史、储藏（stash）和撤销。可以在 设置 › Git 里打开 AI 写提交信息。 |
| **独立副本** | 在首页项目卡片上选 **独立副本**，新任务在自己的分支和文件夹（git worktree）里改，同一个项目可以同时跑多个任务。任务顶部的小标签显示还没应用的改动；**应用到项目文件夹** 把它们以未提交的形式拿回来，上一次应用可以撤销。 |
| **右侧面板** | 变更（带审查意见的行内标注）；PDF、Word、PowerPoint、Excel、Markdown、图片、CSV、HTML、代码预览；浏览器标签页；终端和源代码管理。回复里提到的文件都可以点开。面板按会话记住打开的标签页。 |
| **文件和编辑** | agent 新建的文件在聊天里显示成卡片；**文件** 按钮打开项目文件树，标出新建和修改过的文件。在面板里编辑 Markdown、LaTeX、代码、CSV 等文本文件，旁边实时预览，Ctrl+S 保存。 |
| **批注** | 在 PDF、Office 文档、Markdown 或代码里选中文字写意见，批注随下一条消息交给 agent。 |
| **附件** | “+”按钮、Ctrl+V 粘贴截图，或者直接拖进来。Claude Code 和 Codex 直接看图。 |
| **聊天** | 代码块显示语言和复制按钮；鼠标悬停在自己的消息上可以编辑或复制。每次运行结束 agent 会给出一句下一步建议，在空输入框里按 Tab 填入。会话由 agent 按正在做的事命名。 |
| **任务** | 右键任务可以置顶、重命名、复制，或在某个 agent 的桌面应用里打开。复制出来的任务会分叉每个 agent 的会话，两份都保留完整上下文。搜索框可以找任务；后退 / 前进箭头（或鼠标侧键、Mod+[ / Mod+]）在去过的地方之间切换。 |
| **插件** | Claude Code、Codex、Antigravity 各自的插件、技能、MCP 服务器放在一个列表里，标出属于谁，可以启用、停用、移除。 |
| **项目** | 新建项目文件夹（可选 `git init`）、添加已有文件夹，或从各 agent 软件导入项目；同时在 Codex 和 Antigravity 里建同名项目，AGA 的会话归到这个项目下。首页的项目卡片可以切换分支、`git init`、选择运行环境、编辑 `AGENTS.md`。 |
| **WSL 项目** | 项目在 WSL 里（`\\wsl.localhost\<发行版>\…`）时，AGA 用发行版里装好的 Linux 版 Claude Code、Codex、Antigravity，agent 用的是 WSL 里的 git、python、npm。WorkBuddy 和其他命令行 agent 也在 WSL 里运行，找不到时退回用 Windows 上的命令行。 |
| **SSH 项目** | 添加 SSH 连接（沿用 `~/.ssh/config`、密钥和 ssh-agent，只支持密钥登录），把项目放在远程机器上。远程装好的 agent 在远程运行，git、文件树、预览、编辑和附件都走 ssh。**测试连接** 会显示这台机器上有哪些 agent。 |
| **上手** | 第一次启动有新手向导，还有一份入门清单。设置里可以搜索，分为 agent、工作方式、通知、项目、浏览器、终端、Git、快捷键等页面，诊断信息在“关于”里。 |
| **外观** | 亮色 / 暗色 / 跟随系统，角色颜色（预设和取色器），字号，Ctrl +/- 缩放，减少动画，简体中文 / English。 |

### 独立副本的准备脚本

独立副本是一份干净的检出，被 git 忽略的文件（`node_modules`、`.env`……）不在里面。仓库根目录的两个文件可以补上。比如 `aga.json`：

```json
{ "worktree": { "setup": "npm ci", "teardown": ["docker compose down"] } }
```

- **`aga.json`**：`setup` 在副本建好后在副本根目录里运行；`teardown` 在删除任务、删掉副本之前运行。每项可以是一条命令或一个列表，按顺序运行，一条失败就停。可选 `setupTimeoutMs`（默认 10 分钟）和 `teardownTimeoutMs`（默认 60 秒），最多 60 分钟。建副本时读取，之后改了只影响新任务。
- **先问你。** 项目里的脚本第一次出现、以及每次改过之后，任务顶部的独立副本面板会列出要运行的命令，让你选 **允许并运行** 或 **跳过**。setup 还在运行时，运行会等它结束；setup 失败不挡住运行。面板里能看输出，可以 **停止**、**再运行一次**。设置 › Git 里可以关掉脚本。
- **环境变量。** `AGA_WORKTREE_PATH`（副本）、`AGA_SOURCE_CHECKOUT_PATH`（项目）、`AGA_WORKTREE_BRANCH`、`AGA_TASK_ID`。macOS 和 Linux 上用你的登录 shell 运行，Windows 项目用 `cmd.exe`。
- **`.worktreeinclude`**（gitignore 写法）：被 git 忽略、又匹配这里的文件（比如 `.env`）在建副本时从项目复制过去。并行实现的副本也一样。
- **从哪个分支开始。** 首页项目卡片上选了 **独立副本** 后，旁边的 **从 <分支>** 可以选新副本从哪个本地分支开始，默认是当前分支。只有从当前分支开始时才能带上未提交的改动。

## 需要什么

- Windows 10 / 11、Apple 芯片（M1 及以后）的 macOS（预览版），或 Linux x64（glibc 2.28+；Ubuntu 22.04+ / Debian 12+）
- 至少装好并**登录**一个支持的 agent：内置的，或在设置里添加的命令行 agent（见 [支持的 agent](#支持的-agent)）：
  - Claude Code：[Claude](https://claude.ai/download) 桌面应用自带的引擎，或单独安装的 `claude` 命令行（Linux 上用命令行）
  - [Codex](https://openai.com/codex)：桌面应用，或 `npm install -g @openai/codex`
  - [Antigravity](https://antigravity.google)
  - Gemini CLI、Cursor CLI、GitHub Copilot CLI、OpenCode、Qwen Code 或 WorkBuddy
- Git（Git for Windows，或 WSL 里的 git），用来查看变更和自动审查
- 可选：Windows 上的 Microsoft Office，或 macOS、Linux 上的 LibreOffice，用来预览 Word 和 PowerPoint（没装时 `.docx` 用内置的渲染）
- VS Code 插件：VS Code 1.95 或更新（放在右侧栏要 1.106 或更新），或者 Cursor、Windsurf、VSCodium
- 从源码构建：Node.js 20+（在 WSL 或 Linux 里构建即可，Windows 上不用装别的）。把 VS Code 插件打包成 `.vsix` 需要 Node.js 22+。

## 开始使用

### 下载

在 [agentforagents.dev/zh/download](https://agentforagents.dev/zh/download) 或 [GitHub Releases](https://github.com/StudyPP/AGA/releases/latest) 下载最新版：

- **macOS（Apple 芯片，M1 及以后；暂不支持 Intel Mac）：** `AGA-mac-arm64.dmg`（或 `AGA-mac-arm64.zip`），打开后把 AGA 拖进“应用程序”。AGA 没有经过 Apple 公证，第一次打开时到 **系统设置 → 隐私与安全性** 里点 **仍要打开**，或者在终端里运行一次 `xattr -cr /Applications/AGA.app`。
- **Windows：** `AGA-win-x64.zip`，解压后运行 `AGA.exe`。应用没有代码签名，第一次运行时 Windows 可能会提示。
- **Linux x64：**
  - `AGA-linux-x64.deb`：`sudo apt install ./AGA-linux-x64.deb`，装好后从应用菜单打开 AGA。
  - `AGA-linux-x64.AppImage`：`chmod +x` 后直接运行。需要 FUSE（`fusermount`）；没有的话加上 `--appimage-extract-and-run`。在 Ubuntu 23.10+ 上它不带 Chromium 沙盒启动，侧边面板只打开本机网页。
  - `AGA-linux-x64.tar.gz`：解压后运行 `./aga.sh`。在限制用户命名空间的系统上想开沙盒：`sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`。
- **VS Code 插件：** `aga.vsix`，也可以从插件商店安装，见 [VS Code 插件](#vs-code-插件)。

推送 `v*` 标签时，GitHub Actions（`.github/workflows/release.yml`）会自动构建并发布，发布说明来自 `.github/release-notes.md`。每个版本改了什么，见 [更新日志](https://agentforagents.dev/zh/changelog)。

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

在 macOS 上，Claude Code 先从 Claude 应用的数据目录（`~/Library/Application Support/Claude/claude-code/…`）里找，再找 `~/.local/bin/claude`、`~/.claude/local/claude` 和 `PATH`；Codex 从 Codex 或 ChatGPT 应用及其在 `~/Library/Application Support` 下的数据、VS Code 扩展里（或 `PATH` 上）找；Antigravity 在 `~/.gemini/bin/agy`。命令行 agent 在 `PATH` 上找。Word、PowerPoint 预览需要装 LibreOffice；没装时 `.docx` 用内置的渲染。

### Linux（x64）

从源码构建（需要 Node.js 20 或更新）：

```bash
npm install
npm run build:linux
```

在原生 Linux 桌面上，`npm run build:linux` 会装到 `~/.local/share/aga/app`（想放到别处，设置 `AGA_INSTALL_DIR`），加上应用菜单项、图标和 `~/.local/bin/aga`，然后打开；AGA 正在运行时会先让它退出。在 WSL 里只构建不安装：在 WSLg 里运行 `release/AGA-linux-x64/aga`。每次都会生成 `release/AGA-linux-x64/`、`release/AGA-linux-x64.tar.gz`，装了 `dpkg-deb` 时还有 `release/AGA-linux-x64.deb`。

参数（写在 `--` 后面）：`--deb`、`--tar`、`--appimage` 只生成这些格式（AppImage 需要 `AGA_APPIMAGE_RUNTIME` 指向 AppImage 的 type2 runtime 文件，并且装了 `mksquashfs`）；`--no-install` 不安装；`--dist` 为发布构建（不安装，选中的格式都必须成功）。

在 Linux 上从应用菜单启动时，AGA 会读取登录 shell 的 `PATH`，所以通过 nvm、npm、pnpm、bun、volta 或 `~/.local/bin` 装的 agent 都能找到。Claude Code 先在 `PATH` 上找，再找 `~/.local/bin/claude` 和 `~/.claude/local/claude`；Codex 先在 `PATH` 上找，再到 VS Code、Cursor 或 Windsurf 的扩展里找；Antigravity 先找 `~/.gemini/bin/agy`，再在 `PATH` 上找。命令行 agent（`gemini`、`cursor-agent` / `agent`、`copilot`、`opencode`、`qwen`、`codebuddy` / `cbc`）在登录 shell 的 `PATH` 上找。设置 `AGA_SHELL_ENV=0` 可以不读登录 shell。Word、PowerPoint 预览需要装 LibreOffice。在 WSLg 里开发时，设置 `AGA_PLATFORM=linux` 可以让 AGA 按原生 Linux 的方式运行。

### 从源码构建

```bash
npm install
npm run build:desktop   # 生成 Windows 应用，放在 release/AGA-win32-x64/；在 WSL 里还会复制到 C:\Users\<你>\AGA
```

想放到别处，设置 `AGA_INSTALL_DIR`（Windows 路径或 WSL 路径都可以）；加 `-- --no-copy` 则不复制（CI 就是这样用的）。

### 第一次运行

第一次启动时，新手向导会带你走一遍下面的步骤。

1. 打开 **设置 › Agent**，给每个 agent 点 **测试连接**（还没登录的点 **登录**）。
2. Windows 和 macOS 上，只有 Claude 需要：桌面应用的登录不会带给它自带的引擎。在终端运行一次那个 `claude` 可执行文件（路径在设置里能看到），输入 `/login`。Linux 上用 `claude` 命令行登录。
3. 在侧栏选择或新建一个项目。Windows 上放在 `C:` 等 Windows 盘上，或者打开 WSL、SSH 项目。

### 试一个工作流

在项目的输入框里输入下面任意一句。运行之前，识别出的流程会显示在输入框上方；运行时，接力轨道标出正在进行的那一步，同一个任务里再跑一次流程，可以用 ‹ n › 在几次运行之间切换。

```text
写一个 poems.html，把 md 文件里的诗做成卡片网页，之后让 codex 评价一下
```
```text
先用 sonnet 出方案，然后 codex 实现一个深色模式切换按钮；做完 claude 审查，有问题就修直到通过
```
```text
我想给这个项目加一个 README，但还没想好用中文还是英文，先别动手，问我用哪个
```

## VS Code 插件

AGA 也有 VS Code 插件，名字叫 **AGA - Agent for Agents**（`agentforagents.aga`）。它就是放进侧边栏聊天里的 AGA：agent、流程、审查、授权档位和设置都一样，只是挨着你的代码。

<table>
<tr>
<td width="50%"><img src="docs/screenshots/vscode-workflow.png" alt="在 VS Code 侧边栏里跑流程：Opus 计划，Gemini 审查计划，Codex 执行，Sonnet 审查；编辑器里打开着改动" /></td>
<td width="50%"><img src="docs/screenshots/vscode-review.png" alt="VS Code 侧边栏里的 AGA：Claude Code 审查了 Codex 做的改动，每条意见都可以交回 Codex" /></td>
</tr>
<tr>
<td align="center">在侧边栏里跑流程，旁边就是改动</td>
<td align="center">审查意见，每条都可以交回 Codex</td>
</tr>
</table>

### 安装

- **VS Code：** 从 [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=agentforagents.aga) 安装，或者在扩展视图里搜 *AGA - Agent for Agents*。
- **Cursor、Windsurf、VSCodium：** 从 [Open VSX](https://open-vsx.org/extension/agentforagents/aga) 安装，或者在编辑器的扩展视图里搜 *AGA - Agent for Agents*。
- **从发布页安装：** 在 GitHub Releases 下载 [`aga.vsix`](https://github.com/StudyPP/AGA/releases/latest/download/aga.vsix)，然后运行命令 **Extensions: Install from VSIX…**，或者 `code --install-extension aga.vsix`。

需要 VS Code 1.95 或更新。

### 上手

1. 先装好并登录至少一个 agent（见 [支持的 agent](#支持的-agent)）。
2. 打开一个文件夹并选择信任。在受限模式（不信任的文件夹）下 AGA 不会启动，因为 agent 会改文件、跑命令。
3. 点编辑器右上角的 AGA 图标（打开了文件时才有），或者在命令面板里运行 **AGA: Open AGA Side Bar**。AGA 默认在右侧栏，用命令 **AGA: Move to Left Side Bar** 可以移到左边。右侧栏要 VS Code 1.106 或更新；旧版本和 Cursor 只能放左边。
4. 运行 **AGA: Open Settings**，在 **Agent** 里逐个点 **测试连接**。

### 和桌面版有什么不同

- **聊天在侧边栏，其他页面在编辑器标签页。** 流程、设置、用量和插件管理页都在编辑器的标签页里打开。
- **其余交给 VS Code。** 改过的文件在编辑器里打开；任务完成、失败或需要你回答时，弹 VS Code 的通知。插件没有自己的终端、Git 视图和浏览器，用 VS Code 自带的就行。
- **看起来就是 VS Code。** AGA 跟随 VS Code 的颜色主题、字体和字号，亮色、暗色、高对比度主题都行，切换主题时跟着变。想换回 AGA 自己的主题，在 **设置 › 外观 › 主题** 里改。
- **数据文件夹。** 桌面版和插件默认都把数据放在 `~/.aga`，**同一个数据文件夹同一时间只能有一个 AGA 在用**。想两个同时开，就在设置 `aga.dataFolder` 里给插件另设一个文件夹。改了不会搬走已有的数据，要等 AGA 重启后才生效：重新加载启动它的那个 VS Code 窗口。
- **WSL 和 SSH 窗口。** 在远程窗口里，AGA 运行在那台机器上：agent 要装在那边并登录好，数据文件夹是那台机器上的 `~/.aga`，也只能用那边的文件夹。

### 设置项

| 设置 | 作用 |
|---|---|
| `aga.sidebarLocation` | 放在右侧栏还是左侧栏。右侧栏要 VS Code 1.106 或更新；旧版本和 Cursor 用左边。 |
| `aga.editorTitleButton` | 在编辑器右上角显示 AGA 按钮。 |
| `aga.dataFolder` | AGA 放数据的文件夹，写完整路径。留空就是 `~/.aga`。 |

其余设置都在 **AGA: Open Settings** 里。出了问题，可以运行 **AGA: Show Log** 看插件做了什么。

## 键盘快捷键

Mod 在 Mac 上是 ⌘，在 Windows 和 Linux 上是 Ctrl。大部分快捷键能在 **设置 › 快捷键** 里修改；跳到第几个任务、提交和缩放是固定的。

| 操作 | 按键 |
|---|---|
| 新建任务 | Mod+N |
| 跳到第 1–9 个任务 | Mod+1–9 |
| 下一个 / 上一个任务 | Ctrl+Tab / Ctrl+Shift+Tab |
| 后退 / 前进 | Mod+[ / Mod+] |
| 打开流程 | Mod+Shift+F |
| 打开模型选择器 | Ctrl+Shift+M |
| 流程的上一步 / 下一步（流程运行时） | [ / ] |
| 显示或隐藏侧边面板 | Mod+J |
| 显示或隐藏终端 | Ctrl+` |
| 提交（在 Git 面板里） | Mod+Enter |
| 显示或隐藏侧栏 | Mod+B |
| 打开文件夹 | Mod+O |
| 打开设置 | Mod+, |
| 查看全部快捷键 | Mod+/ |

## 工作原理

| Agent | 引擎位置（Windows） | 驱动方式 | 续聊 |
|---|---|---|---|
| Claude Code | `%LOCALAPPDATA%\Claude-Data\…\claude-code\<版本>\…\claude.exe` | `claude -p --output-format stream-json` | `--resume` |
| Codex | `%LOCALAPPDATA%\OpenAI\Codex\bin\<哈希>\codex.exe` | `codex app-server`（JSON-RPC，与 Codex 桌面应用相同） | `thread/resume` |
| Antigravity | `%USERPROFILE%\.gemini\bin\agy.exe` | `agy -p --output-format stream-json` | `--conversation` |
| 命令行 agent（Gemini CLI、Cursor、Copilot、OpenCode、Qwen、WorkBuddy） | `PATH` 上各自的命令行 | 各自的命令行工具，后台运行，输出就是回复 | 因 agent 而异 |

<details>
<summary>授权档位</summary>

| | 每次询问 | 帮我判断 | 完全访问 |
|---|---|---|---|
| Claude Code | `acceptEdits`（改文件，不运行命令） | `auto` | `bypassPermissions` |
| Codex | 可写沙箱，需要越界时在聊天里请求批准 | 可写沙箱，由 Codex 自动审核风险 | 不限制 |
| Antigravity | `accept-edits` | 默认自动模式 | `--dangerously-skip-permissions` |

命令行 agent 不对应这三档：要改文件的步骤用它们自己的自动批准参数（Gemini CLI 和 Qwen Code 用 `--approval-mode yolo`，Cursor 用 `--force`，Copilot 用 `--allow-all-tools`，WorkBuddy 用 `-y`），只读的步骤用它们的计划模式或默认模式（Copilot 禁用写文件和 shell 工具）。

审查和并行对比的提问始终是只读的。
</details>

<details>
<summary>用量、加速、Ultracode 和附加说明</summary>

| | 额度 | 单次运行的用量 |
|---|---|---|
| Claude Code | `claude -p -- /usage`（不调用模型），以及运行中的 `rate_limit_event` | 结果里的 token 和 `total_cost_usd` |
| Codex | app-server 的 `account/rateLimits/read` 与 `account/rateLimits/updated` | `thread/tokenUsage/updated` |
| Antigravity | `agy usage --json`（报告的是剩余比例） | 结果里的 `usage` |

命令行 agent 不报告账号额度。

- **加速：** Codex 传 `serviceTier: "priority"`（关掉时传 `"default"`，因为 `config.toml` 里可能默认开着）。Claude 每次运行传 `--settings {"fastMode":…}`，需要账号开通额外用量。Antigravity 没有加速。命令行 agent 传模型，适用时也传强度（WorkBuddy 只在所选模型支持那一档时才带 `--effort`）。
- **Ultracode：** Claude Code 传 `--settings {"ultracode":true}`。不需要额外用量，但会消耗多得多的 token。
- **附加说明**（agent 负责哪一步、怎样提问）：Claude 用 `--append-system-prompt`，Codex 用 `developerInstructions`，Antigravity 放在任务前面。
- **项目：** Codex 用 app-server 的 `project/create` 建项目，开会话时带上 `projectId`；Antigravity 的项目是 `~/.gemini/config/projects/<id>.json`，运行时用 `agy --project <id>`；Claude 没有项目列表，用 `claude://resume?session=<id>` 导入会话。
- **费用：** 每一步、每一轮审查循环都是在该 agent 自己的套餐上的一次普通运行，所以一个三步流程返工一次，用量大约相当于单独发四次提示。AGA 自己不加收任何费用。“画出来”默认用 Claude Haiku（可以在 设置 › 画布 里换）。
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

想参与开发，请先看 [CONTRIBUTING.md](CONTRIBUTING.md)。

```bash
npm start           # 不打包，直接在浏览器里运行
npm run dev         # 同上，带热更新
npm run build       # 只构建界面（vite）
npm test            # 单元和流程测试（用假引擎，不调用真实 agent）
npm run typecheck
python3 scripts/render-icon.py   # 从 build/icon.svg（藏青底，应用图标）和 build/icon-light.svg（白底）重新生成图标
npm run build:vscode             # 构建 VS Code 插件，放在 dist/vscode
npm run build:vscode -- --vsix   # 再打包成 release/aga.vsix（需要 Node.js 22+）
```

想试插件：在 VS Code 里打开这个仓库，在“运行和调试”里选 **AGA: Run VS Code Extension**，按 F5。它会先构建插件，再打开一个装好插件的“扩展开发宿主”窗口。

```
electron/  桌面应用外壳（主进程、preload）
server/    本地服务：引擎适配、编排（流程、循环、并行实现、提问）、agent 之间传话的提示词、用量、插件管理、文件预览、WSL 和 SSH、终端（pty.ts、terminals.ts、terminal-ws.ts）、git（git.ts、gitops.ts）、项目导入、诊断、图标
shared/    界面和服务共用的数据结构；agents.ts（agent 目录）、router.ts（任务描述理解）、flow.ts（画布 ⇄ 步骤）、steps.ts、roles.ts、git.ts、gitPrompt.ts、modelSwitch.ts
web/       界面（React + Vite）
vscode/    VS Code 插件：extension.ts（侧边栏、编辑器标签页、通知）、server-main.ts（启动本地服务）、清单和商店页面
scripts/   打包脚本（build-desktop.mjs、linux-package.mjs、build-vscode.mjs）、图标生成
test/      测试（含假引擎）
spike/     最早的可行性验证脚本
```

## 已知限制

- 只有 Codex 能在 AGA 里请求批准；Claude Code 和 Antigravity 按选定的授权档位运行。
- 并行实现时，每个执行者在自己的 git worktree 里做。项目不是 git 仓库、还没有提交，或在 WSL、远程主机上时，改为一个接一个地做。
- 只有 Claude Code、Codex 和 Antigravity 会报告账号额度，命令行 agent 不报告。
- SSH 项目只支持密钥登录，每个 agent 需要在远程机器上装好并登录。
- “在桌面软件中打开”支持 Claude（`claude://` 链接）和 Antigravity（打开文件夹）；Codex 的会话本身就会出现在 Codex 应用里。
- WSL 里的 agent 有自己的登录：在 WSL 终端里各运行一次登录。Claude Code 用 Claude 桌面应用部署到 WSL 的那份；Codex 用 PATH 里的 codex，或 VS Code 扩展自带的那份。
- VS Code 插件没有自己的终端、Git 视图和浏览器（VS Code 里都有），在不信任的文件夹里不会启动。
- 同一个数据文件夹同一时间只能有一个 AGA 在用。想同时开桌面版和 VS Code 插件，就设置 `aga.dataFolder`，让插件用自己的文件夹。
- Windows 版没有代码签名（第一次运行时 Windows 可能会提示来源未知），macOS 版没有公证；macOS 目前是 Apple 芯片预览版。

## 联系

有问题或建议？欢迎写信到 [hi@agentforagents.dev](mailto:hi@agentforagents.dev)。Bug 和功能建议请提到 [Issues](https://github.com/StudyPP/AGA/issues)；安全问题请通过邮件私下报告（见 [SECURITY.md](SECURITY.md)）。

## 声明

- AGA 是 StudyPP 开发的独立开源项目，与 Anthropic、OpenAI、Google、Anysphere（Cursor 的开发商）、GitHub、SST（OpenCode 的开发团队）、阿里巴巴（Qwen Code 的开发商）、腾讯（WorkBuddy 的开发商）及其他任何 agent 厂商均无关联，也未获得它们的认可或赞助。
- Claude Code、Codex、Antigravity 等 agent 的名称和标志（包括 Claude、Gemini、Cursor、GitHub Copilot、OpenCode、Qwen、WorkBuddy）是各自所有者的商标。AGA 中出现这些名称和标志，只是为了说明 AGA 能配合哪些软件使用，并不代表任何合作或认可关系。
- AGA 只启动你自己安装的软件，用的是你自己登录的账号，使用时须遵守这些产品各自的条款。AGA 从不要你的密码，也不保存登录信息，各 agent 自己管登录。如果你给自己添加的 agent 填了环境变量（比如 API 密钥），它们会以明文存在 AGA 的数据文件夹里（`~/.aga/state.json`）。AGA 没有自己的服务器来中转你的请求。
- 致谢：AGA 的不少功能和界面设计主要参考了 Codex 和 Claude，也有少量借鉴 Orca 和 T3 Code。AGA 与这些项目同样没有关联。
- Apple 和 macOS 是 Apple Inc. 的商标，Windows、Visual Studio Code、VS Code 和 Visual Studio Marketplace 是 Microsoft Corporation 的商标，Linux 是 Linus Torvalds 的注册商标。Windsurf、VSCodium、Open VSX 等其他产品名称归各自所有者所有。

## 许可证

AGA 是 StudyPP 开发的免费开源软件，以 [MIT](LICENSE) 许可证发布。每个下载包（桌面版安装包和 `.vsix`）里都附有 `THIRD_PARTY_NOTICES.txt`，列出其中打包的开源组件及其许可证。
