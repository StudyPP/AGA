# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue: use **Report a vulnerability** on this repository's [Security tab](https://github.com/StudyPP/AGA/security/advisories/new), or email [hi@agentforagents.dev](mailto:hi@agentforagents.dev). 中文也可以。

Helpful to include:

- the AGA version and your system (**Settings › About › Diagnostics** copies both)
- what an attacker could do, and the steps to reproduce it
- whether it is already public anywhere

Please leave out real tokens, passwords and private code. AGA is a small project, so a reply may take a few days. Once a fix is released we will credit you in the release notes, unless you prefer not to be named.

## Supported versions

Only the [latest release](https://github.com/StudyPP/AGA/releases/latest) gets security fixes.

## What AGA protects

AGA is a local app: a service on your computer and a window that talks to it. These are meant to hold, and a way around any of them is a vulnerability:

- The service listens on `127.0.0.1` only.
- API requests must be addressed to `localhost` or `127.0.0.1` on AGA's own port. Requests that change something must also come from AGA's own page, so other websites and other local pages can't send them.
- The terminal, Git, worktree and agent-setup APIs also need a token that is new each time AGA starts.
- Read-only steps, such as reviews and side-by-side questions, must not change your files.
- Commands in a repository's `aga.json` don't run until you allow them, and AGA asks again when they change.
- Sign-ins stay with each agent. AGA does not ask for, store or show your passwords or Claude Code token, and values in MCP `env` and `headers` are removed when AGA reads those configs.

## What is outside AGA's control

- **Agents run with your permissions.** With **Full access**, and for command-line agents that run with their own auto-approve flags, an agent can do anything your user account can. See [Approval levels](README.md#how-it-works).
- **Untrusted projects.** Files in a project can try to steer an agent (prompt injection). Use a stricter approval level for code you don't trust.
- **Other programs running as your user** can read AGA's data folder (`~/.aga`) and use its local service.
- **Problems in an agent itself** (Claude Code, Codex, Antigravity and others) should go to its vendor.
