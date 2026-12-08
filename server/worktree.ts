// 任务的独立副本（git worktree）：建任务时选，任务在自己的分支、自己的文件夹里做，几个任务可以同时跑、互不干扰。
// 做完的改动由用户点“应用到项目文件夹”带回来（三方合并，用临时暂存区，不碰用户暂存的内容），可以撤销。
// 几条规则：
// - 补丁一律按字节、经标准输入传，diff 的格式固定（PATCH_CONFIG / PATCH_FLAGS），不受用户的 diff 配置影响
// - git 总在本机路径（项目文件夹或副本文件夹）里运行，要仓库根目录时加 -C <cdup>；不把 rev-parse 给出的路径当工作目录用
// - 临时暂存区放在仓库的 git 目录里（rev-parse --absolute-git-dir），用 GIT_INDEX_FILE 交给 git，用完删掉
// - AGA 自己做的提交（带过去的未提交改动、删除前的快照）用 commit-tree 和固定身份 AGA，不需要用户配置 user.name
// - 副本用 aga:<实例>:<任务> 锁住：git worktree prune（包括另一个 AGA 实例运行的）不会清掉它的记录
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { DiffStatFile, ProjectEnv, TaskWorktree, WorktreeApplyResult } from '../shared/types.ts';
import { errorDetail, parseNumstatZ, validBranchName } from '../shared/git.ts';
import {
  GitError, PATCH_CONFIG, applyPatchRaw, cdupOf, gitPath, gitRun, localGitPath, parseWorktreeList, sameGitPath, treeDiff, workingPatch,
  type GitOpts, type GitResult, type WorktreeEntry,
} from './git.ts';
import { repoCtx } from './gitops.ts';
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
}

/** 副本放在哪：local = 本机路径；envSide = 项目在 WSL 里时发行版里的路径；relativeGitdir = 副本的 .git 要写成相对路径（Windows 的 git 也要能用） */
export interface WorktreeRoot { local: string; envSide?: string; relativeGitdir: boolean }

/**
 * 副本的根目录。不放在临时目录（系统清理会删掉），也不放在项目里：
 * - mac / Linux / 原生 Windows 的本机项目、WSL 里运行时发行版里的项目：<数据目录>/worktrees
 * - WSL 里运行、项目在 /mnt/<盘>、用 Windows 版 agent：同一个盘上的 <Windows 用户目录>/.aga-worktrees，不在同一个盘时 /mnt/<盘>/.aga-worktrees；
 *   副本的 .git 写成相对路径，Windows 的 git 也认得
 * - 远程项目、Windows 上的 \\wsl.localhost 项目（还不支持）：null
 */
export function worktreeRootFor(p: { cwd: string; env?: ProjectEnv }, c: RootCtx): WorktreeRoot | null {
  if (p.env?.kind === 'ssh' || /^ssh:\/\//i.test(p.cwd)) return null;
  if (/^[\\/]{2}/.test(p.cwd)) return null;
  if (p.env?.kind === 'wsl') {
    if (!c.self(p.env.distro)) return null;
    const local = join(c.dataDir, 'worktrees');
    return { local, envSide: local, relativeGitdir: false };
  }
  const m = c.platform === 'wsl' ? /^\/mnt\/([a-z])(\/|$)/.exec(p.cwd) : null;
  if (m) {
    const drive = `/mnt/${m[1]}`;
    const home = c.winHome && (c.winHome === drive || c.winHome.startsWith(`${drive}/`)) ? c.winHome : null;
    return { local: home ? posix.join(home, '.aga-worktrees') : posix.join(drive, '.aga-worktrees'), relativeGitdir: true };
  }
  return { local: join(c.dataDir, 'worktrees'), relativeGitdir: false };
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

// ---------- 临时暂存区和快照树 ----------

/**
 * 用一个临时暂存区做事：放在仓库的 git 目录里（git 给的路径，交回给 git 用），用完删掉。
 * seed = 'index'：从真的暂存区复制（保留修改时间，git 认得哪些文件没变，add -A 只读改过的文件）；{ tree } = 读这棵树
 */
async function withTempIndex<T>(cwd: string, seed: 'index' | { tree: string }, fn: (env: Record<string, string>, C: string[]) => Promise<T>): Promise<T> {
  const cdup = await cdupOf(cwd);
  if (cdup === null) throw new GitError('not-git');
  const gd = (await must(cwd, 'git-failed', ['rev-parse', '--absolute-git-dir'])).trim().replace(/[\\/]+$/, '');
  const name = `aga-snap-${randomBytes(6).toString('hex')}.index`;
  const gitForm = `${gd}/${name}`;
  const local = await localGitPath(gitForm);
  const env = { GIT_INDEX_FILE: gitForm };
  const C = ['-C', cdup || '.'];
  try {
    let seeded = false;
    if (seed === 'index') {
      try {
        const real = await localGitPath(`${gd}/index`);
        const st = statSync(real);
        copyFileSync(real, local);
        utimesSync(local, st.atime, st.mtime);
        seeded = true;
      } catch { /* 还没有暂存区、读不到：从 HEAD 开始 */ }
      if (!seeded) {
        const head = await run(cwd, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']);
        await must(cwd, 'git-failed', ['read-tree', head.code === 0 ? head.stdout.trim() : '--empty'], { env });
      }
    } else {
      await must(cwd, 'git-failed', ['read-tree', seed.tree], { env });
    }
    return await fn(env, C);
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

/** 两棵树之间改了哪些文件（路径相对仓库根目录；不算改名） */
async function changedPaths(cwd: string, from: string, to: string, spec: string[] = []): Promise<string[]> {
  if (from === to) return [];
  const out = await must(cwd, 'git-failed', [...PATCH_CONFIG, 'diff', '--name-only', '-z', '--no-renames', from, to, ...(spec.length ? ['--', ...spec] : [])], { maxBuffer: 64 * 1024 * 1024 });
  return lines0(out);
}

/** 只看项目所在的子目录（项目就是仓库根目录时不限） */
const subSpec = (sub: string) => (sub ? [`:(top,literal)${sub}`] : []);

/** 两棵树之间每个文件加了几行、删了几行（路径相对仓库根目录） */
async function diffStatOf(cwd: string, from: string, to: string, spec: string[]): Promise<DiffStatFile[]> {
  if (from === to) return [];
  const out = await must(cwd, 'git-failed', [...PATCH_CONFIG, 'diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', from, to, ...(spec.length ? ['--', ...spec] : [])], { maxBuffer: 64 * 1024 * 1024 });
  return parseNumstatZ(out).map((r) => ({ path: r.path, added: r.add, removed: r.del }));
}

/**
 * from → to 之间新出现或变了的嵌套仓库：子目录里有自己的 .git（agent 在副本里 git init、git clone 出来的），
 * 树里只记了它的提交 id（gitlink），里面的文件既应用不到项目、也存不进快照。登记在 .gitmodules 里的子模块不算
 */
async function embeddedRepos(cwd: string, from: string, to: string, spec: string[]): Promise<string[]> {
  if (from === to) return [];
  const out = await must(cwd, 'git-failed', [...PATCH_CONFIG, 'diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to, ...(spec.length ? ['--', ...spec] : [])], { maxBuffer: 64 * 1024 * 1024 });
  const parts = out.split('\0');
  const links: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].replace(/^\n/, '');
    if (!meta.startsWith(':')) break;
    if (meta.slice(1).split(' ')[1] === '160000') links.push(parts[i + 1]);
  }
  if (!links.length) return [];
  // -z：每项是 键\n值\0（子模块的名字里可能有空格）
  const r = await run(cwd, ['config', '-z', '--blob', `${to}:.gitmodules`, '--get-regexp', '^submodule\\..*\\.path$']);
  const registered = new Set(r.code === 0 ? lines0(r.stdout).map((l) => l.slice(l.indexOf('\n') + 1)) : []);
  return links.filter((p) => !registered.has(p));
}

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
async function aheadOf(cwd: string, wt: Pick<TaskWorktree, 'branch' | 'baseCommit'>): Promise<number> {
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
}

/**
 * 建任务的独立副本（调用方要在仓库锁里调用，并在同一把锁里把任务记下来，免得启动时的清理把建了一半的当成孤儿）：
 * 1. 从项目的 HEAD 建分支和副本，锁住（aga:<实例>:<任务>）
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
  const forkCommit = head.stdout.trim();
  const sym = await run(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const baseBranch = sym.code === 0 ? sym.stdout.trim() || undefined : undefined;
  const names = (await must(cwd, 'worktree-failed', ['for-each-ref', '--format=%(refname)', 'refs/heads']))
    .split('\n').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^refs\/heads\//, ''));
  const prefix = names.includes('aga') ? 'aga-wt/' : 'aga/';
  const branch = worktreeBranchName(o.hint, o.taskId, names, prefix);
  const first = worktreeDirFor(o.root.local, ctx.top, cwd, branch, prefix);
  let dir = first;
  for (let i = 2; existsSync(dir); i++) dir = `${first}-${i}`;

  // 先读项目里的改动（建副本之前）
  let patch: Buffer | null = null;
  if (o.carry) {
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
    if (o.root.relativeGitdir) writeRelativeGitdir(dir);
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
    };
    await keepTrees(cwd, o.taskId, wt).catch((e) => console.error('[aga] worktree keep trees', (e as Error)?.message ?? e));
    return wt;
  } catch (e) {
    await cleanupFailed(cwd, dir, branch, o.root.local, o.taskId);
    throw e;
  }
}

/** 副本的 .git 文件改成相对路径（WSL 的 git 在 /mnt/c 上建的副本，Windows 的 git 也能打开） */
function writeRelativeGitdir(dir: string) {
  const file = join(dir, '.git');
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(file, 'utf8'));
  if (!m || !posix.isAbsolute(m[1])) return;
  writeFileSync(file, `gitdir: ${posix.relative(dir.split('\\').join('/'), m[1])}\n`);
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
  cur: string;
  /** 项目是仓库的子目录时：子目录外面改了的文件数（不会应用到项目，删任务时存进快照） */
  outside: number;
  /** 未应用的改动里的嵌套仓库（应用时跳过、快照存不了里面的文件） */
  embedded: string[];
}

/** 还没应用到项目的改动（从上次应用、或起点算起）和分支上的提交数 */
export async function worktreeCounts(wt: TaskWorktree): Promise<WorktreeCounts> {
  const cur = await treeOf(wt.dir);
  const from = wt.applied?.tree ?? wt.baseTree;
  const spec = subSpec(wt.sub);
  const [pending, ahead, all, embedded] = await Promise.all([
    diffStatOf(wt.dir, from, cur, spec), aheadOf(wt.dir, wt),
    spec.length ? changedPaths(wt.dir, from, cur) : Promise.resolve(null),
    embeddedRepos(wt.dir, from, cur, []),
  ]);
  const outside = all ? Math.max(0, all.length - pending.length) : 0;
  return { pending, ahead, cur, outside, embedded };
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

/**
 * 把副本里还没应用的改动打到项目文件夹（调用方在项目仓库的锁里调用，并先检查没有任务在跑、没有进行中的合并）：
 * - 补丁 = 上次应用（或起点）到副本现在内容的 diff，只含项目所在的子目录
 * - 在项目里用临时暂存区（复制真的暂存区，再 add -A 让它和工作区一致）做 git apply --3way：用户暂存的内容不动
 * - 冲突的文件写进冲突标记，其他的照常；打不上时什么都不写
 * 返回结果和新的 applied（失败、没有改动时为 undefined：不变）
 */
export async function applyToProject(projectCwd: string, wt: TaskWorktree, o: { force?: boolean } = {}): Promise<{ result: WorktreeApplyResult; applied?: TaskWorktree['applied'] }> {
  const cur = await treeOf(wt.dir);
  const from = wt.applied?.tree ?? wt.baseTree;
  // 嵌套仓库（只有提交 id，没有文件）跳过，仍算没应用
  const embedded = await embeddedRepos(wt.dir, from, cur, subSpec(wt.sub));
  const skip = embedded.length ? { skipped: embedded } : {};
  const spec = embedded.length ? [...(wt.sub ? subSpec(wt.sub) : [':(top)']), ...excludeSpec(embedded)] : subSpec(wt.sub);
  const files = await changedPaths(wt.dir, from, cur, spec);
  if (!files.length) return { result: { status: 'nothing', files: [], conflicts: [], ...skip } };
  // 带过去的改动被撤回去了（副本里撤销了 AGA 的那个提交再丢弃、agent 自己 reset 到了起点之前）：
  // 照样应用会把项目里用户自己的改动改回去。列出这些文件，用户确认了（force）才应用
  if (wt.carried && !o.force) {
    const carried = new Set(await changedPaths(wt.dir, wt.forkCommit, wt.baseCommit, spec));
    const touched = files.filter((p) => carried.has(p));
    if (touched.length) {
      const differ = new Set(await changedPaths(wt.dir, wt.forkCommit, cur, spec));
      const back = touched.filter((p) => !differ.has(p));
      if (back.length) throw new GitError('worktree-reverts-carried', back.join('\n'));
    }
  }
  const patch = await treeDiff(wt.dir, from, cur, spec);
  if (!patch) return { result: { status: 'failed', files, conflicts: [], ...skip, detail: 'Could not produce the patch (git failed or it is too large).' } };
  if (!patch.length) return { result: { status: 'nothing', files: [], conflicts: [], ...skip } };
  const pre = await treeOf(projectCwd);
  const r = await withTempIndex(projectCwd, 'index', async (env, C) => {
    await must(projectCwd, 'git-failed', [...C, 'add', '-A'], { env, timeoutMs: T_LONG });
    return applyPatchRaw(projectCwd, patch, { threeWay: true, env });
  });
  const text = `${r.stdout}\n${r.stderr}`;
  const conflicts = [...new Set([...text.matchAll(/^U (.+)$/gm)].map((m) => m[1].trim()))];
  if (r.code !== 0 && !conflicts.length) {
    return { result: { status: 'failed', files, conflicts: [], ...skip, detail: errorDetail(r) || (r.timedOut ? 'git timed out' : 'git apply failed') } };
  }
  const post = await treeOf(projectCwd);
  const tree = await treeWithPathsFrom(wt.dir, cur, from, embedded);
  return {
    result: { status: conflicts.length ? 'conflicts' : 'applied', files, conflicts, ...skip },
    applied: {
      at: Date.now(), tree, files: files.length, ...(conflicts.length ? { conflicts } : {}),
      undo: { pre, post, paths: files, prevTree: from },
    },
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
 * 返回撤销了的路径和新的 applied
 */
export async function undoApply(projectCwd: string, wt: TaskWorktree, force: boolean): Promise<{ undone: string[]; applied?: TaskWorktree['applied'] }> {
  const u = wt.applied?.undo;
  if (!u) throw new GitError('nothing-to-undo');
  // git 按 UTF-8 读出来的路径里有替换字符：原来的名字不是 UTF-8，用这个名字删、写回都找不到原来的文件
  const bad = u.paths.filter((p) => p.includes('\uFFFD'));
  if (bad.length) throw new GitError('undo-bad-name', bad.join('\n'));
  const paths = new Set(u.paths);
  const dirs = new Set(u.paths.flatMap(dirsOf));
  const related = (p: string) => paths.has(p) || dirs.has(p) || dirsOf(p).some((d) => paths.has(d));
  const now = await treeOf(projectCwd);
  const changed = (await changedPaths(projectCwd, u.post, now)).filter(related);
  if (changed.length && !force) throw new GitError('undo-changed', changed.join('\n'));
  const inPre = new Set(lines0(await must(projectCwd, 'git-failed', ['ls-tree', '-r', '-z', '--name-only', '--full-tree', u.pre], { maxBuffer: 256 * 1024 * 1024 })));
  const present = u.paths.filter((p) => inPre.has(p));
  const absent = u.paths.filter((p) => !inPre.has(p));
  const cdup = (await cdupOf(projectCwd)) ?? '';
  const top = resolve(projectCwd, cdup || '.');
  const failed: string[] = [];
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
  // 2. 其余的从应用前的树里写回（挡路的文件夹 checkout-index 会去掉：上面已经确认里面没有用户后来的改动，或者用户选了强制）
  if (present.length) {
    try {
      await withTempIndex(projectCwd, { tree: u.pre }, async (env, C) => {
        await must(projectCwd, 'git-failed', [...C, 'checkout-index', '-f', '-q', '-z', '--stdin'], { env, input: `${present.join('\0')}\0`, timeoutMs: T_LONG });
      });
    } catch (e) { failed.push(e instanceof GitError && e.detail ? e.detail : String((e as Error)?.message ?? e)); }
  }
  if (failed.length) throw new GitError('undo-failed', failed.join('\n'));
  const prev = u.prevTree;
  const applied = prev === wt.baseTree ? undefined : { at: wt.applied!.at, tree: prev, files: 0 };
  return { undone: u.paths, applied };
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

