# Changelog

The extension has the same version number as AGA. The full list of changes is in the [AGA changelog](https://agentforagents.dev/changelog).

## 0.8.9

- Import this folder's past Claude Code, Codex and Antigravity sessions from the task menu, the home page or the command palette
- The task list shows which agents each task used; a past session shows the app it came from (switch in Settings › Appearance)
- Switching agents in a task hands over the earlier conversation, so another agent can pick up where the last one stopped
- After an update, the new copy replaces the AGA service an older copy left running in another window (when no task is running there), and open AGA pages reload
- Settings › Agents shows the agents installed inside WSL, with their sign-in state, Test connection and Sign in
- Antigravity no longer hangs waiting for a browser sign-in: AGA asks first and offers a terminal to sign in
- The editor title button and the activity bar icon are redrawn

## First release

- AGA in the VS Code side bar: chat with one agent, ask several at once, or run a flow
- Flows, usage, plugins and settings open in editor tabs
- Changed files open in the editor; finished, failed and waiting tasks show a VS Code notification
- Works in local, WSL and SSH windows
- Follows your VS Code colour theme, font and font size, including light, dark and high-contrast themes. Settings › Appearance › Theme switches back to AGA's own look
