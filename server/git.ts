// 读取工作区改动。AGA 不自己提交：只在用户点了 Git 视图里的按钮、或首页分支菜单里选的时候才写。并行执行时会建临时的工作副本（git worktree），用完就删。
// 任务的独立副本（worktree.ts）是长期的：建任务时建、删任务时删。AGA 在那里做的提交（带过去的未提交改动、删除前的快照）
// 都用 commit-tree 和固定身份 AGA 做，只在副本自己的分支和隐藏的 refs/aga/snapshots/* 上，从不提交到用户的分支。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DiffStatFile } from '../shared/types.ts';
import { filterOffArgs, localFilterArgs, validBranchName } from '../shared/git.ts';
import { parseSshUri, sshFullDiff, sshGit, sshGitRun } from './ssh.ts';
import { parseWslUnc } from './wsl.ts';

export { validBranchName };

/** 能用的 git：先找本机的 git；原生 Windows 上没装 git 时，退而用 WSL 里的 git */
type GitRunner = { exe: string; pre: (cwd: string) => string[]; useCwd: boolean };
let runner: Promise<GitRunner | null> | null = null;

function probe(exe: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile(exe, args, { timeout: 15000, windowsHide: true }, (err) => resolve(!err)));
}

/** C:\a\b → /mnt/c/a/b（给 WSL 里的 git 用） */
export function windowsToWslPath(p: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`.replace(/\/+$/, '') : p.replace(/\\/g, '/');
}

function findGit(): Promise<GitRunner | null> {
  runner ??= (async () => {
    if (await probe('git', ['--version'])) return { exe: 'git', pre: () => [], useCwd: true };
    if (process.platform === 'win32' && (await probe('wsl.exe', ['-e', 'git', '--version']))) {
      return { exe: 'wsl.exe', pre: (cwd: string) => ['-e', 'git', '-C', windowsToWslPath(cwd)], useCwd: false };
    }
    return null;
  })();
  return runner;
}

/** 当前用的是哪个 git（设置页显示用） */
export async function gitSource(): Promise<'native' | 'wsl' | 'missing'> {
  const r = await findGit();
  return !r ? 'missing' : r.exe === 'git' ? 'native' : 'wsl';
}

// ---------- 带退出码、错误输出、标准输入和环境变量的 git ----------

export interface GitResult { code: number; stdout: string; stderr: string; timedOut?: boolean; /** 输出超过 maxBuffer，被截断 */ overflow?: boolean }
/** 按字节取的输出（补丁：不能当 UTF-8 文字转来转去，GBK 之类的文件会被弄坏） */
export interface GitBufResult { code: number; stdout: Buffer; stderr: string; timedOut?: boolean; overflow?: boolean }
export interface GitOpts { input?: string | Buffer; timeoutMs?: number; env?: Record<string, string>; maxBuffer?: number }

/** Git 视图的错误：message 是错误码（见 GitErrorCode），detail 是 git 的原话 */
export class GitError extends Error {
  constructor(code: string, readonly detail = '') { super(code); }
}

/** env K=V …：WSL 里看不到 Windows 这边设的环境变量，只能放在命令前面传进去 */
const kv = (env: Record<string, string> = {}) => Object.entries(env).map(([k, v]) => `${k}=${v}`);

function execCore(exe: string, args: string[], o: GitOpts, cwd: string | undefined, env: NodeJS.ProcessEnv, buffer: boolean): Promise<GitBufResult | GitResult> {
  return new Promise((resolve, reject) => {
    const cp = execFile(exe, args, {
      cwd, env, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: o.maxBuffer ?? 32 * 1024 * 1024, timeout: o.timeoutMs ?? 30000, windowsHide: true,
    } as any, (err: any, stdout: any, stderr: any) => {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
        // 项目文件夹不在了（被移走、删掉、盘没挂上）时 spawn 也报 ENOENT：别说成没装 git
        if (cwd && !existsSync(cwd)) return reject(new GitError('folder-missing', String(err.message ?? '')));
        return reject(new GitError('git-missing', String(err.message ?? '')));
      }
      const out = {
        stdout: buffer ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '')) : (stdout ?? ''),
        stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : (stderr ?? ''),
      };
      if (!err) return resolve({ code: 0, ...out });
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ code: -1, ...out, overflow: true });
      // 超时：execFile 结束了进程，没有退出码
      if (err.killed || typeof err.code !== 'number') return resolve({ code: -1, ...out, timedOut: !!err.killed });
      resolve({ code: err.code, ...out });
    });
    // 没有输入时也要关掉标准输入，免得 git 等着读
    cp.stdin?.on('error', () => { /* 进程先退出了 */ });
    cp.stdin?.end(o.input ?? '');
  });
}

/** 本机 / WSL 发行版里 / 原生 Windows 借用 WSL 的 git：要运行的程序、参数和工作目录 */
async function localCommand(cwd: string, args: string[], o: GitOpts): Promise<{ exe: string; argv: string[]; cwd?: string; env: NodeJS.ProcessEnv }> {
  const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;
  if (wsl) {
    return { exe: 'wsl.exe', argv: ['-d', wsl.distro, '--cd', wsl.path, '--exec', 'env', ...kv(o.env), 'git', '-c', 'core.quotepath=off', ...args], env: process.env };
  }
  const r = await findGit();
  if (!r) throw new GitError('git-missing');
  if (r.exe !== 'git') {
    return { exe: r.exe, argv: ['-e', 'env', ...kv(o.env), 'git', '-C', windowsToWslPath(cwd), '-c', 'core.quotepath=off', ...args], env: process.env };
  }
  return { exe: r.exe, argv: ['-c', 'core.quotepath=off', ...args], cwd, env: { ...process.env, ...(o.env ?? {}) } };
}

/**
 * 测试、测速用：gitRun / gitRunBuf 一共起了几个 git 进程（spawns，只是个计数、不记日志）；
 * delayMs > 0 时每个进程前先等这么久（模拟原生 Windows 上经 wsl.exe 起 git 的开销，看并行之后实际要等多久）。平时都是 0
 */
export const gitProbe = { spawns: 0, delayMs: 0 };
function counted(): Promise<void> | undefined {
  gitProbe.spawns++;
  return gitProbe.delayMs > 0 ? new Promise((r) => setTimeout(r, gitProbe.delayMs)) : undefined;
}

/**
 * 运行 git，返回退出码、标准输出和错误输出（失败也返回，不抛错）。
 * 找不到 git 时抛 GitError('git-missing')；远程项目连不上时抛 SshError。
 */
export async function gitRun(cwd: string, args: string[], o: GitOpts = {}): Promise<GitResult> {
  const d = counted();
  if (d) await d;
  const ssh = parseSshUri(cwd);
  if (ssh) return sshGitRun(ssh, args, { ...o, input: Buffer.isBuffer(o.input) ? o.input.toString('utf8') : o.input });
  const c = await localCommand(cwd, args, o);
  return execCore(c.exe, c.argv, o, c.cwd, c.env, false) as Promise<GitResult>;
}

/** 和 gitRun 一样，但标准输出按字节取、输入可以是字节（补丁用）。远程项目不支持 */
export async function gitRunBuf(cwd: string, args: string[], o: GitOpts = {}): Promise<GitBufResult> {
  const d = counted();
  if (d) await d;
  if (parseSshUri(cwd)) throw new GitError('worktree-unsupported', 'binary git output over ssh');
  const c = await localCommand(cwd, args, o);
  return execCore(c.exe, c.argv, o, c.cwd, c.env, true) as Promise<GitBufResult>;
}

/** 读之前要加的 -c：关掉 fsmonitor 钩子和仓库自己配的 filter 驱动（都能运行任意命令）。按目录缓存 10 秒 */
const guardCache = new Map<string, { at: number; job: Promise<string[]> }>();
export function readGuardArgs(cwd: string): Promise<string[]> {
  const hit = guardCache.get(cwd);
  if (hit && Date.now() - hit.at < 10000) return hit.job;
  const job = gitRun(cwd, localFilterArgs(), { timeoutMs: 30000, env: { GIT_OPTIONAL_LOCKS: '0' } }).then((r) => {
    // 退出码 1 = 没有；不是仓库时也是非 0
    const off = r.code === 0 ? filterOffArgs(r.stdout) : [];
    if (!off) throw new GitError('git-failed', 'A filter driver in .git/config has a name that can’t be switched off for reading.');
    return ['-c', 'core.fsmonitor=false', ...off];
  });
  guardCache.set(cwd, { at: Date.now(), job });
  return job;
}

/** 测试用：清掉 readGuardArgs 的缓存 */
export function forgetReadGuards(cwd?: string) {
  if (cwd) guardCache.delete(cwd); else guardCache.clear();
}

/** 旧的读法：成功时返回标准输出，失败（且不允许失败）时返回 null */
function gitRaw(cwd: string, args: string[], allowFail = false): Promise<string | null> {
  // 远程项目（ssh://主机/路径）：用远程主机上的 git
  const ssh = parseSshUri(cwd);
  if (ssh) return sshGit(ssh, args, allowFail);
  // WSL 里的项目（\\wsl.localhost\...）由 gitRun 交给发行版里的 git：Windows 的 git 会因为文件所有者不同而拒绝
  return gitRun(cwd, args).then((r) => (r.code !== 0 && !allowFail ? null : r.stdout), () => null);
}

const git = (cwd: string, args: string[]) => gitRaw(cwd, args);

export async function gitInfo(cwd: string): Promise<{ isGit: boolean; branch?: string }> {
  const top = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (top?.trim() !== 'true') return { isGit: false };
  const branch = (await git(cwd, ['branch', '--show-current']))?.trim() || undefined;
  return { isGit: true, branch };
}

/** 未跟踪的新文件也算改动（只列出，不动暂存区） */
async function untracked(cwd: string, pre: string[] = []): Promise<string[]> {
  const out = await git(cwd, [...pre, 'ls-files', '--others', '--exclude-standard']);
  return out ? out.split('\n').filter(Boolean) : [];
}

export async function hasHead(cwd: string) {
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])) !== null;
}

/**
 * 工作区相对 HEAD 的完整 diff（含未跟踪的新文件）。只读：和 Git 视图的读一样关掉仓库配置里能运行命令的东西
 * （fsmonitor、外部 diff、textconv、仓库自己的 filter）
 */
export async function fullDiff(cwd: string): Promise<string> {
  const pre = await readGuardArgs(cwd).catch(() => null);
  // 仓库的 filter 关不掉：宁可不显示
  if (!pre) return '';
  const ssh = parseSshUri(cwd);
  if (ssh) return sshFullDiff(ssh, pre);
  const safe = ['--no-color', '--no-ext-diff', '--no-textconv'];
  const base = (await hasHead(cwd)) ? ['diff', 'HEAD'] : ['diff', '--cached'];
  let out = (await git(cwd, [...pre, ...base, ...safe])) ?? '';
  for (const f of (await untracked(cwd, pre)).slice(0, 50)) {
    // 与 /dev/null 比较会以退出码 1 结束，这里照样取输出
    out += (await gitRaw(cwd, [...pre, 'diff', ...safe, '--no-index', '--', '/dev/null', f], true)) ?? '';
  }
  return out;
}

export function diffStat(diff: string): DiffStatFile[] {
  const files: DiffStatFile[] = [];
  let cur: DiffStatFile | null = null;
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = { path: m[2], added: 0, removed: 0 }; files.push(cur); continue; }
    if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
  }
  return files;
}

/** 新建项目时初始化 git 仓库（只 init，不提交） */
export async function gitInit(cwd: string): Promise<boolean> {
  return (await git(cwd, ['init'])) !== null;
}

// ---------- 首页的分支小菜单：列出、切换、新建 ----------

/** for-each-ref --format=%(refname) 的输出 → 分支名（去掉 refs/heads/、去空行、去重、按名字排）。
 *  不用 %(refname:short)：和标签同名时它会给出 heads/foo；也不用 lstrip（老版本 git 没有） */
export function parseBranches(out: string): string[] {
  const names = out.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => (s.startsWith('refs/heads/') ? s.slice('refs/heads/'.length) : s));
  return [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** git status --porcelain 里有已跟踪文件的改动（未跟踪的新文件不算：切分支时会跟着走） */
export function dirtyFromStatus(out: string): boolean {
  return out.split('\n').some((l) => l.trim() && !l.startsWith('??') && !l.startsWith('!!'));
}

export interface BranchList { isGit: boolean; current?: string; branches: string[] }

/** 本地分支和当前分支；不是 git 仓库时 isGit=false */
export async function listBranches(cwd: string): Promise<BranchList> {
  const g = await gitInfo(cwd);
  if (!g.isGit) return { isGit: false, branches: [] };
  const out = (await git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads'])) ?? '';
  const branches = parseBranches(out);
  // 还没有提交的新仓库：for-each-ref 是空的，当前分支照样列出来
  if (g.branch && !branches.includes(g.branch)) branches.unshift(g.branch);
  return { isGit: true, current: g.branch, branches };
}

/** 工作区有没有没提交的改动。不看子模块：checkout 不会动子模块的工作区，指针不同也照样能切 */
export async function isDirty(cwd: string): Promise<boolean> {
  const out = await git(cwd, ['status', '--porcelain', '--ignore-submodules=all']);
  if (out === null) throw new Error('git-failed');
  return dirtyFromStatus(out);
}

/** git worktree list --porcelain 的一项 */
export interface WorktreeEntry { path: string; head?: string; branch?: string; detached?: boolean; bare?: boolean; locked?: string; prunable?: boolean }

/** 解析 git worktree list --porcelain（每项一段，空行分开；locked 后面是原因，可能没有） */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  const list: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const raw of out.replace(/\r/g, '').split('\n')) {
    const line = raw;
    if (!line.trim()) { cur = null; continue; }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') { cur = { path: val }; list.push(cur); continue; }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') cur.locked = val;
    else if (key === 'prunable') cur.prunable = true;
  }
  return list;
}

/** 两个 git 给出的路径是不是同一个（Windows 上不分大小写、不分斜杠方向） */
export function sameGitPath(a: string, b: string): boolean {
  const n = (p: string) => {
    const x = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[A-Za-z]:\//.test(x) || /^\/mnt\/[a-z]\//.test(x) || process.platform === 'win32' ? x.toLowerCase() : x;
  };
  return n(a) === n(b);
}

/** 这个分支正在另一个工作副本（比如任务的独立副本）里检出着 */
export async function branchInOtherWorktree(cwd: string, name: string): Promise<boolean> {
  const [list, top] = await Promise.all([gitRun(cwd, ['worktree', 'list', '--porcelain']), gitRun(cwd, ['rev-parse', '--show-toplevel'])]);
  if (list.code !== 0 || top.code !== 0) return false;
  const here = top.stdout.trim();
  return parseWorktreeList(list.stdout).some((e) => e.branch === `refs/heads/${name}` && !sameGitPath(e.path, here));
}

/** 切到已有的本地分支；工作区有改动时拒绝（错误码 git-dirty）；分支在独立副本里检出着时拒绝（branch-in-worktree） */
export async function switchBranch(cwd: string, name: string): Promise<BranchList> {
  if (!validBranchName(name)) throw new Error('bad-branch');
  const list = await listBranches(cwd);
  if (!list.isGit) throw new Error('not-git');
  if (!list.branches.includes(name)) throw new Error('branch-not-found');
  if (list.current === name) return list;
  if (await branchInOtherWorktree(cwd, name)) throw new Error('branch-in-worktree');
  if (await isDirty(cwd)) throw new Error('git-dirty');
  // checkout 在分支和标签同名时也按分支处理；不用 git switch（老版本 git 没有）
  const r = await gitRun(cwd, ['checkout', '-q', name, '--'], { env: { LC_ALL: 'C', LANGUAGE: '' } }).catch(() => null);
  if (!r || r.code !== 0) {
    if (r && /is already (checked out|used by worktree) at/i.test(r.stderr)) throw new Error('branch-in-worktree');
    // 失败时看看是不是未跟踪的文件会被目标分支里的同名文件覆盖（不靠 git 的提示文字，免得跟着语言变）
    if ((await untrackedConflicts(cwd, name)).length) throw new Error('git-untracked-conflict');
    throw new Error('git-failed');
  }
  return listBranches(cwd);
}

/** 工作区里未跟踪、但目标分支里有的文件（切过去会被覆盖，git 因此拒绝） */
export async function untrackedConflicts(cwd: string, branch: string): Promise<string[]> {
  const mine = await untracked(cwd);
  if (!mine.length) return [];
  const out = await git(cwd, ['ls-tree', '-r', '--name-only', `refs/heads/${branch}`]);
  if (!out) return [];
  const theirs = new Set(out.split('\n').filter(Boolean));
  return mine.filter((f) => theirs.has(f));
}

/** 从当前位置新建分支并切过去（改动会带过去，不用先提交） */
export async function createBranch(cwd: string, name: string): Promise<BranchList> {
  if (!validBranchName(name)) throw new Error('bad-branch');
  const list = await listBranches(cwd);
  if (!list.isGit) throw new Error('not-git');
  if (list.branches.includes(name)) throw new Error('branch-exists');
  if ((await git(cwd, ['checkout', '-q', '-b', name])) === null) throw new Error('git-failed');
  return listBranches(cwd);
}

/** 给还不是仓库的文件夹 git init */
export async function initRepo(cwd: string): Promise<BranchList> {
  if ((await gitInfo(cwd)).isGit) return listBranches(cwd);
  if (!(await gitInit(cwd))) throw new Error('git-failed');
  return listBranches(cwd);
}

// ---------- 并行执行：每个分支一个临时工作副本 ----------

/** 能不能给这个项目建工作副本：本机的 git 仓库，且至少有一次提交 */
export async function canIsolate(cwd: string): Promise<boolean> {
  if (parseSshUri(cwd) || (process.platform === 'win32' && parseWslUnc(cwd))) return false;
  return (await gitInfo(cwd)).isGit && (await hasHead(cwd));
}

/** 交给 git 的文件路径：用 WSL 里的 git 时换成 /mnt/... 形式 */
export async function gitPath(p: string): Promise<string> {
  const r = await findGit();
  return r && r.exe !== 'git' ? windowsToWslPath(p) : p;
}

/** git 给出的路径换回本进程能用的（用 WSL 里的 git 时 /mnt/c/... → C:\...） */
export async function localGitPath(p: string): Promise<string> {
  const r = await findGit();
  if (!r || r.exe === 'git' || process.platform !== 'win32') return p;
  const m = /^\/mnt\/([a-z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${(m[2] ?? '\\').replace(/\//g, '\\')}` : p;
}

// ---------- 补丁：一律按字节、经标准输入，格式固定 ----------

/**
 * 交给 git apply 的 diff 的 -c：不受用户配置影响（diff.noprefix 去掉 a/ b/、diff.relative 改路径、
 * diff.suppressBlankEmpty 改空行的写法、diff.context 改上下文行数；外部 diff、textconv、颜色在 PATCH_FLAGS 里关掉）
 */
export const PATCH_CONFIG = [
  '-c', 'core.fsmonitor=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.relative=false', '-c', 'diff.suppressBlankEmpty=false',
  // 上下文行数固定（用户配了 diff.context=0 时补丁打不上，三方合并也合不了）
  '-c', 'diff.context=3', '-c', 'diff.interHunkContext=0',
];
/** 交给 git apply 的 diff 的参数：完整的对象 id（三方合并要用）、固定的 a/ b/ 前缀、二进制、不算改名 */
export const PATCH_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--binary', '--no-renames'];
/** 补丁最大多大（超过就算失败，不截断） */
export const PATCH_MAX = 256 * 1024 * 1024;
/** 补丁的命令可能很慢（大仓库、/mnt/c、WSL）：给长一点 */
const T_PATCH = 5 * 60000;

/** 仓库根目录相对 cwd 的位置（show-cdup，空 = 就在根目录）；不是仓库时为 null */
export async function cdupOf(cwd: string): Promise<string | null> {
  const r = await gitRun(cwd, ['rev-parse', '--show-cdup']).catch(() => null);
  return r && r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : null;
}

/**
 * 工作区相对 HEAD 的改动（含未跟踪的文件），可以直接 git apply（路径相对仓库根目录）。
 * 取不全（git 出错、输出太大、未跟踪的文件超过 maxUntracked 个）时返回 null，不给不完整的补丁
 */
export async function workingPatch(cwd: string, o: { maxUntracked?: number } = {}): Promise<Buffer | null> {
  const cdup = await cdupOf(cwd);
  if (cdup === null) return null;
  const C = ['-C', cdup || '.'];
  const opts = { maxBuffer: PATCH_MAX, timeoutMs: T_PATCH };
  const d = await gitRunBuf(cwd, [...C, ...PATCH_CONFIG, 'diff', 'HEAD', ...PATCH_FLAGS, '--ignore-submodules=all'], opts);
  if (d.code !== 0) return null;
  const u = await gitRun(cwd, [...C, '-c', 'core.fsmonitor=false', 'ls-files', '--others', '--exclude-standard', '-z'], opts);
  if (u.code !== 0) return null;
  // 结尾是 / 的是嵌套的仓库（不是文件）：跳过
  const files = u.stdout.split('\0').filter((f) => f && !f.endsWith('/'));
  if (files.length > (o.maxUntracked ?? 500)) return null;
  const parts = [d.stdout];
  let size = d.stdout.length;
  for (const f of files) {
    // 与 /dev/null 比较会以退出码 1 结束
    const r = await gitRunBuf(cwd, [...C, ...PATCH_CONFIG, 'diff', ...PATCH_FLAGS, '--no-index', '--', '/dev/null', f], opts);
    if (r.overflow || (r.code !== 0 && r.code !== 1)) return null;
    size += r.stdout.length;
    if (size > PATCH_MAX) return null;
    parts.push(r.stdout);
  }
  return Buffer.concat(parts);
}

/**
 * 把补丁打到 cwd 所在的仓库（在根目录运行，路径相对根目录）。补丁经标准输入按字节给。
 * threeWay：三方合并（会用到 GIT_INDEX_FILE 指的暂存区；调用方给一个临时的，别动用户的）；cdup：调用方已经知道根目录在哪（省一次 git）
 */
export async function applyPatchRaw(cwd: string, patch: Buffer, o: { threeWay?: boolean; env?: Record<string, string>; cdup?: string } = {}): Promise<GitResult> {
  const cdup = o.cdup ?? await cdupOf(cwd);
  if (cdup === null) return { code: 128, stdout: '', stderr: 'not a git repository' };
  return gitRun(cwd, ['-C', cdup || '.', '-c', 'core.fsmonitor=false', 'apply', ...(o.threeWay ? ['--3way'] : []), '--binary', '--whitespace=nowarn', '-'], {
    input: patch.length && patch[patch.length - 1] !== 0x0a ? Buffer.concat([patch, Buffer.from('\n')]) : patch,
    timeoutMs: T_PATCH, env: { LC_ALL: 'C', LANGUAGE: '', ...(o.env ?? {}) },
  });
}

/** 把补丁打到工作区上（并行执行的分支用）；空补丁算成功 */
export async function applyPatch(cwd: string, patch: Buffer): Promise<boolean> {
  if (!patch.length) return true;
  return (await applyPatchRaw(cwd, patch).catch(() => null))?.code === 0;
}

/**
 * 记下工作副本此刻的内容（写进 git 的对象库，不提交），返回树的 id。
 * 只能用在并行执行的临时工作副本上：add -A 会改暂存区，用在项目本身（t.cwd）上会冲掉用户暂存的内容
 */
export async function snapshot(cwd: string): Promise<string | null> {
  if ((await git(cwd, ['add', '-A'])) === null) return null;
  return (await git(cwd, ['write-tree']))?.trim() || null;
}

/** 两个快照之间的改动（可以直接 git apply）；paths = 只要这些路径（pathspec）。取不全时为 null */
export async function treeDiff(cwd: string, from: string, to: string, paths: string[] = []): Promise<Buffer | null> {
  const r = await gitRunBuf(cwd, [...PATCH_CONFIG, 'diff', ...PATCH_FLAGS, from, to, ...(paths.length ? ['--', ...paths] : [])], { maxBuffer: PATCH_MAX, timeoutMs: T_PATCH }).catch(() => null);
  return r && r.code === 0 ? r.stdout : null;
}

/** 从 HEAD 建一个分离的工作副本 */
export async function addWorktree(cwd: string, dir: string): Promise<boolean> {
  mkdirSync(dirname(dir), { recursive: true });
  return (await git(cwd, ['worktree', 'add', '--detach', await gitPath(dir), 'HEAD'])) !== null;
}

/** 删掉并行分支的临时工作副本。git 删成功了就不 prune（prune 会顺带清掉别的实例看不到的工作副本记录） */
export async function removeWorktree(cwd: string, dir: string): Promise<void> {
  const r = await gitRun(cwd, ['worktree', 'remove', '--force', await gitPath(dir)]).catch(() => null);
  if (r?.code === 0 && !existsSync(dir)) return;
  rmSync(dir, { recursive: true, force: true });
  await gitRaw(cwd, ['worktree', 'prune'], true);
}
