<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="build/icon.png"><img src="build/icon-light.png" width="96" alt="AGA logo" /></picture>

# AGA · Agent for Agents

**Workflows for the coding agents already on your computer. Claude Code, Codex and Antigravity plan, build and review each other's work in one desktop app or in VS Code, looping until the review passes.**

English · [简体中文](README.zh-CN.md)

[Website](https://agentforagents.dev) · [Download](https://agentforagents.dev/download) · [Docs](https://agentforagents.dev/docs) · [Changelog](https://agentforagents.dev/changelog)

A desktop app for Windows, macOS and Linux, and a [VS Code extension](#vs-code-extension) that also runs in Cursor, Windsurf and VSCodium.

[![Website](https://img.shields.io/badge/website-agentforagents.dev-002FA7)](https://agentforagents.dev)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20VS%20Code-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![Version](https://img.shields.io/badge/version-0.8.9-002FA7)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/main-en-dark.png"><img src="docs/screenshots/main-en.png" alt="AGA running a four-step flow: Opus plans, Antigravity reviews the plan, Codex builds, Sonnet reviews; source control and the diff are on the right" width="900" /></picture>

</div>

## Why

Many people already use several AI coding agents and have them check each other's work, but that means juggling several apps and copy-pasting plans, diffs and review notes between them. AGA turns that habit into a **workflow**: you say who plans, who builds and who reviews, and AGA passes the work along, step by step, until the review passes.

- **Free and open source (MIT).** No account, no fee of its own.
- **No API keys, no subscription proxying.** AGA starts the engines that ship with the desktop apps you have installed (or the agents' own command-line tools) and reuses their own sign-ins. It keeps no sign-ins of its own. The only keys it saves are environment variables you choose to give an agent you add yourself.
- **Fully local.** The UI and its service run on your machine; task history lives in `~/.aga/state.json` (you can move the data folder in Settings › General).
- **Lightweight app, heavyweight engines.** AGA itself is a thin shell; the real work is done by the official engines.

## Agents

Three agents are built in: **Claude Code**, **Codex** and **Antigravity**. Six more can be added in **Settings › Agents** and run through their own CLI: **Gemini CLI**, **Cursor CLI**, **GitHub Copilot CLI**, **OpenCode**, **Qwen Code** and **WorkBuddy**. Settings › Agents has a **Sign in** button for each one that opens the right terminal or app, and **Test connection** checks it.

| Agent | Install | Sign in |
|---|---|---|
| Claude Code | The Claude desktop app (Windows, macOS), or the claude CLI. On Linux: `curl -fsSL https://claude.ai/install.sh \| bash` | Run that `claude` in a terminal (Settings shows its path) and type `/login` |
| Codex | The Codex app, or `npm install -g @openai/codex` | `codex login`, then finish in the browser |
| Antigravity | The Antigravity app from [antigravity.google](https://antigravity.google) | Open Antigravity and sign in with your Google account |
| Gemini CLI | `npm install -g @google/gemini-cli` | Run `gemini` and follow the prompts |
| Cursor CLI | From [cursor.com/cli](https://cursor.com/cli) | `cursor-agent login` |
| GitHub Copilot CLI | `npm install -g @github/copilot` | Run `copilot` and follow the prompts |
| OpenCode | `npm install -g opencode-ai` | `opencode auth login` |
| Qwen Code | `npm install -g @qwen-code/qwen-code` | Run `qwen` and follow the prompts |
| WorkBuddy | `npm install -g @tencent-ai/codebuddy-code` | Run `codebuddy` and follow the prompts |

**Engine choice.** Claude Code, Codex and Antigravity use the engine inside their desktop app when it is installed. The other agents, WorkBuddy included, always run through their own command-line tool.

## Workflows

A workflow is a short chain of steps. Each step is one agent (and, if you like, one model, effort level and fast mode) with one role:

| Role | What the agent does | What AGA hands to the next step |
|---|---|---|
| **Plan** | Reads the code and writes a plan; does not edit files | The plan, so the builder follows it (or reviews it first) |
| **Work** | Edits files, runs commands, answers | The task and the resulting `git diff` |
| **Review** | Read-only. Returns a verdict (`pass` / `changes`) and comments marked *must fix* or *suggestion*, each tied to a file and line | Open comments go back to the step the loop points to |

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/flow-en-dark.png"><img src="docs/screenshots/flow-en.png" alt="A flow on the AGA canvas: Claude Code (Opus) plans, Antigravity reviews the plan, Codex builds in fast mode, Claude Code (Sonnet) reviews and sends it back to Codex if it fails" width="900" /></picture></p>

A real flow from AGA's canvas: Opus plans with high effort, Antigravity (Gemini) checks the plan, Codex builds in fast mode, and Sonnet reviews the code, sending it back to Codex if the review fails (up to 3 times). The screenshot at the top is a task that ran this flow.

### Three ways to start one

1. **Just say it.** Write the split into your message — *“plan with opus first, then Codex implements it, Claude reviews, repeat until it passes”*. AGA recognizes agents, model names (`opus`, `sonnet`, `gpt-5.5`, …), order words (*then, after that, finally*), *fast*, and *until it passes*. The detected flow is shown above the input box before anything runs; send it as is, ignore it and send to one agent, or open it in the canvas.
2. **Draw it.** On the **Flows** page, drag agents onto a canvas. Frames set the role (plan / work / review), lines set the order, and a line back to an earlier node is the loop taken when a review fails; several lines out of one step run in parallel. Select a node for its model, effort, fast mode, Ultracode and a goal to judge against; **Read through** previews the flow in words. Or describe the flow in one sentence and click **Draw it**: rules draw it instantly and an AI (Claude Haiku by default, read-only; change it in Settings › Canvas) refines it.
3. **Reuse it.** Flows are saved and named after their shape (*“Planned review loop”*, *“Best of 2, refined”*); names you type yourself are kept. Pick one from **Saved flows** above the input box, or click **Start a task with this flow**.

The everyday case needs none of this: pick one agent to do the work and a second one to review. Review is a one-click toggle for light tasks, and AGA remembers your choice.

### What happens while it runs

- **Each agent knows its part.** AGA tells every agent which step is theirs and what comes after, so Claude does not go looking for Codex on its own, and the reviewer does not start rewriting the code.
- **Plans travel with the task.** If a different agent builds than plans, the plan is handed over in full; if the same agent does both, it continues in its own session.
- **Reviews see the real change.** The reviewer gets the task and the `git diff`. When there is no diff (a plan, or a folder that is not a git repository) it reviews the previous step's output instead. A review can also judge the result against a goal you set on the step, and the flow continues, redoes, asks you or stops depending on the level.
- **Parallel builders.** Two or more builders after one step each work in their own git worktree, and the reviewer that follows compares them and keeps the best version.
- **Loops stop on their own.** On `changes`, open comments go back to the step the loop points to — the builder fixes the code, a planner revises the plan — and the review runs again. Max loops (0–5) is set per flow or in Settings, and each loop on the canvas can set its own count, up to 5.
- **You stay in charge of comments.** Without a loop, each review comment is a card you can send back to be fixed or dismiss, one by one, and ask the reviewer to review again after the fixes.
- **Agents can ask you.** When an agent needs a decision, it asks with clickable options. The flow pauses there and continues from the same step once you answer.
- **You can stop and resume.** While a flow runs, Send becomes Stop; a stopped run can be resumed from the step where it stopped.
- **You can follow along.** The relay rail at the top of the task marks the step in progress, and the flow diagram above the input box expands to the full map. Each run of a flow in a task is a cycle; run it again and ‹ n › switches between the runs.
- **Round summaries, if you want them.** Turn on Settings › Workflow › Summarise each round and, after a run with more than one step, an agent writes a short read-only recap of what was done, what the review found and what is left. A Summary role under Review does the same as a step of a flow.
- **Everything stays in one session per agent.** Each agent keeps its own conversation across steps and loops, and Codex sessions appear in the Codex desktop app. Before a run switches a session to a different model (which clears its cache), AGA warns you; the reminder can be turned off in Settings › Workflow.

### Side-by-side

For questions rather than changes, ask every agent you have added the same thing (read-only), let them read and critique each other's answers, then pick one plan and have that agent carry it out, with a review afterwards.

<table>
<tr>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/flows-en-dark.png"><img src="docs/screenshots/flows-en.png" alt="Flows page" /></picture></td>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/usage-en-dark.png"><img src="docs/screenshots/usage-en.png" alt="Usage page" /></picture></td>
</tr>
<tr>
<td align="center">Flows: drag, connect, or describe a flow in one sentence</td>
<td align="center">Usage: limits reported by Claude Code, Codex and Antigravity</td>
</tr>
</table>

## Everything else

| | |
|---|---|
| **Models, effort, fast** | Per agent, and per step in a flow. Model menus show real model names, and Default shows the model it will actually use; rows that don't apply to an agent are hidden. Claude's model list is read from the installed CLI. Settings decide which models and effort levels the picker shows; ⚡ toggles fast mode. **Ultracode** (Claude Code) is a switch in the model menu and per step on the canvas: Claude Code orchestrates many subagents; no extra usage, but many more tokens. |
| **Approvals** | Ask for approval / Approve for me / Full access. Actions Codex needs approved show up in the chat for you to allow or deny. Reviews and side-by-side questions are always read-only. |
| **Usage** | Rings in the sidebar show how much of each app's limit is used; click one for its 5-hour and weekly windows and reset times, or open the **Usage** page (one row per app, with long bars) for AGA's totals of tokens, cost and time. Limits are read without calling a model. Codex's free “full limit resets” can be used from here. |
| **Terminal** | Integrated terminal with a tab per task, including WSL and SSH shells, docked below the chat or as a Terminal tab in the side panel; toggle it with Ctrl+`. Shell, font and position are in Settings › Terminal. |
| **Git** | A Source control view: stage, commit, push, pull, fetch, branches, history, stash and undo. AI-written commit messages can be turned on in Settings › Git. |
| **Worktrees** | Choose **Worktree** on the Home project card and a new task works on its own branch in its own folder (a git worktree), so several tasks in one project can run at once. The chip at the top of the task shows what isn't applied yet; **Apply to project folder** brings it back as uncommitted changes, and the last apply can be undone. |
| **Side panel** | Changes with inline review comments; previews for PDF, Word, PowerPoint, Excel, Markdown, images, CSV, HTML and code; browser tabs; the Terminal and Source control. Files mentioned in replies are clickable. The panel remembers its tabs per session. |
| **Files and editing** | Files an agent creates show up as cards in the chat. The **Files** button opens a project tree that marks new and modified files. Edit Markdown, LaTeX, code, CSV and other text files in the panel with a live preview and Ctrl+S. |
| **Annotations** | Select text in a PDF, Office document, Markdown or code file and comment on it; comments are sent to the agent with your next message. |
| **Attachments** | The + button, Ctrl+V for screenshots, or drag and drop. Claude Code and Codex see images directly. |
| **Chat** | Code blocks show their language and a copy button; hover your own message to edit or copy it. After a run the agent suggests a next message — press Tab in the empty input box to use it. Sessions are titled by the agent after what is being done. |
| **Tasks** | Right-click a task to pin, rename, duplicate or open it in an agent's desktop app. A duplicate forks each agent's session, so both copies keep the full context. A search dialog finds tasks, and back / forward arrows (or the mouse side buttons, Mod+[ / Mod+]) move through where you have been. |
| **Plugins** | The plugins, skills and MCP servers of Claude Code, Codex and Antigravity in one list, labeled by owner; enable, disable or remove them. |
| **Projects** | Create a project folder (optionally `git init`), add an existing one, or import projects from the agent apps; the same project is created in Codex and Antigravity and AGA's sessions are filed under it. The project card on Home switches branches, runs `git init`, picks the environment and edits `AGENTS.md`. |
| **WSL projects** | For a project inside WSL (`\\wsl.localhost\<distro>\…`), AGA runs the Linux Claude Code, Codex and Antigravity in that distro, so agents use WSL's git, python and npm. WorkBuddy and the other command-line agents run there too, with the Windows CLI as a fallback. |
| **SSH projects** | Add an SSH connection (your `~/.ssh/config`, keys and ssh-agent; key sign-in only) and keep projects on a remote machine. The agents installed there run there, and git, the file tree, previews, editing and attachments go over ssh. **Test connection** shows which agents the host has. |
| **Getting started** | A first-run onboarding wizard and a getting-started checklist. Settings has a search box and pages for agents, workflow, notifications, projects, browser, terminal, Git and keyboard shortcuts, with diagnostics under About. |
| **Look and feel** | Light / dark / system theme, role colours (presets and a colour picker), font size, Ctrl +/- zoom, Reduce motion, English / 简体中文. |

### Worktree setup

A task in a worktree starts from a clean checkout, so files ignored by git (`node_modules`, `.env`…) are not there. Two files at the repository root fill that gap. For example, `aga.json`:

```json
{ "worktree": { "setup": "npm ci", "teardown": ["docker compose down"] } }
```

- **`aga.json`**: `setup` runs in the worktree's root right after it is created; `teardown` runs before the worktree is removed when the task is deleted. Each is one command or a list, run in order and stopping at the first failure. Optional `setupTimeoutMs` (default 10 minutes) and `teardownTimeoutMs` (default 60 seconds), up to 60 minutes. The file is read when the worktree is created, so later edits apply to new tasks.
- **Approval.** The first time a project's scripts show up, and again whenever they change, the worktree panel at the top of the task lists the commands and asks **Allow and run** or **Skip**. Runs wait for a setup in progress; a failed setup doesn't block them. The panel shows the output, with **Stop** and **Run again**. Settings › Git turns scripts off.
- **Environment.** `AGA_WORKTREE_PATH` (the worktree), `AGA_SOURCE_CHECKOUT_PATH` (the project), `AGA_WORKTREE_BRANCH` and `AGA_TASK_ID`. Commands run in your login shell on macOS and Linux and in `cmd.exe` for Windows projects.
- **`.worktreeinclude`** (gitignore syntax): ignored files that match it, such as `.env`, are copied from the project into each new worktree. Parallel builders get the same copies.
- **Base branch.** With **Worktree** chosen on the Home project card, **from <branch>** picks the local branch the worktree starts from; the current branch is the default. Uncommitted changes only come along from the current branch.

## Requirements

- Windows 10 / 11, macOS on Apple silicon (M1 or later, preview), or Linux x64 (glibc 2.28+; Ubuntu 22.04+ / Debian 12+)
- At least one supported agent installed **and signed in**: a built-in one or a command-line agent added in Settings (see [Agents](#agents)):
  - Claude Code: the engine inside the [Claude](https://claude.ai/download) desktop app, or the `claude` CLI (on Linux, the CLI)
  - [Codex](https://openai.com/codex): the desktop app, or `npm install -g @openai/codex`
  - [Antigravity](https://antigravity.google)
  - Gemini CLI, Cursor CLI, GitHub Copilot CLI, OpenCode, Qwen Code or WorkBuddy
- Git (Git for Windows, or git inside WSL) to see changes and run automatic reviews
- Optional: Microsoft Office on Windows, or LibreOffice on macOS and Linux, for Word and PowerPoint previews (without it, `.docx` falls back to a built-in renderer)
- For the VS Code extension: VS Code 1.95 or newer (the right side bar needs 1.106 or newer), or Cursor, Windsurf or VSCodium
- To build from source: Node.js 20+ (building inside WSL or Linux works; nothing extra is needed on Windows). Packaging the VS Code extension as a `.vsix` needs Node.js 22+.

## Getting started

### Download

Get the latest build from [agentforagents.dev/download](https://agentforagents.dev/download) or [GitHub Releases](https://github.com/StudyPP/AGA/releases/latest):

- **macOS (Apple silicon, M1 or later; Intel is not supported):** `AGA-mac-arm64.dmg` (or `AGA-mac-arm64.zip`). Open it and drag AGA into Applications. AGA is not notarized, so the first time, open **System Settings → Privacy & Security** and click **Open Anyway**, or run `xattr -cr /Applications/AGA.app` once in Terminal.
- **Windows:** `AGA-win-x64.zip`. Unzip and run `AGA.exe`. The app is not code-signed, so Windows may warn on the first run.
- **Linux x64:**
  - `AGA-linux-x64.deb`: `sudo apt install ./AGA-linux-x64.deb`, then open AGA from the app menu.
  - `AGA-linux-x64.AppImage`: `chmod +x`, then run it. It needs FUSE (`fusermount`); without it, add `--appimage-extract-and-run`. On Ubuntu 23.10+ it starts without the Chromium sandbox, so the side panel opens only local pages.
  - `AGA-linux-x64.tar.gz`: extract it and run `./aga.sh`. For a sandboxed run on systems that restrict user namespaces: `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`.
- **VS Code extension:** `aga.vsix`, or install it from the extension stores; see [VS Code extension](#vs-code-extension).

Releases are built by GitHub Actions (`.github/workflows/release.yml`) whenever a `v*` tag is pushed; release notes come from `.github/release-notes.md`. See the [changelog](https://agentforagents.dev/changelog) for what changed in each version.

### macOS (preview, Apple silicon)

To build and install it on a Mac from a clone of this repo (needs Node.js 20 or later):

```bash
git clone git@github.com:StudyPP/AGA.git && cd AGA
npm install
npm run build:mac
```

`npm run build:mac` signs the app ad hoc and installs it to `/Applications/AGA.app` (set `AGA_INSTALL_DIR` for another folder), then opens it. If AGA is running, it is quit first, so after a change (or a `git pull`) the same command rebuilds and restarts it. Add `-- --dist` to make the `.dmg` and `.zip` instead, as the release workflow does.

Built on Linux or WSL, `npm run build:mac` produces an unsigned `release/AGA-mac-arm64.zip`, which needs a local signature once on the Mac:

```bash
xattr -cr /Applications/AGA.app
codesign --force --deep --sign - /Applications/AGA.app
```

On macOS, AGA looks for Claude Code inside the Claude app's data (`~/Library/Application Support/Claude/claude-code/…`), then `~/.local/bin/claude`, `~/.claude/local/claude` and `PATH`; Codex inside the Codex or ChatGPT app and its data under `~/Library/Application Support`, the VS Code extension, or on your `PATH`; Antigravity at `~/.gemini/bin/agy`. Command-line agents are found on `PATH`. Word and PowerPoint previews need LibreOffice; without it, `.docx` uses the built-in renderer.

### Linux (x64)

To build from a clone of this repo (needs Node.js 20 or later):

```bash
npm install
npm run build:linux
```

On a native Linux desktop, `npm run build:linux` installs the app to `~/.local/share/aga/app` (set `AGA_INSTALL_DIR` for another folder), adds an app-menu entry, icons and `~/.local/bin/aga`, then opens it; a running copy is quit first. Inside WSL it only builds: run `release/AGA-linux-x64/aga` under WSLg. It always leaves `release/AGA-linux-x64/`, plus `release/AGA-linux-x64.tar.gz` and (when `dpkg-deb` is installed) `release/AGA-linux-x64.deb`.

Flags (after `--`): `--deb`, `--tar` and `--appimage` build only those formats (the AppImage needs `AGA_APPIMAGE_RUNTIME` pointing at an AppImage type2 runtime file, and `mksquashfs`); `--no-install` skips the install; `--dist` builds for a release (no install, every selected format must succeed).

On Linux, AGA reads `PATH` from your login shell when it starts from the app menu, so agents installed through nvm, npm, pnpm, bun, volta or `~/.local/bin` are found. Claude Code is looked for on `PATH`, then `~/.local/bin/claude` and `~/.claude/local/claude`; Codex on `PATH`, then inside the VS Code, Cursor or Windsurf extension; Antigravity at `~/.gemini/bin/agy`, then on `PATH`. The command-line agents (`gemini`, `cursor-agent` / `agent`, `copilot`, `opencode`, `qwen`, `codebuddy` / `cbc`) are found on the login-shell `PATH`. Set `AGA_SHELL_ENV=0` to skip reading the login shell. Word and PowerPoint previews need LibreOffice. For development under WSLg, `AGA_PLATFORM=linux` makes AGA behave as on native Linux.

### Build from source

```bash
npm install
npm run build:desktop   # builds the Windows app into release/AGA-win32-x64/; inside WSL it is also copied to C:\Users\<you>\AGA
```

Set `AGA_INSTALL_DIR` (a Windows or WSL path) to copy it somewhere else, or pass `-- --no-copy` to skip the copy (as CI does).

### First run

The onboarding wizard walks through these steps on first launch.

1. Open **Settings › Agents** and click **Test connection** for each agent (or **Sign in** if it isn't signed in yet).
2. Claude on Windows and macOS: the desktop app's sign-in is not shared with its bundled engine. Run that `claude` executable (its path is shown in Settings) once in a terminal and type `/login`. On Linux, sign in with the `claude` CLI.
3. Pick or create a project in the sidebar. On Windows, keep it on a Windows drive such as `C:`, or open a WSL or SSH project.

### Try a workflow

Type one of these into the input box of a project. The detected flow shows above the box before anything runs; while it runs, the relay rail marks the step in progress, and ‹ n › switches between runs of a flow in the same task.

```text
Add keyboard shortcuts: Space starts or pauses the timer and R resets it, then have Claude review it
```
```text
Plan with opus first, then Codex adds a dark mode toggle in fast mode; afterwards Sonnet reviews it, fix and repeat until it passes
```
```text
I want to add a settings page but haven't decided between a modal and a separate page — don't start yet, ask me which
```

## VS Code extension

AGA also comes as a VS Code extension, **AGA - Agent for Agents** (`agentforagents.aga`). It is the same AGA as a side-bar chat: the same agents, flows, reviews, approvals and settings, next to your code.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/vscode-workflow.png" alt="A flow running in the VS Code side bar: Opus plans, Gemini reviews the plan, Codex builds, Sonnet reviews; the diff is open in the editor" /></td>
<td width="50%"><img src="docs/screenshots/vscode-review.png" alt="AGA in the VS Code side bar: Claude Code reviewed the change Codex built; each comment can be sent back to Codex" /></td>
</tr>
<tr>
<td align="center">A flow running in the side bar, next to the diff</td>
<td align="center">Review comments, each one can go back to Codex</td>
</tr>
</table>

### Install

- **VS Code:** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=agentforagents.aga), or search for *AGA - Agent for Agents* in the Extensions view.
- **Cursor, Windsurf, VSCodium:** from [Open VSX](https://open-vsx.org/extension/agentforagents/aga), or search for *AGA - Agent for Agents* in the editor's Extensions view.
- **From a release:** download [`aga.vsix`](https://github.com/StudyPP/AGA/releases/latest/download/aga.vsix) from GitHub Releases, then run **Extensions: Install from VSIX…** (or `code --install-extension aga.vsix` in VS Code; Cursor, Windsurf and VSCodium have their own `cursor`, `windsurf` and `codium` commands).

It needs VS Code 1.95 or newer.

### First steps

1. Install at least one agent and sign in to it (see [Agents](#agents)).
2. Open a folder and trust it. AGA stays off in Restricted Mode (untrusted folders), because agents can change files and run commands.
3. Click the AGA icon at the top right of the editor (shown when a file is open), or run **AGA: Open AGA Side Bar** from the Command Palette. AGA opens in the right side bar; **AGA: Move to Left Side Bar** moves it. The right side bar needs VS Code 1.106 or newer; older versions and Cursor use the left one.
4. Run **AGA: Open Settings** and click **Test connection** for each agent under **Agents**.

### How it differs from the desktop app

- **Chat in the side bar, pages in editor tabs.** Flows, Settings, Usage and Plugins open as editor tabs.
- **VS Code does the rest.** Changed files open in the editor, and a VS Code notification says when a task finishes, fails or needs an answer. The extension has no terminal, Git view or browser of its own; use VS Code's.
- **It looks like VS Code.** AGA follows your VS Code colour theme, font and font size, in light, dark and high-contrast themes, and switches when you change them. To use one of AGA's own themes instead, change **Settings › Appearance › Theme**.
- **Data folder.** The desktop app and the extension both keep their data in `~/.aga`, and **only one AGA can use a data folder at a time**. To run both, give the extension its own folder in the `aga.dataFolder` setting. Changing it does not move existing data, and it applies after AGA restarts: reload the VS Code window that started it.
- **WSL and SSH windows.** In a remote window, AGA runs on that machine: the agents must be installed and signed in there, its data folder is the `~/.aga` on that machine, and it works only with folders there.

### Settings

| Setting | What it does |
|---|---|
| `aga.sidebarLocation` | Right or left side bar. The right one needs VS Code 1.106 or newer; older versions and Cursor use the left. |
| `aga.editorTitleButton` | Show the AGA button at the top right of the editor. |
| `aga.dataFolder` | Where AGA keeps its data, as a full path. Empty means `~/.aga`. |

Everything else is under **AGA: Open Settings**. If something goes wrong, **AGA: Show Log** shows what the extension did.

## Keyboard shortcuts

Mod is ⌘ on a Mac and Ctrl on Windows and Linux. Most shortcuts can be changed in **Settings › Keyboard shortcuts**; Go to task, Commit and zoom are fixed.

| Action | Keys |
|---|---|
| New task | Mod+N |
| Go to task 1–9 | Mod+1–9 |
| Next / previous task | Ctrl+Tab / Ctrl+Shift+Tab |
| Back / forward | Mod+[ / Mod+] |
| Open Flows | Mod+Shift+F |
| Open model picker | Ctrl+Shift+M |
| Previous / next flow step (in a running flow) | [ / ] |
| Toggle side panel | Mod+J |
| Toggle terminal | Ctrl+` |
| Commit (in the Git panel) | Mod+Enter |
| Toggle sidebar | Mod+B |
| Open folder | Mod+O |
| Open settings | Mod+, |
| All keyboard shortcuts | Mod+/ |

## How it works

| Agent | Engine (Windows) | Driven with | Resume |
|---|---|---|---|
| Claude Code | `%LOCALAPPDATA%\Claude-Data\…\claude-code\<version>\…\claude.exe` | `claude -p --output-format stream-json` | `--resume` |
| Codex | `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe` | `codex app-server` (JSON-RPC, same as the Codex desktop app) | `thread/resume` |
| Antigravity | `%USERPROFILE%\.gemini\bin\agy.exe` | `agy -p --output-format stream-json` | `--conversation` |
| Command-line agents (Gemini CLI, Cursor, Copilot, OpenCode, Qwen, WorkBuddy) | their own CLI on `PATH` | their own CLI, run headless; its output is the reply | per agent |

<details>
<summary>Approval levels</summary>

| | Ask for approval | Approve for me | Full access |
|---|---|---|---|
| Claude Code | `acceptEdits` (edits files, runs no commands) | `auto` | `bypassPermissions` |
| Codex | writable sandbox, asks in the chat when it needs more | writable sandbox, Codex auto-reviews risk | unrestricted |
| Antigravity | `accept-edits` | default auto mode | `--dangerously-skip-permissions` |

Command-line agents don't map to these levels: write steps run with their own auto-approve flags (Gemini CLI and Qwen Code `--approval-mode yolo`, Cursor `--force`, Copilot `--allow-all-tools`, WorkBuddy `-y`), and read-only steps run in their plan or default mode (Copilot with write and shell tools denied).

Reviews and side-by-side questions are always read-only.
</details>

<details>
<summary>Usage, fast mode, Ultracode and extra instructions</summary>

| | Limits | Per-run usage |
|---|---|---|
| Claude Code | `claude -p -- /usage` (no model call) and `rate_limit_event` during runs | tokens and `total_cost_usd` in the result |
| Codex | app-server `account/rateLimits/read` and `account/rateLimits/updated` | `thread/tokenUsage/updated` |
| Antigravity | `agy usage --json` (reports the fraction remaining) | `usage` in the result |

Command-line agents report no account limits.

- **Fast mode:** Codex gets `serviceTier: "priority"` (or `"default"` when switched off, since `config.toml` may turn it on). Claude gets `--settings {"fastMode":…}` per run; this needs extra usage enabled on the account. Antigravity has no fast mode. Command-line agents get the model and, where it applies, the effort (WorkBuddy passes `--effort` only when the chosen model supports it).
- **Ultracode:** Claude Code gets `--settings {"ultracode":true}`. It needs no extra usage but uses many more tokens.
- **Extra instructions** (which step an agent owns, how to ask questions): Claude uses `--append-system-prompt`, Codex uses `developerInstructions`, and Antigravity gets them in front of the task.
- **Projects:** Codex projects are created with the app-server's `project/create` and threads start with `projectId`. Antigravity projects are `~/.gemini/config/projects/<id>.json` files and runs use `agy --project <id>`. Claude has no project list; `claude://resume?session=<id>` imports a session.
- **Cost:** every step and every review loop is a normal run on that agent's own plan, so a three-step flow with one retry uses about what four separate prompts would. AGA adds no fee of its own. Draw it uses Claude Haiku by default (Settings › Canvas).
</details>

<details>
<summary>Managing plugins, skills and MCP</summary>

AGA uses each app's official commands where they exist, and otherwise edits the config file after backing it up to `~/.aga/backups`.

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Plugin on / off / remove | `claude plugin …` | edit `config.toml` / `codex plugin remove` | `agy plugin …` |
| MCP on / off | not supported | edit `config.toml` | `agy mcp enable/disable` |
| MCP remove | `claude mcp remove` | `codex mcp remove` | `agy mcp remove` |
| Skills | only user-installed skills can be removed; they move to `~/.aga/trash` and can be restored | same | same |

Built-in, synced and remote-plugin items are read-only. `env`, `headers` and other fields that may hold secrets are stripped when MCP configs are read.
</details>

## Development

Want to help? Start with [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm start           # run in the browser without packaging
npm run dev         # same, with hot reload
npm run build       # build the UI only (vite)
npm test            # unit and flow tests (fake engines, no real agent calls)
npm run typecheck
python3 scripts/render-icon.py   # re-render the icons from build/icon.svg (navy, app icon) and build/icon-light.svg (white)
npm run build:vscode             # build the VS Code extension into dist/vscode
npm run build:vscode -- --vsix   # also package it as release/aga.vsix (needs Node.js 22+)
```

To try the extension, open this repository in VS Code, pick **AGA: Run VS Code Extension** under Run and Debug and press F5: it builds the extension and opens an Extension Development Host window with it installed.

```
electron/  desktop shell (main process, preload)
server/    local service: engine adapters, orchestration (flows, loops, parallel builders, questions), prompts passed between agents, usage, plugins, file preview, WSL and SSH, terminal (pty.ts, terminals.ts, terminal-ws.ts), git (git.ts, gitops.ts), project import, diagnostics, icons
shared/    types shared with the UI; agents.ts (agent catalog), router.ts (task routing), flow.ts (canvas ⇄ steps), steps.ts, roles.ts, git.ts, gitPrompt.ts, modelSwitch.ts
web/       UI (React + Vite)
vscode/    VS Code extension: extension.ts (side bar, editor tabs, notifications), server-main.ts (starts the local service), manifest and store page
scripts/   packaging (build-desktop.mjs, linux-package.mjs, build-vscode.mjs) and icon rendering
test/      tests, including fake engines
spike/     the original feasibility scripts
```

## Known limitations

- Only Codex can ask for approval inside AGA; Claude Code and Antigravity follow the chosen approval level.
- Parallel builders each work in their own git worktree. When the project is not a git repository, has no commits yet, or is on WSL or a remote host, they run one after another instead.
- Only Claude Code, Codex and Antigravity report account limits; the command-line agents do not.
- SSH projects need key-based sign-in, and each agent must be installed and signed in on the remote host.
- “Open in desktop app” supports Claude (`claude://` link) and Antigravity (opens the folder); Codex sessions already show up in the Codex app.
- WSL agents have their own sign-ins: run each one once in a WSL terminal to sign in. Claude Code uses the copy the Claude desktop app deploys to WSL; Codex uses `codex` on the PATH or the one bundled with the VS Code extension.
- The VS Code extension has no terminal, Git view or browser of its own (VS Code has them), and it stays off in untrusted folders.
- Only one AGA can use a data folder at a time. To run the desktop app and the VS Code extension together, set `aga.dataFolder` so the extension uses its own folder.
- Builds are not code-signed for Windows (Windows may warn on first run) or notarized for macOS, and macOS is an Apple silicon preview.

## Contact

Questions or feedback? Email [hi@agentforagents.dev](mailto:hi@agentforagents.dev). Bugs and feature requests go to [Issues](https://github.com/StudyPP/AGA/issues); please report security problems privately by email (see [SECURITY.md](SECURITY.md)).

## Disclaimer

- AGA is an independent open-source project by StudyPP. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Google, Anysphere (the maker of Cursor), GitHub, SST (the team behind OpenCode), Alibaba (the maker of Qwen Code), Tencent (the maker of WorkBuddy), Microsoft (the maker of Visual Studio Code), or any other agent or editor vendor.
- Claude Code, Codex, Antigravity and other agents' names and logos, including Claude, ChatGPT, Gemini, Cursor, GitHub Copilot, OpenCode, Qwen and WorkBuddy, and model names such as Opus, Sonnet, GPT and Gemini, are trademarks of their respective owners. They appear in AGA only to identify the software AGA works with, and do not imply any partnership or endorsement.
- AGA launches only software you have installed yourself, signed in with your own accounts, and your use of it is subject to those products' own terms. AGA never asks for your passwords and keeps no sign-ins; each agent keeps its own. If you give an agent you added yourself environment variables (for example an API key), they are saved in plain text in AGA's data folder (`~/.aga/state.json`). AGA has no server of its own that your requests pass through.
- Acknowledgements: many of AGA's features and interface ideas are inspired mainly by Codex and Claude, with a few ideas from Orca and T3 Code. AGA is not affiliated with those projects either.
- Apple and macOS are trademarks of Apple Inc. Windows, Visual Studio Code, VS Code and Visual Studio Marketplace are trademarks of Microsoft Corporation. Linux is the registered trademark of Linus Torvalds. Windsurf, VSCodium, Open VSX and other product names belong to their respective owners.

## License

AGA is free, open-source software by StudyPP, released under the [MIT](LICENSE) licence. Every download (the desktop packages and the `.vsix`) includes `THIRD_PARTY_NOTICES.txt`, which lists the open-source components it bundles and their licences.
