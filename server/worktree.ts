// 任务的独立副本（git worktree）：建任务时选，任务在自己的分支、自己的文件夹里做，几个任务可以同时跑、互不干扰。
// 做完的改动由用户点“应用到项目文件夹”带回来（三方合并，用临时暂存区，不碰用户暂存的内容），可以撤销。
// 几条规则：
// - 补丁一律按字节、经标准输入传，diff 的格式固定（PATCH_CONFIG / PATCH_FLAGS），不受用户的 diff 配置影响
// - git 总在本机路径（项目文件夹或副本文件夹）里运行，要仓库根目录时加 -C <cdup>；不把 rev-parse 给出的路径当工作目录用
// - 临时暂存区放在仓库的 git 目录里（rev-parse --absolute-git-dir），用 GIT_INDEX_FILE 交给 git，用完删掉
// - AGA 自己做的提交（带过去的未提交改动、删除前的快照）用 commit-tree 和固定身份 AGA，不需要用户配置 user.name
// - 副本用 aga:<实例>:<任务> 锁住：git worktree prune（包括另一个 AGA 实例运行的）不会清掉它的记录
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { DiffStatFile, ProjectEnv, TaskWorktree, WorktreeApplyResult } from '../shared/types.ts';
import { errorDetail, parseNumstatZ, validBranchName } from '../shared/git.ts';
import {
  GitError, PATCH_CONFIG, PATCH_FLAGS, PATCH_MAX, applyPatchRaw, gitPath, gitRun, gitRunBuf, localGitPath, parseWorktreeList, sameGitPath, treeDiff, windowsToWslPath, workingPatch,
  type GitBufResult, type GitOpts, type GitResult, type WorktreeEntry,
} from './git.ts';
import { forgetRepo, repoCtx } from './gitops.ts';
import type { Platform } from './platform.ts';
import type { PendingRemoval } from './store.ts';

// ---------- 运行 git ----------

/** 不弹凭据提示、英文输出 */
const BASE_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANGUAGE: '' };
/** AGA 自己做的提交用的身份：只在副本的分支（带过去的改动）和隐藏的快照引用上，用户的分支上没有 */
export const AGA_IDENT = { GIT_AUTHOR_NAME: 'AGA', GIT_AUTHOR_EMAIL: 'aga@localhost', GIT_COMMITTER_NAME: 'AGA', GIT_COMMITTER_EMAIL: 'aga@localhost' };
/** 一般的 git 命令 */
const T = 60000;
/** 建副本（检出整个仓库）、带改动、add -A：大仓库、/mnt/c 上可能很慢 */
export const T_LONG = 5 * 60000;

function run(cwd: string, args: string[], o: GitOpts = {}): Promise<GitResult> {
  return gitRun(cwd, ['-c', 'core.fsmonitor=false', ...args], { ...o, timeoutMs: o.timeoutMs ?? T, env: { ...BASE_ENV, ...(o.env ?? {}) } });
}

/** 成功时返回标准输出，失败时抛 GitError(code)（超时是 git-timeout），detail 是 git 的原话 */
async function must(cwd: string, code: string, args: string[], o: GitOpts = {}): Promise<string> {
  const r = await run(cwd, args, o);
  if (r.code !== 0) throw new GitError(r.timedOut ? 'git-timeout' : code, errorDetail(r));
  return r.stdout;
}

const lines0 = (s: string) => s.split('\0').filter(Boolean);

// ---------- 名字、位置、锁 ----------

/** 这个 AGA 实例（按数据目录）：WSL 里的开发版和 Windows 版会碰到同一个 /mnt/c 上的仓库，各自只管自己的副本 */
export function instanceIdOf(dataDir: string): string {
  return createHash('sha1').update(dataDir).digest('hex').slice(0, 8);
}

/**
 * 这个实例的 id：
 * - state.json 是真的读到的、里面没记（老版本）→ 按数据目录算，和以前一样（刚从 movedFrom 搬过来的按 movedFrom 算）
 * - 没有读到数据（新装、读不了）→ 新的随机 id：不能按数据目录算，不然和从这个位置搬走的那份撞上，启动清理时会把它的副本当孤儿删掉
 * - 记的目录就是现在的 → 用记下的
 * - 记的目录是上次搬家的来源（movedFrom）→ id 不变（搬过来的同一个实例，锁着的副本还是自己的），目录换成现在的
 * - 别的（手动复制的文件夹、改用了一份副本）→ 新的随机 id：两个文件夹共用一个 id 时会把对方的副本当孤儿删掉
 * same 比较路径（Windows 上不分大小写）；loaded 默认 true
 */
export function resolveInstance(o: {
  instance?: { id: string; dir: string }; dataDir: string; movedFrom?: string; loaded?: boolean;
  same?: (a: string, b: string) => boolean; fresh?: () => string;
}): { id: string; dir: string } {
  const same = o.same ?? ((a: string, b: string) => a === b);
  const fresh = o.fresh ?? (() => randomBytes(4).toString('hex'));
  const i = o.instance;
  if (!i || typeof i.id !== 'string' || !/^[0-9a-f]{8}$/.test(i.id) || typeof i.dir !== 'string') {
    if (o.loaded === false) return { id: fresh(), dir: o.dataDir };
    // 没记过（老版本的数据刚搬过来）：以前的 id 是按来源目录算的
    return { id: instanceIdOf(o.movedFrom ?? o.dataDir), dir: o.dataDir };
  }
  if (same(i.dir, o.dataDir)) return { id: i.id, dir: i.dir };
  if (o.movedFrom && same(i.dir, o.movedFrom)) return { id: i.id, dir: o.dataDir };
  return { id: fresh(), dir: o.dataDir };
}

export const lockReasonOf = (inst: string, taskId: string) => `aga:${inst}:${taskId}`;

/** aga:<实例>:<任务> → { inst, taskId }；别的原因（用户自己锁的）为 null */
export function parseLockReason(s: string | undefined): { inst: string; taskId: string } | null {
  const m = /^aga:([0-9a-f]{8}):([\w-]{1,64})$/.exec((s ?? '').trim());
  return m ? { inst: m[1], taskId: m[2] } : null;
}

/** 任务描述 → 分支名里的一段：小写的英文单词和数字用 - 连起来，最多 32 个字符；太短（中文描述、空的）用 task */
export function worktreeSlug(hint: string): string {
  const words = (hint.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  let slug = '';
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w;
    if (next.length > 32) { if (!slug) slug = w.slice(0, 32); break; }
    slug = next;
  }
  slug = slug.replace(/^-+|-+$/g, '');
  return slug.length < 3 ? 'task' : slug;
}

/**
 * 任务的分支名：<prefix><slug>-<任务 id 前 6 位>，和已有的分支重名时加 -2、-3……
 * prefix 一般是 aga/；仓库里已经有叫 aga 的分支时（refs/heads/aga 是文件，建不了 aga/ 下的分支）用 aga-wt/
 */
export function worktreeBranchName(hint: string, taskId: string, taken: string[], prefix = 'aga/'): string {
  const base = `${prefix}${worktreeSlug(hint)}-${taskId.replace(/[^\w]/g, '').slice(0, 6) || 'x'}`;
  const used = new Set(taken);
  let name = base;
  for (let i = 2; used.has(name) || !validBranchName(name); i++) {
    name = `${base}-${i}`;
    if (i > 1000) throw new GitError('worktree-failed', 'no free branch name');
  }
  return name;
}

export interface RootCtx {
  platform: Platform;
  /** Windows 用户目录（WSL 下是 /mnt/c/Users/<名字>） */
  winHome: string | null;
  dataDir: string;
  /** AGA 自己就在这个发行版里运行 */
  self: (distro: string) => boolean;
  /** 原生 Windows 上没装 git、经 wsl.exe 用 WSL 里的 git */
  wslGit?: boolean;
}

/** 副本放在哪：local = 本机路径；envSide = 项目在 WSL 里时发行版里的路径 */
export interface WorktreeRoot { local: string; envSide?: string }

/**
 * 副本的根目录。不放在临时目录（系统清理会删掉），也不放在项目里：
 * - mac / Linux / 原生 Windows 的本机项目、WSL 里运行时发行版里的项目：<数据目录>/worktrees
 * - WSL 里运行、项目在 /mnt/<盘>、用 Windows 版 agent：同一个盘上的 <Windows 用户目录>/.aga-worktrees，不在同一个盘时 /mnt/<盘>/.aga-worktrees
 * - 原生 Windows 经 WSL 的 git、项目不在数据目录那个盘上：<项目的盘>:\.aga-worktrees（不在同一个盘上 .git 只能写 /mnt/<盘>/... 的绝对路径，Windows 的工具认不得）
 * 副本和仓库在同一个盘上时副本的 .git 一律写成相对路径（writeRelativeGitdir），WSL 的 git 建的副本 Windows 的 git 也认得
 * - 远程项目、Windows 上的 \\wsl.localhost 项目（还不支持）：null
 */
export function worktreeRootFor(p: { cwd: string; env?: ProjectEnv }, c: RootCtx): WorktreeRoot | null {
  if (p.env?.kind === 'ssh' || /^ssh:\/\//i.test(p.cwd)) return null;
  if (/^[\\/]{2}/.test(p.cwd)) return null;
  if (p.env?.kind === 'wsl') {
    if (!c.self(p.env.distro)) return null;
    const local = join(c.dataDir, 'worktrees');
    return { local, envSide: local };
  }
  const m = c.platform === 'wsl' ? /^\/mnt\/([a-z])(\/|$)/.exec(p.cwd) : null;
  if (m) {
    const drive = `/mnt/${m[1]}`;
    const home = c.winHome && (c.winHome === drive || c.winHome.startsWith(`${drive}/`)) ? c.winHome : null;
    return { local: home ? posix.join(home, '.aga-worktrees') : posix.join(drive, '.aga-worktrees') };
  }
  const d = c.platform === 'windows' && c.wslGit ? /^([A-Za-z]):[\\/]/.exec(p.cwd) : null;
  const dataDrive = /^([A-Za-z]):/.exec(c.dataDir)?.[1];
  if (d && dataDrive && d[1].toLowerCase() !== dataDrive.toLowerCase()) return { local: `${d[1].toUpperCase()}:\\.aga-worktrees` };
  return { local: join(c.dataDir, 'worktrees') };
}

/** 副本文件夹：<根目录>/<仓库名>-<项目路径的哈希>/<分支名去掉前缀> */
export function worktreeDirFor(root: string, top: string, projectCwd: string, branch: string, prefix: string): string {
  const repo = (top.split(/[\\/]/).filter(Boolean).pop() ?? 'repo').replace(/[^\w.-]/g, '_').slice(0, 40) || 'repo';
  const hash = createHash('sha1').update(projectCwd).digest('hex').slice(0, 6);
  return join(root, `${repo}-${hash}`, branch.slice(prefix.length).replace(/[^\w.-]/g, '-'));
}

/** dir 在 root 下面（不是 root 本身） */
export function isUnder(dir: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(dir));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

// ---------- 仓库位置、临时暂存区和快照树 ----------
// 原生 Windows 上没装 git 时每个 git 都经 wsl.exe 起（一次零点几秒），/mnt/c 上读文件也慢：状态、应用、撤销尽量少起 git，
// 互不相干的几步同时跑（副本这边和项目这边、检查和准备），能从别处知道的（仓库位置、分支、带过去的改动）不再问一遍

/** 按字节取输出的 git（补丁、--raw 的路径） */
function runBuf(cwd: string, args: string[], o: GitOpts = {}): Promise<GitBufResult> {
  return gitRunBuf(cwd, ['-c', 'core.fsmonitor=false', ...args], { ...o, timeoutMs: o.timeoutMs ?? T, env: { ...BASE_ENV, ...(o.env ?? {}) } });
}

async function mustBuf(cwd: string, code: string, args: string[], o: GitOpts = {}): Promise<Buffer> {
  const r = await runBuf(cwd, args, o);
  if (r.code !== 0) throw new GitError(r.timedOut ? 'git-timeout' : code, errorDetail({ ...r, stdout: '' }));
  return r.stdout;
}

/** 仓库的位置：根目录相对 cwd（cdup）、git 目录（git 给的形式，交回给 git 用）。用 repoCtx 的缓存（10 秒）：面板开着时每次取状态不用再问 */
interface Loc { cdup: string; gd: string; C: string[] }

async function locOf(cwd: string, retry = true): Promise<Loc> {
  const ctx = await repoCtx(cwd);
  if (!ctx) throw new GitError('not-git');
  let gd = ctx.gitDir.replace(/(.)[\\/]+$/, '$1');
  // --git-dir 在根目录时是相对 cwd 的（.git）
  if (!/^([A-Za-z]:)?[\\/]/.test(gd)) {
    const base = await gitPath(cwd);
    gd = base.startsWith('/') ? posix.join(base, gd) : join(base, gd);
  }
  // 缓存里的 git 目录不在了（副本删了又在原处建了一个）：重新问一次
  if (!existsSync(await localGitPath(gd))) {
    if (retry) { forgetRepo(cwd); return locOf(cwd, false); }
    throw new GitError('git-failed', `git directory not found: ${gd}`);
  }
  return { cdup: ctx.cdup, gd, C: ['-C', ctx.cdup || '.'] };
}

/** 把真的暂存区复制到 local（保留修改时间，git 认得哪些文件没变，add -A 只读改过的文件）；没有、读不到时 false */
async function copyRealIndex(loc: Loc, local: string): Promise<boolean> {
  try {
    const real = await localGitPath(`${loc.gd}/index`);
    const st = statSync(real);
    copyFileSync(real, local);
    utimesSync(local, st.atime, st.mtime);
    return true;
  } catch { return false; }
}

/**
 * 用一个临时暂存区做事：放在仓库的 git 目录里（git 给的路径，交回给 git 用），用完删掉。
 * seed = 'index'：从真的暂存区复制；{ tree } = 读这棵树。fn 拿到 reseed：重新从真的暂存区复制一份（应用之后算“应用后”的树用）
 */
async function withTempIndex<T>(cwd: string, seed: 'index' | { tree: string }, fn: (env: Record<string, string>, C: string[], x: { loc: Loc; reseed: () => Promise<void> }) => Promise<T>): Promise<T> {
  const loc = await locOf(cwd);
  const name = `aga-snap-${randomBytes(6).toString('hex')}.index`;
  const gitForm = `${loc.gd}/${name}`;
  const local = await localGitPath(gitForm);
  const env = { GIT_INDEX_FILE: gitForm };
  const fromReal = async () => {
    if (await copyRealIndex(loc, local)) return;
    // 还没有暂存区、读不到：从 HEAD 开始
    rmSync(local, { force: true });
    const head = await run(cwd, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']);
    await must(cwd, 'git-failed', ['read-tree', head.code === 0 ? head.stdout.trim() : '--empty'], { env });
  };
  try {
    if (seed === 'index') await fromReal();
    else await must(cwd, 'git-failed', ['read-tree', seed.tree], { env });
    return await fn(env, loc.C, { loc, reseed: fromReal });
  } finally {
    rmSync(local, { force: true });
    rmSync(`${local}.lock`, { force: true });
  }
}

/**
 * 文件夹此刻的内容（已提交 + 未提交 + 未跟踪、不含被忽略的）写成一棵树，返回树的 id。
 * 用临时暂存区：不碰用户暂存的内容，项目文件夹上也能用
 */
export async function treeOf(cwd: string): Promise<string> {
  return withTempIndex(cwd, 'index', async (env, C) => {
    await must(cwd, 'git-failed', [...C, 'add', '-A'], { env, timeoutMs: T_LONG });
    return (await must(cwd, 'git-failed', ['write-tree'], { env })).trim();
  });
}

/** diff --raw -z 的一项：两边各是“模式 对象 id”（不在的一边是 000000 和全 0），路径相对仓库根目录 */
interface RawEntry { path: string; src: string; dst: string; dstMode: string }

/**
 * 解析输出开头的 --raw -z 项（后面可能紧跟 --numstat 的项，或者一个 \0 再跟补丁）。返回这些项和它们在哪里结束
 */
export function parseRawZ(buf: Buffer): { entries: RawEntry[]; end: number } {
  const entries: RawEntry[] = [];
  let i = 0;
  while (i < buf.length && buf[i] === 0x3a) {
    const m = buf.indexOf(0, i);
    const p = m < 0 ? -1 : buf.indexOf(0, m + 1);
    if (p < 0) break;
    // :源模式 目标模式 源 id 目标 id 状态
    const meta = buf.toString('latin1', i + 1, m).split(' ');
    entries.push({ path: buf.toString('utf8', m + 1, p), src: `${meta[0]} ${meta[2]}`, dst: `${meta[1]} ${meta[3]}`, dstMode: meta[1] });
    i = p + 1;
  }
  return { entries, end: i };
}

/** --raw 之外的 diff 参数：完整的 id、不算改名、不跑外部 diff 和 textconv */
const RAW_FLAGS = ['--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv'];
const pathArgs = (spec: string[]) => (spec.length ? ['--', ...spec] : []);

/** 只看项目所在的子目录（项目就是仓库根目录时不限） */
const subSpec = (sub: string) => (sub ? [`:(top,literal)${sub}`] : []);
/** 路径在项目所在的子目录里 */
const inSub = (sub: string) => {
  const s = sub ? sub.replace(/\/*$/, '/') : '';
  return (p: string) => !s || p.startsWith(s);
};

/**
 * 嵌套仓库：子目录里有自己的 .git（agent 在副本里 git init、git clone 出来的），树里只记了它的提交 id（gitlink），
 * 里面的文件既应用不到项目、也存不进快照。登记在 .gitmodules 里的子模块不算。modules = 读 .gitmodules 的 blob（树:路径、或 :.gitmodules = 暂存区里的）
 */
async function unregistered(cwd: string, entries: RawEntry[], modules: string, env?: Record<string, string>): Promise<string[]> {
  const links = entries.filter((e) => e.dstMode === '160000').map((e) => e.path);
  if (!links.length) return [];
  // -z：每项是 键\n值\0（子模块的名字里可能有空格）
  const r = await run(cwd, ['config', '-z', '--blob', modules, '--get-regexp', '^submodule\\..*\\.path$'], { env });
  const registered = new Set(r.code === 0 ? lines0(r.stdout).map((l) => l.slice(l.indexOf('\n') + 1)) : []);
  return links.filter((p) => !registered.has(p));
}

/** 这些嵌套仓库的路径本身和下面的（应用时一起跳过） */
const underAny = (roots: string[]) => (p: string) => roots.some((e) => p === e || p.startsWith(`${e}/`));

/** 排除这些路径的 pathspec（加在 subSpec 后面） */
const excludeSpec = (paths: string[]) => paths.map((p) => `:(exclude,top,literal)${p}`);

/** 分支现在指向的提交；分支不在了为 null */
async function branchHead(cwd: string, branch: string): Promise<string | null> {
  const r = await run(cwd, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** 引用指向的提交；没有为 null */
async function refCommit(cwd: string, ref: string): Promise<string | null> {
  const r = await run(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** a 是 b 本身或 b 的祖先 */
async function isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  return (await run(cwd, ['merge-base', '--is-ancestor', a, b])).code === 0;
}

/** 分支上 baseCommit 之后的提交数 */
export async function aheadOf(cwd: string, wt: Pick<TaskWorktree, 'branch' | 'baseCommit'>): Promise<number> {
  const r = await run(cwd, ['rev-list', '--count', `${wt.baseCommit}..refs/heads/${wt.branch}`]);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

// ---------- 建副本 ----------

export interface CreateOpts {
  taskId: string;
  /** 任务描述（只用来起分支名） */
  hint: string;
  /** 带上项目里未提交的改动 */
  carry: boolean;
  root: WorktreeRoot;
  inst: string;
  /** 本机路径 → 交给 agent 的路径 */
  toAgent: (local: string) => string;
  /** 用户选的起点（分支名或别的引用）；没有 = 项目的 HEAD。和 HEAD 不同时不带未提交的改动 */
  base?: string;
}

/** 用户选的起点能不能交给 git：1–200 个字符、没有控制字符、不以 - 开头（不会被当成选项） */
export function validBaseRef(s: unknown): s is string {
  return typeof s === 'string' && s.length >= 1 && s.length <= 200 && !/[\u0000-\u001f\u007f]/.test(s) && !s.startsWith('-');
}

/**
 * 建任务的独立副本（调用方要在仓库锁里调用，并在同一把锁里把任务记下来，免得启动时的清理把建了一半的当成孤儿）：
 * 1. 从项目的 HEAD（或用户选的起点 o.base）建分支和副本，锁住（aga:<实例>:<任务>）。
 *    起点不是这个仓库里的提交时 worktree-bad-base；起点就是项目当前的分支时和没选一样，否则不带改动
 * 2. 要带改动时：把项目里未提交的改动（含未跟踪的文件）打到副本上，做成一个提交（固定身份 AGA），分支指向它。
 *    这样副本里的“丢弃”、agent 自己的 reset 都回到带过来的状态，应用回项目时不会把用户自己的改动撤掉。
 *    取不全或打不上时整个失败（worktree-carry-failed），不悄悄少带
 * 失败时把建了一半的副本和分支清掉
 */
export async function createTaskWorktree(project: { cwd: string; env?: ProjectEnv }, o: CreateOpts): Promise<TaskWorktree> {
  const cwd = project.cwd;
  const ctx = await repoCtx(cwd);
  if (!ctx) throw new GitError('worktree-unsupported', 'not-git');
  const head = await run(cwd, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  if (head.code !== 0) throw new GitError('worktree-unsupported', 'no-commit');
  let forkCommit = head.stdout.trim();
  // 不用 --short：有同名标签时它给的是 heads/<分支>
  const sym = await run(cwd, ['symbolic-ref', '-q', 'HEAD']);
  let baseBranch = sym.code === 0 ? sym.stdout.trim().replace(/^refs\/heads\//, '') || undefined : undefined;
  let carry = o.carry;
  let baseRef: string | undefined;
  if (o.base !== undefined) {
    if (!validBaseRef(o.base)) throw new GitError('worktree-bad-base', 'invalid ref name');
    // 先当本地分支找（界面上给的是本地分支名；同名的标签不能抢在它前面），找不到再按 git 的一般顺序
    let b = await run(cwd, ['rev-parse', '-q', '--verify', `refs/heads/${o.base}^{commit}`]);
    if (b.code !== 0 && !b.timedOut) b = await run(cwd, ['rev-parse', '-q', '--verify', `${o.base}^{commit}`]);
    if (b.code !== 0) throw new GitError(b.timedOut ? 'git-timeout' : 'worktree-bad-base', o.base);
    const commit = b.stdout.trim();
    // 选的就是项目当前的分支：和没选一样
    if (commit !== forkCommit || o.base !== baseBranch) {
      forkCommit = commit;
      carry = false;
      baseRef = o.base;
      // 是本地分支时记作 baseBranch（面板上显示“从哪个分支”）
      baseBranch = (await refCommit(cwd, `refs/heads/${o.base}`)) === commit ? o.base : undefined;
    }
  }
  const names = (await must(cwd, 'worktree-failed', ['for-each-ref', '--format=%(refname)', 'refs/heads']))
    .split('\n').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^refs\/heads\//, ''));
  const prefix = names.includes('aga') ? 'aga-wt/' : 'aga/';
  const branch = worktreeBranchName(o.hint, o.taskId, names, prefix);
  const first = worktreeDirFor(o.root.local, ctx.top, cwd, branch, prefix);
  let dir = first;
  for (let i = 2; existsSync(dir); i++) dir = `${first}-${i}`;

  // 先读项目里的改动（建副本之前）
  let patch: Buffer | null = null;
  if (carry) {
    patch = await workingPatch(cwd, { maxUntracked: 500 });
    if (!patch) throw new GitError('worktree-carry-failed', 'Could not read the uncommitted changes (git failed, the changes are too large, or there are more than 500 untracked files).');
  }

  mkdirSync(dirname(dir), { recursive: true });
  const gdir = await gitPath(dir);
  const add = await run(cwd, ['worktree', 'add', '-b', branch, gdir, forkCommit], { timeoutMs: T_LONG });
  if (add.code !== 0) {
    await cleanupFailed(cwd, dir, branch, o.root.local);
    throw new GitError(add.timedOut ? 'git-timeout' : 'worktree-failed', errorDetail(add));
  }
  try {
    await must(cwd, 'worktree-failed', ['worktree', 'lock', '--reason', lockReasonOf(o.inst, o.taskId), gdir]);
    try { writeRelativeGitdir(dir); } catch (e) { console.error('[aga] worktree relative gitdir', (e as Error)?.message ?? e); }
    let baseCommit = forkCommit;
    let carried = false;
    if (patch?.length) {
      const ap = await applyPatchRaw(dir, patch);
      if (ap.code !== 0) throw new GitError('worktree-carry-failed', errorDetail(ap));
      // 副本是刚建的：直接用它自己的暂存区
      await must(dir, 'worktree-carry-failed', ['add', '-A'], { timeoutMs: T_LONG });
      const tree = (await must(dir, 'worktree-carry-failed', ['write-tree'])).trim();
      const forkTree = (await must(dir, 'worktree-carry-failed', ['rev-parse', `${forkCommit}^{tree}`])).trim();
      if (tree !== forkTree) {
        baseCommit = (await must(dir, 'worktree-carry-failed', ['commit-tree', '--no-gpg-sign', tree, '-p', forkCommit, '-m', `AGA: uncommitted changes carried into worktree ${branch}`], { env: AGA_IDENT })).trim();
        await must(dir, 'worktree-carry-failed', ['update-ref', '-m', 'aga: carry uncommitted changes', `refs/heads/${branch}`, baseCommit, forkCommit]);
        carried = true;
      }
    }
    const baseTree = (await must(dir, 'worktree-failed', ['rev-parse', `${baseCommit}^{tree}`])).trim();
    const envPath = o.root.envSide ? posix.join(o.root.envSide, relative(o.root.local, dir).split(/[\\/]/).join('/')) : undefined;
    const wt: TaskWorktree = {
      dir, agentDir: o.toAgent(dir), ...(envPath ? { envPath } : {}), root: o.root.local, sub: ctx.prefix,
      branch, ...(baseBranch ? { baseBranch } : {}), forkCommit, baseCommit, baseTree, carried, createdAt: Date.now(),
      ...(baseRef ? { baseRef } : {}),
    };
    await keepTrees(cwd, o.taskId, wt).catch((e) => console.error('[aga] worktree keep trees', (e as Error)?.message ?? e));
    return wt;
  } catch (e) {
    await cleanupFailed(cwd, dir, branch, o.root.local, o.taskId);
    throw e;
  }
}

// ---------- 副本的 .git 写成相对路径 ----------
// git worktree add 在副本里写的 .git 是“gitdir: <仓库>/.git/worktrees/<名字>”的绝对路径。经 WSL 的 git 建的（原生 Windows 上没装 git、
// 或 AGA 在 WSL 里运行）是 /mnt/c/... 的样子，Windows 的 git、VS Code、agent 自己的 git 都打不开。规则：
// - 副本和仓库在同一个盘上（同一个盘符、或都是 /mnt/<同一个盘>、或都是普通的 POSIX 路径）时一律写成相对路径（相对副本文件夹的真实路径，正斜杠），
//   在哪边打开都对；写之前确认这个相对路径确实指回同一个文件夹，不对就不改
// - 不在同一个盘上：改不了，保持原样
// - 仓库那边的 <仓库>/.git/worktrees/<名字>/gitdir 不动（老版本 git 不认相对路径；副本锁着，prune 不会因为它清掉记录）
// - 不用 worktree.useRelativePaths（会打开 extensions.relativeWorktrees，老版本 git 就不认这个仓库了）

/** C:\a、C:/a、/mnt/c/a → 盘符（小写）和各级名字；普通的 POSIX 路径盘符为空。认不出（相对路径）为 null */
function driveSegs(p: string): { drive: string; segs: string[] } | null {
  const w = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(p);
  if (w) return { drive: w[1].toLowerCase(), segs: (w[2] ?? '').split(/[\\/]+/).filter(Boolean) };
  const m = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  if (m) return { drive: m[1].toLowerCase(), segs: (m[2] ?? '').split('/').filter(Boolean) };
  if (p.startsWith('/')) return { drive: '', segs: p.split('/').filter(Boolean) };
  return null;
}

/**
 * 副本文件夹 dir 到 git 目录 gitdir 的相对路径（正斜杠）。两边可以是不同的写法（dir 是 C:\...、gitdir 是 /mnt/c/...），先换成同一种再算；
 * 有盘符的不分大小写。不在同一个盘上、认不出时为 null
 */
export function relativeGitdirFor(dir: string, gitdir: string): string | null {
  const a = driveSegs(dir);
  const b = driveSegs(gitdir);
  if (!a || !b || a.drive !== b.drive) return null;
  if ([...a.segs, ...b.segs].some((x) => x === '.' || x === '..')) return null;
  const eq = a.drive ? (x: string, y: string) => x.toLowerCase() === y.toLowerCase() : (x: string, y: string) => x === y;
  let i = 0;
  while (i < a.segs.length && i < b.segs.length && eq(a.segs[i], b.segs[i])) i++;
  return [...a.segs.slice(i).map(() => '..'), ...b.segs.slice(i)].join('/') || '.';
}

/** git 给的绝对路径换成本进程能用的：原生 Windows 上 /mnt/c/... → C:\...；WSL、Linux 上 C:/... → /mnt/c/... */
function localFormOf(p: string): string {
  if (process.platform === 'win32') {
    const m = /^\/mnt\/([a-z])(\/.*)?$/i.exec(p);
    return m ? `${m[1].toUpperCase()}:${(m[2] ?? '\\').replace(/\//g, '\\')}` : p;
  }
  return /^[A-Za-z]:[\\/]/.test(p) ? windowsToWslPath(p) : p;
}

const samePath = (x: string, y: string) => (/^([A-Za-z]:|\/mnt\/[a-z](\/|$))/i.test(x) ? x.toLowerCase() === y.toLowerCase() : x === y);

/**
 * 副本的 .git 文件里是绝对路径时改成相对路径（规则见上）。改了返回 true；不用改、改不了（不在同一个盘上、指不回去）返回 false；
 * 写的时候出错（文件被占着）抛错，调用方下次再试。先写临时文件再改名：正在读 .git 的 git 看到的要么是旧的、要么是新的
 */
export function writeRelativeGitdir(dir: string): boolean {
  const file = join(dir, '.git');
  let text: string;
  try {
    if (!lstatSync(file).isFile()) return false;
    text = readFileSync(file, 'utf8');
  } catch { return false; }
  const m = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(text);
  if (!m || !/^([A-Za-z]:)?[\\/]/.test(m[1])) return false;
  // git（WSL、Linux、mac 的）沿着真实路径解析 ..，Windows 的工具多半按文字解析：副本路径上有符号链接、目录联接时两种结果可能不一样。
  // 从真实路径、写下的路径各算一次，两种解析都指回原来的 git 目录的才用；都不行就留着绝对路径
  let real: string;
  let target: string;
  try {
    real = realpathSync(dir);
    target = realpathSync(localFormOf(m[1]));
  } catch { return false; }
  const back = (base: string, rel: string) => {
    try { return samePath(realpathSync(resolve(base, rel)), target); } catch { return false; }
  };
  const rel = [...new Set([real, resolve(dir)])].map((d) => relativeGitdirFor(d, m[1]))
    .find((r): r is string => !!r && back(real, r) && back(resolve(dir), r));
  if (!rel) return false;
  const tmp = `${file}.aga-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `gitdir: ${rel}\n`);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

/** 建到一半失败：删掉副本（-f -f 连锁着的也删）、我们这一项的记录，和刚建的分支 */
async function cleanupFailed(cwd: string, dir: string, branch: string, root: string, taskId?: string) {
  try {
    const gdir = await gitPath(dir);
    await run(cwd, ['worktree', 'remove', '-f', '-f', gdir], { timeoutMs: T_LONG }).catch(() => null);
    if (existsSync(dir) && isUnder(dir, root)) rmSync(dir, { recursive: true, force: true });
    const l = await run(cwd, ['worktree', 'list', '--porcelain']).catch(() => null);
    // 我们这一项还在（文件夹已经没了）：解锁后 prune（只在这时 prune）
    if (l?.code === 0 && parseWorktreeList(l.stdout).some((e) => sameGitPath(e.path, gdir))) {
      await run(cwd, ['worktree', 'unlock', gdir]).catch(() => null);
      await run(cwd, ['worktree', 'prune']).catch(() => null);
    }
    // 分支是这次新建的（名字是挑的没人用的）：删掉
    if (await branchHead(cwd, branch)) await run(cwd, ['branch', '-D', branch]).catch(() => null);
    if (taskId) await run(cwd, ['update-ref', '-d', keepRef(taskId)]).catch(() => null);
    try { rmdirSync(dirname(dir)); } catch { /* 还有别的副本 */ }
  } catch (e) {
    console.error('[aga] worktree cleanup', (e as Error)?.message ?? e);
  }
}

/** 副本的 HEAD 就是起点提交、或在它之前（Git 视图里“撤销上次提交”会撤掉 AGA 带过去的改动、甚至用户自己的提交）。读不到时按是 */
export async function headAtOrBelowBase(dir: string, baseCommit: string): Promise<boolean> {
  const h = await run(dir, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  if (h.code !== 0) return true;
  return isAncestor(dir, h.stdout.trim(), baseCommit);
}

// ---------- 状态 ----------

export interface WorktreeCounts {
  pending: DiffStatFile[];
  ahead: number;
  /** 项目是仓库的子目录时：子目录外面改了的文件数（不会应用到项目，删任务时存进快照） */
  outside: number;
  /** 未应用的改动里的嵌套仓库（应用时跳过、快照存不了里面的文件） */
  embedded: string[];
}

/**
 * 还没应用到项目的改动（从上次应用、或起点算起）和分支上的提交数。一次 diff 同时取 --raw（嵌套仓库、子目录外的）和 --numstat（行数）。
 * cur：副本现在的树已经知道了（刚应用完）；没给时用临时暂存区 add -A 之后直接和它比（不用先写成树）。
 * ahead：调用方已经在算的提交数
 */
export async function worktreeCounts(wt: TaskWorktree, o: { cur?: string; ahead?: Promise<number> } = {}): Promise<WorktreeCounts> {
  const from = wt.applied?.tree ?? wt.baseTree;
  const ahead = o.ahead ?? aheadOf(wt.dir, wt);
  ahead.catch(() => {});
  const flags = [...PATCH_CONFIG, 'diff', ...RAW_FLAGS, '--numstat'];
  const parse = async (out: Buffer, modules: string, env?: Record<string, string>) => {
    const { entries, end } = parseRawZ(out);
    return { entries, num: parseNumstatZ(out.subarray(end).toString('utf8')), embedded: await unregistered(wt.dir, entries, modules, env) };
  };
  let d: Awaited<ReturnType<typeof parse>>;
  if (o.cur) {
    d = o.cur === from ? { entries: [], num: [], embedded: [] }
      : await parse(await mustBuf(wt.dir, 'git-failed', [...flags, from, o.cur], { maxBuffer: 64 * 1024 * 1024 }), `${o.cur}:.gitmodules`);
  } else {
    d = await withTempIndex(wt.dir, 'index', async (env, C) => {
      await must(wt.dir, 'git-failed', [...C, 'add', '-A'], { env, timeoutMs: T_LONG });
      return parse(await mustBuf(wt.dir, 'git-failed', [...flags, '--cached', from], { env, maxBuffer: 64 * 1024 * 1024 }), ':.gitmodules', env);
    });
  }
  const mine = inSub(wt.sub);
  const pending = d.num.filter((r) => mine(r.path)).map((r) => ({ path: r.path, added: r.add, removed: r.del }));
  const outside = wt.sub ? d.entries.filter((e) => !mine(e.path)).length : 0;
  return { pending, ahead: await ahead, outside, embedded: d.embedded };
}

/** cur 这棵树，但 paths 这些路径换回 from 里的样子（from 里没有的就去掉）：应用时跳过的嵌套仓库仍算没应用 */
async function treeWithPathsFrom(cwd: string, cur: string, from: string, paths: string[]): Promise<string> {
  if (!paths.length) return cur;
  return withTempIndex(cwd, { tree: cur }, async (env, C) => {
    await must(cwd, 'git-failed', [...C, 'update-index', '--force-remove', '-z', '--stdin'], { env, input: `${paths.join('\0')}\0` });
    const old = await must(cwd, 'git-failed', ['ls-tree', '-z', '--full-tree', from, '--', ...paths.map((p) => `:(top,literal)${p}`)]);
    if (old) await must(cwd, 'git-failed', [...C, 'update-index', '-z', '--index-info'], { env, input: old });
    return (await must(cwd, 'git-failed', ['write-tree'], { env })).trim();
  });
}

// ---------- 应用到项目文件夹、撤销 ----------

/** 带过去的改动（起点之前 → 起点）里每个文件在起点之前的样子（模式 id）。两个提交都不会变：按任务记住，不用每次应用都算 */
const carriedMemo = new Map<string, Promise<Map<string, string>>>();
function carriedSides(cwd: string, fork: string, base: string, spec: string[]): Promise<Map<string, string>> {
  const key = `${fork}..${base}\0${spec.join('\0')}`;
  let job = carriedMemo.get(key);
  if (!job) {
    if (carriedMemo.size > 200) carriedMemo.clear();
    job = mustBuf(cwd, 'git-failed', [...PATCH_CONFIG, 'diff', ...RAW_FLAGS, fork, base, ...pathArgs(spec)], { maxBuffer: 64 * 1024 * 1024 })
      .then((out) => new Map(parseRawZ(out).entries.map((e) => [e.path, e.src])));
    job.catch(() => { carriedMemo.delete(key); });
    carriedMemo.set(key, job);
  }
  return job;
}

export interface ApplyOutcome {
  result: WorktreeApplyResult;
  /** 新的 applied（失败、没有改动时没有：不变） */
  applied?: TaskWorktree['applied'];
  /** 副本此刻的树（调用方接着算计数时不用再算一遍） */
  cur?: string;
}

/** 副本这边要应用的：此刻的树、改了的文件（不含嵌套仓库）、补丁；没有要应用的、取不了补丁时是 early */
interface WorktreeSide { early?: ApplyOutcome; cur: string; files: string[]; embedded: string[]; patch: Buffer }

async function worktreeSide(wt: TaskWorktree, from: string, force: boolean): Promise<WorktreeSide> {
  const spec = subSpec(wt.sub);
  // 带过去的改动：和副本此刻的内容同时算
  const carried = wt.carried && !force ? carriedSides(wt.dir, wt.forkCommit, wt.baseCommit, spec) : null;
  carried?.catch(() => {});
  const cur = await treeOf(wt.dir);
  const none = (skip: object = {}): WorktreeSide => ({ early: { result: { status: 'nothing', files: [], conflicts: [], ...skip }, cur }, cur, files: [], embedded: [], patch: Buffer.alloc(0) });
  if (cur === from) return none();
  // 一次 diff 同时取 --raw（改了哪些文件、两边的 id）和补丁：输出是 --raw 的项、一个 \0、补丁
  let entries: RawEntry[];
  let patch: Buffer | null = null;
  const both = await runBuf(wt.dir, [...PATCH_CONFIG, 'diff', '--raw', '-z', '--no-abbrev', ...PATCH_FLAGS, from, cur, ...pathArgs(spec)], { maxBuffer: PATCH_MAX, timeoutMs: T_LONG }).catch(() => null);
  if (both?.code === 0) {
    const p = parseRawZ(both.stdout);
    entries = p.entries;
    let rest = both.stdout.subarray(p.end);
    if (rest.length && rest[0] === 0) rest = rest.subarray(1);
    // 认不出补丁（不该发生）：下面单独取
    if (!rest.length ? !entries.length : rest.subarray(0, 11).toString('latin1') === 'diff --git ') patch = rest;
  } else {
    entries = parseRawZ(await mustBuf(wt.dir, 'git-failed', [...PATCH_CONFIG, 'diff', ...RAW_FLAGS, from, cur, ...pathArgs(spec)], { maxBuffer: 64 * 1024 * 1024 })).entries;
  }
  // 嵌套仓库（只有提交 id，没有文件）跳过，仍算没应用
  const embedded = await unregistered(wt.dir, entries, `${cur}:.gitmodules`);
  const skip = embedded.length ? { skipped: embedded } : {};
  const skipped = underAny(embedded);
  const kept = entries.filter((e) => !skipped(e.path));
  const files = kept.map((e) => e.path);
  if (!files.length) return none(skip);
  // 带过去的改动被撤回去了（副本里撤销了 AGA 的那个提交再丢弃、agent 自己 reset 到了起点之前）：
  // 照样应用会把项目里用户自己的改动改回去。列出这些文件（此刻和起点之前一模一样的），用户确认了（force）才应用
  if (carried) {
    const fork = await carried;
    const back = kept.filter((e) => fork.has(e.path) && fork.get(e.path) === e.dst).map((e) => e.path);
    if (back.length) throw new GitError('worktree-reverts-carried', back.join('\n'));
  }
  if (embedded.length || (both?.code === 0 && !patch)) {
    patch = await treeDiff(wt.dir, from, cur, [...(wt.sub ? spec : [':(top)']), ...excludeSpec(embedded)]);
  }
  if (!patch) return { early: { result: { status: 'failed', files, conflicts: [], ...skip, detail: 'Could not produce the patch (git failed or it is too large).' }, cur }, cur, files, embedded, patch: Buffer.alloc(0) };
  if (!patch.length) return none(skip);
  return { cur, files, embedded, patch };
}

/** 冲突标记上的名字：<<<<<<< 后面是项目文件夹（和它的分支），>>>>>>> 后面是副本的分支，||||||| 后面是 base。只用 ASCII（写进源文件里） */
export interface ConflictLabels { ours: string; theirs: string; base: string }

const asciiName = (s: string | undefined) => (s && /^[\x21-\x7e]{1,200}$/.test(s) ? s : '');

export function conflictLabels(projectBranch: string | undefined, worktreeBranch: string): ConflictLabels {
  const b = asciiName(projectBranch);
  return { ours: b ? `project folder (${b})` : 'project folder', theirs: asciiName(worktreeBranch) || 'task worktree', base: 'base' };
}

/** git apply --3way 写的标记：一整行是 7 个以上同样的符号、一个空格、ours / base / theirs（后面可以有 \r） */
const MARKS: Record<number, keyof ConflictLabels> = { 0x3c: 'ours', 0x7c: 'base', 0x3e: 'theirs' };

/**
 * 按字节换掉冲突标记上的名字（只换整行正好是标记 + ours / base / theirs 的，别的字节一个不动，任何编码都行）。
 * labels 为空时只数有几行这样的标记。返回换好的内容（没有可换的为 null）和行数
 */
export function relabelMarkers(buf: Buffer, labels?: ConflictLabels): { out: Buffer | null; count: number } {
  const parts: Buffer[] = [];
  let last = 0;
  let count = 0;
  for (let s = 0; s < buf.length;) {
    let e = buf.indexOf(0x0a, s);
    if (e < 0) e = buf.length;
    let le = e;
    if (le > s && buf[le - 1] === 0x0d) le--;
    const c = buf[s];
    const which = MARKS[c];
    if (which) {
      let n = 0;
      while (s + n < le && buf[s + n] === c) n++;
      if (n >= 7 && buf[s + n] === 0x20 && buf.toString('latin1', s + n + 1, le) === which) {
        count++;
        if (labels) {
          parts.push(buf.subarray(last, s + n + 1), Buffer.from(labels[which], 'latin1'));
          last = le;
        }
      }
    }
    s = e + 1;
  }
  if (!labels || !count) return { out: null, count };
  parts.push(buf.subarray(last));
  return { out: Buffer.concat(parts), count };
}

/** cat-file --batch：每个“树:路径”的内容（不在、不是文件的为 null） */
async function blobsOf(cwd: string, specs: string[]): Promise<(Buffer | null)[]> {
  if (!specs.length) return [];
  const r = await runBuf(cwd, ['cat-file', '--batch'], { input: `${specs.join('\n')}\n`, maxBuffer: 256 * 1024 * 1024 });
  if (r.code !== 0) throw new GitError('git-failed', r.stderr);
  const out: (Buffer | null)[] = [];
  let i = 0;
  for (let k = 0; k < specs.length; k++) {
    const nl = r.stdout.indexOf(0x0a, i);
    if (nl < 0) { out.push(null); continue; }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(r.stdout.toString('latin1', i, nl));
    if (!m) { out.push(null); i = nl + 1; continue; }
    const size = Number(m[2]);
    out.push(m[1] === 'blob' ? r.stdout.subarray(nl + 1, nl + 1 + size) : null);
    i = nl + 1 + size + 1;
  }
  return out;
}

/**
 * 应用后有冲突的文件：把标记上的 ours / theirs / base 换成看得懂的名字。
 * 路径相对仓库根目录（git 在根目录运行）；出了仓库、是符号链接、经过符号链接出了仓库的不碰；
 * 三个版本（项目应用前 pre、副本现在 cur、起点 from）里任何一个已经有这样的标记行的文件不碰：分不清哪些是 git 这次写的
 * （副本那边的、起点那边的会原样进到合并结果里）。三个版本在同一次 cat-file 里取（对象都在同一个仓库里）
 */
async function relabelConflicts(cwd: string, loc: Loc, trees: string[], paths: string[], labels: ConflictLabels): Promise<void> {
  const top = resolve(cwd, loc.cdup || '.');
  let realTop: string;
  try { realTop = realpathSync(top); } catch { return; }
  const ok = paths.filter((p) => {
    if (!p || /[\n\r]/.test(p)) return false;
    const f = resolve(top, p);
    if (!isUnder(f, top)) return false;
    try { return lstatSync(f).isFile() && isUnder(realpathSync(f), realTop); } catch { return false; }
  });
  if (!ok.length) return;
  const blobs = await blobsOf(cwd, ok.flatMap((p) => trees.map((t) => `${t}:${p}`)));
  ok.forEach((p, k) => {
    if (blobs.slice(k * trees.length, (k + 1) * trees.length).some((b) => b && relabelMarkers(b).count)) return;
    const f = resolve(top, p);
    try {
      const { out } = relabelMarkers(readFileSync(f), labels);
      if (out) writeFileSync(f, out);
    } catch (e) {
      console.error('[aga] relabel conflict markers', p, (e as Error)?.message ?? e);
    }
  });
}

/**
 * 把副本里还没应用的改动打到项目文件夹（调用方在项目仓库的锁里调用，并先检查没有任务在跑）：
 * - 补丁 = 上次应用（或起点）到副本现在内容的 diff，只含项目所在的子目录
 * - 在项目里用临时暂存区（复制真的暂存区，再 add -A 让它和工作区一致）做 git apply --3way：用户暂存的内容不动
 * - 冲突的文件写进冲突标记（标记上写明哪边是项目文件夹、哪边是副本的分支），其他的照常；打不上时什么都不写
 * - 副本这边（现在的内容、补丁）和项目这边（应用前的样子）同时算
 * gate：应用前要等的检查（没有进行中的合并之类，失败就不应用），给出项目的分支（冲突标记上用）
 */
export async function applyToProject(projectCwd: string, wt: TaskWorktree, o: { force?: boolean; gate?: Promise<{ branch?: string }> } = {}): Promise<ApplyOutcome> {
  const from = wt.applied?.tree ?? wt.baseTree;
  const gate = o.gate ?? Promise.resolve(null);
  gate.catch(() => {});
  const side = worktreeSide(wt, from, !!o.force);
  side.catch(() => {});
  const done = await withTempIndex(projectCwd, 'index', async (env, C, { loc, reseed }) => {
    const add = () => must(projectCwd, 'git-failed', [...C, 'add', '-A'], { env, timeoutMs: T_LONG });
    const added = add();
    added.catch(() => {});
    let w: WorktreeSide;
    let head: { branch?: string } | null;
    try {
      head = await gate;
      w = await side;
    } catch (e) {
      await added.catch(() => {});
      throw e;
    }
    if (w.early) { await added.catch(() => {}); return w.early; }
    await added;
    const pre = (await must(projectCwd, 'git-failed', ['write-tree'], { env })).trim();
    const r = await applyPatchRaw(projectCwd, w.patch, { threeWay: true, env, cdup: loc.cdup });
    const text = `${r.stdout}\n${r.stderr}`;
    const conflicts = [...new Set([...text.matchAll(/^U (.+)$/gm)].map((m) => m[1].trim()))];
    const skip = w.embedded.length ? { skipped: w.embedded } : {};
    if (r.code !== 0 && !conflicts.length) {
      return { result: { status: 'failed' as const, files: w.files, conflicts: [], ...skip, detail: errorDetail(r) || (r.timedOut ? 'git timed out' : 'git apply failed') }, cur: w.cur };
    }
    if (conflicts.length) {
      const branch = head ? head.branch : (await run(projectCwd, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim() || undefined;
      const mine = new Set(w.files);
      await relabelConflicts(projectCwd, loc, [...new Set([pre, w.cur, from])], conflicts.filter((p) => mine.has(p)), conflictLabels(branch, wt.branch))
        .catch((e) => console.error('[aga] relabel conflict markers', (e as Error)?.message ?? e));
    }
    // 应用后的样子（撤销时看之后有没有又改过）：在换好冲突标记之后、从真的暂存区重新算（和 treeOf 一样）
    await reseed();
    await add();
    const post = (await must(projectCwd, 'git-failed', ['write-tree'], { env })).trim();
    return { w, pre, post, conflicts, skip };
  });
  if ('result' in done) return done;
  const { w, pre, post, conflicts, skip } = done;
  const tree = await treeWithPathsFrom(wt.dir, w.cur, from, w.embedded);
  return {
    result: { status: conflicts.length ? 'conflicts' : 'applied', files: w.files, conflicts, ...skip },
    applied: {
      at: Date.now(), tree, files: w.files.length, ...(conflicts.length ? { conflicts } : {}),
      undo: { pre, post, paths: w.files, prevTree: from, ...(wt.applied ? { prevAt: wt.applied.at, prevFiles: wt.applied.files, ...(wt.applied.conflicts?.length ? { prevConflicts: wt.applied.conflicts } : {}) } : {}) },
    },
    cur: w.cur,
  };
}

/** 路径的各级上级目录：a/b/c → a、a/b */
function dirsOf(p: string): string[] {
  const parts = p.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * 撤销上次应用：动过的路径恢复成应用前的样子，应用时新建的删掉。
 * 应用之后这些文件（或这些路径下面、上面的文件：文件和文件夹互换的情况）又改过时拒绝（undo-changed，detail 是文件列表，一行一个），
 * force 时照样撤销。文件名不是 UTF-8 的撤销不了（undo-bad-name）。
 * 顺序：先删应用时新建的（深的先删，只删文件和空了的文件夹），再从应用前的树里写回其余的；
 * 中途出错时做完能做的再报错（undo-failed），记录不变，可以再试（再试时要 force）。
 * 检查（又改过没有）、准备写回用的暂存区、列出应用前的树同时做；gate 是调用方的检查（没有进行中的合并之类），通过了才动文件。
 * 返回撤销了的路径和新的 applied
 */
export async function undoApply(projectCwd: string, wt: TaskWorktree, force: boolean, o: { gate?: Promise<unknown> } = {}): Promise<{ undone: string[]; applied?: TaskWorktree['applied'] }> {
  const u = wt.applied?.undo;
  if (!u) throw new GitError('nothing-to-undo');
  // git 按 UTF-8 读出来的路径里有替换字符：原来的名字不是 UTF-8，用这个名字删、写回都找不到原来的文件
  const bad = u.paths.filter((p) => p.includes('�'));
  if (bad.length) throw new GitError('undo-bad-name', bad.join('\n'));
  const gate = o.gate ?? Promise.resolve();
  gate.catch(() => {});
  const paths = new Set(u.paths);
  const dirs = new Set(u.paths.flatMap(dirsOf));
  const related = (p: string) => paths.has(p) || dirs.has(p) || dirsOf(p).some((d) => paths.has(d));
  // 写回用的临时暂存区（应用前的树）先读好，等检查和删除做完（go）再 checkout-index；go(null) = 不写回
  let go!: (list: string[] | null) => void;
  const ready = new Promise<string[] | null>((r) => { go = r; });
  const restore = withTempIndex(projectCwd, { tree: u.pre }, async (env, C) => {
    const list = await ready;
    if (!list?.length) return;
    // 挡路的文件夹 checkout-index 会去掉：已经确认里面没有用户后来的改动，或者用户选了强制
    await must(projectCwd, 'git-failed', [...C, 'checkout-index', '-f', '-q', '-z', '--stdin'], { env, input: `${list.join('\0')}\0`, timeoutMs: T_LONG });
  });
  restore.catch(() => {});
  const failed: string[] = [];
  try {
    const [changedOut, inPreOut, loc] = await Promise.all([
      // 应用之后又改过的：临时暂存区 add -A 之后直接和应用后的树比
      withTempIndex(projectCwd, 'index', async (env, C) => {
        await must(projectCwd, 'git-failed', [...C, 'add', '-A'], { env, timeoutMs: T_LONG });
        return must(projectCwd, 'git-failed', [...PATCH_CONFIG, 'diff', '--cached', '--name-only', '-z', '--no-renames', u.post], { env, maxBuffer: 64 * 1024 * 1024 });
      }),
      must(projectCwd, 'git-failed', ['ls-tree', '-r', '-z', '--name-only', '--full-tree', u.pre], { maxBuffer: 256 * 1024 * 1024 }),
      locOf(projectCwd),
      gate,
    ]);
    const changed = lines0(changedOut).filter(related);
    if (changed.length && !force) throw new GitError('undo-changed', changed.join('\n'));
    const inPre = new Set(lines0(inPreOut));
    const present = u.paths.filter((p) => inPre.has(p));
    const absent = u.paths.filter((p) => !inPre.has(p));
    const top = resolve(projectCwd, loc.cdup || '.');
    // 1. 应用时新建的：深的先删；是文件夹的不动（下面的文件各自在列表里），删完后空了的上级文件夹也删掉
    const byDepth = (a: string, b: string) => b.split('/').length - a.split('/').length;
    for (const p of [...absent].sort(byDepth)) {
      const f = resolve(top, p);
      // git 给的路径都在仓库里；再确认一次
      if (!isUnder(f, top)) continue;
      try {
        const st = lstatSync(f, { throwIfNoEntry: false });
        if (st && !st.isDirectory()) unlinkSync(f);
      } catch (e) { failed.push(`${p}: ${(e as Error).message}`); }
    }
    for (const d of [...new Set(absent.flatMap(dirsOf))].sort(byDepth)) {
      if (inPre.has(d)) continue;
      const f = resolve(top, d);
      if (!isUnder(f, top)) continue;
      try { if (lstatSync(f, { throwIfNoEntry: false })?.isDirectory() && !readdirSync(f).length) rmdirSync(f); } catch { /* 还有别的文件 */ }
    }
    // 2. 其余的从应用前的树里写回
    go(present);
  } catch (e) {
    go(null);
    await restore.catch(() => {});
    throw e;
  }
  try { await restore; } catch (e) { failed.push(e instanceof GitError && e.detail ? e.detail : String((e as Error)?.message ?? e)); }
  if (failed.length) throw new GitError('undo-failed', failed.join('\n'));
  return { undone: u.paths, applied: appliedAfterUndo(wt) };
}

/** 撤销之后的 applied：回到上次应用之前（上次之前就是起点时没有） */
export function appliedAfterUndo(wt: TaskWorktree): TaskWorktree['applied'] {
  const prev = wt.applied?.undo?.prevTree;
  if (!prev || prev === wt.baseTree) return undefined;
  const u = wt.applied!.undo!;
  return { at: u.prevAt ?? wt.applied!.at, tree: prev, files: u.prevFiles ?? 0, ...(u.prevConflicts?.length ? { conflicts: u.prevConflicts } : {}) };
}

// ---------- 快照、删除 ----------

/** 删副本要记下的（存进 state.json 的 pendingRemovals，失败了下次启动再试） */
export type RemovalJob = PendingRemoval;

export const snapshotRef = (taskId: string) => `refs/aga/snapshots/${taskId}`;

/**
 * 删副本之前把没应用的改动、分支上的提交存成快照（refs/aga/snapshots/<任务>，固定身份 AGA）。
 * - 父提交是副本的 HEAD；分支上的提交不在 HEAD 里时（agent 切到了别处、分离了 HEAD）分支也作为父提交，分支删掉后也找得到
 * - 已经有快照（上次删到一半失败）：不再存、也不覆盖（文件夹可能只剩一半），用原来的
 * 没有要存的返回 null；存不了时抛错（调用方因此不删副本）
 */
export async function snapshotWorktree(job: RemovalJob): Promise<string | null> {
  const cwd = job.repo;
  const ref = snapshotRef(job.taskId);
  const old = await refCommit(cwd, ref);
  if (old) return old;
  const head = job.branch ? await branchHead(cwd, job.branch) : null;
  let commit: string;
  // 只剩一半的文件夹（上次 git 删到一半，.git 已经没了）不再是工作副本：只看分支
  if (existsSync(join(job.dir, '.git'))) {
    const cur = await treeOf(job.dir);
    const wtHead = await run(job.dir, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    const parent = wtHead.code === 0 ? wtHead.stdout.trim() : head;
    if (!parent) throw new GitError('git-failed', 'The worktree has no commit');
    const parentTree = (await must(cwd, 'git-failed', ['rev-parse', `${parent}^{tree}`])).trim();
    const pending = job.from ? cur !== job.from : true;
    const ahead = job.baseCommit ? parent !== job.baseCommit || (!!head && head !== job.baseCommit) : true;
    if (!pending && !ahead) return null;
    const parents = [parent];
    if (head && !(await isAncestor(cwd, head, parent))) parents.push(head);
    commit = cur === parentTree && parents.length === 1 ? parent
      : (await must(cwd, 'git-failed', ['commit-tree', '--no-gpg-sign', cur, ...parents.flatMap((x) => ['-p', x]), '-m', `AGA snapshot of task ${job.taskId} (${job.branch || 'no branch'})`], { env: AGA_IDENT })).trim();
  } else {
    if (!head || head === job.baseCommit) return null;
    commit = head;
  }
  // 旧值为空：引用必须还不存在（不覆盖别人刚存的）
  await must(cwd, 'git-failed', ['update-ref', '-m', 'aga: snapshot before removing the worktree', ref, commit, '']);
  return commit;
}

/** 任务要留着的树（起点、上次应用、撤销用的应用前后）：只记在 state.json 里，没有引用指着会被 git gc 清掉 */
export const keepRef = (taskId: string) => `refs/aga/wt/${taskId}`;

/**
 * 把任务记着的树挂到 refs/aga/wt/<任务> 上（一个 AGA 身份的提交，树里每项是一棵记着的树，父提交是起点提交），
 * 免得 git gc 把它们清掉（之后状态、应用、撤销都会坏掉）。每次应用、撤销后调用；删副本时删掉
 */
export async function keepTrees(cwd: string, taskId: string, wt: TaskWorktree): Promise<void> {
  const a = wt.applied;
  const trees: [string, string | undefined][] = [
    ['base', wt.baseTree], ['applied', a?.tree], ['pre', a?.undo?.pre], ['post', a?.undo?.post], ['prev', a?.undo?.prevTree],
  ];
  const input = trees.filter(([, t]) => !!t).map(([n, t]) => `040000 tree ${t}\t${n}\n`).join('');
  const tree = (await must(cwd, 'git-failed', ['mktree'], { input })).trim();
  const commit = (await must(cwd, 'git-failed', ['commit-tree', '--no-gpg-sign', tree, '-p', wt.baseCommit, '-m', `AGA: trees kept for task ${taskId}`], { env: AGA_IDENT })).trim();
  await must(cwd, 'git-failed', ['update-ref', '-m', 'aga: keep task trees', keepRef(taskId), commit]);
}

/** AGA 给这个任务起的分支名：aga/…-<任务 id 前 6 位>（或 aga-wt/…，重名时后面还有 -2、-3…） */
export function isAgaBranchFor(branch: string, taskId: string): boolean {
  const id6 = taskId.replace(/[^\w]/g, '').slice(0, 6);
  if (!id6) return false;
  return new RegExp(`^aga(-wt)?/.+-${id6}(-\\d+)?$`).test(branch);
}

/** 仓库里 AGA 给这个任务建的分支（正好一个时）；启动时清理孤儿用：不能拿副本当前检出的分支（agent 可能切到了用户自己的分支） */
export async function agaBranchOf(cwd: string, taskId: string): Promise<string | null> {
  const r = await run(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads/aga/', 'refs/heads/aga-wt/']);
  if (r.code !== 0) return null;
  const hits = r.stdout.split('\n').map((x) => x.trim().replace(/^refs\/heads\//, '')).filter((b) => b && isAgaBranchFor(b, taskId));
  return hits.length === 1 ? hits[0] : null;
}

/** git worktree list --porcelain */
export async function listWorktrees(cwd: string): Promise<WorktreeEntry[]> {
  return parseWorktreeList(await must(cwd, 'git-failed', ['worktree', 'list', '--porcelain']));
}

/**
 * 能不能直接删这个文件夹：在 AGA 的副本根目录（…/worktrees 或 …/.aga-worktrees）下面正好两层（<仓库>-<哈希>/<分支>）。
 * 记录都来自 AGA 自己建的任务、或启动时从 git 的副本列表里找到的（当时确实是这个仓库的副本）
 */
export function removableDir(dir: string, root: string): boolean {
  if (!/^(worktrees|\.aga-worktrees)$/.test(root.split(/[\\/]/).filter(Boolean).pop() ?? '')) return false;
  if (!isUnder(dir, root)) return false;
  return relative(resolve(root), resolve(dir)).split(/[\\/]/).filter(Boolean).length === 2;
}

/**
 * 删掉副本和它的分支（先存好快照）：
 * - git worktree remove -f -f（锁着的也一次删掉，不先解锁：删不掉时还锁着，记录不会被 prune 清掉）
 * - git 删不掉、副本也不在 git 的列表里了：确认在副本根目录下、确实是工作副本后再直接删文件夹
 * - 分支：分支上的提交都在快照里、或分支就停在起点时 branch -D；否则 branch -d（没合并的提交就留着分支）
 * 返回 false = 这次没删成（文件被占用等），保留记录下次再试
 */
export async function removeTaskWorktree(job: RemovalJob, snap: string | null): Promise<boolean> {
  const cwd = job.repo;
  const gdir = await gitPath(job.dir);
  const r = await run(cwd, ['worktree', 'remove', '-f', '-f', gdir], { timeoutMs: T_LONG });
  if (r.code !== 0 || existsSync(job.dir)) {
    // git 删文件夹失败时也可能已经去掉了自己的记录（只剩一半的文件夹）：按 AGA 自己的记录删
    const entry = (await listWorktrees(cwd)).find((e) => sameGitPath(e.path, gdir));
    if (existsSync(job.dir)) {
      if (!removableDir(job.dir, job.root)) return false;
      try { rmSync(job.dir, { recursive: true, force: true }); } catch { return false; }
      if (existsSync(job.dir)) return false;
    }
    if (entry) {
      // 文件夹已经没了、git 的记录还在：只去掉我们这一项（解锁后 prune）
      await run(cwd, ['worktree', 'unlock', gdir]);
      await run(cwd, ['worktree', 'prune']);
    }
  }
  // 分支：停在起点，或分支上的提交都在快照里时 branch -D；否则 branch -d（没合并的提交就留着分支）。没有分支名（孤儿上找不到 AGA 的分支）时不动
  const head = job.branch ? await branchHead(cwd, job.branch) : null;
  if (head) {
    const keep = snap ?? await refCommit(cwd, snapshotRef(job.taskId));
    const safe = (!!job.baseCommit && head === job.baseCommit) || (!!keep && await isAncestor(cwd, head, keep));
    await run(cwd, ['branch', safe ? '-D' : '-d', job.branch]);
  }
  await run(cwd, ['update-ref', '-d', keepRef(job.taskId)]);
  try { rmdirSync(dirname(job.dir)); } catch { /* 还有别的副本 */ }
  return true;
}

/** 根目录下以 <任务 id>- 开头的文件夹（并行执行时各分支的临时工作副本） */
export function stageLeftovers(root: string, taskIds: Set<string>, before: number): string[] {
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((n) => {
    const m = /^([\w]{8})-[\w-]+$/.exec(n);
    if (!m || !taskIds.has(m[1])) return false;
    try { const st = statSync(join(root, n)); return st.isDirectory() && st.mtimeMs < before; } catch { return false; }
  }).map((n) => join(root, n));
}

