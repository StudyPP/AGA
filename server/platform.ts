// 运行环境相关：原生 Windows / WSL 的路径换算、找到 Windows 用户目录、调用 PowerShell。
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export type Platform = 'windows' | 'wsl' | 'mac' | 'other';

export const platform: Platform = (() => {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'mac';
  if (process.platform === 'linux') {
    try {
      if (/microsoft/i.test(readFileSync('/proc/version', 'utf8'))) return 'wsl';
    } catch { /* ignore */ }
  }
  return 'other';
})();

/**
 * macOS：从访达或程序坞打开的应用只有很短的 PATH（/usr/bin:/bin:...），找不到 Homebrew、nvm 里的命令。
 * 启动时从用户的登录 shell 读一次 PATH，agent 运行命令时也能用到这些工具。
 */
if (platform === 'mac') {
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf "__AGA_PATH__%s__AGA_PATH__" "$PATH"'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /__AGA_PATH__(.*?)__AGA_PATH__/s.exec(out);
    if (m?.[1]) process.env.PATH = m[1];
  } catch { /* 用默认的 PATH */ }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')];
  const cur = (process.env.PATH ?? '').split(':');
  process.env.PATH = [...cur, ...extra.filter((d) => !cur.includes(d))].filter(Boolean).join(':');
}

/** Windows 用户目录（在 WSL 下是 /mnt/c/Users/<名字>） */
export const winHome: string | null = (() => {
  if (platform === 'windows') return homedir();
  if (platform !== 'wsl') return null;
  try {
    const out = execFileSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], { cwd: '/mnt/c', encoding: 'utf8', timeout: 10000 }).trim();
    if (/^[A-Za-z]:\\/.test(out)) return toLocalPath(out);
  } catch { /* 退回到扫描目录 */ }
  const base = '/mnt/c/Users';
  if (!existsSync(base)) return null;
  return readdirSync(base).map((n) => join(base, n))
    .find((p) => existsSync(join(p, 'AppData/Local'))) ?? null;
})();

/** 把用户输入的路径（Windows 或 WSL 形式）换成本进程能用的路径 */
export function toLocalPath(p: string): string {
  p = p.trim().replace(/^"(.*)"$/, '$1');
  if (platform !== 'wsl') return p;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`.replace(/\/+$/, '') || '/';
  // Windows 看 WSL 文件的路径：\\wsl.localhost\<发行版>\... 或 \\wsl$\<发行版>\...
  const unc = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/][^\\/]+(?:[\\/](.*))?$/i.exec(p);
  if (unc) return `/${(unc[1] ?? '').replace(/\\/g, '/')}`.replace(/(.)\/+$/, '$1');
  return p;
}

/** 交给 Windows 程序的路径 */
export function toAgentPath(local: string): string {
  if (platform !== 'wsl') return local;
  const m = /^\/mnt\/([a-z])(\/.*)?$/.exec(local);
  if (m) return `${m[1].toUpperCase()}:${(m[2] ?? '\\').replace(/\//g, '\\')}`;
  try {
    return execFileSync('wslpath', ['-w', local], { encoding: 'utf8' }).trim();
  } catch {
    return local;
  }
}

export function isOnWindowsDrive(local: string): boolean {
  return platform === 'windows' || /^\/mnt\/[a-z](\/|$)/.test(local);
}

/**
 * Windows 侧进程的工作目录（WSL 下需要一个 Windows 盘上的目录，否则 cmd/powershell 会报 UNC 路径）。
 * 原生 Windows 下也固定到用户目录：AGA 从 \\wsl.localhost\... 启动时，继承这个目录的 agy.exe
 * 会当成在 WSL 里，不读 Windows 凭据，报“未登录”。
 */
export const windowsSideCwd = platform === 'wsl' ? (winHome ?? '/mnt/c') : platform === 'windows' ? (winHome ?? undefined) : undefined;

/** 并行执行时各分支的工作副本放在哪：Windows 版 agent 要能打开，所以 WSL 下放在 Windows 的临时目录 */
export function worktreeRoot(): string {
  if (platform === 'wsl' && winHome) return join(winHome, 'AppData/Local/Temp/aga-worktrees');
  return join(tmpdir(), 'aga-worktrees');
}

export function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** 运行 PowerShell 命令（原生 Windows 与 WSL 都可用） */
export function powershell(script: string, timeoutMs = 120000): Promise<string> {
  const exe = platform === 'windows' ? 'powershell.exe' : 'powershell.exe';
  return new Promise((resolve, reject) => {
    execFile(exe, ['-NoProfile', '-STA', '-Command', script],
      { cwd: windowsSideCwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout.replace(/\r/g, '').trim())));
  });
}

/** PowerShell 单引号字符串 */
// PowerShell 把 ‘ ’ ‚ ‛ 也当单引号：都要双写，否则路径里的弯引号会截断字符串
export const psQuote = (s: string) => `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;

export function canUsePowershell() {
  return platform === 'windows' || platform === 'wsl';
}

/** 打开系统的文件夹选择框，返回选中的路径（取消时为 null） */
export async function pickFolder(): Promise<string | null> {
  if (platform === 'mac') {
    return new Promise((resolve) => execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "AGA")'],
      { encoding: 'utf8', timeout: 10 * 60 * 1000 }, (err, out) => resolve(err ? null : out.trim().replace(/\/$/, '') || null)));
  }
  if (!canUsePowershell()) return null;
  const out = await powershell([
    'Add-Type -AssemblyName System.Windows.Forms',
    '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$f.ShowNewFolderButton = $true',
    '$owner = New-Object System.Windows.Forms.Form -Property @{TopMost = $true}',
    "if ($f.ShowDialog($owner) -eq 'OK') { $f.SelectedPath }",
  ].join('; '), 10 * 60 * 1000);
  return out || null;
}

/** 用系统默认程序打开一个链接或文件（例如 claude:// 链接） */
export async function openExternal(target: string, args?: string[]): Promise<void> {
  if (platform === 'mac') {
    await new Promise<void>((resolve, reject) => execFile('open', [target, ...(args?.length ? ['--args', ...args] : [])], (err) => (err ? reject(err) : resolve())));
    return;
  }
  const argList = args?.length ? ` -ArgumentList ${args.map(psQuote).join(',')}` : '';
  await powershell(`Start-Process ${psQuote(target)}${argList}`);
}

/** Windows 命令行的一个参数（CommandLineToArgvW 的规则）：有空格或引号时加双引号，引号和它前面的反斜杠要转义 */
export function winArg(a: string): string {
  if (a !== '' && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 在新的终端窗口里运行一个命令行程序（让用户在里面登录） */
export async function openTerminal(exe: string, args: string[] = []): Promise<void> {
  if (platform === 'mac') {
    const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const cmd = [exe, ...args].map(sh).join(' ');
    const as = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    await new Promise<void>((resolve, reject) => execFile('osascript', ['-e', `tell application "Terminal" to do script ${as(cmd)}`, '-e', 'tell application "Terminal" to activate'],
      (err) => (err ? reject(err) : resolve())));
    return;
  }
  if (platform === 'windows' || platform === 'wsl') {
    // 控制台程序用 Start-Process 启动时会开一个新的控制台窗口
    // Start-Process 只是把 -ArgumentList 用空格拼起来，带空格的参数（例如用户名里有空格的路径）要自己加引号
    const argList = args.length ? ` -ArgumentList ${args.map((a) => psQuote(winArg(a))).join(',')}` : '';
    const dir = winHome ? ` -WorkingDirectory ${psQuote(platform === 'wsl' ? toAgentPath(winHome) : winHome)}` : '';
    await powershell(`Start-Process -FilePath ${psQuote(exe)}${argList}${dir}`);
    return;
  }
  const c = spawn('x-terminal-emulator', ['-e', exe, ...args], { detached: true, stdio: 'ignore' });
  c.on('error', () => {});
  c.unref();
}

/**
 * 在新的终端窗口里运行一段脚本（窗口留着，让用户看结果、继续操作）。
 * Windows：PowerShell 脚本，用 -EncodedCommand 传，避免引号转义；Mac / Linux：sh 脚本
 */
export async function openTerminalScript(ps: string, sh: string): Promise<void> {
  if (platform === 'windows' || platform === 'wsl') {
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    const dir = winHome ? ` -WorkingDirectory ${psQuote(platform === 'wsl' ? toAgentPath(winHome) : winHome)}` : '';
    // 失败时不把几 KB 的编码脚本带进错误信息
    try {
      await powershell(`Start-Process -FilePath powershell.exe -ArgumentList '-NoExit','-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'${dir}`);
    } catch {
      throw new Error('terminal-failed');
    }
    return;
  }
  if (platform === 'mac') {
    const as = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    await new Promise<void>((resolve, reject) => execFile('osascript', ['-e', `tell application "Terminal" to do script ${as(sh)}`, '-e', 'tell application "Terminal" to activate'],
      (err) => (err ? reject(new Error('terminal-failed')) : resolve())));
    return;
  }
  const c = spawn('x-terminal-emulator', ['-e', 'sh', '-c', `${sh}; exec "\${SHELL:-sh}"`], { detached: true, stdio: 'ignore' });
  c.on('error', () => {});
  c.unref();
}
