import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Settings } from '../shared/types.ts';
import { psQuote } from '../server/platform.ts';
import { listShells, resolveShell, terminalEnv, type ShellInput } from '../server/shell.ts';

const WIN_ENV = {
  SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', Path: 'C:\\Windows',
};
const PS5 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

/** 只有 files 里的文件存在、dirs 里的文件夹存在 */
function input(o: Partial<ShellInput> & { files?: string[]; dirs?: string[] }): ShellInput {
  const files = new Set(o.files ?? []);
  const dirs = new Set(o.dirs ?? []);
  return {
    task: { cwd: '/work/app', agentCwd: '/work/app' },
    plat: 'other',
    s: {},
    exists: (p) => files.has(p) || dirs.has(p),
    isDir: (p) => dirs.has(p),
    locate: () => null,
    procEnv: {},
    home: '/home/me',
    self: () => false,
    version: '9.9.9',
    ...o,
  };
}

describe('terminal shell on Mac / Linux', () => {
  it('uses $SHELL as a login shell in the task folder', () => {
    const r = resolveShell(input({ procEnv: { SHELL: '/usr/bin/zsh' }, files: ['/usr/bin/zsh'], dirs: ['/work/app'] }));
    assert.equal(r.file, '/usr/bin/zsh');
    assert.deepEqual(r.args, ['-l']);
    assert.equal(r.cwd, '/work/app');
    assert.equal(r.canTellBusy, true);
    assert.equal(r.title, 'zsh');
  });

  it('falls back to the platform shell, then /bin/sh, and to home when the folder is gone', () => {
    assert.equal(resolveShell(input({ procEnv: { SHELL: '/nope' }, files: ['/bin/bash'] })).file, '/bin/bash');
    assert.equal(resolveShell(input({ plat: 'mac', files: ['/bin/zsh', '/bin/bash'] })).file, '/bin/zsh');
    const r = resolveShell(input({}));
    assert.equal(r.file, '/bin/sh');
    assert.equal(r.cwd, '/home/me');
  });

  it('uses the custom shell only when the setting says custom and the file exists', () => {
    const files = ['/opt/fish', '/bin/bash'];
    assert.equal(resolveShell(input({ s: { terminalShell: 'custom', terminalShellPath: '/opt/fish' }, files })).file, '/opt/fish');
    assert.equal(resolveShell(input({ s: { terminalShellPath: '/opt/fish' }, files })).file, '/bin/bash');
    assert.equal(resolveShell(input({ s: { terminalShell: 'custom', terminalShellPath: '/missing' }, files })).file, '/bin/bash');
  });

  it('opens WSL projects of its own distro directly, in the Linux path', () => {
    const r = resolveShell(input({
      plat: 'wsl', task: { cwd: '/home/me/app', agentCwd: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', env: { kind: 'wsl', distro: 'Ubuntu', path: '/home/me/app' } },
      self: (d) => d === 'Ubuntu', procEnv: { SHELL: '/bin/bash' }, files: ['/bin/bash'], dirs: ['/home/me/app'],
    }));
    assert.equal(r.file, '/bin/bash');
    assert.equal(r.cwd, '/home/me/app');
    assert.equal(r.kind, 'default');
  });
});

describe('terminal shell on Windows', () => {
  const win = (o: Partial<ShellInput> & { files?: string[]; dirs?: string[] } = {}) => input({
    plat: 'windows', task: { cwd: 'C:\\work\\app', agentCwd: 'C:\\work\\app' }, procEnv: WIN_ENV, home: 'C:\\Users\\me',
    sideCwd: 'C:\\Users\\me', dirs: ['C:\\work\\app'], ...o,
  });

  it('defaults to pwsh, then Windows PowerShell, then cmd', () => {
    const all = [PWSH, PS5, 'C:\\Windows\\System32\\cmd.exe'];
    assert.equal(resolveShell(win({ files: all })).file, PWSH);
    assert.equal(resolveShell(win({ files: all.slice(1) })).file, PS5);
    assert.equal(resolveShell(win({ files: all.slice(2) })).file, 'C:\\Windows\\System32\\cmd.exe');
  });

  it('skips the Store alias of pwsh and checks Program Files', () => {
    const store = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
    assert.equal(resolveShell(win({ files: [store, PS5], locate: () => store })).file, PS5);
    const real = 'D:\\tools\\pwsh\\pwsh.exe';
    assert.equal(resolveShell(win({ files: [real, PS5], locate: () => real })).file, real);
  });

  it('sets UTF-8 and the folder after the PowerShell profile, with single-quote escaping', () => {
    const r = resolveShell(win({ files: [PWSH], task: { cwd: "C:\\it's", agentCwd: "C:\\it's" }, dirs: ["C:\\it's"] }));
    assert.deepEqual(r.args.slice(0, 3), ['-NoLogo', '-NoExit', '-Command']);
    assert.equal(r.args[3], "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Set-Location -LiteralPath 'C:\\it''s'");
    assert.equal(r.cwd, "C:\\it's");
  });

  it('runs cmd with the UTF-8 code page', () => {
    const r = resolveShell(win({ pick: 'cmd', files: [PWSH, 'C:\\Windows\\System32\\cmd.exe'] }));
    assert.equal(r.kind, 'cmd');
    assert.deepEqual(r.args, ['/K', 'chcp 65001>nul']);
  });

  it('finds Git Bash in the usual places, in order', () => {
    const pf = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const local = 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
    const r = resolveShell(win({ pick: 'gitbash', files: [local, pf] }));
    assert.equal(r.file, pf);
    assert.deepEqual(r.args, ['--login', '-i']);
    assert.equal(r.env.CHERE_INVOKING, '1');
    assert.equal(resolveShell(win({ pick: 'gitbash', files: [local] })).file, local);
    const custom = 'E:\\git\\bin\\bash.exe';
    assert.equal(resolveShell(win({ pick: 'gitbash', files: [custom], procEnv: { ...WIN_ENV, GIT_INSTALL_ROOT: 'E:\\git' } })).file, custom);
  });

  it('falls back to the default when the picked shell is missing', () => {
    assert.equal(resolveShell(win({ pick: 'gitbash', files: [PS5] })).file, PS5);
  });

  it('starts in the home folder for network paths and missing folders', () => {
    assert.equal(resolveShell(win({ files: [PS5], task: { cwd: '\\\\server\\share\\x', agentCwd: '\\\\server\\share\\x' } })).cwd, 'C:\\Users\\me');
    assert.equal(resolveShell(win({ files: [PS5], task: { cwd: 'C:\\gone', agentCwd: 'C:\\gone' } })).cwd, 'C:\\Users\\me');
  });

  it('opens WSL from a local project with the chosen distro', () => {
    const wsl = 'C:\\Windows\\System32\\wsl.exe';
    const r = resolveShell(win({ pick: 'wsl', distro: 'Debian', files: [wsl, PS5] }));
    assert.equal(r.file, wsl);
    assert.deepEqual(r.args, ['-d', 'Debian', '--cd', 'C:\\work\\app']);
    const d = resolveShell(win({ pick: 'wsl', s: { terminalWslDistro: 'Ubuntu' }, files: [wsl] }));
    assert.deepEqual(d.args, ['-d', 'Ubuntu', '--cd', 'C:\\work\\app']);
    assert.deepEqual(resolveShell(win({ pick: 'wsl', files: [wsl] })).args, ['--cd', 'C:\\work\\app']);
  });

  it('opens WSL projects with wsl.exe in the Linux folder, from a Windows-side folder', () => {
    const wsl = 'C:\\Windows\\System32\\wsl.exe';
    const r = resolveShell(win({
      files: [wsl, PWSH], procEnv: { ...WIN_ENV, WSLENV: 'USERPROFILE/p' },
      task: { cwd: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', agentCwd: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', env: { kind: 'wsl', distro: 'Ubuntu', path: '/home/me/app' } },
    }));
    assert.equal(r.file, wsl);
    assert.deepEqual(r.args, ['-d', 'Ubuntu', '--cd', '/home/me/app']);
    assert.equal(r.cwd, 'C:\\Users\\me');
    assert.equal(r.env.WSLENV, 'USERPROFILE/p:COLORTERM/u:TERM_PROGRAM/u:TERM_PROGRAM_VERSION/u');
    assert.equal(r.kind, 'wsl');
    assert.equal(r.title, 'Ubuntu');
  });

  it('treats a \\\\wsl.localhost folder as WSL even when WSL agents are off', () => {
    const r = resolveShell(win({ files: [PWSH], s: { wslAgents: false }, task: { cwd: '\\\\wsl$\\Debian\\srv\\x', agentCwd: '\\\\wsl$\\Debian\\srv\\x' } }));
    assert.deepEqual(r.args, ['-d', 'Debian', '--cd', '/srv/x']);
  });

  it('lists the shells that are installed', () => {
    const list = listShells({ plat: 'windows', exists: (p) => p === PS5 || p.endsWith('cmd.exe'), locate: () => null, procEnv: WIN_ENV });
    assert.deepEqual(list.map((s) => [s.kind, s.available]), [['default', true], ['pwsh', false], ['powershell', true], ['cmd', true], ['gitbash', false], ['wsl', false]]);
    assert.equal(list[0].label, 'powershell');
    const unix = listShells({ plat: 'mac', exists: () => true, locate: () => null, procEnv: { SHELL: '/bin/zsh' } });
    assert.deepEqual(unix, [{ kind: 'default', label: 'zsh', path: '/bin/zsh', available: true }]);
  });
});

describe('terminal shell over SSH', () => {
  const ssh = (host: string) => input({ task: { cwd: `ssh://${host}/srv/it's`, agentCwd: `ssh://${host}/srv/it's`, env: { kind: 'ssh', host, path: "/srv/it's" } } });

  it('logs in with a real TTY so prompts can be answered', () => {
    const r = resolveShell(ssh('me@box:2222'));
    assert.ok(!r.args.includes('-T'));
    assert.ok(!r.args.includes('BatchMode=yes'));
    assert.ok(r.args.includes('-t'));
    assert.ok(r.args.includes('ConnectTimeout=15'));
    const i = r.args.indexOf('--');
    assert.ok(i > 0);
    assert.equal(r.args[i + 1], 'ssh://me@box:2222');
    assert.equal(r.args[i + 2], `cd '/srv/it'\\''s' 2>/dev/null || cd; exec "\${SHELL:-/bin/sh}" -l`);
    assert.equal(r.cwd, '/home/me');
    assert.equal(r.title, 'ssh me@box:2222');
    assert.equal(r.canTellBusy, false);
  });

  it('refuses hosts that ssh would read as options', () => {
    assert.throws(() => resolveShell(ssh('-oProxyCommand=touch$IFS/tmp/x')), /ssh-bad-host/);
  });
});

describe('terminal environment', () => {
  it('drops inherited Electron and agent-session variables and sets terminal ones', () => {
    const env = terminalEnv({
      ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', NO_COLOR: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
      CODEX_SANDBOX: 'seatbelt', CODEX_HOME: '/me/.codex', AGA_NODE_PTY_PATH: '/x', CHROME_CRASHPAD_PIPE_NAME: 'p', PATH: '/bin', TERM: 'dumb',
    }, 'other', '1.2.3');
    for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NO_COLOR', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'AGA_NODE_PTY_PATH', 'CHROME_CRASHPAD_PIPE_NAME']) {
      assert.equal(env[k], undefined, k);
    }
    assert.equal(env.CODEX_HOME, '/me/.codex');
    assert.equal(env.PATH, '/bin');
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.COLORTERM, 'truecolor');
    assert.equal(env.TERM_PROGRAM, 'AGA');
    assert.equal(env.TERM_PROGRAM_VERSION, '1.2.3');
    assert.equal(env.LANG, 'C.UTF-8');
  });

  it('keeps a real LANG, uses en_US on Mac, and sets UTF-8 Python on Windows', () => {
    assert.equal(terminalEnv({ LANG: 'zh_CN.UTF-8' }, 'other').LANG, 'zh_CN.UTF-8');
    assert.equal(terminalEnv({ LANG: 'C' }, 'mac').LANG, 'en_US.UTF-8');
    const w = terminalEnv({ Path: 'C:\\x', Term: 'old' }, 'windows');
    assert.equal(w.PYTHONUTF8, '1');
    assert.equal(w.LANG, undefined);
    // Windows 上变量名不分大小写：旧的写法删掉
    assert.equal(w.Term, undefined);
    assert.equal(w.TERM, 'xterm-256color');
  });

  it('never needs settings it does not know', () => {
    const s: Partial<Settings> = { terminalShell: 'default' };
    assert.equal(resolveShell(input({ s, files: ['/bin/bash'] })).file, '/bin/bash');
  });
});

describe('psQuote', () => {
  it('doubles ASCII and typographic single quotes', () => {
    assert.equal(psQuote("C:\\Bob's app"), "'C:\\Bob''s app'");
    assert.equal(psQuote('C:\\Bob\u2019s \u2018x\u201A\u201B'), "'C:\\Bob\u2019\u2019s \u2018\u2018x\u201A\u201A\u201B\u201B'");
  });
});
