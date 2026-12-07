// 终端开哪个 shell、在哪个目录、带什么环境变量。纯函数：系统相关的东西都由调用方传进来，方便测试。
import { existsSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { ProjectEnv, Settings, ShellKind, ShellOption, Task } from '../shared/types.ts';
import { WSL_DISTRO_RE } from '../shared/types.ts';
import { locateCommand } from './engines.ts';
import { platform as hostPlatform, isPosixNative, LINUX_APP_ENV, psQuote, winHome, windowsSideCwd, type Platform } from './platform.ts';
import { sshTtyArgs } from './ssh.ts';
import { parseWslUnc, wslSelf } from './wsl.ts';

export interface ShellInput {
  task: Pick<Task, 'cwd' | 'agentCwd' | 'env'>;
  plat: Platform;
  s: Pick<Settings, 'terminalShell' | 'terminalShellPath' | 'terminalWslDistro' | 'wslAgents'>;
  /** + 菜单里选的 shell；没有时用设置 */
  pick?: ShellKind;
  /** pick = wsl 时选的发行版 */
  distro?: string;
  /** 文件存在 */
  exists(p: string): boolean;
  /** 是文件夹 */
  isDir(p: string): boolean;
  /** PATH 上找命令（Windows 上带 .exe） */
  locate(name: string): string | null;
  procEnv: NodeJS.ProcessEnv;
  /** 本机用户目录（Windows 上是 Windows 的） */
  home: string;
  /** 账户里设的登录 shell（/etc/passwd）：SHELL 没设时用 */
  loginShell?: string | null;
  /** Windows 侧进程的工作目录（ConPTY 不接受 UNC 路径） */
  sideCwd?: string;
  /** AGA 自己就在这个 WSL 发行版里 */
  self(distro: string): boolean;
  version?: string;
}

export interface ShellSpec {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  kind: ShellKind;
  /** 标签上的名字（不带编号） */
  title: string;
  /** 能用 pty.process 判断有没有前台程序在跑（本机的 Unix shell） */
  canTellBusy: boolean;
}

// ---------- 环境变量 ----------

/** 从 AGA（或启动 AGA 的 agent）继承来、不该带进用户终端的变量 */
// APPDIR / APPIMAGE / ARGV0 / OWD 是 AppImage 设的，CHROME_DESKTOP 是 Electron 在 Linux 上设的
const DROP_EXACT = new Set(['ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME', 'NO_COLOR', 'AGA_NODE_PTY_PATH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', ...LINUX_APP_ENV]);
// CODEX_HOME 是用户自己的配置（Codex 的数据目录），留着；其他 CODEX_* 是 Codex 会话里的标记
const dropKey = (k: string) => {
  const u = k.toUpperCase();
  return DROP_EXACT.has(u) || u.startsWith('ELECTRON_') || (u.startsWith('CODEX_') && u !== 'CODEX_HOME');
};

/** 终端的环境变量：在本进程的基础上去掉不该继承的，加上终端相关的 */
export function terminalEnv(procEnv: NodeJS.ProcessEnv, plat: Platform, version = pkg.version): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(procEnv)) if (v !== undefined && !dropKey(k)) env[k] = v;
  // Electron 在 Linux 上把 XDG_CURRENT_DESKTOP 改成 Unity，原来的存在 ORIGINAL_XDG_CURRENT_DESKTOP：换回来
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined) {
    env.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete env.ORIGINAL_XDG_CURRENT_DESKTOP;
  }
  // Windows 上变量名不分大小写：先删掉别的写法再设
  const set = (k: string, v: string) => {
    for (const key of Object.keys(env)) if (key !== k && key.toUpperCase() === k) delete env[key];
    env[k] = v;
  };
  set('TERM', 'xterm-256color');
  set('COLORTERM', 'truecolor');
  set('TERM_PROGRAM', 'AGA');
  set('TERM_PROGRAM_VERSION', version);
  set('FORCE_HYPERLINK', '1');
  if (plat === 'windows') set('PYTHONUTF8', '1');
  // 没设语言或是 C 时中文会乱码。Linux 上 en_US.UTF-8 不一定生成过，C.UTF-8 一定有
  else if (!env.LANG || env.LANG === 'C' || env.LANG === 'POSIX') env.LANG = plat === 'mac' ? 'en_US.UTF-8' : 'C.UTF-8';
  return env;
}

// ---------- 各种 shell ----------

const PS_EXTRA = (cwd: string) =>
  ['-NoLogo', '-NoExit', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Set-Location -LiteralPath ${psQuote(cwd)}`];

/** Windows 上各 shell 的位置；找不到时为 null */
export function windowsShells(i: Pick<ShellInput, 'exists' | 'locate' | 'procEnv'>): Record<Exclude<ShellKind, 'default'>, string | null> {
  const e = i.procEnv;
  const sysRoot = e.SystemRoot || e.SYSTEMROOT || 'C:\\Windows';
  const first = (list: (string | null | undefined)[]) => list.find((p): p is string => !!p && i.exists(p)) ?? null;
  // 应用商店的 pwsh 是个别名（WindowsApps 里），在 ConPTY 里起不来
  const onPath = i.locate('pwsh.exe');
  const pwsh = first([
    onPath && !/[\\/]WindowsApps[\\/]/i.test(onPath) ? onPath : null,
    e.ProgramFiles ? win32.join(e.ProgramFiles, 'PowerShell', '7', 'pwsh.exe') : null,
  ]);
  const powershell = first([win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]);
  const cmd = first([e.ComSpec || e.COMSPEC, win32.join(sysRoot, 'System32', 'cmd.exe')]);
  const roots = [e.ProgramFiles, e.ProgramW6432, e['ProgramFiles(x86)'], e.LOCALAPPDATA ? win32.join(e.LOCALAPPDATA, 'Programs') : null];
  const gitbash = first([
    ...roots.map((r) => (r ? win32.join(r, 'Git', 'bin', 'bash.exe') : null)),
    e.GIT_INSTALL_ROOT ? win32.join(e.GIT_INSTALL_ROOT, 'bin', 'bash.exe') : null,
  ]);
  const wsl = first([win32.join(sysRoot, 'System32', 'wsl.exe')]);
  return { pwsh, powershell, cmd, gitbash, wsl };
}

/** 按程序名配参数（自定义路径时用） */
function winArgsFor(file: string, cwd: string): { args: string[]; env?: Record<string, string> } {
  const name = win32.basename(file).toLowerCase();
  if (name === 'pwsh.exe' || name === 'powershell.exe') return { args: PS_EXTRA(cwd) };
  if (name === 'cmd.exe') return { args: ['/K', 'chcp 65001>nul'] };
  if (name === 'bash.exe' && !/[\\/]system32[\\/]/i.test(file)) return { args: ['--login', '-i'], env: { CHERE_INVOKING: '1' } };
  return { args: [] };
}

const titleOf = (file: string) => win32.basename(file).replace(/\.exe$/i, '');

/** 决定终端开什么。项目在 WSL / 远程主机上时就在那里开（+ 菜单选的 shell 只管本机项目） */
export function resolveShell(i: ShellInput): ShellSpec {
  const env = terminalEnv(i.procEnv, i.plat, i.version);
  const projEnv: ProjectEnv | null = i.task.env ?? (i.plat === 'windows' ? parseWslUnc(i.task.agentCwd) : null);

  // 1. 远程主机：ssh -t
  if (projEnv?.kind === 'ssh') {
    const [file, args] = sshTtyArgs(projEnv);
    return { file, args, cwd: i.home, env, kind: 'default', title: `ssh ${projEnv.host}`, canTellBusy: false };
  }

  // 2. 别的 WSL 发行版：wsl.exe（不加 --exec，用用户的默认登录 shell）
  if (projEnv?.kind === 'wsl' && !i.self(projEnv.distro)) {
    env.WSLENV = [env.WSLENV, 'COLORTERM/u:TERM_PROGRAM/u:TERM_PROGRAM_VERSION/u'].filter(Boolean).join(':');
    const file = i.plat === 'windows' ? windowsShells(i).wsl ?? 'wsl.exe' : 'wsl.exe';
    return { file, args: ['-d', projEnv.distro, '--cd', projEnv.path], cwd: i.sideCwd ?? i.home, env, kind: 'wsl', title: projEnv.distro, canTellBusy: false };
  }

  // 3. 原生 Windows 上的本机项目
  if (i.plat === 'windows') {
    const shells = windowsShells(i);
    // 不是 WSL 的网络路径（\\server\share）或不存在：从用户目录开始
    const cwd = !/^[\\/]{2}/.test(i.task.cwd) && i.isDir(i.task.cwd) ? i.task.cwd : i.home;
    // + 菜单里的“默认”就是设置里选的那个
    const want = !i.pick || i.pick === 'default' ? i.s.terminalShell ?? 'default' : i.pick;
    if (want === 'custom' && i.s.terminalShellPath && i.exists(i.s.terminalShellPath)) {
      const a = winArgsFor(i.s.terminalShellPath, cwd);
      return { file: i.s.terminalShellPath, args: a.args, cwd, env: { ...env, ...a.env }, kind: 'default', title: titleOf(i.s.terminalShellPath), canTellBusy: false };
    }
    if (want === 'wsl' && shells.wsl) {
      const d = i.distro && WSL_DISTRO_RE.test(i.distro) ? i.distro : i.s.terminalWslDistro;
      env.WSLENV = [env.WSLENV, 'COLORTERM/u:TERM_PROGRAM/u:TERM_PROGRAM_VERSION/u'].filter(Boolean).join(':');
      return { file: shells.wsl, args: [...(d ? ['-d', d] : []), '--cd', cwd], cwd, env, kind: 'wsl', title: d || 'WSL', canTellBusy: false };
    }
    if (want === 'gitbash' && shells.gitbash) {
      return { file: shells.gitbash, args: ['--login', '-i'], cwd, env: { ...env, CHERE_INVOKING: '1' }, kind: 'gitbash', title: 'bash', canTellBusy: false };
    }
    if (want === 'cmd' && shells.cmd) return { file: shells.cmd, args: ['/K', 'chcp 65001>nul'], cwd, env, kind: 'cmd', title: 'cmd', canTellBusy: false };
    if (want === 'powershell' && shells.powershell) return { file: shells.powershell, args: PS_EXTRA(cwd), cwd, env, kind: 'powershell', title: 'powershell', canTellBusy: false };
    if (want === 'pwsh' && shells.pwsh) return { file: shells.pwsh, args: PS_EXTRA(cwd), cwd, env, kind: 'pwsh', title: 'pwsh', canTellBusy: false };
    // 默认（或选的没装）：pwsh → Windows PowerShell → cmd
    const file = shells.pwsh ?? shells.powershell ?? shells.cmd ?? 'cmd.exe';
    const a = winArgsFor(file, cwd);
    return { file, args: a.args, cwd, env, kind: 'default', title: titleOf(file), canTellBusy: false };
  }

  // 4. macOS、Linux、AGA 自己所在的 WSL 发行版
  const custom = i.s.terminalShell === 'custom' && i.s.terminalShellPath && i.exists(i.s.terminalShellPath) ? i.s.terminalShellPath : null;
  const file = [custom, i.procEnv.SHELL, i.loginShell, i.plat === 'mac' ? '/bin/zsh' : '/bin/bash'].find((p): p is string => !!p && i.exists(p)) ?? '/bin/sh';
  const want = projEnv?.kind === 'wsl' ? projEnv.path : i.task.cwd;
  const cwd = i.isDir(want) ? want : i.home;
  return { file, args: ['-l'], cwd, env, kind: 'default', title: posix.basename(file), canTellBusy: true };
}

/** 原生 Linux 上账户的登录 shell（从应用菜单打开时 SHELL 可能没设）；其他平台不用，保持原样 */
function hereLoginShell(): string | null {
  if (!isPosixNative) return null;
  try { return userInfo().shell; } catch { return null; }
}

const isDirReal = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** 用本机的真实情况决定 */
export function resolveShellHere(task: ShellInput['task'], s: ShellInput['s'], pick?: ShellKind, distro?: string): ShellSpec {
  return resolveShell({
    task, s, pick, distro, plat: hostPlatform, exists: existsSync, isDir: isDirReal, locate: locateCommand, procEnv: process.env,
    home: hostPlatform === 'windows' ? winHome ?? homedir() : homedir(), sideCwd: windowsSideCwd, self: wslSelf, loginShell: hereLoginShell(),
  });
}

/** + 菜单和设置里列出的 shell */
export function listShells(i: Pick<ShellInput, 'plat' | 'exists' | 'locate' | 'procEnv' | 'loginShell'>): ShellOption[] {
  if (i.plat === 'windows') {
    const sh = windowsShells(i);
    const def = sh.pwsh ?? sh.powershell ?? sh.cmd;
    return [
      { kind: 'default', label: def ? titleOf(def) : 'cmd', ...(def ? { path: def } : {}), available: true },
      { kind: 'pwsh', label: 'PowerShell 7', ...(sh.pwsh ? { path: sh.pwsh } : {}), available: !!sh.pwsh },
      { kind: 'powershell', label: 'Windows PowerShell', ...(sh.powershell ? { path: sh.powershell } : {}), available: !!sh.powershell },
      { kind: 'cmd', label: 'Command Prompt', ...(sh.cmd ? { path: sh.cmd } : {}), available: !!sh.cmd },
      { kind: 'gitbash', label: 'Git Bash', ...(sh.gitbash ? { path: sh.gitbash } : {}), available: !!sh.gitbash },
      { kind: 'wsl', label: 'WSL', ...(sh.wsl ? { path: sh.wsl } : {}), available: !!sh.wsl },
    ];
  }
  const file = [i.procEnv.SHELL, i.loginShell, i.plat === 'mac' ? '/bin/zsh' : '/bin/bash'].find((p): p is string => !!p && i.exists(p)) ?? '/bin/sh';
  return [{ kind: 'default', label: posix.basename(file), path: file, available: true }];
}

export function listShellsHere(): ShellOption[] {
  return listShells({ plat: hostPlatform, exists: existsSync, locate: locateCommand, procEnv: process.env, loginShell: hereLoginShell() });
}
