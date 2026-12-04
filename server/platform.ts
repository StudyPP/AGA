// 运行环境相关：原生 Windows / WSL 的路径换算、找到 Windows 用户目录、调用 PowerShell。
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Platform = 'windows' | 'wsl' | 'other';

export const platform: Platform = (() => {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'linux') {
    try {
      if (/microsoft/i.test(readFileSync('/proc/version', 'utf8'))) return 'wsl';
    } catch { /* ignore */ }
  }
  return 'other';
})();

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

/** Windows 侧进程的工作目录（WSL 下需要一个 Windows 盘上的目录，否则 cmd/powershell 会报 UNC 路径） */
export const windowsSideCwd = platform === 'wsl' ? (winHome ?? '/mnt/c') : undefined;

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
export const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function canUsePowershell() {
  return platform === 'windows' || platform === 'wsl';
}

/** 打开系统的文件夹选择框，返回选中的路径（取消时为 null） */
export async function pickFolder(): Promise<string | null> {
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
  const argList = args?.length ? ` -ArgumentList ${args.map(psQuote).join(',')}` : '';
  await powershell(`Start-Process ${psQuote(target)}${argList}`);
}
