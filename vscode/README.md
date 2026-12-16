# AGA - Agent for Agents

One side bar for the coding agents already on your computer. Give a task to Claude Code, Codex or Antigravity, or have them plan, build and review each other's work until the review passes.

[Website](https://agentforagents.dev) · [Docs](https://agentforagents.dev/docs) · [Source](https://github.com/StudyPP/AGA) · [中文说明](#中文说明)

![A flow running in the AGA side bar: Opus plans, Gemini reviews the plan, Codex builds, Sonnet reviews; the diff is open in the editor](https://raw.githubusercontent.com/StudyPP/AGA/main/docs/screenshots/vscode-workflow.png)

![AGA in the VS Code side bar: Claude Code reviewed the change Codex built; each comment can be sent back to Codex](https://raw.githubusercontent.com/StudyPP/AGA/main/docs/screenshots/vscode-review.png)

![Flows open in an editor tab, with the AGA side bar beside them](https://raw.githubusercontent.com/StudyPP/AGA/main/docs/screenshots/vscode-flows.png)

## What you can do

- **Chat with any agent** in the side bar, and switch agent or model in the middle of a task.
- **Run a flow.** One agent plans, another builds, a third reviews, and the work goes back for fixes until the review passes. Draw flows on a canvas, or describe one in words.
- **Ask all of them.** Send one question to several agents and compare the answers side by side.
- **Choose how much an agent may do:** ask first, approve for me, or full access. Reviews are read-only.
- **Open any changed file** in the editor with a click.
- **Get a VS Code notification** when a task finishes, fails or needs an answer.
- **Looks like the rest of VS Code:** your colour theme, font and font size, in light, dark and high-contrast themes.

## Get started

1. Install at least one agent and sign in to it: **Claude Code**, **Codex**, **Antigravity**, **Gemini CLI**, **Cursor CLI**, **GitHub Copilot CLI**, **OpenCode**, **Qwen Code** or **WorkBuddy**. AGA uses your own plan with each of them and adds no fee.
2. Open a folder and trust it. AGA stays off in Restricted Mode, because agents can change files and run commands.
3. Open AGA from its icon at the top right of the editor (shown when a file is open), or run **AGA: Open AGA Side Bar** from the Command Palette. It sits in the right side bar; run **AGA: Move to Left Side Bar** to move it.
4. Run **AGA: Open Settings** and click **Test connection** for each agent under **Agents**.

In a WSL or SSH window, AGA runs on that machine, so install and sign in to the agents there.

## Extension or desktop app?

They are the same AGA. The [desktop app](https://agentforagents.dev/download) also has its own terminal, Git view and browser, which the extension leaves to VS Code.

Both keep their data in `~/.aga`, and **only one can use that folder at a time**. To keep both open, give the extension its own folder in the setting `aga.dataFolder`.

## Settings

| Setting | What it does |
|---|---|
| `aga.sidebarLocation` | Right or left side bar. The right one needs VS Code 1.106 or newer; older versions and Cursor use the left. |
| `aga.editorTitleButton` | Show the AGA button at the top right of the editor. |
| `aga.dataFolder` | Where AGA keeps its data. Empty means `~/.aga`. |

Everything else is under **AGA: Open Settings**.

## Your data

AGA has no cloud service, no account and no telemetry; its only server is a local one on your own computer. It runs on your computer (or on the remote machine in a WSL or SSH window) and starts the agents you installed. Those agents do send data to the companies that make them:

- **What is sent:** your prompts, attached files, and the code, file names and command output an agent reads while it works. In a flow, one agent's answer and changes are also passed to the next agent, so more than one company may receive them.
- **When:** when you start a task, send a message, or ask AGA to draw a flow from a description; a running flow goes on to its next steps by itself. In the background, AGA also asks the agents for your sign-in state, usage limits and model list. Those checks contain no prompts or code.
- **Who receives it:** only the makers of the agents you use: Anthropic (Claude Code), OpenAI (Codex), Google (Antigravity, Gemini CLI), Anysphere (Cursor CLI), GitHub (Copilot CLI), Alibaba (Qwen Code), Tencent (WorkBuddy), the model provider you set up in OpenCode, and any agent you add yourself.
- **How it is handled:** where the data is processed, how long it is kept, and whether it is anonymised or used for training depend on your plan and settings with each company. AGA does not anonymise it. See each company's privacy policy.
- **What stays on your computer:** AGA keeps your tasks, flows and settings in its data folder until you delete them. Your sign-ins stay with each agent; AGA does not ask for your passwords. If you add your own agent with environment variables, those are kept in the data folder too.

## Help

- Something not working? Run **AGA: Show Log**, then open an [issue](https://github.com/StudyPP/AGA/issues).
- Security problems: please email [hi@agentforagents.dev](mailto:hi@agentforagents.dev) instead.

AGA is an independent open-source project under the [MIT licence](https://github.com/StudyPP/AGA/blob/main/LICENSE); the licences of the open-source components it bundles are in `THIRD_PARTY_NOTICES.txt` in the extension. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Google, Anysphere (Cursor), GitHub, SST (OpenCode), Alibaba (Qwen Code), Tencent (WorkBuddy), Microsoft or any other agent or editor vendor. Claude, Claude Code, ChatGPT, Codex, Antigravity, Gemini, Cursor, GitHub Copilot, OpenCode, Qwen, WorkBuddy, model names such as Opus, Sonnet and GPT, and Visual Studio Code are trademarks of their respective owners. They are used only to identify the software AGA works with.

## 中文说明

在 VS Code 侧边栏里使用你电脑上已有的编程 agent：把任务交给 Claude Code、Codex 或 Antigravity，或者让它们分工做计划、执行、互相审查，直到审查通过。

1. 先装好并登录至少一个 agent。AGA 用的是你自己的套餐，不另外收费。
2. 打开一个文件夹并选择信任。
3. 点编辑器右上角的 AGA 图标（打开了文件时才有），或者在命令面板里运行 **AGA: Open AGA Side Bar**。AGA 默认在右侧栏，用命令 **AGA: Move to Left Side Bar** 可以移到左边。
4. 运行 **AGA: Open Settings**，在 **Agent** 里逐个点“测试连接”。

界面有中文和英文，可以在设置里切换。插件和桌面版默认共用 `~/.aga`，同一时间只能开一个；想同时开，就在设置 `aga.dataFolder` 里给插件另设一个文件夹。

AGA 没有云端服务，不收集数据，只在你自己的电脑上运行一个本地服务。你的提示词和 agent 读到的代码会由各个 agent 发给它们的厂商，详见上面的 [Your data](#your-data)。更多用法见[中文文档](https://agentforagents.dev/zh/docs)。
