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

**macOS:** open the `.dmg` and drag AGA into Applications. AGA is not notarized by Apple, so the first time macOS blocks it: open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** (or run `xattr -cr /Applications/AGA.app` in Terminal).

**macOS：** 打开 `.dmg`，把 AGA 拖进“应用程序”。AGA 没有经过 Apple 公证，第一次打开会被拦下：打开 **系统设置 → 隐私与安全性**，往下找到 AGA，点 **仍要打开**（或在终端运行 `xattr -cr /Applications/AGA.app`）。

**Windows:** unzip and run `AGA.exe`. Windows may warn on first run because the app is not code-signed.

**Windows：** 解压后运行 `AGA.exe`。应用没有代码签名，第一次运行时 Windows 可能会提示。

You need at least one supported agent (Claude Code, Codex, Antigravity, Gemini CLI, Cursor CLI, Copilot CLI, OpenCode or Qwen Code) installed and signed in. See the [README](https://github.com/StudyPP/AGA#readme).
需要至少装好并登录一个支持的 agent（Claude Code、Codex、Antigravity、Gemini CLI、Cursor CLI、Copilot CLI、OpenCode 或 Qwen Code），详见 [README](https://github.com/StudyPP/AGA/blob/main/README.zh-CN.md)。
