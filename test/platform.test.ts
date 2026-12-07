import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  compareVersionDesc, detectPlatform, folderPickerCommand, isOnWindowsDrive, isPosixNative, linuxExtraDirs, linuxTerminalCandidates, mergePath,
  parseShellEnv, pickLoginShell, platform, readLoginShellEnv, runFirst, shouldRetryWithBash, spawnDetached, spawnTerminal, stripLinuxAppEnv, which,
  toAgentPath, toLocalPath, type PlatformProbe,
} from '../server/platform.ts';
import { tempDir } from './helpers.ts';

// 路径换算只在 WSL 下有意义；其他平台上这些函数原样返回
describe('path conversion', { skip: platform !== 'wsl' && 'only meaningful under WSL' }, () => {
  it('turns Windows paths into /mnt paths', () => {
    assert.equal(toLocalPath('C:\\Users\\me\\code\\app'), '/mnt/c/Users/me/code/app');
    assert.equal(toLocalPath('D:/work/app/'), '/mnt/d/work/app');
    assert.equal(toLocalPath('"C:\\with space\\app"'), '/mnt/c/with space/app', 'surrounding quotes are removed');
  });

  it('turns Windows paths into WSL files back into Linux paths', () => {
    assert.equal(toLocalPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\app'), '/home/me/app');
    assert.equal(toLocalPath('\\\\wsl$\\Ubuntu\\tmp\\x\\'), '/tmp/x');
    assert.equal(toLocalPath('\\\\wsl.localhost\\Ubuntu'), '/');
  });

  it('round-trips a folder inside WSL', () => {
    assert.equal(toLocalPath(toAgentPath('/tmp')), '/tmp');
  });

  it('leaves Linux paths alone', () => {
    assert.equal(toLocalPath('/home/me/app'), '/home/me/app');
  });

  it('turns /mnt paths back into Windows paths', () => {
    assert.equal(toAgentPath('/mnt/c/Users/me/app'), 'C:\\Users\\me\\app');
    assert.equal(toAgentPath('/mnt/d'), 'D:\\');
  });

  it('round-trips', () => {
    const p = 'C:\\Users\\me\\AppData\\Local\\Temp\\demo';
    assert.equal(toAgentPath(toLocalPath(p)), p);
  });

  it('knows which folders are on a Windows drive', () => {
    assert.equal(isOnWindowsDrive('/mnt/c/Users/me'), true);
    assert.equal(isOnWindowsDrive('/home/me/app'), false);
    assert.equal(isOnWindowsDrive('/mnt/cdrom-like'), false);
  });
});

const WSL_KERNEL = 'Linux version 6.18.58.1-microsoft-standard-WSL2 (root@x) (gcc) #1 SMP';
const PLAIN_KERNEL = 'Linux version 6.8.0-45-generic (buildd@lcy02-amd64-115) (gcc) #45-Ubuntu SMP';

function probe(o: Partial<PlatformProbe> & { files?: string[] } = {}): PlatformProbe {
  const files = new Set(o.files ?? []);
  return { os: 'linux', procVersion: PLAIN_KERNEL, env: {}, exists: (p) => files.has(p), ...o };
}

describe('detectPlatform', () => {
  it('maps the OS', () => {
    assert.equal(detectPlatform(probe({ os: 'win32' })), 'windows');
    assert.equal(detectPlatform(probe({ os: 'darwin' })), 'mac');
    assert.equal(detectPlatform(probe({ os: 'freebsd' })), 'other');
  });

  it('tells WSL from native Linux', () => {
    assert.equal(detectPlatform(probe({ procVersion: WSL_KERNEL })), 'wsl');
    assert.equal(detectPlatform(probe({ procVersion: 'Linux version 4.4.0-19041-Microsoft' })), 'wsl', 'WSL1, any case');
    assert.equal(detectPlatform(probe()), 'linux');
    assert.equal(detectPlatform(probe({ procVersion: null })), 'linux', 'unreadable /proc/version');
  });

  it('catches WSL with a custom kernel through its env vars and files', () => {
    assert.equal(detectPlatform(probe({ env: { WSL_DISTRO_NAME: 'Ubuntu' } })), 'wsl');
    assert.equal(detectPlatform(probe({ env: { WSL_INTEROP: '/run/WSL/1_interop' } })), 'wsl');
    assert.equal(detectPlatform(probe({ files: ['/proc/sys/fs/binfmt_misc/WSLInterop'] })), 'wsl');
    assert.equal(detectPlatform(probe({ files: ['/run/WSL'] })), 'wsl');
  });

  it('honours AGA_PLATFORM on Linux hosts only, and only for linux / wsl', () => {
    assert.equal(detectPlatform(probe({ procVersion: WSL_KERNEL, env: { AGA_PLATFORM: 'linux', WSL_DISTRO_NAME: 'Ubuntu' } })), 'linux');
    assert.equal(detectPlatform(probe({ env: { AGA_PLATFORM: 'wsl' } })), 'wsl');
    assert.equal(detectPlatform(probe({ env: { AGA_PLATFORM: 'windows' } })), 'linux');
    assert.equal(detectPlatform(probe({ procVersion: WSL_KERNEL, env: { AGA_PLATFORM: 'mac' } })), 'wsl');
    assert.equal(detectPlatform(probe({ os: 'win32', env: { AGA_PLATFORM: 'linux' } })), 'windows');
    assert.equal(detectPlatform(probe({ os: 'darwin', env: { AGA_PLATFORM: 'linux' } })), 'mac');
  });

  it('never treats this WSL machine as native Linux', () => {
    let pv = '';
    try { pv = readFileSync('/proc/version', 'utf8'); } catch { /* 不是 Linux */ }
    if (process.platform === 'linux' && /microsoft/i.test(pv) && !process.env.AGA_PLATFORM) {
      assert.equal(platform, 'wsl');
      assert.equal(isPosixNative, false);
    }
    if (process.platform === 'win32') assert.equal(platform, 'windows');
    if (process.platform === 'darwin') assert.equal(platform, 'mac');
  });
});

describe('login shell PATH (Linux desktop)', () => {
  it('reads PATH and SSH_AUTH_SOCK between the markers, ignoring banners', () => {
    const out = 'Welcome!\nlast login\n__AGA_PATH__/home/me/.nvm/versions/node/v22.3.0/bin:/usr/bin:/bin__AGA_PATH__\n__AGA_SSH__/run/user/1000/keyring/ssh__AGA_SSH__bye\n';
    assert.deepEqual(parseShellEnv(out), { path: '/home/me/.nvm/versions/node/v22.3.0/bin:/usr/bin:/bin', sshAuthSock: '/run/user/1000/keyring/ssh' });
  });

  it('rejects empty, unexpanded or relative PATHs', () => {
    assert.equal(parseShellEnv('__AGA_PATH____AGA_PATH__\n__AGA_SSH____AGA_SSH__').path, null);
    assert.equal(parseShellEnv('__AGA_PATH__$PATH__AGA_PATH__').path, null);
    assert.equal(parseShellEnv('__AGA_PATH__/usr/bin:$HOME/bin__AGA_PATH__').path, null);
    assert.equal(parseShellEnv('__AGA_PATH__bin:/usr/bin__AGA_PATH__').path, null);
    assert.equal(parseShellEnv('no markers at all').path, null);
    assert.equal(parseShellEnv('__AGA_PATH__/usr/bin__AGA_PATH__').path, '/usr/bin', 'a single absolute dir is fine');
  });

  it('reports the SSH agent socket only when there is one', () => {
    assert.equal(parseShellEnv('__AGA_PATH__/usr/bin__AGA_PATH__\n__AGA_SSH____AGA_SSH__').sshAuthSock, null);
    assert.equal(parseShellEnv('__AGA_PATH__/usr/bin__AGA_PATH__').sshAuthSock, null);
  });

  it('merges PATH: keeps order, drops duplicates, appends only existing dirs', () => {
    const exists = (p: string) => p !== '/missing';
    assert.equal(mergePath('/a:/b::/a', ['/b', '/c', '/missing', '/d'], exists), '/a:/b:/c:/d');
    assert.equal(mergePath(undefined, ['/c']), '/c');
  });

  it('adds the common install dirs and the newest nvm node', () => {
    const home = '/home/me';
    const have = new Set([`${home}/.local/bin`, '/usr/local/bin', `${home}/.nvm/versions/node/v22.3.0/bin`, `${home}/.nvm/versions/node/v9.0.0/bin`]);
    const readdir = (p: string) => {
      if (p === `${home}/.nvm/versions/node`) return ['v18.20.1', 'v22.3.0', 'v9.0.0', '.cache'];
      throw new Error('ENOENT');
    };
    assert.deepEqual(linuxExtraDirs(home, (p) => have.has(p), readdir), [`${home}/.local/bin`, '/usr/local/bin', `${home}/.nvm/versions/node/v22.3.0/bin`]);
    assert.deepEqual(linuxExtraDirs(home, () => false, () => { throw new Error('ENOENT'); }), []);
    assert.deepEqual(['v18.20.1', 'v22.3.0', 'v9.0.0'].sort(compareVersionDesc), ['v22.3.0', 'v18.20.1', 'v9.0.0']);
  });

  it('picks a shell that understands -ilc', () => {
    assert.equal(pickLoginShell('/usr/bin/nu'), '/bin/bash');
    assert.equal(pickLoginShell('/usr/bin/fish'), '/usr/bin/fish');
    assert.equal(pickLoginShell('/bin/zsh'), '/bin/zsh');
    assert.equal(pickLoginShell(undefined), '/bin/bash');
    assert.equal(pickLoginShell('zsh'), '/bin/bash', 'not an absolute path');
  });
});

describe('Linux terminals and links', () => {
  const all = () => true;

  it('lists terminal emulators in order, with how each takes a command', () => {
    const list = linuxTerminalCandidates({}, all);
    assert.deepEqual(list.map(([c]) => c), ['x-terminal-emulator', 'gnome-terminal', 'ptyxis', 'kgx', 'konsole', 'xfce4-terminal', 'mate-terminal', 'tilix', 'kitty', 'alacritty', 'wezterm', 'foot', 'xterm']);
    const m = new Map(list);
    assert.deepEqual(m.get('gnome-terminal'), ['--']);
    assert.deepEqual(m.get('xfce4-terminal'), ['-x']);
    assert.deepEqual(m.get('kitty'), []);
    assert.deepEqual(m.get('wezterm'), ['start', '--']);
  });

  it('keeps only installed ones and puts $TERMINAL first', () => {
    const have = new Set(['xterm', 'kitty', 'gnome-terminal']);
    const list = linuxTerminalCandidates({ TERMINAL: 'kitty --single-instance' }, (c) => have.has(c));
    assert.deepEqual(list, [['kitty', ['--single-instance']], ['gnome-terminal', ['--']], ['kitty', []], ['xterm', ['-e']]]);
    assert.deepEqual(linuxTerminalCandidates({}, () => false), []);
  });

  it('gives $TERMINAL the right way to pass a command (not -e for terminals whose -e takes one string)', () => {
    const own = (t: string) => linuxTerminalCandidates({ TERMINAL: t }, () => true)[0];
    assert.deepEqual(own('gnome-terminal'), ['gnome-terminal', ['--']]);
    assert.deepEqual(own('/usr/bin/xfce4-terminal'), ['/usr/bin/xfce4-terminal', ['-x']]);
    assert.deepEqual(own('mate-terminal'), ['mate-terminal', ['-x']]);
    assert.deepEqual(own('wezterm'), ['wezterm', ['start', '--']]);
    assert.deepEqual(own('foot'), ['foot', []]);
    assert.deepEqual(own('tilix'), ['tilix', ['-x']]);
    assert.deepEqual(own('xterm -fa Mono'), ['xterm', ['-fa', 'Mono', '-e']]);
    assert.deepEqual(own('my-own-term'), ['my-own-term', ['-e']], 'unknown terminals get -e');
    // 改 $TERMINAL 的写法不影响后面的列表
    assert.deepEqual(new Map(linuxTerminalCandidates({ TERMINAL: 'wezterm --x' }, () => true).slice(1)).get('wezterm'), ['start', '--']);
  });

  it('prefers konsole on KDE', () => {
    const list = linuxTerminalCandidates({ XDG_CURRENT_DESKTOP: 'KDE' }, all).map(([c]) => c);
    assert.ok(list.indexOf('konsole') < list.indexOf('gnome-terminal'));
    assert.equal(list[0], 'x-terminal-emulator');
    const gnome = linuxTerminalCandidates({ XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, all).map(([c]) => c);
    assert.ok(gnome.indexOf('gnome-terminal') < gnome.indexOf('konsole'));
  });

  it('uses the first terminal that starts, and says so when none does', async () => {
    const tried: [string, string[]][] = [];
    const spawner = async (cmd: string, args: string[]) => { tried.push([cmd, args]); if (tried.length < 3) throw new Error('ENOENT'); };
    await runFirst([['a', ['-e']], ['b', ['--']], ['c', []], ['d', ['-e']]], ['claude', 'login'], spawner);
    assert.deepEqual(tried, [['a', ['-e', 'claude', 'login']], ['b', ['--', 'claude', 'login']], ['c', ['claude', 'login']]]);
    await assert.rejects(runFirst([['a', []]], ['x'], async () => { throw new Error('ENOENT'); }), /terminal-failed/);
    await assert.rejects(runFirst([], ['x'], async () => {}), /terminal-failed/);
  });

  it('picks a folder dialog: zenity, then kdialog', () => {
    assert.equal(folderPickerCommand((c) => c === 'zenity' || c === 'kdialog')?.[0], 'zenity');
    assert.deepEqual(folderPickerCommand((c) => c === 'zenity')?.[1], ['--file-selection', '--directory', '--title=AGA']);
    assert.equal(folderPickerCommand((c) => c === 'kdialog')?.[0], 'kdialog');
    assert.equal(folderPickerCommand(() => false), null);
  });

  it('cleans AppImage / Electron variables out of child environments', () => {
    const env = stripLinuxAppEnv({ APPIMAGE: '/x', APPDIR: '/tmp/.mount', ARGV0: 'aga', OWD: '/', CHROME_DESKTOP: 'aga.desktop', ORIGINAL_XDG_CURRENT_DESKTOP: 'GNOME', XDG_CURRENT_DESKTOP: 'Unity', PATH: '/usr/bin' });
    assert.deepEqual(env, { XDG_CURRENT_DESKTOP: 'GNOME', PATH: '/usr/bin' });
    assert.deepEqual(stripLinuxAppEnv({ PATH: '/usr/bin' }), { PATH: '/usr/bin' });
  });
});

describe('starting detached programs', { skip: process.platform === 'win32' && 'POSIX only' }, () => {
  it('finds executables on PATH', () => {
    assert.ok(which('sh')?.endsWith('/sh'));
    assert.equal(which('aga-no-such-command-xyz'), null);
    assert.equal(which('sh', ''), null, 'empty PATH');
  });

  it('resolves once the program has started, rejects when it cannot start', async () => {
    await spawnDetached('sh', ['-c', 'exit 0']);
    await assert.rejects(spawnDetached('/nonexistent/aga-no-such-program', []));
  });

  it('counts a terminal that exits with an error right away as failed', async () => {
    await assert.rejects(spawnTerminal('sh', ['-c', 'exit 3'], 2000), /terminal exited/);
    await spawnTerminal('sh', ['-c', 'exit 0'], 2000);
    const t = Date.now();
    await spawnTerminal('sh', ['-c', 'sleep 1'], 150);
    assert.ok(Date.now() - t < 900, 'still running after the settle time counts as started');
    await assert.rejects(spawnTerminal('/nonexistent/aga-no-such-program', []));
  });
});

describe('login shell environment', () => {
  it('retries with bash only when the first shell failed quickly and there is time left', () => {
    const none = { path: null, sshAuthSock: null, timedOut: false };
    assert.equal(shouldRetryWithBash('/usr/bin/zsh', none, 7000), true);
    assert.equal(shouldRetryWithBash('/usr/bin/zsh', { ...none, timedOut: true }, 7000), false, 'timed out: bash rc is likely just as slow');
    assert.equal(shouldRetryWithBash('/bin/bash', none, 7000), false);
    assert.equal(shouldRetryWithBash('/usr/bin/zsh', none, 500), false, 'not enough time left');
    assert.equal(shouldRetryWithBash('/usr/bin/zsh', { ...none, path: '/usr/bin' }, 7000), false);
  });

  const bash = process.platform !== 'win32' && existsSync('/bin/bash');
  const home = (profile: string) => {
    const h = join(tempDir('aga-home-'), 'home');
    mkdirSync(h);
    writeFileSync(join(h, '.bash_profile'), profile);
    return h;
  };

  it('reads PATH from an interactive login shell', { skip: !bash && 'needs /bin/bash' }, () => {
    const got = readLoginShellEnv('/bin/bash', 8000, { ...process.env, HOME: home('export PATH=/opt/aga-test/bin:$PATH\n') });
    assert.equal(got.timedOut, false);
    assert.ok(got.path?.startsWith('/opt/aga-test/bin:'), String(got.path));
  });

  it('gives up on time even when the rc file leaves a child holding the output open', { skip: !bash && 'needs /bin/bash' }, () => {
    const t = Date.now();
    const got = readLoginShellEnv('/bin/bash', 1000, { ...process.env, HOME: home('sleep 30 &\nsleep 30\n') });
    assert.equal(got.timedOut, true);
    assert.equal(got.path, null);
    assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
  });

  it('copes with a shell that does not exist', () => {
    assert.deepEqual(readLoginShellEnv('/nonexistent/aga-shell', 1000), { path: null, sshAuthSock: null, timedOut: false });
  });
});
