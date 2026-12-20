## What's new in 0.8.9 / 0.8.9 更新

- **Agents hand over the conversation.** When you switch agents in a task, the one joining gets the earlier messages and replies first, so Codex or Antigravity can pick up a task Claude Code started (also an imported past session; an imported Claude Code session also comes with a pointer to its full transcript). An agent coming back gets what the others said since its last turn.
- **Update notices in the desktop app.** When a new version is out, a small card at the bottom left offers the download, like Codex. × stops the reminder for that version; Settings › General › Check for updates turns it off. AGA only reads the public version number from GitHub.
- **VS Code extension.** Import this folder's past Claude Code, Codex and Antigravity sessions from the task menu, the home page or the command palette. The task list shows which agent each task used (for a past session, the app it came from), with a switch in Settings › Appearance. A new version of the extension replaces the AGA service an older copy left running in another window (when no task is running there), and open AGA pages reload with it. The editor title button and the activity bar icon are redrawn: the flat logo in colour, with the three bars apart.
- **WSL agents in Settings.** Projects in WSL run the Claude Code, Codex and Antigravity installed in the distro, which sign in separately. Settings › Agents now shows a line for each distro with its sign-in state, Test connection and Sign in, and copies run from Windows are labelled Windows. When Codex lacks bubblewrap, Settings gives the install command and its notice in replies is one short line.
- **Antigravity no longer hangs at sign-in.** Before running Antigravity, AGA asks whether it is signed in. If not, the step stops at once with the sign-in command and an Open a terminal to sign in button (in VS Code, its own terminal) where you paste the code from the browser.
- **Round summaries.** After a run with several steps, an agent can write a short recap (Settings › Workflow, off by default). A Summary role can also be a step of a flow, and Settings › Canvas chooses the model that draws flows from a description. A flow now notifies once when it finishes, not after every step.

- **agent 之间交接对话。** 在一个任务里换 agent 时，新加入的 agent 会先拿到之前的对话，所以 Codex 或 Antigravity 能接着做 Claude Code 开始的任务（导入的历史会话也一样；导入的 Claude Code 会话还会附上完整记录的位置）。agent 回来接着做时，会拿到它上次回复之后别人说的内容。
- **桌面版的更新提示。** 有新版本时，左下角会出现一张小卡片，可以直接去下载，和 Codex 一样。点 × 这个版本就不再提示；设置 › 通用 › 检查更新 可以整个关掉。AGA 只从 GitHub 读取公开的版本号。
- **VS Code 插件。** 可以从任务菜单、首页或命令面板导入这个文件夹在 Claude Code、Codex 和 Antigravity 里的历史会话。任务列表会显示每个任务用过的 agent（历史会话显示它来自哪个软件），设置 › 外观 里可以关掉。插件更新后，如果别的窗口里还有旧版插件启动的 AGA 服务、而且那边没有任务在跑，新版会把它换掉，开着的 AGA 页面也会跟着重新加载。编辑器右上角的按钮和活动栏图标换成了彩色的扁平 logo，三条分开。
- **设置里看得到 WSL 里的 agent。** WSL 里的项目用的是发行版里装的 Claude Code、Codex 和 Antigravity，登录和 Windows 版分开。设置 › Agent 现在每个发行版都有一行：登录状态、测试连接、登录；从 Windows 运行的那一份标成 Windows。Codex 缺 bubblewrap 时，设置里会给出安装命令，回复里的提示也缩成一句。
- **Antigravity 不会再卡在登录上。** 运行 Antigravity 之前，AGA 会先问它登录了没有。没登录时这一步马上结束，给出登录命令和“打开终端登录”按钮（在 VS Code 里用它自己的终端），在终端里粘贴浏览器给的验证码就行。
- **每轮总结。** 一轮有好几步时，可以让一个 agent 写一段简短的总结（设置 › 工作方式，默认关闭）。工作流里也可以加一步“总结”；设置 › 画布 里可以选根据描述画工作流用的模型。工作流跑完只通知一次，不再每一步都通知。

## What's new in 0.8.8 / 0.8.8 更新

> **If you set up Claude's long-lived token in 0.8.5–0.8.7:** AGA no longer reads `AGA_CLAUDE_CODE_OAUTH_TOKEN`. Create the user variable `CLAUDE_CODE_OAUTH_TOKEN` with the same value, delete the old one and restart AGA; until then Claude uses its normal login. Settings › Agents › Claude Code shows a notice while the old variable is set.
>
> **如果你在 0.8.5–0.8.7 里设过 Claude 长期令牌：** AGA 不再读取 `AGA_CLAUDE_CODE_OAUTH_TOKEN`。新建用户变量 `CLAUDE_CODE_OAUTH_TOKEN`，值和原来一样，删掉旧变量后重启 AGA；在那之前 Claude 用普通登录。旧变量还在时，设置 › Agent › Claude Code 会提示。

- **AGA for VS Code.** A VS Code extension (`aga.vsix`, attached to this release) puts AGA in the VS Code side bar: chat with one agent, ask several at once or run a flow. Flows, Settings, Usage and Plugins open in editor tabs, changed files open in the editor, and finished, failed or waiting tasks show a VS Code notification. It works in local, WSL and SSH windows, and follows the VS Code colour theme, font and font size (Settings › Appearance › Theme switches back to AGA's own look). Install it with **Extensions › ⋯ › Install from VSIX…**. The desktop app and the extension share `~/.aga`, one at a time; the setting `aga.dataFolder` gives the extension its own folder.
- **Riso theme.** A print-style theme beside the default, with its own light and dark colours, logo and title bar.
- **Extra working folders.** A project can list more folders that its agents may also read and edit.
- **Move the data folder.** Settings can move AGA's data to another folder; the move is copied and checked before AGA switches to it.
- **New tab.** File search, a terminal, the files changed in this task, and pinned and recent files and pages per project. Ctrl/Cmd+Shift+T reopens the last closed tab. The new-task screen has a terminal and a browser too, and they move into the task on the first send.
- **Office edit (plugin, off by default).** Simple text and cell edits in .docx, .pptx and .xlsx previews, saved with a backup and undo.
- **Claude token, your own.** AGA no longer reads, keeps or passes on a Claude token. The guide in Settings › Agents › Claude Code tells you to run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` yourself, which Claude Code reads on its own; AGA only shows whether it is set.
- **WorkBuddy through its command line only.** WorkBuddy runs through Tencent's public CodeBuddy Code command line (`npm install -g @tencent-ai/codebuddy-code`). AGA no longer runs the engine inside the WorkBuddy app, and old settings that chose it switch over on start.
- **Clearer agent setup.** Command-line agents installed with npm say they need Node.js when it is missing, instead of showing Ready and failing with "spawn node ENOENT". The Codex app installed from the Microsoft Store is found, and model lists refresh without restarting AGA.
- **Safer local service.** Changes through AGA's local API are accepted only from AGA's own page, so another page on your computer can't send them.
- **Licences.** Every download includes `THIRD_PARTY_NOTICES.txt`, listing the open-source components AGA bundles and their licences.
- **Routing.** "Claude Code plans, Codex builds" now starts with a plan step.

- **AGA 的 VS Code 插件。** 这一版附带 VS Code 插件（`aga.vsix`），把 AGA 放进 VS Code 的侧边栏：可以和单个 agent 对话、全部问一遍或者跑工作流。工作流、设置、用量和插件在编辑器标签页里打开，改动的文件直接在编辑器里打开，任务完成、出错或等你处理时会弹 VS Code 通知。本地、WSL 和 SSH 窗口都能用，颜色主题、字体和字号跟随 VS Code（设置 › 外观 › 主题可以换回 AGA 自己的样子）。安装方法：**扩展 › ⋯ › 从 VSIX 安装…**。桌面版和插件共用 `~/.aga`，同一时间只能有一个在用；设置项 `aga.dataFolder` 可以给插件单独的数据文件夹。
- **Riso 主题。** 默认主题之外多了一个印刷风格的主题，有自己的浅色、深色、logo 和标题栏。
- **额外的工作文件夹。** 项目可以再加几个文件夹，agent 也能读写它们。
- **移动数据文件夹。** 可以在设置里把 AGA 的数据移到别的文件夹，复制并核对无误后才切换过去。
- **新标签页。** 文件搜索、终端、这个任务改过的文件，以及每个项目固定和最近打开的文件、网页。Ctrl/Cmd+Shift+T 重新打开刚关掉的标签页。新建任务的界面也有终端和浏览器，第一次发送时会一起带进任务。
- **Office 编辑（插件，默认关闭）。** 在 .docx、.pptx 和 .xlsx 预览里直接改简单的文字和单元格，保存时留备份，可以撤销。
- **Claude 令牌由你自己设。** AGA 不再读取、保存或转交任何 Claude 令牌。设置 › Agent › Claude Code 里的引导会教你运行 `claude setup-token`，自己设置 `CLAUDE_CODE_OAUTH_TOKEN`，Claude Code 会自己读取；AGA 只显示它有没有设。
- **WorkBuddy 只走命令行。** WorkBuddy 通过腾讯公开的 CodeBuddy Code 命令行运行（`npm install -g @tencent-ai/codebuddy-code`）。AGA 不再调用 WorkBuddy 软件里的引擎，以前选了它的设置会在启动时自动改过来。
- **agent 设置更清楚。** 用 npm 装的命令行 agent 在没装 Node.js 时会直接说需要 Node.js，不再显示“可用”然后报“spawn node ENOENT”。能找到从 Microsoft Store 安装的 Codex 软件，模型列表不用重启 AGA 也会刷新。
- **本地服务更安全。** 通过 AGA 本地接口的修改只接受 AGA 自己页面发来的，电脑上的其他网页发不进来。
- **许可证。** 每个安装包都带 `THIRD_PARTY_NOTICES.txt`，列出 AGA 打包的开源组件和它们的许可证。
- **分工。** “Claude Code 出方案，Codex 来写”现在会先安排方案这一步。

## What's new in 0.8.7 / 0.8.7 更新

- **Worktrees.** Choose **Worktree** on the Home project card and a new task works on its own branch in its own folder, so several tasks in one project don't step on each other. Pick the local branch it starts from, and optionally carry your uncommitted changes in. The panel at the top of the task shows the pending files, **Apply to project folder** (a 3-way merge that keeps your own edits and writes conflict markers when needed) and **Undo**. Deleting the task keeps unapplied work as a snapshot ref.
- **Worktree setup.** `aga.json` at the repository root can run `setup` commands in a new worktree and `teardown` commands before it is removed; AGA asks before running them the first time and whenever they change. `.worktreeinclude` copies ignored files such as `.env` into each new worktree.
- **ACP for command-line agents.** Gemini CLI, Qwen Code, OpenCode, Copilot CLI and Cursor CLI now run over the Agent Client Protocol when the installed version supports it: approval cards, sessions that continue, tool calls, cost and a model menu. Older versions keep running as plain text.
- **Add your own ACP agent.** Settings › Agents › Add agent › Other ACP agent…: a name, a command and its arguments, plus environment variables under Advanced. Test connection shows the version, sign-in and models. Templates for common agents only fill in the form; nothing is downloaded. Your agents work in single agent, ask all, flows and review. Environment variables stay on this computer and are never shown again.
- **Approvals follow the step's permission.** Read-only steps refuse edits and commands, Ask shows a card, Auto allows reads and edits in the project and asks for the rest, and AGA only ever allows once, never "always".
- **Import history sessions.** From a project's ⋯ menu, bring your past Claude Code, Codex and Antigravity sessions into AGA as tasks you can read and continue. Codex subagent and background threads are left out.

- **独立副本（worktree）。** 在首页项目卡片上选 **Worktree**，新任务就在自己的分支、自己的文件夹里工作，同一个项目里的几个任务互不干扰。可以选从哪个本地分支开始，也可以把没提交的改动一起带进去。任务顶部的面板显示待应用的文件，**应用到项目文件夹**（三方合并，保留你自己的改动，必要时写入冲突标记）和**撤销**。删除任务时，没应用的改动会留成一个快照引用。
- **副本准备脚本。** 仓库根目录的 `aga.json` 可以在新副本里运行 `setup` 命令，在删除前运行 `teardown` 命令；第一次运行和每次命令有变化时都会先问你。`.worktreeinclude` 会把 `.env` 这类被 git 忽略的文件复制进每个新副本。
- **命令行 agent 改走 ACP。** Gemini CLI、Qwen Code、OpenCode、Copilot CLI 和 Cursor CLI 装的版本支持 Agent Client Protocol 时就用它：有审批卡片、能接着上次的会话继续、显示工具调用和费用，还能选模型。旧版本仍按纯文本运行。
- **自己添加 ACP agent。** 设置 › Agent › 添加 agent › 其他 ACP agent…：填名字、命令和参数，环境变量在“高级”里。“测试连接”会显示版本、登录状态和模型。常见 agent 的模板只帮你填表，不会下载任何东西。加好的 agent 在单个 agent、全部问一遍、工作流和审查里都能用。环境变量只存在本机，保存后不再显示。
- **审批按步骤的权限来。** 只读步骤拒绝改文件和执行命令；“询问”弹卡片；“自动”放行读取和项目内的编辑，其余的问你；AGA 每次只允许这一次，从不替你选“总是允许”。
- **导入历史会话。** 在项目的 ⋯ 菜单里，把以前的 Claude Code、Codex 和 Antigravity 会话导入成 AGA 任务，可以查看也可以接着做。Codex 的子 agent 和后台线程不会导入。

## What's new in 0.8.6 / 0.8.6 更新

- **Agent map.** When a step spawns subagents, a "N subagents" chip on the step opens a map of them: who started whom, what each was asked, its status, time, tokens and tools, live while it runs. Click a node to read that subagent's full transcript, taken from the agent's own files. Works for Claude Code, Codex, WorkBuddy and Antigravity. Mod+Shift+A opens it for the current step, and the mouse wheel on the switcher moves between cycles.
- **The composer remembers your choice.** After a run, the composer stays on what you used last in that task (single agent, ask all, or a saved workflow) instead of going back to Default.
- **Step label shape.** Settings › Canvas › Step label shape: pills or rounded squares for the step labels in the compact flow strip and at the top of a chat.
- **Single-agent chats are cycles too**, so the cycle switcher and the map work for them.
- **Smarter routing.** In a prompt like "use Claude to …", work that names no agent stays with the agent you named instead of going to another one.
- **Usage is more accurate.** WorkBuddy usage comes from its own session cost, with the main agent's spend on the step and subagents' shown apart. Claude usage is counted per process.
- **Model names.** Codex models use the names from the Codex app, and flow steps left on Default show the model they actually ran with.
- **Steadier long runs.** Subagent output no longer leaks into the step's reply, and long runs are saved as they go.

- **Agent 关系图。** 一步里启动了子 agent 时，步骤上的“N 个子 agent”小标签会打开一张图：谁启动了谁、每个子 agent 接到的任务、状态、用时、token 和工具，运行时实时更新。点节点可以读那个子 agent 的完整对话（直接读 agent 自己的记录文件）。支持 Claude Code、Codex、WorkBuddy 和 Antigravity。Mod+Shift+A 打开当前这一步的图；在切换器上滚动滚轮可以切换 cycle。
- **输入框记住你的选择。** 一轮跑完后，输入框保持这个任务上一次用的方式（单个 agent、全部问一遍或保存的工作流），不再变回默认。
- **步骤标签形状。** 设置 › 画布 › 步骤标签形状：缩略流程条和对话顶部的步骤小标签可以选药丸或方弧（圆角矩形）。
- **单个 agent 的对话也算 cycle**，切换器和关系图同样可用。
- **分工更准。** 像“用 Claude 做……”这样的提示里，没写由谁做的工作交给你点名的那个 agent，不会分给别的 agent。
- **用量更准。** WorkBuddy 的用量取自它自己的会话花费，主 agent 算在这一步上，子 agent 单独列出；Claude 的用量按进程统计。
- **模型名。** Codex 的模型名和 Codex 软件一致；选“默认”的流程步骤显示实际用的模型。
- **长任务更稳。** 子 agent 的输出不再混进这一步的回复，长时间运行中途也会保存。

## What's new in 0.8.5 / 0.8.5 更新

- **Claude stays signed in.** AGA's own Claude checks (usage, model list, Test connection) now run one at a time and are allowed to exit on their own, so a login refresh is never cut off. An expired or rejected login shows as signed out with a login button, instead of a raw error.
- **Optional long-lived token for Claude Code.** Settings › Agents › Claude Code shows how Claude is signed in, and a guide sets up a one-year token from Claude Code's setup-token in the user variable AGA_CLAUDE_CODE_OAUTH_TOKEN. The guide warns first: treat the token like a password, never paste it anywhere else. AGA only passes it to the Claude runs it starts and never asks for, stores or shows it; your terminal, VS Code and the Claude app keep their own sign-in.
- **Send times.** Your messages show when they were sent, next to Edit and Copy.

- **Claude 不再自己掉线。** AGA 自己的 Claude 检查（用量、模型列表、测试连接）改为一个接一个地跑，并让它自己正常退出，续期不会被打断。登录过期或被拒时显示“已退出登录”和登录按钮，而不是原始报错。
- **Claude Code 可选长期令牌。** 设置 › Agent › Claude Code 显示当前的登录方式；引导会帮你用 Claude Code 的 setup-token 生成一年有效的令牌，放进用户变量 AGA_CLAUDE_CODE_OAUTH_TOKEN。引导先提醒：令牌要像密码一样保管，不要粘贴到别处。AGA 只把它交给自己启动的 Claude 运行，不会索取、保存或显示它；终端、VS Code 和 Claude 软件仍用各自的登录。
- **发送时间。** 你发的消息在编辑、复制旁边显示发送时间。

## What's new in 0.8.4 / 0.8.4 更新

- **Cycles.** Each workflow run in a task is a cycle, and cycles can use different workflows. A ‹ n › switcher on the flow map and the top rail picks the cycle to show. Clicking a card jumps to that step in the shown cycle, and scrolling picks the cycle you are reading.
- **Running steps flow.** A running card or pill has a soft light travelling round its border and a faint sheen. It stays still with Reduce motion on.
- **Back and forward.** Arrows at the top-left move between screens. They grey out at the ends, and the mouse side buttons work too.
- **Real model names.** Pills, the flow map, hover cards and message headers show the full model name, such as Opus 5.5. A step left on Default shows the model it will really use.
- **Model switch warning.** Before a run, AGA asks first if an agent's session in this task would change models, since the cached conversation can't be reused. You can turn the reminder off, and back on in Settings › Workflow.
- **MIT license.**

- **运行记录（cycle）。** 任务里每跑完一次工作流就是一个 cycle，不同 cycle 可以用不同的工作流。流程图和顶部接力条上的 ‹ n › 用来切换显示哪一次；点卡片跳到这一次里对应的那一步，滚动时自动切到正在看的那一次。
- **运行中的步骤有流动感。** 正在跑的卡片和药丸边框上有一段柔光绕圈，底上有很淡的扫光；开了“减少动画”时不动。
- **后退和前进。** 左上角的箭头在界面之间来回切换，到头时变灰；鼠标侧键也能用。
- **完整的模型名。** 药丸、流程图、悬停卡片和消息标题都显示完整的模型名，比如 Opus 5.5；选“默认”的步骤也会显示实际要用的模型。
- **切换模型前提醒。** 运行前如果某个 agent 在这个任务里的会话要换模型，会先问一下，因为之前对话的缓存用不上了。可以不再提醒，也可以在设置 › 工作流里重新打开。
- **MIT 许可证。**

## What's new in 0.8.3 / 0.8.3 更新

- **Desktop engines first.** An agent can use the engine that ships inside its desktop app. That is the default, and Settings › Agents has an Engine choice for each agent: Auto, Desktop app or Command line. The WorkBuddy app's engine is found, but it can't use the app's sign-in, so WorkBuddy stays on the command line under Auto.
- **Smoother text.** Grayscale anti-aliasing on Windows and Linux, like Codex, with no ClearType colour fringes. Sidebar text uses a soft dark gray.
- **Agent logos.** Codex uses its white logo, and the four agent logos look the same size.

- **优先用桌面软件自带的引擎。** agent 可以用它桌面软件里自带的引擎，默认就是这样；设置 › Agent 里每个 agent 都能选引擎：自动、桌面软件或命令行。能找到 WorkBuddy 软件的引擎，但它用不上软件的登录，所以“自动”下 WorkBuddy 仍然用命令行。
- **文字更顺滑。** Windows 和 Linux 上改用灰度抗锯齿，和 Codex 一样，没有 ClearType 的彩色边；侧边栏的字用柔和的深灰。
- **agent 图标。** Codex 换成白色版，四个 agent 的图标看起来一样大。

## What's new in 0.8.2 / 0.8.2 更新

- **Linux.** A native Linux build as .deb, .tar.gz and AppImage. It reads your login shell's PATH, finds installed agents and opens links and folders the Linux way.
- **Integrated terminal.** Terminal tabs per task, with WSL and SSH shells. Keep it below the conversation or as a tab in the side panel, and drag between the two.
- **Git panel.** A Source control view with staging, commit, push, pull and fetch, branches, history, stash and undo. AI commit messages are opt-in in Git settings.
- **Onboarding.** A first-run wizard and a getting-started checklist. Settings has search, plus new notification, behaviour, project, browser and diagnostics settings.
- **Role colours** with presets and a colour picker. **Import projects** from your agent apps. **Browser tabs** in the side panel.
- **Flow names that mean something:** "Planned review loop", "Best of 2, refined" and so on, instead of a text version of the flowchart. Names you typed yourself are kept.
- **WorkBuddy.** Its model menu shows the models your account can use, with names, the default model and effort where the model supports it. It also runs in WSL projects and is found when it was installed from inside the Claude app. The Usage page says that WorkBuddy doesn't report account limits.
- **Model menus** hide rows that don't apply, such as fast mode or effort for a model that doesn't support them.
- The flow map docks at the top or on the left by drag; the side panel remembers its tabs per session; smaller usage rings in the sidebar.

- **Linux。** 原生 Linux 版本，提供 .deb、.tar.gz 和 AppImage。会读取登录 shell 的 PATH，找到已安装的 agent，用 Linux 的方式打开链接和文件夹。
- **内置终端。** 每个任务有自己的终端标签，支持 WSL 和 SSH。可以放在对话下面，也可以作为侧边面板的一个标签，两处之间可以拖动。
- **Git 面板。** “源代码管理”视图：暂存、提交、推送、拉取、获取、分支、历史、储藏和撤销。AI 生成提交信息需要在 Git 设置里手动开启。
- **新手引导。** 首次启动向导和入门清单。设置可以搜索，新增通知、行为、项目、浏览器和诊断设置。
- **分工颜色**有预设和取色器。可以从各 agent 应用**导入项目**。侧边面板里有**浏览器标签**。
- **有意义的流程名字：** 比如“规划后审查返工”“规划后二选一再打磨”，不再是文字版的流程图。自己改过的名字保持不变。
- **WorkBuddy。** 模型菜单显示账号可用的模型，带名字、默认模型，模型支持时还能选推理强度。WSL 项目里也能用；从 Claude 应用里安装的也能找到。用量页会说明 WorkBuddy 不报告账号额度。
- **模型菜单**不再显示用不了的选项，比如模型不支持的快速模式或推理强度。
- 流程图可以拖到顶部或左侧；侧边面板按会话记住打开的标签；侧边栏的用量圆环更小。

## What's new in 0.8.1 / 0.8.1 更新

- **Ultracode for Claude Code.** A switch under Fast mode in the model menu, and per step on the canvas: Claude Code orchestrates many subagents for the run. It needs no extra usage, but uses many more tokens.
- **Resume.** A stopped run continues from where it stopped, including a stop between two steps. While a flow runs, the send button becomes Stop.
- **Role colours everywhere.** Step pills, flow-diagram cards and the flow column beside the chat are tinted by role, with stronger contrast in light and dark.
- **Canvas.** Frames are selectable: delete, duplicate, and a right-click menu for role and sub-role. A card's sub-role wins over its frame. Each loop can set its own count (up to 5).
- **Search** opens its own dialog with tabs, actions and keyboard navigation. Clicking Settings again goes back to where you were.
- **Usage** shows one row per app, with each limit as a long bar like Claude's usage page.
- **WorkBuddy.** When the WorkBuddy app is installed but its CLI is not, one click installs the CLI and opens sign-in.
- Smoother expand and collapse of the flow diagram; the flow column beside the chat can be dragged as a whole; side-panel tabs leave room for the macOS window buttons.

- **Claude Code 的 Ultracode。** 模型菜单里“快速模式”下面多了一个开关，画布上每一步也能单独开：Claude Code 会编排多个子 agent 来完成任务。不需要额外用量，但会消耗多得多的 token。
- **继续运行。** 停下的运行可以从停下的地方继续，两步之间停下的也可以。流程运行时，发送键变成停止键。
- **到处都有分工颜色。** 步骤小标签、流程图卡片和对话旁边的流程列都按分工上色，浅色和深色下对比更明显。
- **画布。** 框可以选中：删除、复制，右键菜单设置分工和小分工；卡片的小分工优先于框。每个循环可以单独设置次数（最多 5 次）。
- **搜索**有了单独的对话框，带分类、操作和键盘导航。再点一次“设置”回到原来的页面。
- **用量**每个软件一行，每个额度一条长条，参照 Claude 的用量页。
- **WorkBuddy。** 装了 WorkBuddy 应用但没装它的命令行时，一键安装并打开登录。
- 流程图展开和收起更顺滑；对话旁边的流程列可以整体拖动；侧边面板的标签给 macOS 的窗口按钮留出位置。

## What's new in 0.8 / 0.8 更新

- **A quieter, Codex-like design.** Neutral greys, agent logos as the only colour, one menu style everywhere, and no cut-off letters.
- **Relay rail.** Each flow shows as a row of agent logos; a dot passes between them only when work actually changes hands, at the top of a running task, above the input box and on the canvas.
- **Expandable flow diagram** above the input box. During a run it outlines the step in progress, including several parallel builders at once.
- **Parallel builders.** Several agents build the same task in separate git worktrees; the reviewer compares the versions and keeps the best one.
- **Home screen.** A centred project card showing only the folder name, with branch switching, `git init`, environment choice and an AGENTS.md editor.
- **Claude-style model menu** with Effort and More models submenus and fast mode. The input box stays one row and never grows from its controls.
- **More agents.** Add or remove agents in Settings: Claude Code, Codex, Antigravity, Gemini CLI, Cursor CLI, GitHub Copilot CLI, OpenCode and Qwen Code.
- **Canvas.** Frames set each step's role and kind, reviews can judge against a goal, and a "Read through" preview plays the flow.

- **更安静、接近 Codex 的设计。** 中性灰，只有 agent 图标带颜色，所有菜单同一种样式，文字不再被截断。
- **接力轨道（Relay rail）。** 流程显示为一排 agent 图标，只有工作真正交给下一个 agent 时，才有一个小点传过去。任务顶部、输入框上方和画布上都有。
- **输入框上方可展开的流程图。** 运行时圈出正在进行的步骤，几个并行的实现者会同时圈出。
- **并行实现。** 几个 agent 在各自的 git worktree 里做同一个任务，审查者比较后保留最好的一版。
- **首页。** 居中的项目卡片只显示文件夹名，可以切换分支、`git init`、选择运行环境、编辑 AGENTS.md。
- **类似 Claude 的模型菜单。** 有“推理强度”和“更多模型”子菜单，还有快速模式。输入框始终一行，不会因为控件变高。
- **更多 agent。** 在设置里添加或删除：Claude Code、Codex、Antigravity、Gemini CLI、Cursor CLI、GitHub Copilot CLI、OpenCode、Qwen Code。
- **画布。** 框决定每一步的角色和分工，审查可以对照目标评判，“预演”可以演示一遍流程。

## Download / 下载

| | File / 文件 |
|---|---|
| macOS (Apple silicon) | `AGA-mac-arm64.dmg` |
| Windows 10 / 11 (x64) | `AGA-win-x64.zip` |
| Linux x64 (Ubuntu 22.04+, Debian 12+) | `AGA-linux-x64.deb` · `AGA-linux-x64.AppImage` · `AGA-linux-x64.tar.gz` |

**macOS:** open the `.dmg` and drag AGA into Applications. AGA is not notarized by Apple, so the first time macOS blocks it: open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** (or run `xattr -cr /Applications/AGA.app` in Terminal).

**macOS：** 打开 `.dmg`，把 AGA 拖进“应用程序”。AGA 没有经过 Apple 公证，第一次打开会被拦下：打开 **系统设置 → 隐私与安全性**，往下找到 AGA，点 **仍要打开**（或在终端运行 `xattr -cr /Applications/AGA.app`）。

**Windows:** unzip and run `AGA.exe`. Windows may warn on first run because the app is not code-signed.

**Windows：** 解压后运行 `AGA.exe`。应用没有代码签名，第一次运行时 Windows 可能会提示。

**Linux:**
- `.deb` (Ubuntu, Debian): `sudo apt install ./AGA-linux-x64.deb`, then open AGA from the app menu.
- AppImage: `chmod +x AGA-linux-x64.AppImage`, then run it. It needs FUSE (`fusermount`); without it, run `./AGA-linux-x64.AppImage --appimage-extract-and-run`. On systems that restrict user namespaces (Ubuntu 23.10+), it starts without the Chromium sandbox; the side panel then opens only local pages (such as a localhost dev server) and sends other pages to your system browser.
- `.tar.gz`: extract it and run `./aga.sh`. For a sandboxed run on systems that restrict user namespaces: `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`.

**Linux：**
- `.deb`（Ubuntu、Debian）：`sudo apt install ./AGA-linux-x64.deb`，然后从应用菜单打开 AGA。
- AppImage：`chmod +x AGA-linux-x64.AppImage` 后直接运行。需要 FUSE（`fusermount`）；没有的话运行 `./AGA-linux-x64.AppImage --appimage-extract-and-run`。在限制用户命名空间的系统上（Ubuntu 23.10+），它会不带 Chromium 沙盒启动，这时侧边面板只打开本机网页（如 localhost 开发服务器），其他网页交给系统浏览器。
- `.tar.gz`：解压后运行 `./aga.sh`。在限制用户命名空间的系统上想开沙盒：`sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`。

You need at least one supported agent (Claude Code, Codex, Antigravity, Gemini CLI, Cursor CLI, Copilot CLI, OpenCode or Qwen Code), or any agent that speaks ACP, installed and signed in. See the [README](https://github.com/StudyPP/AGA#readme).
需要至少装好并登录一个支持的 agent（Claude Code、Codex、Antigravity、Gemini CLI、Cursor CLI、Copilot CLI、OpenCode 或 Qwen Code），或任何支持 ACP 的 agent，详见 [README](https://github.com/StudyPP/AGA/blob/main/README.zh-CN.md)。
