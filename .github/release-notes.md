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

You need at least one supported agent (Claude Code, Codex, Antigravity, Gemini CLI, Cursor CLI, Copilot CLI, OpenCode or Qwen Code) installed and signed in. See the [README](https://github.com/StudyPP/AGA#readme).
需要至少装好并登录一个支持的 agent（Claude Code、Codex、Antigravity、Gemini CLI、Cursor CLI、Copilot CLI、OpenCode 或 Qwen Code），详见 [README](https://github.com/StudyPP/AGA/blob/main/README.zh-CN.md)。
