<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="build/icon.png"><img src="build/icon-light.png" width="96" alt="AGA logo" /></picture>

# AGA · Agent for Agents

**Workflows for the coding agents already on your computer. Claude Code, Codex and Antigravity plan, build and review each other's work in one desktop app, looping until the review passes.**

English · [简体中文](README.zh-CN.md)

![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![Version](https://img.shields.io/badge/version-0.8.3-002FA7)
![License](https://img.shields.io/badge/license-MIT-yellow)

<img src="docs/screenshots/main-en.png" alt="AGA running a four-step workflow: Opus plans, Antigravity checks the plan, Codex builds, Sonnet reviews; the changes are on the right" width="900" />

</div>

## Why

Many people already use several AI coding agents and have them check each other's work, but that means juggling three apps and copy-pasting plans, diffs and review notes between them. AGA turns that habit into a **workflow**: you say who plans, who builds and who reviews, and AGA passes the work along, step by step, until the review passes.

- **No API keys, no subscription proxying.** AGA starts the engines that ship with the desktop apps you have installed and reuses their own sign-ins. It stores no accounts or keys.
- **Fully local.** The UI and its service run on your machine; task history lives in `~/.aga/state.json`.
- **Lightweight app, heavyweight engines.** AGA itself is a thin shell; the real work is done by the official engines.

## Workflows

A workflow is a short chain of steps. Each step is one agent (and, if you like, one model, effort level and fast mode) with one role:

| Role | What the agent does | What AGA hands to the next step |
|---|---|---|
| **Plan** | Reads the code and writes a plan; does not edit files | The plan, so the builder follows it (or reviews it first) |
| **Work** | Edits files, runs commands, answers | The task and the resulting `git diff` |
| **Review** | Read-only. Returns a verdict (`pass` / `changes`) and comments marked *must fix* or *suggestion*, each tied to a file and line | Open comments go back to the step the loop points to |

<p align="center"><img src="docs/screenshots/flow-en.png" alt="A flow on the AGA canvas: Claude Code (Opus) plans, Antigravity reviews the plan, Codex builds in fast mode, Claude Code (Sonnet) reviews and sends it back to Codex if it fails" width="900" /></p>

A real flow from AGA's canvas: Opus plans with high effort, Antigravity (Gemini) checks the plan, Codex builds in fast mode, and Sonnet reviews the code, sending it back to Codex if the review fails (up to 2 times). The screenshot at the top is a task that ran this flow.

### Three ways to start one

1. **Just say it.** Write the split into your message — *“plan with opus first, then Codex implements it, Claude reviews, repeat until it passes”*. AGA recognizes agents, model names (`opus`, `sonnet`, `gpt-5.5`, …), order words (*then, after that, finally*), *fast*, and *until it passes*. The detected flow is shown above the input box before anything runs; send it as is, ignore it and send to one agent, or open it in the canvas.
2. **Draw it.** On the **Flows** page, drag the apps onto a canvas. Frames set the role (plan / work / review), lines set the order, and a line back to an earlier node is the loop taken when a review fails. Right-click a node for its model, effort and fast mode. Or describe the flow in one sentence and click **Draw it**: rules draw it instantly and an AI (Claude Haiku, read-only) refines it.
3. **Reuse it.** Flows are saved and named after their steps (*“Sonnet plans → Codex builds → Claude reviews ↻2”*). Pick one from **Saved flows** above the input box, or click **Start a task with this flow**.

The everyday case needs none of this: pick one agent to do the work and a second one to review. Review is a one-click toggle for light tasks, and AGA remembers your choice.

### What happens while it runs

- **Each agent knows its part.** AGA tells every agent which step is theirs and what comes after, so Claude does not go looking for Codex on its own, and the reviewer does not start rewriting the code.
- **Plans travel with the task.** If a different agent builds than plans, the plan is handed over in full; if the same agent does both, it continues in its own session.
- **Reviews see the real change.** The reviewer gets the task and the `git diff`. When there is no diff (a plan, or a folder that is not a git repository) it reviews the previous step's output instead.
- **Loops stop on their own.** On `changes`, open comments go back to the step the loop points to — the builder fixes the code, a planner revises the plan — and the review runs again. Max loops (0–5) is set per flow or in Settings.
- **You stay in charge of comments.** Without a loop, each review comment is a card you can send back to be fixed or dismiss, one by one, and ask the reviewer to review again after the fixes.
- **Agents can ask you.** When an agent needs a decision, it asks with clickable options. The flow pauses there and continues from the same step once you answer.
- **Everything stays in one session per agent.** Each agent keeps its own conversation across steps and loops, and Codex sessions appear in the Codex desktop app.

### Side-by-side

For questions rather than changes, ask all three agents the same thing (read-only), let them read and critique each other's answers, then pick one plan and have that agent carry it out, with a review afterwards.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/flows-en.png" alt="Flows page" /></td>
<td width="50%"><img src="docs/screenshots/usage-en.png" alt="Usage page" /></td>
</tr>
<tr>
<td align="center">Flows: drag, connect, or describe a flow in one sentence</td>
<td align="center">Usage: limits reported by each app</td>
</tr>
</table>

## Everything else

| | |
|---|---|
| **Models, effort, fast** | Per agent, and per step in a flow. Claude's model list is read from the installed CLI. Settings decide which models and effort levels the picker shows; ⚡ toggles fast mode. |
| **Approvals** | Ask / Approve for me / Full access. Actions Codex needs approved show up in the chat for you to allow or deny. Reviews and side-by-side questions are always read-only. |
| **Usage** | Rings in the sidebar show how much of each app's limit is used; click one for its 5-hour and weekly windows and reset times, or open the **Usage** page for AGA's totals of tokens, cost and time. Limits are read without calling a model. Codex's free “full limit resets” can be used from here. |
| **Side panel** | Changes with inline review comments; previews for PDF, Word, PowerPoint, Excel, Markdown, images, CSV, HTML and code; a web preview. Files mentioned in replies are clickable. |
| **Files and editing** | Files an agent creates show up as cards in the chat. The **Files** button opens a project tree that marks new and modified files. Edit Markdown, LaTeX, code, CSV and other text files in the panel with a live preview and Ctrl+S. |
| **Annotations** | Select text in a PDF, Office document, Markdown or code file and comment on it; comments are sent to the agent with your next message. |
| **Attachments** | The + button, Ctrl+V for screenshots, or drag and drop. Claude Code and Codex see images directly. |
| **Chat** | Code blocks show their language and a copy button; hover your own message to edit or copy it. After a run the agent suggests a next message — press Tab in the empty input box to use it. Sessions are titled by the agent after what is being done. |
| **Tasks** | Right-click a task to pin, rename, duplicate or open it in an agent's desktop app. A duplicate forks each agent's session, so both copies keep the full context. |
| **Plugins** | The plugins, skills and MCP servers of all three apps in one list, labeled by owner; enable, disable or remove them. |
| **Projects** | Create a project folder (optionally `git init`) or add an existing one; the same project is created in Codex and Antigravity and AGA's sessions are filed under it. |
| **WSL projects** | For a project inside WSL (`\\wsl.localhost\<distro>\…`), AGA runs the Linux Claude Code, Codex and Antigravity in that distro, so agents use WSL's git, python and npm. |
| **SSH projects** | Add an SSH connection (your `~/.ssh/config`, keys and ssh-agent; key sign-in only) and keep projects on a remote machine. The agents installed there run there, and git, the file tree, previews, editing and attachments go over ssh. **Test connection** shows which agents the host has. |
| **Look and feel** | Light / dark / system theme, font size, Ctrl +/- zoom, English / 简体中文. |

## Requirements

- Windows 10 / 11, macOS on Apple silicon (preview), or Linux x64 (glibc 2.28+; Ubuntu 22.04+ / Debian 12+)
- At least one of these desktop apps installed **and signed in**:
  - [Claude](https://claude.ai/download) (Claude Code engine)
  - [Codex](https://openai.com/codex)
  - [Antigravity](https://antigravity.google)
- Git (Git for Windows, or git inside WSL) to see changes and run automatic reviews
- Optional: Microsoft Office, for Word and PowerPoint previews (converted to PDF by Office itself; without it, `.docx` falls back to a built-in renderer)
- To build from source: Node.js 20+ (building inside WSL or Linux works; nothing extra is needed on Windows)

## Getting started

### Download

Get the latest build from [Releases](https://github.com/StudyPP/AGA/releases/latest):

- **macOS (Apple silicon):** `AGA-mac-arm64.dmg`. Open it and drag AGA into Applications. AGA is not notarized, so the first time, open **System Settings → Privacy & Security** and click **Open Anyway**.
- **Windows:** `AGA-win-x64.zip`. Unzip and run `AGA.exe`.
- **Linux x64:** `AGA-linux-x64.deb` (`sudo apt install ./AGA-linux-x64.deb`), `AGA-linux-x64.AppImage` (`chmod +x`, then run it; needs FUSE) or `AGA-linux-x64.tar.gz` (extract and run `./aga.sh`).

Releases are built by GitHub Actions (`.github/workflows/release.yml`) whenever a `v*` tag is pushed.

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

On macOS, AGA looks for Claude Code inside the Claude app's data (`~/Library/Application Support/Claude/claude-code/…`), Codex inside the Codex or ChatGPT app (or on your `PATH`), and Antigravity at `~/.gemini/bin/agy`. Word and PowerPoint previews need LibreOffice; without it, `.docx` uses the built-in renderer.

### Linux (x64)

To build from a clone of this repo (needs Node.js 20 or later):

```bash
npm install
npm run build:linux
```

On a native Linux desktop, `npm run build:linux` installs the app to `~/.local/share/aga/app` (set `AGA_INSTALL_DIR` for another folder), adds an app-menu entry, icons and `~/.local/bin/aga`, then opens it; a running copy is quit first. Inside WSL it only builds: run `release/AGA-linux-x64/aga` under WSLg. It always leaves `release/AGA-linux-x64/`, plus `release/AGA-linux-x64.tar.gz` and (when `dpkg-deb` is installed) `release/AGA-linux-x64.deb`.

Flags (after `--`): `--deb`, `--tar` and `--appimage` build only those formats (the AppImage needs `AGA_APPIMAGE_RUNTIME` pointing at an AppImage type2 runtime file, and `mksquashfs`); `--no-install` skips the install; `--dist` builds for a release (no install, every selected format must succeed).

On Linux, AGA reads `PATH` from your login shell when it starts from the app menu, so agents installed through nvm, npm, pnpm, bun, volta or `~/.local/bin` are found. Claude Code is looked for on `PATH`, then `~/.local/bin/claude` and `~/.claude/local/claude`; Codex on `PATH`, then inside the VS Code, Cursor or Windsurf extension; Antigravity at `~/.gemini/bin/agy`, then on `PATH`. Set `AGA_SHELL_ENV=0` to skip reading the login shell. Word and PowerPoint previews need LibreOffice. For development under WSLg, `AGA_PLATFORM=linux` makes AGA behave as on native Linux.

### Build from source

```bash
npm install
npm run build:desktop   # builds the Windows app; inside WSL it is copied to C:\Users\<you>\AGA
```

Set `AGA_INSTALL_DIR` (a Windows or WSL path) to copy it somewhere else.

### First run

1. Open **Settings** and click **Test connection** for each agent.
2. Claude only: the desktop app's sign-in is not shared with its bundled engine. Run that `claude.exe` (its path is shown in Settings) once in a terminal and type `/login`.
3. Pick or create a project in the sidebar — keep it on a Windows drive such as `C:`.

### Try a workflow

```text
Add keyboard shortcuts: Space starts or pauses the timer and R resets it, then have Claude review it
```
```text
Plan with opus first, then Codex adds a dark mode toggle in fast mode; afterwards Sonnet reviews it, fix and repeat until it passes
```
```text
I want to add a settings page but haven't decided between a modal and a separate page — don't start yet, ask me which
```

## How it works

| Agent | Engine (Windows) | Driven with | Resume |
|---|---|---|---|
| Claude Code | `%LOCALAPPDATA%\Claude-Data\…\claude-code\<version>\…\claude.exe` | `claude -p --output-format stream-json` | `--resume` |
| Codex | `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe` | `codex app-server` (JSON-RPC, same as the Codex desktop app) | `thread/resume` |
| Antigravity | `%USERPROFILE%\.gemini\bin\agy.exe` | `agy -p --output-format stream-json` | `--conversation` |

<details>
<summary>Approval levels</summary>

| | Ask | Approve for me | Full access |
|---|---|---|---|
| Claude Code | `acceptEdits` (edits files, runs no commands) | `auto` | `bypassPermissions` |
| Codex | writable sandbox, asks in the chat when it needs more | writable sandbox, Codex auto-reviews risk | unrestricted |
| Antigravity | `accept-edits` | default auto mode | `--dangerously-skip-permissions` |

Reviews and “Ask all three” are always read-only.
</details>

<details>
<summary>Usage, fast mode and extra instructions</summary>

| | Limits | Per-run usage |
|---|---|---|
| Claude Code | `claude -p -- /usage` (no model call) and `rate_limit_event` during runs | tokens and `total_cost_usd` in the result |
| Codex | app-server `account/rateLimits/read` and `account/rateLimits/updated` | `thread/tokenUsage/updated` |
| Antigravity | `agy usage --json` (reports the fraction remaining) | `usage` in the result |

- **Fast mode:** Codex gets `serviceTier: "priority"` (or `"default"` when switched off, since `config.toml` may turn it on). Claude gets `--settings {"fastMode":…}` per run; this needs extra usage enabled on the account. Antigravity has no fast mode.
- **Extra instructions** (which step an agent owns, how to ask questions): Claude uses `--append-system-prompt`, Codex uses `developerInstructions`, and Antigravity gets them in front of the task.
- **Projects:** Codex projects are created with the app-server's `project/create` and threads start with `projectId`. Antigravity projects are `~/.gemini/config/projects/<id>.json` files and runs use `agy --project <id>`. Claude has no project list; `claude://resume?session=<id>` imports a session.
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

```bash
npm start           # run in the browser without packaging
npm run dev         # same, with hot reload
npm test            # unit and flow tests (fake engines, no real agent calls)
npm run typecheck
python3 scripts/render-icon.py   # re-render the icons from build/icon.svg (navy, app icon) and build/icon-light.svg (white)
```

```
electron/  desktop shell (main process, preload)
server/    local service: engine adapters, orchestration (flows, loops, questions), prompts passed between agents, usage, plugins, file preview, WSL and SSH, icons
shared/    types shared with the UI; router.ts (task routing), flow.ts (canvas ⇄ steps)
web/       UI (React + Vite)
scripts/   packaging and icon rendering
test/      tests, including fake engines
spike/     the original feasibility scripts
```

## Known limitations

- Only Codex can ask for approval inside AGA; Claude Code and Antigravity follow the chosen approval level.
- No built-in terminal.
- Flows run one step after another; parallel branches are not supported yet.
- SSH projects need key-based sign-in, and each agent must be installed and signed in on the remote host.
- “Open in desktop app” supports Claude (`claude://` link) and Antigravity (opens the folder); Codex sessions already show up in the Codex app.
- WSL agents have their own sign-ins: run each one once in a WSL terminal to sign in. Claude Code uses the copy the Claude desktop app deploys to WSL; Codex uses `codex` on the PATH or the one bundled with the VS Code extension.
- The app is not code-signed, so Windows may warn on first run.

## Disclaimer

AGA is an independent project and is not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude, Codex and Antigravity are trademarks of their respective owners. AGA only launches software you have installed yourself, under your own accounts and their terms.

## License

[MIT](LICENSE)
