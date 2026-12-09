// 数据目录在哪、怎么搬。
// - 默认 ~/.aga；用户在设置里改过位置时，默认位置下的 location.json 记着新位置（只跟一层：新位置里的 location.json 不看）。
// - 环境变量 AGA_HOME 优先：设了就不读也不写 location.json（测试、高级用户照旧）。
// - 搬数据（runChange）在启动时、读 state.json 之前做，一步一步记在 location.json 的 change 里（日志）：
//   中途崩溃时下次启动接着做，或者退回原来的位置。resolveDataHome 只看已经提交的位置，从不搬数据，
//   所以 AGA 不会用到搬了一半的文件夹。
// 只用 Node 自带的模块：Electron 主进程和命令行入口在加载服务（app.ts 会读 state.json）之前就要用它。
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants as FS, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync, writeSync, type Stats,
} from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir, stat, statfs, symlink, utimes } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';

// ---------- location.json ----------

export type ChangeStep = 'requested' | 'copying' | 'copied' | 'committed';

/** 正在等的 / 做到一半的更改（日志）。没有 = 没有要做的 */
export interface PendingChange {
  id: string;
  /** move = 把数据搬过去；switch = 改用那里已有的 AGA 数据（只改指向） */
  mode: 'move' | 'switch';
  from: string;
  /** 目标（检查时的真实路径：不含链接） */
  to: string;
  step: ChangeStep;
  at: number;
  /** 检查时目标是什么样：new = 还没有，empty = 空文件夹，aga = 已有 AGA 数据。启动时不一样了就不搬（中间被人换过） */
  kind?: 'new' | 'empty' | 'aga';
  /** 搬的顶层条目（copying 时记下；回滚、清理旧位置时只动这些） */
  items?: string[];
  /** 目标文件夹是这次新建的（回滚时空了就删掉） */
  createdTo?: boolean;
}

export interface DataError {
  code: string;
  to: string;
  detail?: string;
  at: number;
  /** 没做成的是搬还是改用（界面说“没能搬到” / “没能改用”） */
  mode?: 'move' | 'switch';
  /** 用户点过“知道了”（找不到位置时不删记录：那个盘连回来后还要能一键换回去） */
  seen?: boolean;
}

export interface Pointer {
  v: 1;
  /** 已经提交的位置；没有 = 默认位置 */
  dir?: string;
  change?: PendingChange;
  /**
   * 新位置读到数据之后要删的旧副本。stage 1 = 搬过的条目删了，只剩 state.json.moved（最后一份好的 state.json：
   * 再成功启动一次才删）；sha = 搬过去时 state.json 的 sha256（旧位置的 state.json 没改名成功时认得出是同一份）
   */
  cleanup?: { from: string; items: string[]; at: number; stage?: 1; sha?: string };
  /** 上次搬家的来源（认出搬过来的实例：独立副本的锁用同一个实例 id） */
  movedFrom?: string;
  /** 上次没搬成 / 找不到位置的原因（设置里显示到用户点“知道了”） */
  lastError?: DataError;
}

export type DataSource = 'env' | 'custom' | 'default';

export interface DataHome {
  dir: string;
  source: DataSource;
  /** 默认位置（location.json 就在这里） */
  defaultDir: string;
  /** 不能用记着的位置（不加载数据，先问用户），原因见 why */
  missing?: boolean;
  /** missing = 里面没有 state.json（盘没连上、文件夹被删了）；unsafe = 变成了链接或者别的用户能改；broken = location.json 坏了 */
  why?: 'missing' | 'unsafe' | 'broken';
  /** location.json 坏了时：说明文件（README.txt）里写的数据位置 */
  lost?: string;
  /** AGA_HOME 时为 null（不读） */
  pointer: Pointer | null;
}

export interface HomeOpts {
  env?: NodeJS.ProcessEnv;
  /** 用户目录（测试里换成临时目录） */
  home?: string;
  /** 把记着的路径换成本进程能用的（WSL 读 Windows 版 AGA 的 location.json：D:\AGA → /mnt/d/AGA） */
  mapDir?: (p: string) => string;
}

/** 和以前完全一样的写法（实例 id 按这个字符串算） */
export const defaultDataDir = (home: string = homedir()) => join(home, '.aga');
export const pointerFile = (home: string = homedir()) => join(defaultDataDir(home), 'location.json');

const isWin = process.platform === 'win32';
/** 绝对路径：Windows 要 X:\… 或 \\server\…；别的系统要 /… */
export const absoluteDir = (p: string) => (isWin ? /^([A-Za-z]:[\\/]|\\\\[^\\])/.test(p) : p.startsWith('/'));

/** Windows、/mnt/<盘> 和 Mac 上路径不分大小写 */
const caseless = (p: string) => isWin || process.platform === 'darwin' || /^\/mnt\/[a-z](\/|$)/i.test(p);
const normPath = (p: string) => {
  const r = resolve(p).replace(/[\\/]+$/, '') || resolve(p);
  return caseless(r) ? r.toLowerCase() : r;
};
export const samePath = (a: string, b: string) => normPath(a) === normPath(b);

/** 真实位置：最近一级存在的上级换成真实路径（解开链接、Windows 的短文件名），再接上还不存在的部分 */
export function realish(p: string): string {
  let at = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(at), ...rest.reverse()); } catch { /* 还不存在：往上找 */ }
    const up = dirname(at);
    if (up === at) return resolve(p);
    rest.push(at.slice(up.length).replace(/^[\\/]+/, ''));
    at = up;
  }
}

/** a 在 b 里面或者就是 b（按真实位置比） */
export function nestedIn(a: string, b: string): boolean {
  const ra = realish(a);
  const rb = realish(b);
  const rel = relative(caseless(rb) ? rb.toLowerCase() : rb, caseless(ra) ? ra.toLowerCase() : ra);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 测试进程（node --test 跑的）没指定用户目录时：不碰真的 ~/.aga。
 * 很多测试只是间接加载了 store.ts（没设 AGA_HOME），以前那样只算一个路径，现在会读 location.json
 */
const underTest = () => !!process.env.NODE_TEST_CONTEXT;

/** 读 location.json：没有为 null；内容不对时当作没有（打一行警告），不抛错。不传 home = 本机用户目录 */
export function readPointer(home?: string): Pointer | null {
  return readPointerFull(home).pointer;
}

/** 同上，另外说清楚文件是不是在但读不了（broken）：那样不能当作“没改过位置” */
export function readPointerFull(home?: string): { pointer: Pointer | null; broken: boolean } {
  if (home === undefined) {
    if (underTest()) return { pointer: null, broken: false };
    home = homedir();
  }
  const f = pointerFile(home);
  let raw: string;
  try { raw = readFileSync(f, 'utf8'); } catch (e) { return { pointer: null, broken: (e as NodeJS.ErrnoException)?.code !== 'ENOENT' }; }
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.v !== 1) throw new Error('bad format');
    const p: Pointer = { v: 1 };
    if (typeof v.dir === 'string' && v.dir) p.dir = v.dir;
    if (validChange(v.change)) p.change = v.change;
    if (v.cleanup && typeof v.cleanup.from === 'string' && Array.isArray(v.cleanup.items)) {
      p.cleanup = {
        from: v.cleanup.from, items: v.cleanup.items.filter((x: unknown) => typeof x === 'string' && safeName(x)), at: Number(v.cleanup.at) || 0,
        ...(v.cleanup.stage === 1 ? { stage: 1 as const } : {}), ...(typeof v.cleanup.sha === 'string' ? { sha: v.cleanup.sha } : {}),
      };
    }
    if (typeof v.movedFrom === 'string' && v.movedFrom) p.movedFrom = v.movedFrom;
    if (v.lastError && typeof v.lastError.code === 'string' && typeof v.lastError.to === 'string') {
      const e = v.lastError;
      p.lastError = {
        code: e.code, to: e.to, at: Number(e.at) || 0, ...(typeof e.detail === 'string' ? { detail: e.detail.slice(0, 300) } : {}),
        ...(e.mode === 'move' || e.mode === 'switch' ? { mode: e.mode } : {}), ...(e.seen === true ? { seen: true } : {}),
      };
    }
    return { pointer: p, broken: false };
  } catch (e) {
    console.warn(`[aga] ignoring unreadable ${f}: ${(e as Error)?.message ?? e}`);
    return { pointer: null, broken: true };
  }
}

function validChange(c: any): c is PendingChange {
  return !!c && typeof c === 'object' && typeof c.id === 'string' && /^[\w-]{1,32}$/.test(c.id)
    && (c.mode === 'move' || c.mode === 'switch') && typeof c.from === 'string' && typeof c.to === 'string'
    && ['requested', 'copying', 'copied', 'committed'].includes(c.step)
    && (c.kind === undefined || ['new', 'empty', 'aga'].includes(c.kind))
    && (c.items === undefined || (Array.isArray(c.items) && c.items.every((x: unknown) => typeof x === 'string' && safeName(x))));
}

/** 顶层条目的名字：不能带路径分隔符、不能是 . / ..（日志被改坏时也不会删到别处） */
const safeName = (n: string) => !!n && n !== '.' && n !== '..' && !/[\\/]/.test(n);

/** 同步地等一会儿（Windows 上杀毒软件正占着文件时重试用） */
export const pause = (ms: number) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持时不等 */ } };

/** 文件（或文件夹）内容真的写到盘上（断电、直接拔 U 盘时不丢）。Windows 上文件夹打不开，跳过 */
export function syncPath(p: string, dir = false): void {
  if (dir && isWin) return;
  let fd: number | undefined;
  try { fd = openSync(p, dir ? 'r' : 'r+'); fsyncSync(fd); } catch { /* 尽力而为 */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* 已关 */ } }
}

/** 写 location.json：先写临时文件、写到盘上再改名（写到一半崩溃、断电都不会留下坏文件）；Mac / Linux 上只让自己读写 */
export function writePointer(home: string, p: Pointer): void {
  const dir = defaultDataDir(home);
  mkdirSync(dir, { recursive: true });
  const f = join(dir, 'location.json');
  const clean: Pointer = { v: 1 };
  for (const k of ['dir', 'change', 'cleanup', 'movedFrom', 'lastError'] as const) if (p[k] !== undefined) (clean as any)[k] = p[k];
  const tmp = `${f}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', isWin ? undefined : 0o600);
  try { writeSync(fd, `${JSON.stringify(clean, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  for (let i = 0; ; i++) {
    try { renameSync(tmp, f); break; } catch (e) {
      if (i >= 4) { try { rmSync(tmp, { force: true }); } catch { /* 留着 */ } throw e; }
      pause(100 * (i + 1));
    }
  }
  syncPath(dir, true);
  // 默认位置旁边的说明：用户以为 ~/.aga 是没用的旧文件夹、把它删了，AGA 就找不到数据了
  const readme = join(dir, 'README.txt');
  try {
    if (clean.dir) writeFileSync(readme, readmeText(clean.dir));
    else rmSync(readme, { force: true });
  } catch { /* 只是说明 */ }
}

export const readmeText = (dir: string) =>
  `AGA 的数据在 ${dir}。这个文件夹里的 location.json 记着这个位置，请不要删除。\r\n`
  + `AGA's data is in ${dir}. location.json in this folder remembers that location, so please don't delete this folder.\r\n`;

/** README.txt 里写的数据位置（location.json 坏了时告诉用户数据在哪） */
export function readmeDir(home: string = homedir()): string | undefined {
  try { return /^AGA 的数据在 (.+?)。这个文件夹/m.exec(readFileSync(join(defaultDataDir(home), 'README.txt'), 'utf8'))?.[1]; } catch { return undefined; }
}

/** 改 location.json 的一部分（先读最新的） */
export function updatePointer(home: string, f: (p: Pointer) => Pointer): Pointer {
  const next = f(readPointer(home) ?? { v: 1 });
  writePointer(home, next);
  return next;
}

/**
 * 现在用哪个数据目录（同步，不搬数据）：
 * 1. AGA_HOME → 它（不看 location.json）
 * 2. location.json 里有绝对路径 → 它（里面没有 state.json、变成了链接、别的用户能改时 missing，不加载）
 * 3. location.json 坏了、默认位置里只剩搬家留下的东西 → missing（broken）：不悄悄空着启动
 * 4. 默认 ~/.aga
 */
export function resolveDataHome(o: HomeOpts = {}): DataHome {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const defaultDir = defaultDataDir(home);
  if (env.AGA_HOME) return { dir: env.AGA_HOME, source: 'env', defaultDir, pointer: null };
  const { pointer, broken } = readPointerFull(o.home);
  if (pointer?.dir) {
    const dir = o.mapDir ? o.mapDir(pointer.dir) : pointer.dir;
    if (absoluteDir(dir)) {
      const why = !existsSync(join(dir, 'state.json')) ? 'missing' : dirUnsafe(dir) ? 'unsafe' : undefined;
      return { dir, source: 'custom', defaultDir, pointer, ...(why ? { missing: true, why } : {}) };
    }
    console.warn(`[aga] ignoring data folder in location.json (not an absolute path): ${pointer.dir}`);
  }
  if (broken && !existsSync(join(defaultDir, 'state.json')) && (existsSync(join(defaultDir, 'README.txt')) || existsSync(join(defaultDir, 'state.json.moved')))) {
    const lost = readmeDir(home);
    return { dir: defaultDir, source: 'default', defaultDir, pointer: null, missing: true, why: 'broken', ...(lost ? { lost } : {}) };
  }
  return { dir: defaultDir, source: 'default', defaultDir, pointer };
}

/** 启动时：记着的自定义位置被换成了链接（junction），或者（Mac / Linux）不是自己的了、别人能改 */
function dirUnsafe(dir: string): boolean {
  try { if (lstatSync(dir).isSymbolicLink()) return true; } catch { return false; }
  return !isWin && posixUnsafe(dir, { exists: true, kind: 'aga' }) !== null;
}

/**
 * 记着的位置不能用时用户选了“用默认位置”：记下原因（那个位置还记着，盘连回来后可以一键换回去），改回默认。
 * 不留 movedFrom（默认位置上的新数据和搬走的那份不是同一个实例）；location.json 坏了时先把它另存一份
 */
export function useDefaultFolder(home: string = homedir(), why: DataHome['why'] = 'missing'): void {
  const { pointer, broken } = readPointerFull(home);
  const f = pointerFile(home);
  if (broken) try { copyFileSync(f, `${f}.broken-${Date.now()}`); } catch { /* 读不了也复制不了 */ }
  const p = pointer ?? { v: 1 as const };
  const to = p.dir ?? (broken ? readmeDir(home) ?? '' : '');
  writePointer(home, { ...p, dir: undefined, movedFrom: undefined, lastError: { code: why === 'unsafe' ? 'unsafe' : 'missing', to, at: Date.now() } });
}

// ---------- 只让自己能用 ----------
// 数据里有用户 agent 的密钥（agentEnv）、决定运行哪些程序的设置：别的用户（或以别的用户身份跑的程序）能读、能改的文件夹不行

export type PrivacyHost = 'win' | 'wsl' | 'posix';
export const privacyHost = (): PrivacyHost => (isWin ? 'win' : process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP ? 'wsl' : 'posix');

type StatLike = Pick<Stats, 'uid' | 'mode' | 'isDirectory' | 'isSymbolicLink'>;
export interface PrivacyFs { stat: (p: string) => StatLike; lstat: (p: string) => StatLike }

/** 不支持权限的文件系统（exFAT、FAT 的 U 盘，WSL 里的 Windows 盘）：什么都显示成自己的、777，设不了权限 */
const loose = (st: StatLike, uid: number) => st.uid === uid && (st.mode & 0o777) === 0o777;

/**
 * Mac / Linux：这个位置别的用户动不动得了。
 * - 上面每一级要是自己或 root 的，别人能写的要有粘滞位（像 /tmp）：不然别人能把这个文件夹换掉
 * - 已有的文件夹：不能是链接、要是自己的；已有 AGA 数据的（改用）别人不能写，state.json 只有自己能写
 * 返回 shared / changed（是链接），没问题为 null。Windows（没有 uid）不查
 */
export function posixUnsafe(dir: string, o: { exists: boolean; kind?: 'new' | 'empty' | 'aga'; fs?: PrivacyFs; uid?: number }): 'shared' | 'changed' | null {
  const uid = o.uid ?? process.getuid?.();
  if (uid === undefined) return null;
  const fs: PrivacyFs = o.fs ?? { stat: statSync, lstat: lstatSync };
  for (let a = dirname(dir); ; a = dirname(a)) {
    let st: StatLike | null = null;
    try { st = fs.stat(a); } catch { /* 没有：上面检查过上一级在 */ }
    if (st && !loose(st, uid)) {
      if (st.uid !== uid && st.uid !== 0) return 'shared';
      if ((st.mode & 0o002) && !(st.mode & 0o1000)) return 'shared';
    }
    if (dirname(a) === a) break;
  }
  if (!o.exists) return null;
  let st: StatLike;
  try { st = fs.lstat(dir); } catch { return null; }
  if (st.isSymbolicLink()) return 'changed';
  if (loose(st, uid)) return null;
  if (st.uid !== uid && uid !== 0) return 'shared';
  if (o.kind === 'aga') {
    if (st.mode & 0o002) return 'shared';
    let sj: StatLike;
    try { sj = fs.lstat(join(dir, 'state.json')); } catch { return null; }
    if (sj.isSymbolicLink() || (sj.uid !== uid && uid !== 0) || ((sj.mode & 0o022) && !loose(sj, uid))) return 'shared';
  }
  return null;
}

/** 跑一个 Windows 程序（icacls、whoami、powershell），返回输出；失败抛错 */
export type WinRun = (exe: string, args: string[], env?: Record<string, string>) => string;
const runWin: WinRun = (exe, args, env) => execFileSync(exe, args, {
  encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env: { ...process.env, ...env } } : {}),
});

/** WSL 里的 /mnt/d/x → D:\x */
const drvfsToWin = (p: string) => p.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d: string) => `${d.toUpperCase()}:`).replace(/\//g, '\\').replace(/^([A-Z]:)$/, '$1\\');

export interface PrivateOpts {
  /** 文件夹原来就有（不是这次新建的）：可能是别人建的，先拿过来再收紧 */
  existing: boolean;
  host?: PrivacyHost;
  run?: WinRun;
}

/**
 * 把数据文件夹收紧到只有自己能用（搬过去、改用之前）。
 * - Mac / Linux：chmod 700；不支持权限的盘（exFAT 等）设不了，照常用
 * - Windows（和 WSL 里的 Windows 盘）：用 icacls 去掉继承来的权限（C:\、D:\ 上“所有登录用户都能改”），只留 SYSTEM、管理员和自己；
 *   原来就有的文件夹先拿到所有权、清掉别人加的权限。设不了时：NTFS / ReFS 上不搬（抛 shared），FAT / exFAT 没有权限可设，照常；
 *   WSL 里只是尽力而为（开发用，互操作可能关着）
 */
export function makePrivate(dir: string, o: PrivateOpts): void {
  const host = o.host ?? privacyHost();
  if (host === 'posix' || (host === 'wsl' && !/^\/mnt\/[a-z](\/|$)/i.test(dir))) {
    chmodSync(dir, 0o700);
    const uid = process.getuid?.();
    const st = statSync(dir);
    if (uid !== undefined && !loose(st, uid) && (st.mode & 0o077)) throw new MoveError('shared', `mode ${(st.mode & 0o777).toString(8)}`);
    return;
  }
  const run = o.run ?? runWin;
  const wsl = host === 'wsl';
  const exe = (n: string) => (wsl ? `${n}.exe` : join(process.env.SystemRoot || 'C:\\Windows', 'System32', `${n}.exe`));
  const p = wsl ? drvfsToWin(dir) : dir;
  try {
    const sid = /S-1-[\d-]+/.exec(run(exe('whoami'), ['/user', '/fo', 'csv', '/nh']))?.[0];
    if (!sid) throw new Error('no user SID');
    const me = `*${sid}:(OI)(CI)F`;
    if (o.existing) {
      run(exe('icacls'), [p, '/grant', me]);
      // 拿所有权：别人建的文件夹，所有者随时能把权限加回去。拿不到时看所有者是不是已经是自己（或者管理员：以管理员身份运行时）
      try { run(exe('icacls'), [p, '/setowner', `*${sid}`]); } catch (e) {
        const owner = run(exe('WindowsPowerShell\\v1.0\\powershell'), ['-NoProfile', '-NonInteractive', '-Command',
          '(Get-Acl -LiteralPath $env:AGA_DIR).GetOwner([Security.Principal.SecurityIdentifier]).Value'], { AGA_DIR: p }).trim();
        if (owner !== sid && owner !== 'S-1-5-32-544') throw e;
      }
      run(exe('icacls'), [p, '/reset']);
    }
    run(exe('icacls'), [p, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', me]);
  } catch (e) {
    const detail = String((e as Error)?.message ?? e).slice(0, 200);
    if (wsl) { console.warn(`[aga] couldn't make ${dir} private: ${detail}`); return; }
    let format = '';
    try { format = run(exe('WindowsPowerShell\\v1.0\\powershell'), ['-NoProfile', '-NonInteractive', '-Command', '[IO.DriveInfo]::new($env:AGA_DRIVE).DriveFormat'], { AGA_DRIVE: p.slice(0, 3) }).trim(); } catch { /* 查不到：按 NTFS 算 */ }
    if (format && !/^(NTFS|ReFS)$/i.test(format)) { console.warn(`[aga] ${dir} is on ${format}, which has no permissions to set`); return; }
    throw new MoveError('shared', detail);
  }
}

// ---------- 同时只有一个 AGA 在搬（npm start 和桌面版一起启动时） ----------

const LOCK = 'location.lock';
/** 锁多久没更新算过期（搬的时候每 15 秒更新一次） */
const LOCK_STALE_MS = 60_000;

/** 本进程正拿着的锁（同一个进程里不会重入） */
const held = new Set<string>();

/** 拿到锁返回放开的函数；别的 AGA（或本进程里另一次调用）正拿着返回 null */
export function takeLock(home: string): (() => void) | null {
  const dir = defaultDataDir(home);
  if (held.has(dir)) return null;
  mkdirSync(dir, { recursive: true });
  const f = join(dir, LOCK);
  const body = () => JSON.stringify({ pid: process.pid, host: hostname(), platform: process.platform, at: Date.now() });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(f, 'wx', 0o600);
      try { writeSync(fd, body()); } finally { closeSync(fd); }
      const t = setInterval(() => { try { writeFileSync(f, body()); } catch { /* 下次再写 */ } }, 15_000);
      t.unref?.();
      held.add(dir);
      return () => {
        held.delete(dir);
        clearInterval(t);
        try { if (JSON.parse(readFileSync(f, 'utf8')).pid === process.pid) rmSync(f, { force: true }); } catch { /* 已经没了 */ }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
      if (!lockStale(f)) return null;
      rmSync(f, { force: true });
    }
  }
  return null;
}

function lockStale(f: string, now = Date.now()): boolean {
  let r: Running | null = null;
  let mtime = now;
  try { mtime = statSync(f).mtimeMs; r = JSON.parse(readFileSync(f, 'utf8')); } catch { /* 写到一半 / 坏了：按修改时间 */ }
  if (now - Math.max(mtime, typeof r?.at === 'number' ? r.at : 0) > LOCK_STALE_MS) return true;
  if (!r || typeof r.pid !== 'number') return false;
  if (r.host !== hostname() || r.platform !== process.platform) return false;
  if (r.pid === process.pid) return true;
  try { process.kill(r.pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException)?.code !== 'EPERM'; }
}

// ---------- 别的 AGA 在不在用这个文件夹（尽力而为） ----------

interface Running { pid: number; host: string; platform: string; at: number }
const RUNNING = 'running.json';
/** 心跳多久算过期：每 30 秒写一次，90 秒没写就算没人用了 */
const RUNNING_STALE_MS = 90_000;

/** 别的 AGA（npm start、另一个命令行、Windows 版和 WSL 里的开发版共用 /mnt/c/...）正在用这个文件夹 */
export function inUse(dir: string, now = Date.now()): boolean {
  let r: Running;
  try { r = JSON.parse(readFileSync(join(dir, RUNNING), 'utf8')); } catch { return false; }
  if (!r || typeof r.at !== 'number' || now - r.at > RUNNING_STALE_MS) return false;
  if (r.host !== hostname() || r.platform !== process.platform) return true;
  if (r.pid === process.pid) return false;
  try { process.kill(r.pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

/** 服务启动时写 running.json，每 30 秒更新一次；返回停止（删掉自己写的那份） */
export function startHeartbeat(dir: string): () => void {
  const f = join(dir, RUNNING);
  const write = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(f, JSON.stringify({ pid: process.pid, host: hostname(), platform: process.platform, at: Date.now() } satisfies Running));
    } catch { /* 写不了：只是少了这层保护 */ }
  };
  write();
  const t = setInterval(write, 30_000);
  t.unref?.();
  return () => {
    clearInterval(t);
    try { if (JSON.parse(readFileSync(f, 'utf8')).pid === process.pid) rmSync(f, { force: true }); } catch { /* 已经没了 */ }
  };
}

// ---------- 搬数据 ----------

/** 不搬的：独立副本（留在原处）、缓存和探测用的工作目录（会重建）、指向文件和说明、心跳、临时文件、标记 */
const SKIP = new Set(['worktrees', 'cache', 'acp-probe', 'location.json', 'README.txt', RUNNING, LOCK, 'state.json.moved']);
/** 系统放的文件：判断文件夹空不空时不算 */
export const SYSTEM_FILES = new Set(['desktop.ini', '.DS_Store', 'Thumbs.db']);
/** 默认位置（location.json 所在）搬回来时，这些在也算空 */
export const DEFAULT_LEFTOVERS = new Set(['location.json', 'README.txt', RUNNING, LOCK, 'worktrees', 'state.json.moved', 'cache', 'acp-probe']);
const isTmp = (n: string) => n.endsWith('.tmp') || n.startsWith('.aga-move-') || n.startsWith('.aga-write-test-')
  || n.startsWith('location.json.broken-') || n.startsWith('state.json.unreadable-');
export const skipped = (n: string) => SKIP.has(n) || SYSTEM_FILES.has(n) || isTmp(n);

/** 要搬的顶层条目，state.json 放最后（它在了才算搬完） */
export async function itemsToMove(from: string): Promise<string[]> {
  const names = (await readdir(from)).filter((n) => !skipped(n)).sort();
  return [...names.filter((n) => n !== 'state.json'), ...(names.includes('state.json') ? ['state.json'] : [])];
}

/** 一组条目一共多少字节（符号链接不跟进去） */
export async function sizeOf(base: string, names: string[]): Promise<number> {
  let total = 0;
  const walk = async (p: string): Promise<void> => {
    let st;
    try { st = await lstat(p); } catch { return; }
    if (st.isDirectory()) { for (const n of await readdir(p).catch(() => [] as string[])) await walk(join(p, n)); }
    else if (st.isFile()) total += st.size;
  };
  for (const n of names) await walk(join(base, n));
  return total;
}

/** 搬 / 改用这一步的结果。locked = 另一个 AGA 正在搬（这次不启动） */
export type ChangeResult =
  | { status: 'none' }
  | { status: 'locked' }
  | { status: 'done'; mode: 'move' | 'switch'; dir: string }
  | { status: 'failed'; mode: 'move' | 'switch'; code: string; detail?: string; dir: string };

export interface ChangeHooks {
  /** 每一步之后（测试在这里模拟崩溃）：marker、copied、verified、committed、renamed */
  after?: (point: string) => void | Promise<void>;
  /** 复制第 n 个文件之前（测试在这里模拟崩溃、磁盘满） */
  file?: (n: number, rel: string) => void | Promise<void>;
}

export interface ChangeOpts extends HomeOpts {
  /** 进度：0–1 */
  onProgress?: (fraction: number) => void;
  hooks?: ChangeHooks;
  /** 测试用：别的 AGA 在不在用 */
  inUse?: (dir: string) => boolean;
  /** 测试用：收紧权限（默认 makePrivate） */
  makePrivate?: (dir: string, o: PrivateOpts) => void;
}

/** 有 crash 标记的错误：测试模拟的崩溃，不回滚，直接抛出去（真的崩溃时进程就没了） */
export const isCrash = (e: unknown) => !!(e && typeof e === 'object' && (e as { crash?: unknown }).crash === true);

/** 带错误码的失败（回滚后记进 lastError） */
class MoveError extends Error {
  constructor(readonly code: string, readonly detail?: string) { super(code); }
}

/** 系统错误 → 给用户看的原因 */
function codeOf(e: unknown): { code: string; detail?: string } {
  if (e instanceof MoveError) return { code: e.code, detail: e.detail };
  const err = e as NodeJS.ErrnoException;
  const detail = String(err?.message ?? e).slice(0, 300);
  switch (err?.code) {
    case 'ENOSPC': case 'EDQUOT': return { code: 'no-space', detail };
    case 'EACCES': case 'EPERM': case 'EROFS': return { code: 'not-writable', detail };
    case 'EEXIST': case 'ENOTEMPTY': return { code: 'not-empty', detail };
    case 'ENOENT': return { code: 'missing', detail };
    case 'ENAMETOOLONG': return { code: 'too-long', detail };
    default: return { code: 'copy-failed', detail };
  }
}

/** 解析 state.json：要是 AGA 的数据（version 1） */
export function parseState(text: string): { tasks: number; projects: number } | null {
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || v.version !== 1) return null;
    return { tasks: Array.isArray(v.tasks) ? v.tasks.length : 0, projects: Array.isArray(v.settings?.projects) ? v.settings.projects.length : 0 };
  } catch { return null; }
}

/** 目标文件夹里除了允许的还有没有别的 */
function foreignEntries(dir: string, allowed: Set<string>, isDefault: boolean): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => !allowed.has(n) && !SYSTEM_FILES.has(n) && !(isDefault && DEFAULT_LEFTOVERS.has(n)));
}

const lstatOrNull = (p: string) => { try { return lstatSync(p); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null; throw e; } };
const sha256 = async (f: string) => createHash('sha256').update(await readFile(f)).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 启动时做 location.json 里记着的更改（没有就什么都不做）。只在服务启动之前调用；同时只有一个进程在做（location.lock）。
 * 搬：requested → copying（目标里放 .aga-move-<id> 标记，state.json 最后复制）→ 核对 → copied → 提交（一次改名写 location.json）
 *     → committed：旧位置的 state.json 改名成 state.json.moved、去掉标记、清掉日志。旧副本在新位置读到数据之后删（cleanupOld）。
 * 提交之前任何一步出错：只删这次在目标里建的东西，记下 lastError，留在原来的位置。提交之后出错：下次启动再试，不回滚。
 * 改用：检查目标里的 state.json → 提交（只改指向）。
 * 目标按请求时的样子再查一遍（还是不是那个文件夹、是不是链接、别的用户能不能动），不对就不搬
 */
export async function runChange(o: ChangeOpts = {}): Promise<ChangeResult> {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  if (env.AGA_HOME) return { status: 'none' };
  if (!readPointer(o.home)?.change) return { status: 'none' };
  const unlock = takeLock(home);
  if (!unlock) return { status: 'locked' };
  try { return await runLocked(o, home); } finally { unlock(); }
}

async function runLocked(o: ChangeOpts, home: string): Promise<ChangeResult> {
  // 拿到锁之后再读一次：等锁的时候别的进程可能已经做完了
  const first = readPointer(home);
  if (!first?.change) return { status: 'none' };
  let p: Pointer = first;
  const defaultDir = defaultDataDir(home);
  const busy = o.inUse ?? inUse;
  const privatize = o.makePrivate ?? makePrivate;
  const hooks = o.hooks ?? {};
  const save = (next: Pointer) => { writePointer(home, next); p = next; };
  let c: PendingChange = first.change;
  const toIsDefault = samePath(c.to, defaultDir);
  const marker = join(c.to, `.aga-move-${c.id}`);

  // 提交之后：只剩收尾（改名旧的 state.json、去掉标记），失败下次再试（杀毒软件、资源管理器占着文件时先等一等再试几次）
  const finish = async (): Promise<ChangeResult> => {
    try {
      if (c.mode === 'move') {
        const old = join(c.from, 'state.json');
        if (!samePath(c.from, c.to) && existsSync(old) && existsSync(join(c.to, 'state.json'))) {
          for (let i = 0; ; i++) {
            try { await rename(old, join(c.from, 'state.json.moved')); break; } catch (e) { if (i >= 4) throw e; await sleep(200 * (i + 1)); }
          }
        }
        await hooks.after?.('renamed');
        await rm(marker, { force: true });
      }
      const cur = readPointer(home) ?? p;
      save({ ...cur, change: undefined });
    } catch (e) {
      if (isCrash(e)) throw e;
      console.error('[aga] finishing the data folder move (will retry next start):', (e as Error)?.message ?? e);
    }
    return { status: 'done', mode: c.mode, dir: c.to };
  };

  if (c.step === 'committed') return finish();

  try {
    if (!absoluteDir(c.to)) throw new MoveError('not-absolute');
    if (c.mode === 'switch') {
      const st = lstatOrNull(c.to);
      if (!st) throw new MoveError('missing');
      if (st.isSymbolicLink() || !samePath(realish(c.to), c.to)) throw new MoveError('changed');
      let info: ReturnType<typeof parseState> = null;
      try { info = parseState(await readFile(join(c.to, 'state.json'), 'utf8')); } catch (e) {
        throw (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? new MoveError('missing') : e;
      }
      if (!info) throw new MoveError('bad-data');
      if (busy(c.to)) throw new MoveError('in-use');
      const unsafe = posixUnsafe(c.to, { exists: true, kind: 'aga' });
      if (unsafe) throw new MoveError(unsafe);
      privatize(c.to, { existing: true });
      // 改用别的文件夹不算搬家：不记 movedFrom（那里的实例 id 按它自己的记录）
      save({ ...p, dir: toIsDefault ? undefined : c.to, movedFrom: undefined, lastError: undefined, change: undefined });
      await hooks.after?.('committed');
      return { status: 'done', mode: 'switch', dir: c.to };
    }

    // ---------- 搬 ----------
    if (samePath(c.from, c.to)) throw new MoveError('same');
    // 按真实位置：目标在来源里面（比如经过一个指回来的链接）会把文件夹复制进它自己
    if (nestedIn(c.to, c.from)) throw new MoveError('inside-current');
    if (nestedIn(c.from, c.to) && !toIsDefault) throw new MoveError('contains-current');
    if (!existsSync(join(c.from, 'state.json'))) throw new MoveError('no-data');
    if (busy(c.from)) throw new MoveError('source-in-use');

    if (c.step === 'requested') {
      // 目标：请求时不存在的现在也要不存在（自己建，只让自己能用）；请求时是空文件夹的要还是那个样子（不是链接、是自己的、空的）
      const st = lstatOrNull(c.to);
      if (!st) {
        if (c.kind && c.kind !== 'new') throw new MoveError('missing');
        const parentBad = posixUnsafe(c.to, { exists: false });
        if (parentBad) throw new MoveError(parentBad);
        c = { ...c, createdTo: true };
        save({ ...p, change: c });
        // 不连上一级一起建：上一级不在了（盘拔了）就算失败，回滚时也只删这一层
        await mkdir(c.to, { mode: 0o700 });
        privatize(c.to, { existing: false });
      } else {
        if (st.isSymbolicLink()) throw new MoveError('changed');
        if (!st.isDirectory()) throw new MoveError('not-folder');
        // 请求时还没有、又不是我们上次建的：中间有人建了它
        if (c.kind === 'new' && !c.createdTo) throw new MoveError('changed');
        const bad = posixUnsafe(c.to, { exists: true, kind: 'empty' });
        if (bad) throw new MoveError(bad);
        const extra = foreignEntries(c.to, new Set([`.aga-move-${c.id}`]), toIsDefault);
        if (extra.length) throw new MoveError('not-empty', extra.slice(0, 5).join(', '));
        privatize(c.to, { existing: true });
      }
      // 上面哪一级被换成了链接：真实位置和请求时的不一样
      if (!samePath(realish(c.to), c.to)) throw new MoveError('changed');
      if (nestedIn(c.to, c.from)) throw new MoveError('inside-current');
      writeFileSync(marker, `AGA is moving its data here (${c.from}). Don't put files in this folder until it finishes.\n`);
      const items = await itemsToMove(c.from);
      c = { ...c, step: 'copying', items };
      save({ ...p, change: c });
      await hooks.after?.('marker');
    }

    if (c.step === 'copying') {
      const items = c.items ?? [];
      // 上次复制到一半：标记在、目标里只有我们的东西时，删掉重来
      if (!existsSync(marker)) throw new MoveError('not-empty', 'marker missing');
      const tst = lstatOrNull(c.to);
      if (!tst || tst.isSymbolicLink() || !samePath(realish(c.to), c.to)) throw new MoveError('changed');
      const extra = foreignEntries(c.to, new Set([`.aga-move-${c.id}`, 'state.json.tmp', ...items]), toIsDefault);
      if (extra.length) throw new MoveError('not-empty', extra.slice(0, 5).join(', '));
      for (const n of [...items, 'state.json.tmp']) await rm(join(c.to, n), { recursive: true, force: true });
      // 来源这时也可能多了 / 少了条目（上次之后又跑过一次）：按现在的重新算，并且先记下来（回滚时删得到）
      const now = await itemsToMove(c.from);
      if (now.join('\n') !== items.join('\n')) {
        c = { ...c, items: [...new Set([...items, ...now])] };
        save({ ...p, change: c });
      }
      const list = now;
      const total = await sizeOf(c.from, list);
      try {
        const s = await statfs(c.to);
        if (s.bavail * s.bsize < total * 1.1 + 20 * 1024 * 1024) throw new MoveError('no-space', `${total} bytes needed`);
      } catch (e) { if (e instanceof MoveError) throw e; /* 查不了可用空间：照常复制，满了会报 ENOSPC */ }
      const ctx: CopyCtx = { n: 0, done: 0, total, hooks, base: c.from, onProgress: o.onProgress };
      o.onProgress?.(0);
      for (const n of list) {
        if (n === 'state.json') {
          // 最后复制，先写临时文件再改名：state.json 在了就一定是完整的
          await copyEntry(join(c.from, n), join(c.to, 'state.json.tmp'), ctx, n);
          await rename(join(c.to, 'state.json.tmp'), join(c.to, n));
        } else await copyEntry(join(c.from, n), join(c.to, n), ctx, n);
      }
      // 每个文件复制完都写到盘上了（copyEntry）；文件夹本身（新的条目、state.json 的改名）也要
      syncPath(c.to, true);
      await hooks.after?.('copied');
      await verify(c.from, c.to, list);
      c = { ...c, step: 'copied', items: list };
      save({ ...p, change: c });
      await hooks.after?.('verified');
    }

    if (c.step === 'copied') {
      const list = c.items ?? [];
      // 上次核对完还没提交：再核对一次（这期间来源不该变；变了就不提交）
      await verify(c.from, c.to, list);
      const sha = await sha256(join(c.to, 'state.json'));
      // ---- 提交：一次写 location.json。这之后 AGA 就用新位置 ----
      c = { ...c, step: 'committed' };
      save({ ...p, dir: toIsDefault ? undefined : c.to, movedFrom: c.from, cleanup: { from: c.from, items: list, at: Date.now(), sha }, lastError: undefined, change: c });
      await hooks.after?.('committed');
      o.onProgress?.(1);
      return finish();
    }
    throw new MoveError('copy-failed', `unknown step ${c.step}`);
  } catch (e) {
    if (isCrash(e)) throw e;
    const { code, detail } = codeOf(e);
    console.error(`[aga] couldn't ${c.mode === 'move' ? 'move the data to' : 'switch to'} ${c.to}: ${code}${detail ? ` (${detail})` : ''}`);
    // 只删这次在目标里建的（有我们的标记才删：证明是我们放进去的）；state.json 一定删（复制失败的文件夹不能看起来像 AGA 的数据）
    if (c.mode === 'move' && existsSync(marker)) {
      for (const n of [...new Set([...(c.items ?? []), 'state.json', 'state.json.tmp'])]) await rm(join(c.to, n), { recursive: true, force: true }).catch(() => {});
      await rm(marker, { force: true }).catch(() => {});
    }
    if (c.mode === 'move' && c.createdTo) await rmdir(c.to).catch(() => { /* 不空（有别的文件）就留着 */ });
    const cur = readPointer(home) ?? p;
    save({ ...cur, change: undefined, lastError: { code, to: c.to, mode: c.mode, ...(detail ? { detail: detail.slice(0, 300) } : {}), at: Date.now() } });
    return { status: 'failed', mode: c.mode, code, ...(detail ? { detail } : {}), dir: c.from };
  }
}

interface CopyCtx {
  n: number;
  done: number;
  total: number;
  hooks: ChangeHooks;
  base: string;
  onProgress?: (f: number) => void;
}

/** 复制一个条目（文件夹递归）：保留修改时间，符号链接原样复制，别的（套接字、管道）不复制；目标已有同名的报 EEXIST。文件写到盘上才算完 */
async function copyEntry(src: string, dst: string, ctx: CopyCtx, rel: string): Promise<void> {
  const st = await lstat(src);
  if (st.isSymbolicLink()) {
    const target = await readlink(src);
    let type: 'file' | 'dir' | 'junction' = 'file';
    try { if ((await stat(src)).isDirectory()) type = isWin ? 'junction' : 'dir'; } catch { /* 指向的东西不在了 */ }
    await symlink(target, dst, type);
    return;
  }
  if (st.isDirectory()) {
    await mkdir(dst);
    for (const n of (await readdir(src)).sort()) await copyEntry(join(src, n), join(dst, n), ctx, `${rel}/${n}`);
    await utimes(dst, st.atime, st.mtime).catch(() => {});
    syncPath(dst, true);
    return;
  }
  if (!st.isFile()) return;
  ctx.n++;
  await ctx.hooks.file?.(ctx.n, rel);
  await copyFile(src, dst, FS.COPYFILE_EXCL);
  await utimes(dst, st.atime, st.mtime).catch(() => {});
  const fh = await open(dst, 'r+');
  try { await fh.sync(); } finally { await fh.close(); }
  ctx.done += st.size;
  if (ctx.total > 0) ctx.onProgress?.(Math.min(0.99, ctx.done / ctx.total));
}

/** 一棵树的样子：相对路径 → 类型和大小（符号链接是指向） */
async function shape(base: string, names: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (p: string, rel: string): Promise<void> => {
    const st = await lstat(p);
    if (st.isSymbolicLink()) out.set(rel, `l:${await readlink(p)}`);
    else if (st.isDirectory()) {
      out.set(rel, 'd');
      for (const n of await readdir(p)) await walk(join(p, n), `${rel}/${n}`);
    } else if (st.isFile()) out.set(rel, `f:${st.size}`);
  };
  for (const n of names) await walk(join(base, n), n);
  return out;
}

/** 核对：两边的路径、大小、符号链接一样；state.json 内容完全一样、是 AGA 的数据 */
async function verify(from: string, to: string, names: string[]): Promise<void> {
  const [a, b] = await Promise.all([shape(from, names), shape(to, names)]);
  for (const [k, v] of a) if (b.get(k) !== v) throw new MoveError('verify', `${k}: ${v} → ${b.get(k) ?? 'missing'}`);
  for (const k of b.keys()) if (!a.has(k)) throw new MoveError('verify', `${k}: extra`);
  if (!names.includes('state.json')) throw new MoveError('no-data');
  const [ha, hb] = await Promise.all([sha256(join(from, 'state.json')), sha256(join(to, 'state.json'))]);
  if (ha !== hb) throw new MoveError('verify', 'state.json differs');
  if (!parseState(await readFile(join(to, 'state.json'), 'utf8'))) throw new MoveError('bad-data');
}

/**
 * 新位置读到了数据之后删旧副本，分两次（每次都要这次启动真的读到了新位置的 state.json：stateOk）：
 * 1. 删搬过的条目和会重建的缓存，留下 state.json.moved（最后一份好的 state.json）
 * 2. 下一次成功启动：删 state.json.moved、过期的心跳、空了的 worktrees；旧文件夹空了（又不是默认位置）就删掉
 * 独立副本（worktrees）还有内容时留着，location.json、README.txt 留着。
 * 旧位置的 state.json 还在：收尾（改名）还没做完时等下次；和搬过去时的是同一份（sha）就当旧副本；不一样（有人又在那里用了）什么都不删。
 * 失败下次启动再试
 */
export async function cleanupOld(o: HomeOpts & { dir: string; stateOk: boolean }): Promise<void> {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  if (env.AGA_HOME) return;
  const ptr = readPointer(o.home);
  const c = ptr?.cleanup;
  if (!c) return;
  const same = (x?: Pointer['cleanup']) => x?.from === c.from && x.at === c.at;
  const drop = () => updatePointer(home, (p) => (same(p.cleanup) ? { ...p, cleanup: undefined } : p));
  try {
    if (samePath(c.from, o.dir)) { drop(); return; }
    // 新位置的数据没读到（盘上的文件坏了、还没同步完）：旧的一份都不能删
    if (!o.stateOk) return;
    let text: string;
    try { text = await readFile(join(o.dir, 'state.json'), 'utf8'); } catch { return; }
    if (!parseState(text)) return;
    const oldState = join(c.from, 'state.json');
    if (existsSync(oldState)) {
      if (ptr.change?.step === 'committed') return;
      if (!c.sha || (await sha256(oldState)) !== c.sha) { drop(); return; }
      await rename(oldState, join(c.from, 'state.json.moved'));
    }
    if (c.stage !== 1) {
      const keep = new Set(['worktrees', 'location.json', 'README.txt', 'state.json', 'state.json.moved']);
      for (const n of [...c.items, 'cache', 'acp-probe']) {
        if (keep.has(n) || !safeName(n)) continue;
        await rm(join(c.from, n), { recursive: true, force: true });
      }
      updatePointer(home, (p) => (same(p.cleanup) ? { ...p, cleanup: { ...c, stage: 1 } } : p));
      return;
    }
    await rm(join(c.from, 'state.json.moved'), { force: true });
    await rmdir(join(c.from, 'worktrees')).catch(() => { /* 还有副本或者本来就没有 */ });
    // 上次没正常退出留下的心跳（没人在用了）
    if (!inUse(c.from)) await rm(join(c.from, RUNNING), { force: true }).catch(() => {});
    if (!samePath(c.from, defaultDataDir(home))) await rmdir(c.from).catch(() => { /* 还有别的东西 */ });
    drop();
  } catch (e) {
    console.error('[aga] removing the old data copy failed (will retry next start):', (e as Error)?.message ?? e);
  }
}

/** 新的更改的 id */
export const changeId = () => randomBytes(4).toString('hex');
