# Contributing to AGA

Bug reports, ideas and pull requests are welcome, in English or Chinese. 欢迎用中文提 issue 和 PR。

Found a security problem? Please don't open an issue; see [SECURITY.md](SECURITY.md).

## Before you start

- **Bugs:** open an [issue](https://github.com/StudyPP/AGA/issues/new/choose) with the steps to reproduce it.
- **Small fixes:** send a pull request straight away.
- **New features or larger changes:** open an issue first, so we can agree on the approach before you spend time on it.

## Set up

You need Git and Node.js 22 (20 also works). On Windows, WSL is the easiest place to develop.

```bash
git clone https://github.com/StudyPP/AGA.git
cd AGA
npm install
npm run dev     # http://localhost:4317, with hot reload
```

AGA keeps its data in `~/.aga`, and two copies can't use the same folder at once. If you also use the installed app, give the development copy its own folder:

```bash
AGA_HOME=~/.aga-dev npm run dev
```

The [Development](README.md#development) section of the README lists the other commands and what each folder holds.

### VS Code extension

Open the repository in VS Code and press F5 (**AGA: Run VS Code Extension**). It builds the extension and opens a second window with it. `npm run build:vscode -- --vsix` makes an installable `release/aga-vscode.vsix` (needs Node.js 22).

## Make a change

- Run both checks before you push. CI runs them on every pull request, and also builds the VS Code extension:

  ```bash
  npm run typecheck
  npm test
  ```

- Tests use fake engines, so they need no agent and cost nothing. Please add one for each bug fix or new behaviour.
- If you change how AGA drives an agent, also try it with the real one and say which version you used.
- Text shown in the app needs both English and Chinese (`web/src/i18n.ts` and `web/src/strings/`). If you can only write one, say so in the pull request and we'll add the other.
- Keep `README.md` and `README.zh-CN.md` in step.
- Most code comments are in Chinese. Comments in English are fine too.
- Don't put real names, home folder paths, tokens or session logs in tests and screenshots. Use made-up ones such as `/home/me/app`.

## Pull requests

Keep each pull request to one change, and say what it does, why, and how you tested it. For changes to the UI, add a screenshot.

Contributions are released under the project's [MIT licence](LICENSE).
