<div align="center">

<img src="build/icon.png" width="96" alt="AGA logo" />

# AGA · Agent for Agents

**One desktop entry point for the coding agents already on your computer — Claude Code, Codex and Antigravity — so they can plan, build and review each other's work.**

English · [简体中文](README.zh-CN.md)

![Platform](https://img.shields.io/badge/platform-Windows-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![Version](https://img.shields.io/badge/version-0.6.0-7c3aed)

<img src="docs/screenshots/task-en.png" alt="A task: Claude Code writes the file, Codex reviews it, the result is previewed on the right" width="900" />

</div>

## Why

Many people already use several AI coding agents and have them check each other's work, but that means juggling three apps and copy-pasting between them. AGA puts them behind one chat:

- **No API keys, no subscription proxying.** AGA starts the engines that ship with the desktop apps you have installed and reuses their own sign-ins. It stores no accounts or keys.
- **Fully local.** The UI and its service run on your machine; task history lives in `~/.aga/state.json`.
- **Lightweight app, heavyweight engines.** AGA itself is a thin shell; the real work is done by the official engines.

## Features

| | |
|---|---|
| **Do → review → fix** | One agent edits the code; when it finishes, the task and the `git diff` go to another agent for a read-only review. You decide, comment by comment, what goes back to be fixed. Review is a one-click toggle for light tasks, and AGA remembers your choice. |
| **Task routing** | Write “…then have Codex review it” or “plan with opus first” and AGA hands each step to that agent, telling each one which step is theirs — so Claude doesn't go looking for Codex itself. The detected split is shown above the input box; ignore it or open it in the canvas. |
| **Flow canvas** | Drag the three apps onto a canvas. Frames decide the role (plan / work / review), lines decide the order, and a line back to an earlier node loops when a review fails. Right-click a node for model, effort and fast mode — or describe the flow in one sentence and let AGA draw it. Flows are named after their steps, such as “Sonnet plans → Codex builds → Claude reviews ↻2”. |
| **Agent questions** | When an agent needs a decision it asks with clickable options; the flow pauses and continues from that step once you answer. |
| **Usage** | Each app's own limits and reset times (read without calling a model), plus AGA's totals for tokens, cost and time. Codex's free “full limit resets” can be used from here. |
| **Side-by-side** | Ask all three the same question (read-only), let them read each other's answers, then pick one plan to carry out. |
| **Models, effort, fast** | Per agent. Settings decide which models and effort levels the picker shows. The ⚡ button toggles fast mode. |
| **Approvals** | Ask / Approve for me / Full access. Actions Codex needs approved show up in the chat for you to allow or deny. |
| **Side panel** | Changes with inline review comments; previews for PDF, Word, PowerPoint, Excel, Markdown, images, CSV, HTML and code; a web preview. Files mentioned in replies are clickable. The sidebar and the panel can be resized. |
| **Files** | Files an agent creates show up as cards in the chat, with Open in AGA, open with the default app, show in folder or copy path. The **Files** button opens a project tree that marks new and modified files, with filter, expand all and collapse all. |
| **Editing** | Edit Markdown, LaTeX, code, CSV and other text files in the panel, with a live preview next to the editor and Ctrl+S to save. AGA warns before overwriting a file that changed on disk. Word and PowerPoint files open in Office and the preview refreshes when you come back. |
| **Attachments** | The + button uploads files and photos, Ctrl+V pastes screenshots, and files can be dropped on the input box. Claude Code and Codex see images directly; other files are saved in the project (git-ignored) for the agent to open. |
| **Session titles** | The agent names each session after what is being done, instead of showing the first words of your message. |
| **Next step** | After a run, the agent suggests one short next message; press Tab in the empty input box to use it. |
| **Annotations** | Select text in a PDF, Office document, Markdown or code file and type a comment in the small box that appears next to it. Comments are highlighted on the page and sent to the agent with your next message, Codex-style. |
| **Plugins** | The plugins, skills and MCP servers of all three apps in one list, labeled by owner; enable, disable or remove them. |
| **Projects** | Create a project folder (optionally `git init`) or add an existing one. The same project is created in Codex and Antigravity and AGA's sessions are filed under it. The Codex app's sidebar only lists projects created in the app, so “Create in Codex” opens it with the path copied; once you create the project there, AGA links it and moves its Codex sessions in (can be turned off in Settings); Claude groups sessions by folder, and “Open in Claude” imports a session into the desktop app. |
| **Codex history** | Codex is driven through its app-server protocol, so AGA's Codex sessions appear in the Codex desktop app. |

Light / dark / system theme · English / 简体中文.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/flows-en.png" alt="Flow canvas" /></td>
<td width="50%"><img src="docs/screenshots/usage-en.png" alt="Usage page" /></td>
</tr>
<tr>
<td align="center">Flow canvas: plan → do → review, looping on failure</td>
<td align="center">Usage: limits reported by each app</td>
</tr>
</table>

## Requirements

- Windows 10 / 11
- At least one of these desktop apps installed **and signed in**:
  - [Claude](https://claude.ai/download) (Claude Code engine)
  - [Codex](https://openai.com/codex)
  - [Antigravity](https://antigravity.google)
- Git (Git for Windows, or git inside WSL) to see changes and run automatic reviews
- Optional: Microsoft Office, for Word and PowerPoint previews (converted to PDF by Office itself; without it, `.docx` falls back to a built-in renderer)
- To build from source: Node.js 20+ (building inside WSL or Linux works; nothing extra is needed on Windows)

## Getting started

### Run the packaged app

Double-click `AGA.exe` in the folder produced by the build (by default `C:\Users\<you>\AGA\`).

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

### Try it

```text
Write poems.html that shows the poems in the .md file as cards, then have Codex evaluate it
```
```text
Plan with sonnet, then Codex implements a dark-mode toggle; afterwards Claude reviews it, fix and repeat until it passes
```
```text
I want to add a README but haven't decided between Chinese and English — don't start yet, ask me which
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
python3 scripts/render-icon.py   # re-render the app icon from build/icon.svg
```

```
electron/  desktop shell (main process, preload)
server/    local service: engine adapters, orchestration (flows, loops, questions), usage, plugins, file preview, icons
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
- “Open in desktop app” supports Claude (`claude://` link) and Antigravity (opens the folder); Codex sessions already show up in the Codex app.
- Projects inside the WSL file system are blocked for Antigravity: from there it can't find its sign-in and would open a browser sign-in page.
- The app is not code-signed, so Windows may warn on first run.

## Disclaimer

AGA is an independent project and is not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude, Codex and Antigravity are trademarks of their respective owners. AGA only launches software you have installed yourself, under your own accounts and their terms.
