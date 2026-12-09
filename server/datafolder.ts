// 改数据位置：检查用户选的文件夹能不能用（checkTarget），记下要做的更改（requestChange，下次启动时 datahome.runChange 去做）。
// 检查的规则是纯的（平台、文件系统都可以换掉，测试里不碰真的数据目录）。
import * as nodeFs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { DEFAULT_LEFTOVERS, SYSTEM_FILES, absoluteDir, changeId, parseState, posixUnsafe, readPointer, resolveDataHome, updatePointer, type PendingChange } from './datahome.ts';

export type HostPlatform = 'windows' | 'wsl' | 'mac' | 'linux' | 'other';

/** 检查用到的文件操作（同步；测试可以换成假的） */
export interface CheckFs {
  existsSync: (p: string) => boolean;
  statSync: (p: string) => { isDirectory(): boolean; mtimeMs: number; dev?: number | bigint };
  readdirSync: (p: string) => string[];
  readFileSync: (p: string, enc: 'utf8') => string;
  realpathSync: (p: string) => string;
  mkdirSync: (p: string) => unknown;
  writeFileSync: (p: string, data: string) => void;
  renameSync: (a: string, b: string) => void;
  rmSync: (p: string, o: { force: boolean }) => void;
  rmdirSync: (p: string) => void;
  openSync: (p: string, flags: string) => number;
  closeSync: (fd: number) => void;
  statfsSync?: (p: string) => { bavail: number | bigint; bsize: number | bigint };
  /** 只查能不能写（输入时的检查不真的建文件夹、写文件） */
  accessSync?: (p: string, mode: number) => void;
}

export interface CheckCtx {
  platform: HostPlatform;
  /** 现在的数据目录 */
  current: string;
  /** 默认位置（location.json 所在） */
  defaultDir: string;
  /** 用户目录（展开 ~） */
  home: string;
  /** AGA 知道的项目文件夹（本机路径） */
  projects: string[];
  /** 独立副本的根目录 */
  worktreeRoots: string[];
  /** 临时目录 */
  tmpdirs: string[];
  /** 打包的应用所在的文件夹（安装、更新时会被换掉） */
  appDir?: string;
  /** 用户输入的路径 → 本进程能用的（WSL 上 C:\… → /mnt/c/…） */
  toLocal?: (p: string) => string;
  fs?: CheckFs;
  /** 要搬的数据有多大（字节） */
  dataBytes?: () => Promise<number>;
  /** 别的 AGA 在不在用这个文件夹 */
  inUse?: (dir: string) => boolean;
  /** 别的用户也能用的文件夹（C:\Users\Public 这种）：不能放 */
  sharedDirs?: string[];
  /** 别的用户能不能动这个位置（Mac / Linux 查所有者和权限）；不传时用真的文件系统时查，换了假的 fs 时不查 */
  privacy?: (path: string, o: { exists: boolean; kind: 'new' | 'empty' | 'aga' }) => string | null;
}

/** 检查的用途：final = 真的要改了（requestChange）：这时才真的试着建文件夹、写文件；输入时的检查只看权限，不在用户的盘上留下东西 */
export interface CheckOpts { final?: boolean }

export type CheckResult =
  | { ok: true; path: string; kind: 'new' | 'empty' | 'aga'; info?: { tasks: number; projects: number; savedAt: number }; needBytes?: number; freeBytes?: number }
  | { ok: false; error: string; path?: string; suggest?: string; detail?: string; needBytes?: number; freeBytes?: number };

export const MAX_PATH = 400;
const MB = 1024 * 1024;

/** 这个平台的路径函数 */
const pathOf = (plat: HostPlatform) => (plat === 'windows' ? win32 : posix);
/** Windows、/mnt/<盘>、Mac 上不分大小写 */
const caseless = (plat: HostPlatform, p: string) => plat === 'windows' || plat === 'mac' || /^\/mnt\/[a-z](\/|$)/i.test(p);

const defaultFs = (): CheckFs => ({ ...(nodeFs as unknown as CheckFs), realpathSync: (p: string) => nodeFs.realpathSync.native(p) });

function makePaths(ctx: CheckCtx) {
  const P = pathOf(ctx.platform);
  const fs = ctx.fs ?? defaultFs();
  /** 真实位置（保留大小写）：最近一级存在的上级换成真实路径（解开链接、Windows 的短文件名），再接上还不存在的部分 */
  const realKeep = (p: string) => {
    let at = P.resolve(p);
    const rest: string[] = [];
    for (;;) {
      try { if (fs.existsSync(at)) { at = fs.realpathSync(at); break; } } catch { /* 用原样 */ break; }
      const up = P.dirname(at);
      if (up === at) break;
      rest.unshift(P.basename(at));
      at = up;
    }
    const r = rest.length ? P.join(at, ...rest) : at;
    return P.parse(r).root === r ? r : r.replace(/[\\/]+$/, '');
  };
  const real = (p: string) => {
    let r = realKeep(p);
    if (/^[A-Za-z]:$/.test(r)) r += '\\';
    return caseless(ctx.platform, r) ? r.toLowerCase() : r;
  };
  const same = (a: string, b: string) => real(a) === real(b);
  /** a 在 b 下面（不含相等） */
  const under = (a: string, b: string) => {
    const rel = P.relative(real(b), real(a));
    return !!rel && !rel.startsWith('..') && !P.isAbsolute(rel);
  };
  const within = (a: string, b: string) => same(a, b) || under(a, b);
  return { P, fs, same, under, within, realKeep };
}

/** 去掉引号、换成本机路径、展开 ~ */
export function cleanInput(raw: string, ctx: Pick<CheckCtx, 'toLocal' | 'home' | 'platform'>): string {
  let p = raw.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (ctx.toLocal) p = ctx.toLocal(p);
  if (p === '~' || /^~[\\/]/.test(p)) p = pathOf(ctx.platform).join(ctx.home, p.slice(1));
  return p;
}

/**
 * 检查用户选的文件夹（顺序就是优先级）：
 * 格式 → 位置（WSL、网络、整个盘、和现在的数据目录的关系、项目、临时、共用、程序文件夹、副本根目录）→ 是不是文件夹 → 里面有什么
 * → 别的用户能不能动 → 有没有别的 AGA 在用 → 能不能写 → 空间够不够
 * kind：new = 还没有（会建），empty = 空的（搬过去），aga = 已经有 AGA 的数据（改用它）。path 是真实位置（不含链接）
 */
export async function checkTarget(raw: string, ctx: CheckCtx, depth = 0, opts: CheckOpts = {}): Promise<CheckResult> {
  const { P, fs, same, under, within, realKeep } = makePaths(ctx);
  const win = ctx.platform === 'windows';
  const input = cleanInput(String(raw ?? ''), ctx);
  if (!input) return { ok: false, error: 'bad-request' };
  if (input.length > MAX_PATH) return { ok: false, error: 'too-long' };
  // 只认完整的路径
  if (win ? !/^([A-Za-z]:[\\/]|\\\\[^\\])/.test(input) : !input.startsWith('/')) return { ok: false, error: 'not-absolute' };
  if (win && /^\\\\(wsl\.localhost|wsl\$)\\/i.test(input)) return { ok: false, error: 'wsl-path' };
  if (win && input.startsWith('\\\\')) return { ok: false, error: 'network' };
  if (!win && input.startsWith('//')) return { ok: false, error: 'network' };
  const path = realKeep(input);
  const fail = (error: string, extra: Partial<Extract<CheckResult, { ok: false }>> = {}): CheckResult => ({ ok: false, error, path, ...extra });
  /** 建议改用里面的 AGA 子文件夹（它本身也要能用） */
  const suggestSub = async () => {
    if (depth > 0) return {};
    const r = await checkTarget(P.join(path, 'AGA'), { ...ctx, toLocal: undefined }, 1);
    return r.ok && r.kind !== 'aga' ? { suggest: r.path } : {};
  };
  if (ctx.platform === 'wsl' && (path === '/mnt/wsl' || path.startsWith('/mnt/wsl/') || path === '/run' || path.startsWith('/run/'))) return fail('temp');
  // 整个盘（D:\、/、挂载点）：不直接放，放进里面的 AGA 文件夹
  if (P.parse(path).root === path) return fail('root', await suggestSub());
  // 和现在的数据目录：同一个、在它里面、它在这里面（搬回默认位置除外：现在的自定义位置不会在 ~/.aga 里面）
  if (same(path, ctx.current)) return fail('same');
  if (under(path, ctx.current)) return fail('inside-current');
  if (under(ctx.current, path) && !same(path, ctx.defaultDir)) return fail('contains-current');
  // 数据里有用户 agent 的密钥：不能放进项目（可能被提交、被 agent 读到）
  if (ctx.projects.some((p) => p && within(path, p))) return fail('in-project');
  if (ctx.tmpdirs.some((t) => t && within(path, t))) return fail('temp');
  if (ctx.sharedDirs?.some((t) => t && within(path, t))) return fail('shared');
  if (ctx.appDir && within(path, ctx.appDir)) return fail('in-app');
  if (ctx.worktreeRoots.some((r) => r && within(path, r)) || /^(worktrees|\.aga-worktrees)$/i.test(P.basename(path))) return fail('worktree-root');

  const isDefault = same(path, ctx.defaultDir);
  let kind: 'new' | 'empty' | 'aga';
  let info: { tasks: number; projects: number; savedAt: number } | undefined;
  if (!fs.existsSync(path)) {
    const parent = P.dirname(path);
    let ok = false;
    try { ok = fs.statSync(parent).isDirectory(); } catch { /* 没有 */ }
    if (!ok) return fail('no-parent');
    kind = 'new';
  } else {
    let st: ReturnType<CheckFs['statSync']> | null = null;
    try { st = fs.statSync(path); } catch { /* 读不了 */ }
    if (!st?.isDirectory()) return fail('not-folder');
    // 挂载点（U 盘、另一个分区的最上层）：和整个盘一样
    try {
      const up = fs.statSync(P.dirname(path));
      if (st.dev !== undefined && up.dev !== undefined && st.dev !== up.dev && !isDefault) return fail('root', await suggestSub());
    } catch { /* 查不了：不拦 */ }
    let names: string[];
    try { names = fs.readdirSync(path); } catch (e) { return fail('not-writable', { detail: (e as NodeJS.ErrnoException)?.code }); }
    const rest = names.filter((n) => !SYSTEM_FILES.has(n) && !(isDefault && DEFAULT_LEFTOVERS.has(n)));
    if (!rest.length) kind = 'empty';
    else if (names.includes('state.json')) {
      let st: ReturnType<typeof parseState> = null;
      let savedAt = 0;
      try { st = parseState(fs.readFileSync(P.join(path, 'state.json'), 'utf8')); savedAt = fs.statSync(P.join(path, 'state.json')).mtimeMs; } catch { /* 读不了 */ }
      if (!st) return fail('bad-data');
      kind = 'aga';
      info = { ...st, savedAt };
    } else return fail('not-empty', await suggestSub());
  }
  // 别的用户能动的位置：数据里有密钥、决定运行哪些程序
  const privacy = ctx.privacy ?? (ctx.fs || win ? null : (p: string, o: { exists: boolean; kind: 'new' | 'empty' | 'aga' }) => posixUnsafe(p, o));
  const unsafe = privacy?.(path, { exists: kind !== 'new', kind });
  if (unsafe) return fail(unsafe === 'changed' ? 'shared' : unsafe);
  if (kind === 'aga') {
    if (ctx.inUse?.(path)) return fail('in-use');
    // 改用：state.json 要能写
    try { fs.closeSync(fs.openSync(P.join(path, 'state.json'), 'r+')); } catch (e) { return fail('not-writable', { detail: (e as NodeJS.ErrnoException)?.code }); }
    return { ok: true, path, kind, info };
  }
  // 搬过去：要能建、能写、能改名、能删。真的要改时才试（建文件夹、写文件）；输入时只看权限，不在用户的盘上（云盘里）留下东西
  if (opts.final) {
    const created = kind === 'new';
    try {
      if (created) fs.mkdirSync(path);
      const a = P.join(path, `.aga-write-test-${randomBytes(4).toString('hex')}`);
      fs.writeFileSync(a, 'test');
      fs.renameSync(a, `${a}.2`);
      fs.rmSync(`${a}.2`, { force: true });
    } catch (e) {
      return fail('not-writable', { detail: (e as NodeJS.ErrnoException)?.code });
    } finally {
      if (created) try { fs.rmdirSync(path); } catch { /* 删不了：留一个空文件夹 */ }
    }
  } else if (fs.accessSync) {
    try { fs.accessSync(kind === 'new' ? P.dirname(path) : path, nodeFs.constants.W_OK); } catch (e) {
      return fail('not-writable', { detail: (e as NodeJS.ErrnoException)?.code });
    }
  }
  // 空间：要搬的数据 ×1.1 再加 20 MB
  if (!ctx.dataBytes) return { ok: true, path, kind };
  const needBytes = Math.round((await ctx.dataBytes()) * 1.1 + 20 * MB);
  let freeBytes: number | undefined;
  if (fs.statfsSync) {
    let at = path;
    while (!fs.existsSync(at) && P.dirname(at) !== at) at = P.dirname(at);
    try { const s = fs.statfsSync(at); freeBytes = Number(s.bavail) * Number(s.bsize); } catch { /* 查不了：不拦 */ }
  }
  if (freeBytes !== undefined && freeBytes < needBytes) return fail('no-space', { needBytes, freeBytes });
  return { ok: true, path, kind, needBytes, ...(freeBytes !== undefined ? { freeBytes } : {}) };
}

// ---------- 记下要做的更改 ----------

export interface RequestCtx {
  home: string;
  env: NodeJS.ProcessEnv;
  /** 现在的数据目录 */
  current: string;
  /** 正在运行的任务数 */
  running: () => number;
  /** 检查（final：真的试着写） */
  check: (path: string, opts: CheckOpts) => Promise<CheckResult>;
  /** 马上把状态写下去 */
  saveNow: () => void;
  inUse?: (dir: string) => boolean;
  now?: number;
}

export interface RequestResult { status: number; body: Record<string, unknown> }

/**
 * 用户点了“搬过去 / 改用这里”：检查（不信之前的 check），把状态写下去，在 location.json 里记下 change（step requested）。
 * 真正搬在下次启动、读 state.json 之前（datahome.runChange）。重启由调用方做
 */
export async function requestChange(ctx: RequestCtx, raw: unknown): Promise<RequestResult> {
  if (typeof raw !== 'string' || !raw.trim()) return { status: 400, body: { error: 'bad-request' } };
  const h = resolveDataHome({ env: ctx.env, home: ctx.home });
  if (h.source === 'env') return { status: 409, body: { error: 'env' } };
  if (readPointer(ctx.home)?.change) return { status: 409, body: { error: 'pending' } };
  if (ctx.running() > 0) return { status: 409, body: { error: 'busy' } };
  const r = await ctx.check(raw, { final: true });
  if (!r.ok) return { status: r.error === 'in-use' ? 409 : 400, body: { ...r } };
  if (!absoluteDir(r.path)) return { status: 400, body: { error: 'not-absolute' } };
  const mode: PendingChange['mode'] = r.kind === 'aga' ? 'switch' : 'move';
  // 别的 AGA（比如命令行版）也在用现在的文件夹：搬走会让它写到一半
  if (mode === 'move' && ctx.inUse?.(ctx.current)) return { status: 409, body: { error: 'source-in-use' } };
  ctx.saveNow();
  // 记下检查时的真实路径和样子：启动时不一样了（被换成链接、被别人建了）就不搬
  const change: PendingChange = { id: changeId(), mode, from: ctx.current, to: r.path, kind: r.kind, step: 'requested', at: ctx.now ?? Date.now() };
  updatePointer(ctx.home, (p) => ({ ...p, lastError: undefined, change }));
  return { status: 200, body: { mode, to: r.path } };
}

/** 取消还没开始的更改（只在 requested 时） */
export function cancelChange(home: string): RequestResult {
  const c = readPointer(home)?.change;
  if (!c) return { status: 200, body: {} };
  if (c.step !== 'requested') return { status: 409, body: { error: 'started' } };
  updatePointer(home, (p) => ({ ...p, change: undefined }));
  return { status: 200, body: {} };
}

/** 用户看过了上次的错误。找不到位置的不删（只记“看过了”）：那个盘连回来后对话框里还要能一键换回去 */
export function dismissError(home: string): RequestResult {
  const e = readPointer(home)?.lastError;
  if (e) updatePointer(home, (p) => ({ ...p, lastError: e.code === 'missing' && e.to ? { ...e, seen: true } : undefined }));
  return { status: 200, body: {} };
}
