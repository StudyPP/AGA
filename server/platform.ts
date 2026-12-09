// 运行环境相关：原生 Windows / WSL 的路径换算、找到 Windows 用户目录、调用 PowerShell；原生 Linux 的登录 shell PATH、打开链接和终端。
import { execFile, execFileSync, spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';

/** other = 其他 Unix（BSD 等） */
export type Platform = 'windows' | 'wsl' | 'mac' | 'linux' | 'other';

export interface PlatformProbe {
  os: NodeJS.Platform;
  /** /proc/version 的内容；读不到时为 null */
  procVersion: string | null;
  env: NodeJS.ProcessEnv;
  exists: (p: string) => boolean;
}

/**
 * 判断运行环境。Linux 上先看 AGA_PLATFORM（开发、测试时在 WSLg 下模拟原生 Linux，只认 linux / wsl），
 * 再看内核版本、WSL 的环境变量和 WSLInterop：任何一个像 WSL 就当 WSL，绝不把 WSL 当成原生 Linux。
 */
export function detectPlatform(p: PlatformProbe): Platform {
  if (p.os === 'win32') return 'windows';
  if (p.os === 'darwin') return 'mac';
  if (p.os !== 'linux') return 'other';
  const o = p.env.AGA_PLATFORM;
  if (o === 'linux' || o === 'wsl') return o;
  if (/microsoft/i.test(p.procVersion ?? '')) return 'wsl';
  if (p.env.WSL_DISTRO_NAME || p.env.WSL_INTEROP) return 'wsl';
  if (p.exists('/proc/sys/fs/binfmt_misc/WSLInterop') || p.exists('/run/WSL')) return 'wsl';
  return 'linux';
}

const readOr = (p: string): string | null => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

export const platform: Platform = detectPlatform({ os: process.platform, procVersion: readOr('/proc/version'), env: process.env, exists: existsSync });

/** 原生 Linux 或其他 Unix：没有 Windows 那一套（PowerShell、winHome），也不是 Mac */
export const isPosixNative = platform === 'linux' || platform === 'other';

/** 平台是用 AGA_PLATFORM 指定的（诊断信息里写出来） */
export const platformOverridden = process.platform === 'linux' && (process.env.AGA_PLATFORM === 'linux' || process.env.AGA_PLATFORM === 'wsl');

/**
 * macOS：从访达或程序坞打开的应用只有很短的 PATH（/usr/bin:/bin:...），找不到 Homebrew、nvm 里的命令。
 * 启动时从用户的登录 shell 读一次 PATH，agent 运行命令时也能用到这些工具。
 */
/**
 * 登录 shell 里设的几个变量（只给 AGA 启动的 Claude Code 用，见 claudeAuth.ts）：从访达、应用菜单打开时本进程环境里没有它们。
 * 不放进 process.env（免得带进别的子进程），值不写日志
 */
export const SHELL_VARS = ['AGA_CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;
export const loginShellVars: Record<string, string | undefined> = {};
/** 让登录 shell 打印 SHELL_VARS 的命令（和 PATH 一起读，不多启动一次 shell） */
const SHELL_VARS_CMD = SHELL_VARS.map((k) => `printf "\\n__AGA_V_${k}__%s__AGA_V_${k}__" "$${k}"`).join('; ');

/** 解析登录 shell 打印的 SHELL_VARS（没设的不返回） */
export function parseShellVars(out: string): Record<string, string> {
  const r: Record<string, string> = {};
  for (const k of SHELL_VARS) {
    const v = new RegExp(`__AGA_V_${k}__(.*?)__AGA_V_${k}__`, 's').exec(out)?.[1];
    if (v && !/[\r\n\0]/.test(v)) r[k] = v;
  }
  return r;
}

if (platform === 'mac') {
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    // detached：新会话、没有控制终端。从终端后台启动（aga &）时，交互 shell 打开 /dev/tty 会让整个进程组（包括 AGA）停住
    // （同步版本的类型里没写 detached，但 Node 会照做：子进程调 setsid）
    const opts = { encoding: 'utf8' as const, timeout: 8000, detached: true, killSignal: 'SIGKILL' as const, stdio: ['ignore', 'pipe', 'ignore'] as ('ignore' | 'pipe')[] };
    const out = execFileSync(shell, ['-ilc', `printf "__AGA_PATH__%s__AGA_PATH__" "$PATH"; ${SHELL_VARS_CMD}`], opts);
    const m = /__AGA_PATH__(.*?)__AGA_PATH__/s.exec(out);
    if (m?.[1]) process.env.PATH = m[1];
    Object.assign(loginShellVars, parseShellVars(out));
  } catch { /* 用默认的 PATH */ }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')];
  const cur = (process.env.PATH ?? '').split(':');
  process.env.PATH = [...cur, ...extra.filter((d) => !cur.includes(d))].filter(Boolean).join(':');
}

// ---------- 原生 Linux：登录 shell 的 PATH ----------

const LOGIN_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh', 'fish']);

/** 读 PATH 用的 shell：常见的 POSIX shell 和 fish 用用户自己的，其他（nu、xonsh 等，-ilc 的写法不一样）用 bash */
export function pickLoginShell(shell: string | null | undefined): string {
  return shell && shell.startsWith('/') && LOGIN_SHELLS.has(basename(shell)) ? shell : '/bin/bash';
}

/** 解析登录 shell 打印的 PATH 和 SSH_AUTH_SOCK。PATH 必须是绝对路径、没有没展开的 $，否则不用 */
export function parseShellEnv(out: string): { path: string | null; sshAuthSock: string | null } {
  const path = /__AGA_PATH__(.*?)__AGA_PATH__/s.exec(out)?.[1] ?? '';
  const sock = /__AGA_SSH__(.*?)__AGA_SSH__/s.exec(out)?.[1] ?? '';
  const okPath = path.startsWith('/') && !path.includes('$') && !/[\r\n\0]/.test(path);
  const okSock = sock.startsWith('/') && !/[\r\n\0]/.test(sock);
  return { path: okPath ? path : null, sshAuthSock: okSock ? sock : null };
}

/** 把 extra 里存在、PATH 里还没有的目录加到后面；原来的顺序不变，重复的去掉 */
export function mergePath(cur: string | undefined, extra: string[], exists: (p: string) => boolean = () => true): string {
  const out: string[] = [];
  for (const d of (cur ?? '').split(':')) if (d && !out.includes(d)) out.push(d);
  for (const d of extra) if (d && !out.includes(d) && exists(d)) out.push(d);
  return out.join(':');
}

/** 版本号从大到小（v22.3.0 排在 v9.0.0 前面：按数字比，不按字母） */
export function compareVersionDesc(a: string, b: string): number {
  const nums = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const x = nums(a), y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? -1) - (x[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/** Linux 上 agent 常装的目录（存在的）：npm / bun / volta / pnpm / cargo 的全局目录、snap、Homebrew、最新的 nvm */
export function linuxExtraDirs(home: string, exists: (p: string) => boolean, readdir: (p: string) => string[]): string[] {
  const list = [
    join(home, '.local/bin'), join(home, '.npm-global/bin'), join(home, '.bun/bin'), join(home, '.volta/bin'),
    join(home, '.local/share/pnpm'), join(home, '.opencode/bin'), join(home, '.cargo/bin'),
    '/usr/local/bin', '/snap/bin', '/home/linuxbrew/.linuxbrew/bin',
  ];
  const nvm = join(home, '.nvm/versions/node');
  let vers: string[] = [];
  try { vers = readdir(nvm).filter((n) => /^v\d+(\.\d+)*$/.test(n)).sort(compareVersionDesc); } catch { /* 没装 nvm */ }
  if (vers[0]) list.push(join(nvm, vers[0], 'bin'));
  return list.filter((d) => exists(d));
}

/** PATH 是从登录 shell 读到的（诊断信息用） */
export let loginShellPath = false;
let shellEnvDone = false;

/** 读登录 shell 环境的总时间（毫秒）：第一个 shell 和退回 bash 加起来不超过它 */
export const SHELL_ENV_BUDGET = 8000;

const SHELL_ENV_CMD = `printf "__AGA_PATH__%s__AGA_PATH__\\n__AGA_SSH__%s__AGA_SSH__" "$PATH" "$SSH_AUTH_SOCK"; ${SHELL_VARS_CMD}`;

/** vars：登录 shell 里设了的 SHELL_VARS（有才带） */
export interface ShellEnvRead { path: string | null; sshAuthSock: string | null; timedOut: boolean; vars?: Record<string, string> }

/**
 * 用交互登录 shell（-ilc）读 PATH 和 SSH_AUTH_SOCK，最多等 timeoutMs。
 * - detached：shell 在新会话里、没有控制终端。否则 AGA 从终端后台启动（aga &）时，交互 shell 打开 /dev/tty 设作业控制，
 *   发现自己不在前台进程组就 kill(0, SIGTTIN)，把整个进程组（包括 AGA 自己）停住，超时也救不回来。
 * - 输出写到临时文件、不用管道：rc 文件里启动的子进程（如 sleep、守护进程）会一直开着管道，超时后还得等它们结束。
 *   输出里也有 SHELL_VARS（令牌）：文件只有自己能读（0600，在 mkdtemp 的目录里），读完马上删。
 *   AGA 恰好在这几秒里被强行结束时它会留在临时目录里 —— 用户自己的配置文件里本来就是明文，同一个用户才能读，接受这点风险。
 * - 超时时用 SIGKILL（停住的进程收不到 SIGTERM），并结束 shell 的整个进程组（就是它自己的会话，不碰别的进程）。
 */
export function readLoginShellEnv(sh: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): ShellEnvRead {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), 'aga-env-'));
    const file = join(dir, 'out');
    const fd = openSync(file, 'w', 0o600);
    let r: ReturnType<typeof spawnSync>;
    try {
      // 同步版本的类型里没写 detached，但 Node 会照做（子进程调 setsid）
      const opts: SpawnSyncOptions & { detached: boolean } = {
        timeout: timeoutMs, detached: true, killSignal: 'SIGKILL',
        stdio: ['ignore', fd, 'ignore'], env: { ...env, AGA_RESOLVING_ENVIRONMENT: '1' },
      };
      r = spawnSync(sh, ['-ilc', SHELL_ENV_CMD], opts);
    } finally {
      closeSync(fd);
    }
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    // 只结束这次启动的 shell 的进程组（detached 时进程组号就是它的 pid）
    if (timedOut && r.pid) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* 已经没了 */ } }
    const text = readFileSync(file, 'utf8');
    const vars = parseShellVars(text);
    return { ...parseShellEnv(text), ...(Object.keys(vars).length ? { vars } : {}), timedOut };
  } catch {
    return { path: null, sshAuthSock: null, timedOut: false };
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

/**
 * 用户的 shell 没读到 PATH 时要不要再用 bash 试一次：它超时了（bash 的 rc 文件多半一样慢）、
 * 本来就是 bash、或者剩下的时间不够（少于 1 秒）时不试
 */
export function shouldRetryWithBash(first: string, got: ShellEnvRead, remainingMs: number): boolean {
  return !got.path && !got.timedOut && first !== '/bin/bash' && remainingMs >= 1000;
}

/**
 * 原生 Linux 桌面版：从应用菜单、启动器打开时拿不到 ~/.bashrc 等里设的 PATH（nvm、~/.local/bin），找不到 agent。
 * 启动时从登录 shell 读一次 PATH 和 SSH_AUTH_SOCK，再补上常见的安装目录。只运行一次；Mac 有自己的一段，不走这里。
 * 用户的 rc 文件可以用 AGA_RESOLVING_ENVIRONMENT 跳过耗时的部分；AGA_SHELL_ENV=0 关掉读取。
 * 总共最多等 SHELL_ENV_BUDGET（这段在单实例检查之前运行，再次启动只是切到已有窗口，也要等它）。
 */
export function captureLinuxShellEnv(): void {
  if (shellEnvDone) return;
  shellEnvDone = true;
  let shell: string | null | undefined = process.env.SHELL;
  if (!shell) { try { shell = userInfo().shell; } catch { /* 没有 */ } }
  const start = Date.now();
  const first = pickLoginShell(shell);
  let got = readLoginShellEnv(first, SHELL_ENV_BUDGET);
  const left = SHELL_ENV_BUDGET - (Date.now() - start);
  if (shouldRetryWithBash(first, got, left)) got = readLoginShellEnv('/bin/bash', left);
  if (got.path) { process.env.PATH = got.path; loginShellPath = true; }
  if (got.vars) Object.assign(loginShellVars, got.vars);
  if (!process.env.SSH_AUTH_SOCK && got.sshAuthSock && existsSync(got.sshAuthSock)) process.env.SSH_AUTH_SOCK = got.sshAuthSock;
  process.env.PATH = mergePath(process.env.PATH, linuxExtraDirs(homedir(), existsSync, (p) => readdirSync(p)));
}

// 只在桌面版里读：浏览器模式（npm start）是从终端启动的，PATH 已经对了；测试也不用等
if (platform === 'linux' && process.versions.electron && process.env.AGA_SHELL_ENV !== '0') captureLinuxShellEnv();

/** AppImage 和 Electron 在 Linux 上设的变量：不该带进用户的终端和 agent */
export const LINUX_APP_ENV = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'CHROME_DESKTOP'];

/** 去掉 LINUX_APP_ENV，并把 Electron 改成 Unity 的 XDG_CURRENT_DESKTOP 换回原来的 */
export function stripLinuxAppEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of LINUX_APP_ENV) delete out[k];
  if (out.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined) {
    out.XDG_CURRENT_DESKTOP = out.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete out.ORIGINAL_XDG_CURRENT_DESKTOP;
  }
  return out;
}

/** agent 子进程的环境变量：有上面那些变量时给去掉后的副本，否则 undefined（= 照旧继承本进程的） */
export function childEnv(): NodeJS.ProcessEnv | undefined {
  const e = process.env;
  return LINUX_APP_ENV.some((k) => e[k] !== undefined) || e.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined ? stripLinuxAppEnv(e) : undefined;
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
 * 测试 agent 连接时能不能用这个目录当工作目录：要在 Windows 盘上（Antigravity 在 WSL 路径下找不到缓存的登录，会弹浏览器登录页）。
 * isOnWindowsDrive 在原生 Windows 上对什么路径都返回 true，所以这里另外排除 \\wsl.localhost\… 之类的 UNC 路径和 ssh:// 项目
 */
export function checkCwdOk(local: string, plat: Platform = platform): boolean {
  if (!local || /^[\\/]{2}/.test(local) || /^ssh:\/\//i.test(local)) return false;
  return plat === 'windows' || /^\/mnt\/[a-z](\/|$)/.test(local);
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
export function powershell(script: string, timeoutMs = 120000, env?: NodeJS.ProcessEnv): Promise<string> {
  const exe = platform === 'windows' ? 'powershell.exe' : 'powershell.exe';
  return new Promise((resolve, reject) => {
    execFile(exe, ['-NoProfile', '-STA', '-Command', script],
      { cwd: windowsSideCwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) },
      (err, stdout) => (err ? reject(err) : resolve(stdout.replace(/\r/g, '').trim())));
  });
}

/**
 * WSL 下结束一个 Windows 程序：结束 Linux 这边的进程并不会结束 Windows 那边的，那边的程序不再读写管道时会一直留着。
 * 启动时在它的命令行里放一个独有的标记（只用字母、数字、-），这里按标记找到它再结束；不会碰到别的进程
 */
export async function killWindowsByMarker(marker: string, o: { tree?: boolean } = {}): Promise<void> {
  if (!/^[A-Za-z0-9-]{16,80}$/.test(marker) || !canUsePowershell()) return;
  // PowerShell 自己的命令行里也有这个标记：跳过自己。tree：taskkill /T 连它启动的子进程一起
  const kill = o.tree ? 'taskkill.exe /PID $_.ProcessId /T /F 2>$null | Out-Null' : 'Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue';
  await powershell(`Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${marker}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { ${kill} }`, 30000);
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
  if (isPosixNative) {
    const c = folderPickerCommand((n) => !!which(n));
    if (!c) return null;
    // 取消时退出码是 1：当作没选
    return new Promise((resolve) => execFile(c[0], c[1], { encoding: 'utf8', timeout: 10 * 60 * 1000, env: stripLinuxAppEnv(process.env) },
      (err, out) => resolve(err ? null : out.trim().replace(/(.)\/$/, '$1') || null)));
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
  if (isPosixNative) {
    // 带参数时 target 是可执行程序（例如 Antigravity）；否则交给桌面环境（xdg-open，其次 gio）
    try {
      if (args?.length) await spawnDetached(target, args);
      else await spawnDetached('xdg-open', [target]).catch(() => spawnDetached('gio', ['open', target]));
    } catch {
      throw new Error('open-failed');
    }
    return;
  }
  const argList = args?.length ? ` -ArgumentList ${args.map(psQuote).join(',')}` : '';
  await powershell(`Start-Process ${psQuote(target)}${argList}`);
}

/** Windows：打开当前用户的“环境变量”对话框（不要管理员权限）。其他平台报 unsupported */
export function openUserEnvDialog(): Promise<void> {
  if (platform !== 'windows' && platform !== 'wsl') return Promise.reject(new Error('unsupported'));
  return new Promise((resolve, reject) => {
    let c: ReturnType<typeof spawn>;
    try {
      c = spawn('rundll32.exe', ['sysdm.cpl,EditEnvironmentVariables'], { detached: true, stdio: 'ignore', cwd: windowsSideCwd });
    } catch {
      reject(new Error('open-failed'));
      return;
    }
    c.once('spawn', () => { c.unref(); resolve(); });
    c.once('error', () => reject(new Error('open-failed')));
  });
}

/** Windows 命令行的一个参数（CommandLineToArgvW 的规则）：有空格或引号时加双引号，引号和它前面的反斜杠要转义 */
export function winArg(a: string): string {
  if (a !== '' && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 在新的终端窗口里运行一个命令行程序（让用户在里面登录） */
/**
 * opts.env：另外给终端里的程序的环境变量（用户 ACP agent 的登录）。Windows / WSL 经 PowerShell 的 Start-Process 继承
 * （WSL 下列进 WSLENV）；Linux 交给终端程序；Mac 的“终端”不继承，传不过去（界面上会说明）
 */
export async function openTerminal(exe: string, args: string[] = [], opts: { env?: Record<string, string> } = {}): Promise<void> {
  const extra = opts.env && Object.keys(opts.env).length ? opts.env : null;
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
    const env = extra ? { ...process.env, ...extra, ...(platform === 'wsl' ? { WSLENV: [process.env.WSLENV, ...Object.keys(extra)].filter(Boolean).join(':') } : {}) } : undefined;
    await powershell(`Start-Process -FilePath ${psQuote(exe)}${argList}${dir}`, 120000, env);
    return;
  }
  await runFirst(linuxTerminalCandidates(process.env, (n) => !!which(n)), [exe, ...args], (c, a) => spawnTerminal(c, a, 1500, extra ?? undefined));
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
  await runFirst(linuxTerminalCandidates(process.env, (n) => !!which(n)), ['sh', '-c', `${sh}; exec "\${SHELL:-sh}"`], (c, a) => spawnTerminal(c, a));
}

// ---------- 原生 Linux：启动外部程序 ----------

/** PATH 上的可执行文件（也接受绝对路径）；找不到时为 null */
export function which(name: string, path = process.env.PATH ?? ''): string | null {
  const ok = (p: string) => { try { const st = statSync(p); return st.isFile() && (st.mode & 0o111) !== 0; } catch { return false; } };
  if (!name) return null;
  if (name.includes('/')) return name.startsWith('/') && ok(name) ? name : null;
  for (const dir of path.split(':')) {
    if (!dir) continue;
    const p = join(dir, name);
    if (ok(p)) return p;
  }
  return null;
}

/** 启动一个不跟 AGA 绑在一起的程序：真正起来了才算成功（找不到程序时 'error' 是异步来的） */
export function spawnDetached(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let c: ReturnType<typeof spawn>;
    try {
      c = spawn(cmd, args, { detached: true, stdio: 'ignore', env: stripLinuxAppEnv(process.env) });
    } catch (e) {
      reject(e);
      return;
    }
    c.once('spawn', () => { c.unref(); resolve(); });
    c.once('error', (e) => reject(e));
  });
}

/**
 * 启动终端：起来后再等 settleMs，这段时间里出错退出（参数写法不对之类，退出码不是 0）算失败，好换下一个终端。
 * 还在运行、或正常退出（gnome-terminal 等把窗口交给已有的服务进程后马上退出）都算成功
 */
export function spawnTerminal(cmd: string, args: string[], settleMs = 1500, extraEnv?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    let c: ReturnType<typeof spawn>;
    try {
      c = spawn(cmd, args, { detached: true, stdio: 'ignore', env: { ...stripLinuxAppEnv(process.env), ...(extraEnv ?? {}) } });
    } catch (e) {
      reject(e);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (err?: Error) => {
      if (timer) clearTimeout(timer);
      timer = null;
      c.removeAllListeners('exit');
      c.unref();
      if (err) reject(err); else resolve();
    };
    c.once('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    c.once('spawn', () => {
      timer = setTimeout(() => done(), settleMs);
      c.once('exit', (code, sig) => done(code === 0 ? undefined : new Error(`terminal exited (${code ?? sig})`)));
    });
  });
}

export type TerminalCandidate = [cmd: string, prefix: string[]];

/**
 * 各终端“后面是要运行的命令（可以带多个参数）”的写法。-e 只给把后面所有参数当命令的终端（xterm、konsole、alacritty）；
 * gnome-terminal、xfce4-terminal、mate-terminal 的 -e 只收一个字符串，要用 -- 或 -x；tilix 的 -x 会把后面的参数拼成 -e 的命令；
 * wezterm 没有 -e（wezterm start --）；kitty、foot 直接跟命令
 */
const KNOWN_TERMINALS: TerminalCandidate[] = [
  ['x-terminal-emulator', ['-e']],
  ['gnome-terminal', ['--']],
  ['ptyxis', ['--']],
  ['kgx', ['--']],
  ['konsole', ['-e']],
  ['xfce4-terminal', ['-x']],
  ['mate-terminal', ['-x']],
  ['tilix', ['-x']],
  ['kitty', []],
  ['alacritty', ['-e']],
  ['wezterm', ['start', '--']],
  ['foot', []],
  ['xterm', ['-e']],
];

/**
 * Linux 上开新终端窗口的候选（按顺序，只留装了的）：$TERMINAL、发行版的默认终端、各桌面环境自带的、常见的独立终端。
 * prefix 是“后面是要运行的命令”的写法，各终端不一样（-e、--、-x）。$TERMINAL 是认识的终端时用它的写法，不认识的用 -e。
 * KDE 下 konsole 排在 gnome-terminal 前面。
 */
export function linuxTerminalCandidates(env: NodeJS.ProcessEnv, has: (cmd: string) => boolean): TerminalCandidate[] {
  const list: TerminalCandidate[] = [];
  const known: TerminalCandidate[] = KNOWN_TERMINALS.map(([c, p]) => [c, [...p]]);
  const own = (env.TERMINAL ?? '').trim().split(/\s+/).filter(Boolean);
  if (own.length) {
    const same = known.find(([c]) => c === basename(own[0]));
    list.push([own[0], [...own.slice(1), ...(same ? same[1] : ['-e'])]]);
  }
  if (/kde/i.test(env.XDG_CURRENT_DESKTOP ?? '')) {
    const k = known.findIndex(([c]) => c === 'konsole');
    const g = known.findIndex(([c]) => c === 'gnome-terminal');
    known.splice(g, 0, ...known.splice(k, 1));
  }
  list.push(...known);
  return list.filter(([c]) => has(c));
}

/** 按顺序试，第一个起得来的就用；都不行时报 terminal-failed */
export async function runFirst(candidates: TerminalCandidate[], argv: string[], spawner: (cmd: string, args: string[]) => Promise<void>): Promise<void> {
  for (const [cmd, prefix] of candidates) {
    try {
      await spawner(cmd, [...prefix, ...argv]);
      return;
    } catch { /* 试下一个 */ }
  }
  throw new Error('terminal-failed');
}

/** 浏览器模式下选文件夹的对话框：zenity（GNOME 等），其次 kdialog（KDE）；都没有时为 null */
export function folderPickerCommand(has: (cmd: string) => boolean): [string, string[]] | null {
  if (has('zenity')) return ['zenity', ['--file-selection', '--directory', '--title=AGA']];
  if (has('kdialog')) return ['kdialog', ['--getexistingdirectory', homedir(), '--title', 'AGA']];
  return null;
}
