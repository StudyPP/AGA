// 原生 Linux 的服务端部分：LibreOffice 预览、子进程环境、诊断信息、安装提示、Codex 配置、终端的登录 shell
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CATALOG, entryOf, installHint, posixHost } from '../shared/agents.ts';
import { diagnosticsText, linuxDiagLines, type DiagInput } from '../server/diagnostics.ts';
import { codexConfigPath, codexDefaults } from '../server/models.ts';
import { findSoffice, noSofficeError, sofficeCandidates, sofficeWorkRoot, type SofficeDeps } from '../server/office.ts';
import { listShells, resolveShell, terminalEnv, type ShellInput } from '../server/shell.ts';
import { tempDir } from './helpers.ts';

describe('LibreOffice on Linux', () => {
  const deps = (o: Partial<SofficeDeps> & { files?: string[]; opt?: string[] } = {}): SofficeDeps => ({
    which: () => null,
    exists: (p) => (o.files ?? []).includes(p),
    readdir: (p) => { if (p === '/opt' && o.opt) return o.opt; throw new Error('ENOENT'); },
    ...o,
  });

  it('looks on PATH first, then the usual install places, newest /opt version first', () => {
    const list = sofficeCandidates('linux', deps({ which: (n) => (n === 'soffice' ? '/usr/local/bin/soffice' : null), opt: ['libreoffice7.6', 'google', 'libreoffice24.8'] }));
    assert.deepEqual(list, [
      '/usr/local/bin/soffice', '/usr/bin/soffice', '/usr/lib/libreoffice/program/soffice',
      '/opt/libreoffice24.8/program/soffice', '/opt/libreoffice7.6/program/soffice', '/snap/bin/libreoffice',
    ]);
  });

  it('picks the first one that exists', () => {
    assert.equal(findSoffice('linux', deps({ files: ['/snap/bin/libreoffice', '/usr/lib/libreoffice/program/soffice'] })), '/usr/lib/libreoffice/program/soffice');
    assert.equal(findSoffice('linux', deps()), null);
  });

  it('tries a snap LibreOffice last, even when PATH finds it first', () => {
    const list = sofficeCandidates('linux', deps({ which: (n) => (n === 'libreoffice' ? '/snap/bin/libreoffice' : null) }));
    assert.deepEqual(list, ['/usr/bin/soffice', '/usr/lib/libreoffice/program/soffice', '/snap/bin/libreoffice', '/snap/bin/libreoffice']);
    assert.equal(findSoffice('linux', deps({ which: (n) => (n === 'libreoffice' ? '/snap/bin/libreoffice' : null), files: ['/snap/bin/libreoffice', '/usr/bin/soffice'] })), '/usr/bin/soffice');
  });

  it('converts in the snap’s own folder for a snap LibreOffice (its /tmp is private)', () => {
    assert.equal(sofficeWorkRoot('/snap/bin/libreoffice', '/home/me', '/tmp'), '/home/me/snap/libreoffice/common');
    assert.equal(sofficeWorkRoot('/snap/bin/libreoffice.soffice', '/home/me', '/tmp'), '/home/me/snap/libreoffice/common');
    assert.equal(sofficeWorkRoot('/usr/bin/soffice', '/home/me', '/tmp'), '/tmp');
    assert.equal(sofficeWorkRoot('/Applications/LibreOffice.app/Contents/MacOS/soffice', '/Users/me', '/var/tmp'), '/var/tmp');
  });

  it('keeps the Mac list as it was', () => {
    assert.deepEqual(sofficeCandidates('mac', deps()), ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/opt/homebrew/bin/soffice', '/usr/local/bin/soffice']);
  });

  it('says LibreOffice is missing on Linux, Office on Mac', () => {
    assert.equal(noSofficeError('linux'), 'no-libreoffice');
    assert.equal(noSofficeError('mac'), 'no-office');
  });
});

describe('Linux app variables in terminals', () => {
  it('drops AppImage / Electron variables and restores the desktop name', () => {
    const env = terminalEnv({ APPIMAGE: '/x', APPDIR: '/tmp/.mount_aga', ARGV0: 'aga', OWD: '/', CHROME_DESKTOP: 'aga.desktop', ORIGINAL_XDG_CURRENT_DESKTOP: 'GNOME', XDG_CURRENT_DESKTOP: 'Unity', LANG: 'en_US.UTF-8' }, 'linux');
    for (const k of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'CHROME_DESKTOP', 'ORIGINAL_XDG_CURRENT_DESKTOP']) assert.equal(env[k], undefined, k);
    assert.equal(env.XDG_CURRENT_DESKTOP, 'GNOME');
    assert.equal(env.LANG, 'en_US.UTF-8');
  });

  it('leaves XDG_CURRENT_DESKTOP alone when Electron did not change it', () => {
    assert.equal(terminalEnv({ XDG_CURRENT_DESKTOP: 'KDE' }, 'linux').XDG_CURRENT_DESKTOP, 'KDE');
  });
});

describe('login shell from the account', () => {
  const input = (o: Partial<ShellInput> & { files?: string[] }): ShellInput => {
    const files = new Set(o.files ?? []);
    return {
      task: { cwd: '/work/app', agentCwd: '/work/app' }, plat: 'linux', s: {},
      exists: (p) => files.has(p), isDir: (p) => p === '/work/app', locate: () => null,
      procEnv: {}, home: '/home/me', self: () => false, version: '9.9.9', ...o,
    };
  };

  it('uses the account shell when SHELL is not set', () => {
    assert.equal(resolveShell(input({ loginShell: '/usr/bin/zsh', files: ['/usr/bin/zsh', '/bin/bash'] })).file, '/usr/bin/zsh');
    assert.equal(listShells(input({ loginShell: '/usr/bin/zsh', files: ['/usr/bin/zsh', '/bin/bash'] }))[0].path, '/usr/bin/zsh');
  });

  it('still prefers SHELL, and falls back to bash', () => {
    assert.equal(resolveShell(input({ procEnv: { SHELL: '/usr/bin/fish' }, loginShell: '/usr/bin/zsh', files: ['/usr/bin/fish', '/usr/bin/zsh'] })).file, '/usr/bin/fish');
    assert.equal(resolveShell(input({ loginShell: '/usr/bin/missing', files: ['/bin/bash'] })).file, '/bin/bash');
    assert.equal(resolveShell(input({ files: ['/bin/bash'] })).file, '/bin/bash');
  });
});

describe('Linux diagnostics', () => {
  const OS_RELEASE = 'NAME="Ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\n';

  it('reports the distro, session, package kind and PATH source', () => {
    const lines = linuxDiagLines({
      osRelease: OS_RELEASE, env: { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'Unity', ORIGINAL_XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' },
      execPath: '/opt/AGA/aga', argv: ['/opt/AGA/aga'], loginShellPath: true,
    });
    assert.deepEqual(lines, ['Distro: Ubuntu 24.04.1 LTS', 'Session: wayland / ubuntu:GNOME', 'Package: deb', 'PATH from login shell: yes']);
  });

  it('tells AppImage and tarball runs apart, and notes no sandbox and the override', () => {
    const app = linuxDiagLines({ osRelease: null, env: { APPIMAGE: '/home/me/AGA.AppImage' }, execPath: '/tmp/.mount_x/usr/lib/aga/aga', argv: ['aga', '--no-sandbox'], loginShellPath: false, overridden: true });
    assert.deepEqual(app, ['Distro: unknown', 'Session: - / -', 'Package: AppImage', 'Sandbox: off (--no-sandbox)', 'PATH from login shell: no', 'Platform override: AGA_PLATFORM']);
    const tar = linuxDiagLines({ osRelease: 'NAME=Debian\nVERSION_ID=12\n', env: {}, execPath: '/home/me/AGA-linux-x64/aga', argv: [], loginShellPath: false });
    assert.equal(tar[0], 'Distro: Debian 12');
    assert.equal(tar[2], 'Package: tar/dev');
  });

  it('goes into the diagnostics text with home folders redacted', () => {
    const d: DiagInput = {
      version: '0.9.0', os: 'Linux 6.8', arch: 'x64', platform: 'linux', node: '22', git: '2.43', dataDir: '/home/me/.aga', agents: [], wsl: null, ssh: 0,
      linux: ['Distro: Ubuntu 24.04.1 LTS', 'Package: tar/dev /home/me/x'],
    };
    const text = diagnosticsText(d, ['/home/me']);
    assert.match(text, /Distro: Ubuntu 24\.04\.1 LTS/);
    assert.ok(!text.includes('/home/me'));
  });
});

describe('install hints on Linux', () => {
  it('shows a command instead of a download page', () => {
    assert.equal(installHint(entryOf('cc')!, 'linux'), 'curl -fsSL https://claude.ai/install.sh | bash');
    assert.equal(installHint(entryOf('cx')!, 'other'), 'npm install -g @openai/codex');
    assert.equal(installHint(entryOf('cc')!, 'windows'), 'https://claude.ai/download');
    assert.equal(installHint(entryOf('cc')!, 'mac'), 'https://claude.ai/download');
    assert.equal(installHint(entryOf('ag')!, 'linux'), 'https://antigravity.google', 'no Linux command: keep the link');
    assert.equal(installHint(entryOf('gm')!, 'linux'), 'npm install -g @google/gemini-cli');
  });

  it('knows which hosts are native POSIX', () => {
    assert.deepEqual(['windows', 'wsl', 'mac', 'linux', 'other', undefined].map((p) => posixHost(p)), [false, false, false, true, true, false]);
    assert.ok(CATALOG.every((e) => !e.installLinux || !/^https?:/.test(e.installLinux)));
  });
});

describe('Codex config on Linux', () => {
  it('reads $CODEX_HOME, then ~/.codex; Windows home wins; Mac unchanged', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'codex'), { recursive: true });
    writeFileSync(join(dir, 'codex', 'config.toml'), 'model = "gpt-5.5"\nmodel_reasoning_effort = "high"\n[x]\nmodel = "nope"\n');
    const p = codexConfigPath({ winHome: null, posix: true, env: { CODEX_HOME: join(dir, 'codex') }, home: '/home/me' });
    assert.equal(p, join(dir, 'codex', 'config.toml'));
    assert.deepEqual(codexDefaults(readFileSync(p!, 'utf8')), { model: 'gpt-5.5', effort: 'high' });
    assert.equal(codexConfigPath({ winHome: null, posix: true, env: {}, home: '/home/me' }), join('/home/me', '.codex/config.toml'));
    assert.equal(codexConfigPath({ winHome: '/mnt/c/Users/me', posix: false, env: { CODEX_HOME: '/x' }, home: '/home/me' }), join('/mnt/c/Users/me', '.codex/config.toml'));
    assert.equal(codexConfigPath({ winHome: null, posix: false, env: {}, home: '/Users/me' }), null);
  });
});
