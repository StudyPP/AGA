// Git 视图的操作：读状态、暂存、提交、推送……每一次写都来自用户在 Git 视图里的点击，AGA 自己从不提交、推送或丢弃。
// 安全上的几条：
// - 路径只从界面收相对仓库根目录的路径，交给 git 时一律在 -- 之后、带 :(top,literal)；写之前在锁里重读状态，确认路径确实在对应的列表里
// - 读的时候关掉 fsmonitor、外部 diff、textconv、签名显示（gpg.program）和仓库自己的 filter（仓库配置里的这些能运行任意命令）；提交照常运行仓库的钩子（用户自己在提交）
// - 不弹任何凭据提示（AGA 没法回答，会卡住）；错误输出用英文（LC_ALL=C）方便归类
// - 同一个仓库的写操作排队（每个仓库一把锁），读不加锁、不抢 git 的可选锁
import type { GitEntry, GitOp, GitStatus, GitStatusResult, GitCommit, GitStash } from '../shared/types.ts';
import {
  GIT_STATUS_CAP, LOG_PAGE, MAX_ARGV_PATHS, SHA_RE, STASH_OID_RE, STASH_REF_RE,
  aiNameStatusArgs, aiPatchArgs, aiSubjectsArgs, classify, cleanArgs, commitArgs, discardTrackedArgs, errorDetail, fetchArgs, fileDiffArgs, logArgs,
  mergeNumstat, normRelPath, opAbortArgs, opContinueArgs, parseLogZ, parseNameStatusZ, parseNumstatZ, parsePorcelainV2, parseStashList, pathspecFromFile,
  publishArgs, pullArgs, pushArgs, pushRemoteArgs, pushTarget, removeItaArgs, showArgs, stageArgs, stashListArgs, stashPushArgs, stashRefArgs, undoCommitArgs, unstageArgs, untrackedDiffArgs,
  upstreamArgs, validBranchName, validRelPath,
  type GitOpName, type NameStatusRow, type ParsedStatus,
} from '../shared/git.ts';
import { GitError, createBranch, gitRun, listBranches, readGuardArgs, switchBranch, type BranchList, type GitOpts, type GitResult } from './git.ts';
import { parseSshUri, sshRun } from './ssh.ts';
import { parseWslUnc } from './wsl.ts';

export { GitError };

// 超时：读 30 秒（远程 60 秒）；暂存之类 30 秒；提交 5 分钟（钩子可能很慢）；推送 / 拉取 / 获取 2 分钟
const T_READ = 30000;
const T_READ_SSH = 60000;
const T_WRITE = 30000;
const T_COMMIT = 5 * 60000;
const T_NET = 2 * 60000;
/** 单个文件的 diff、一次提交的 diff 最多取这么多 */
export const DIFF_MAX = 2 * 1024 * 1024;
/** 起草提交说明：暂存的补丁超过这么大就只给文件列表 */
export const AI_PATCH_MAX = 1024 * 1024;
const MESSAGE_MAX = 100000;

/** 写操作之前的检查：busy 在锁里调用（有任务在这个项目里跑时某些操作要等）；expect 是界面看到的 HEAD */
export interface GitGuard {
  busy?: () => boolean;
  expect?: { oid?: string | null; head?: string | null };
}

// ---------- 运行 git ----------

const isSsh = (cwd: string) => !!parseSshUri(cwd);

/** 每次都带的环境变量：不弹凭据提示、英文输出；读的时候不抢可选锁 */
function baseEnv(read: boolean): Record<string, string> {
  return {
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', LC_ALL: 'C', LANGUAGE: '',
    ...(read ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
  };
}

/** guard: false = 读的时候不加关 filter 的 -c（只看引用、路径的命令用不到 filter，省一次 git config） */
interface RunOpts { read?: boolean; guard?: boolean; timeoutMs?: number; input?: string; env?: Record<string, string>; maxBuffer?: number }

async function run(cwd: string, args: string[], o: RunOpts = {}): Promise<GitResult> {
  // 仓库配置里的 fsmonitor 钩子、分页程序、显示签名时的 gpg.program 能运行任意命令：一律关掉；读的时候再关掉仓库自己的 filter
  const globals = ['-c', 'core.fsmonitor=false', '-c', 'color.ui=false', '-c', 'log.showSignature=false',
    ...(o.read ? ['-c', 'core.pager=cat', ...(o.guard === false ? [] : await readGuardArgs(cwd))] : [])];
  const opts: GitOpts = {
    input: o.input, maxBuffer: o.maxBuffer,
    timeoutMs: o.timeoutMs ?? (o.read ? (isSsh(cwd) ? T_READ_SSH : T_READ) : T_WRITE),
    env: { ...baseEnv(!!o.read), ...(o.env ?? {}) },
  };
  const r = await gitRun(cwd, [...globals, ...args], opts);
  // WSL / 远程主机上没装 git：env 报找不到
  if (r.code === 127 && /\bgit\b[\s\S]*(No such file|not found)/i.test(r.stderr)) throw new GitError('git-missing', r.stderr.trim());
  return r;
}

/** 成功时返回标准输出；失败时按操作归类抛 GitError */
async function must(cwd: string, op: GitOpName, args: string[], o: RunOpts = {}): Promise<string> {
  const r = await run(cwd, args, o);
  if (r.code !== 0) throw new GitError(classify(op, r), errorDetail(r));
  return r.stdout;
}

// ---------- 仓库、锁 ----------

export interface RepoCtx { top: string; prefix: string; cdup: string; gitDir: string; key: string }
const ctxCache = new Map<string, { at: number; ctx: RepoCtx }>();

/** 和 busyIn 一样的规范化：去掉结尾的斜杠，Windows 上不分大小写 */
const normKey = (p: string) => {
  const x = p.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? x.replace(/\//g, '\\').toLowerCase() : x;
};

/** 项目所在的仓库（项目可以是仓库里的子目录）；不是仓库时返回 null。缓存 10 秒 */
export async function repoCtx(cwd: string): Promise<RepoCtx | null> {
  const hit = ctxCache.get(cwd);
  if (hit && Date.now() - hit.at < 10000) return hit.ctx;
  const r = await run(cwd, ['rev-parse', '--show-toplevel', '--show-prefix', '--show-cdup', '--git-dir'], { read: true, guard: false });
  if (r.code !== 0) {
    const code = classify('read', r);
    if (code === 'not-git' || /must be run in a work tree/i.test(r.stderr)) return null;
    throw new GitError(code, errorDetail(r));
  }
  const [top = '', prefix = '', cdup = '', gitDir = ''] = r.stdout.replace(/\r/g, '').split('\n');
  const ssh = parseSshUri(cwd);
  const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;
  // 锁按仓库：远程主机、WSL 发行版各自一份
  const key = `${ssh ? `ssh://${ssh.host}` : wsl ? `wsl://${wsl.distro}` : ''}${normKey(top)}`;
  const ctx = { top, prefix, cdup, gitDir, key };
  ctxCache.set(cwd, { at: Date.now(), ctx });
  return ctx;
}

/** 测试用：清掉仓库缓存（同一个目录被重新 init 时） */
export function forgetRepo(cwd?: string) {
  if (cwd) ctxCache.delete(cwd); else ctxCache.clear();
}

const locks = new Map<string, Promise<unknown>>();

/** 同一个仓库的写操作一个接一个（上一个失败了也照样轮到下一个） */
export function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const job = prev.then(fn, fn);
  const tail = job.then(() => {}, () => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return job;
}

/** 能不能用 --pathspec-from-file（git 2.25+）；按 git 所在的环境缓存 */
const versionCache = new Map<string, Promise<boolean>>();
function pathspecFileOk(cwd: string): Promise<boolean> {
  const ssh = parseSshUri(cwd);
  const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;
  const key = ssh ? `ssh:${ssh.host}` : wsl ? `wsl:${wsl.distro}` : 'local';
  let job = versionCache.get(key);
  if (!job) {
    job = run(cwd, ['--version'], { read: true }).then((r) => {
      const m = /(\d+)\.(\d+)/.exec(r.stdout);
      return !!m && (+m[1] > 2 || (+m[1] === 2 && +m[2] >= 25));
    }, () => false);
    versionCache.set(key, job);
  }
  return job;
}

/** 推送 / 拉取用 ssh 远程时加 BatchMode（没有终端回答口令和指纹），除非用户自己配了 ssh 命令。按仓库缓存 */
const sshCmdCache = new Map<string, Promise<boolean>>();
async function netEnv(cwd: string, ctx: RepoCtx): Promise<Record<string, string>> {
  let job = sshCmdCache.get(ctx.key);
  if (!job) {
    job = (async () => {
      const ssh = parseSshUri(cwd);
      if (ssh) {
        const r = await sshRun(ssh.host, 'printf %s "${GIT_SSH_COMMAND:-}${GIT_SSH:-}"', 30000).catch(() => null);
        if (r?.out.toString('utf8').trim()) return false;
      } else if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return false;
      const c = await run(cwd, ['config', '--get', 'core.sshCommand'], { read: true }).catch(() => null);
      return !(c && c.code === 0 && c.stdout.trim());
    })();
    sshCmdCache.set(ctx.key, job);
  }
  return (await job) ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } : {};
}

// ---------- 状态 ----------

const statusArgs = () => ['status', '--porcelain=v2', '--branch', '-z', '-uall', '--ignore-submodules=dirty'];

async function readParsed(cwd: string, cap: number): Promise<ParsedStatus> {
  return parsePorcelainV2(await must(cwd, 'read', statusArgs(), { read: true }), cap);
}

/** 进行中的合并 / 拣选 / 还原看伪引用；变基只在分离的 HEAD 上才可能，看 rebase-merge / rebase-apply 目录 */
async function detectOp(cwd: string, detached: boolean): Promise<GitOp | undefined> {
  const r = await run(cwd, ['cat-file', '--batch-check'], { read: true, guard: false, input: 'MERGE_HEAD\nCHERRY_PICK_HEAD\nREVERT_HEAD\n' });
  // 每行一个：“<id> commit <大小>” 或 “MERGE_HEAD missing”
  const lines = r.code === 0 ? r.stdout.split('\n') : [];
  const present = (i: number) => !!lines[i] && !/ missing$/.test(lines[i]);
  if (detached) {
    const p = await run(cwd, ['rev-parse', '--git-path', 'rebase-merge/head-name', '--git-path', 'rebase-apply/head-name'], { read: true, guard: false });
    if (p.code === 0) {
      for (const f of p.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
        // 文件在就能算出哈希（不用 shell 的 test -d，本机、WSL、远程都一样）
        const h = await run(cwd, ['hash-object', '--no-filters', '--', f], { read: true, guard: false });
        if (h.code === 0) return 'rebase';
      }
    }
  }
  if (present(0)) return 'merge';
  if (present(1)) return 'cherry-pick';
  if (present(2)) return 'revert';
  return undefined;
}

/** 进行中的合并 / 变基 / 拣选 / 还原（独立副本应用到项目之前检查） */
export async function opInProgress(cwd: string): Promise<GitOp | undefined> {
  return (await headState(cwd)).op;
}

/** 当前分支（分离的 HEAD、不是仓库时没有）和进行中的操作：独立副本的面板、应用 / 撤销前的检查一起用，两次 git */
export async function headState(cwd: string): Promise<{ branch?: string; op?: GitOp }> {
  const h = await run(cwd, ['symbolic-ref', '-q', 'HEAD'], { read: true, guard: false });
  const ref = h.code === 0 ? h.stdout.trim() : '';
  const op = await detectOp(cwd, h.code !== 0);
  return { ...(ref.startsWith('refs/heads/') ? { branch: ref.slice('refs/heads/'.length) } : {}), ...(op ? { op } : {}) };
}

/**
 * HEAD 已经在远程上了：和上游一致，或者任何一个远程跟踪分支包含它（推送时没设上游、上游配置被删了）。
 * 这样的提交不能悄悄修改或撤销：之后得强制推送，AGA 不做
 */
async function headPushed(cwd: string, p: ParsedStatus): Promise<boolean> {
  if (!p.branch.oid) return false;
  if (p.branch.upstream && p.branch.ahead === 0) return true;
  const r = await run(cwd, ['for-each-ref', '--contains', 'HEAD', '--count=1', '--format=%(refname)', 'refs/remotes'], { read: true });
  return r.code === 0 && !!r.stdout.trim();
}

/** 完整的状态：列表（最多 1000 行）、行数、进行中的操作、能否撤销提交 */
async function readStatus(cwd: string, ctx: RepoCtx, busy: boolean): Promise<GitStatus> {
  const [p, un, st, remotes] = await Promise.all([
    readParsed(cwd, GIT_STATUS_CAP),
    run(cwd, ['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv'], { read: true }),
    run(cwd, ['diff', '--cached', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv'], { read: true }),
    run(cwd, ['remote'], { read: true }),
  ]);
  const detached = !!p.branch.oid && !p.branch.head;
  const [op, parent, pushed] = await Promise.all([
    detectOp(cwd, detached),
    p.branch.oid ? run(cwd, ['rev-parse', '-q', '--verify', 'HEAD^'], { read: true }) : Promise.resolve(null),
    headPushed(cwd, p),
  ]);
  return {
    isGit: true, top: ctx.top, prefix: ctx.prefix,
    branch: p.branch,
    staged: mergeNumstat(p.staged, st.code === 0 ? parseNumstatZ(st.stdout) : []),
    unstaged: mergeNumstat(p.unstaged, un.code === 0 ? parseNumstatZ(un.stdout) : []),
    untracked: p.untracked, conflicts: p.conflicts,
    truncated: p.truncated, total: p.total,
    ...(op ? { op } : {}),
    hasRemote: remotes.code === 0 && !!remotes.stdout.trim(),
    headPushed: pushed,
    canUndo: !!p.branch.oid && parent?.code === 0 && !pushed && !op,
    busy,
  };
}

/** Git 视图的状态；不是仓库时 { isGit: false } */
export async function gitStatus(cwd: string, busy = false): Promise<GitStatusResult> {
  const ctx = await repoCtx(cwd);
  if (!ctx) return { isGit: false };
  return readStatus(cwd, ctx, busy);
}

// ---------- 写操作的框架 ----------

interface Fresh { ctx: RepoCtx; st: ParsedStatus }

/**
 * 在仓库锁里做一次写：先按顺序检查（有任务在跑、HEAD 变了），然后执行，最后返回新的状态。
 * 状态在锁里重读（不截断），路径检查都按它来
 */
async function mutate<T>(cwd: string, g: GitGuard, o: { busyBlocks: boolean }, fn: (f: Fresh) => Promise<T>): Promise<{ result: T; status: GitStatus }> {
  const ctx = await repoCtx(cwd);
  if (!ctx) throw new GitError('not-git');
  return withRepoLock(ctx.key, async () => {
    if (o.busyBlocks && g.busy?.()) throw new GitError('task-running');
    const st = await readParsed(cwd, Infinity);
    // 界面看到的 HEAD 和现在的不一样：仓库在别处变了，什么都不做
    if (g.expect) {
      if (g.expect.oid !== undefined && g.expect.oid !== st.branch.oid) throw new GitError('git-stale');
      if (g.expect.head !== undefined && g.expect.head !== st.branch.head) throw new GitError('git-stale');
    }
    const result = await fn({ ctx, st });
    return { result, status: await readStatus(cwd, ctx, g.busy?.() ?? false) };
  });
}

/** 界面传来的路径列表：逐个检查、统一分隔符、去重 */
function cleanPaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || !paths.length || paths.length > 10000) throw new GitError('bad-path');
  const out = new Set<string>();
  for (const p of paths) {
    if (!validRelPath(p)) throw new GitError('bad-path');
    out.add(normRelPath(p));
  }
  return [...out];
}

/** 要求每个路径都在给定的列表里，否则说明界面的列表过时了 */
function requireIn(paths: string[], ...lists: GitEntry[][]): GitEntry[] {
  const by = new Map<string, GitEntry>();
  for (const l of lists) for (const e of l) if (!by.has(e.path)) by.set(e.path, e);
  return paths.map((p) => {
    const e = by.get(p);
    if (!e) throw new GitError('git-stale');
    return e;
  });
}

/** 按路径运行：少的放命令行；多的用 --pathspec-from-file（老版本 git 分批） */
async function runPaths(cwd: string, op: GitOpName, build: (paths: string[]) => string[], fileBase: string[] | null, paths: string[]) {
  if (!paths.length) return;
  if (paths.length > MAX_ARGV_PATHS && fileBase && (await pathspecFileOk(cwd))) {
    const { args, input } = pathspecFromFile(fileBase, paths);
    await must(cwd, op, args, { input });
    return;
  }
  for (let i = 0; i < paths.length; i += MAX_ARGV_PATHS) await must(cwd, op, build(paths.slice(i, i + MAX_ARGV_PATHS)));
}

// ---------- 暂存、取消暂存、丢弃 ----------

export interface PathsBody { paths?: unknown; all?: boolean }

/** 暂存：all = 全部（含未跟踪的新文件，add -A）；否则只收未暂存、未跟踪或冲突的文件 */
export async function stage(cwd: string, b: PathsBody, g: GitGuard = {}): Promise<GitStatus> {
  const paths = b.all ? null : cleanPaths(b.paths);
  return (await mutate(cwd, g, { busyBlocks: false }, async ({ st }) => {
    if (!paths) { await must(cwd, 'stage', stageArgs(null)); return; }
    requireIn(paths, st.unstaged, st.untracked, st.conflicts);
    await runPaths(cwd, 'stage', stageArgs, ['add'], paths);
  })).status;
}

/** 取消暂存：all = 清空暂存区；否则只收已暂存的文件（改名的连原路径一起） */
export async function unstage(cwd: string, b: PathsBody, g: GitGuard = {}): Promise<GitStatus> {
  const paths = b.all ? null : cleanPaths(b.paths);
  return (await mutate(cwd, g, { busyBlocks: false }, async ({ st }) => {
    if (!paths) { await must(cwd, 'unstage', unstageArgs(null)); return; }
    const hit = requireIn(paths, st.staged);
    const all = [...new Set([...paths, ...hit.flatMap((e) => (e.orig ? [e.orig] : []))])];
    await runPaths(cwd, 'unstage', unstageArgs, ['reset', '-q'], all);
  })).status;
}

/**
 * 丢弃：已跟踪的从暂存区恢复，未跟踪的删掉。只收未暂存或未跟踪的文件；子模块、未跟踪的整个目录（嵌套的仓库）不丢弃。
 * 只加了意图（add -N）的文件在未暂存里显示为 A：暂存区里是空的，从暂存区恢复会把文件清空，所以和未跟踪的一样删掉。
 * 有任务在这个项目里跑时不许（agent 可能正在写这些文件）
 */
export async function discard(cwd: string, b: { paths?: unknown }, g: GitGuard = {}): Promise<GitStatus> {
  const paths = cleanPaths(b.paths);
  return (await mutate(cwd, g, { busyBlocks: true }, async ({ st }) => {
    const ita = new Set(st.unstaged.filter((e) => e.code === 'A').map((e) => e.path));
    const tracked = new Set(st.unstaged.filter((e) => e.code !== 'A').map((e) => e.path));
    const hit = requireIn(paths, st.unstaged, st.untracked);
    if (hit.some((e) => e.sub || e.dir)) throw new GitError('bad-path');
    await runPaths(cwd, 'discard', discardTrackedArgs, ['checkout', '-q'], paths.filter((p) => tracked.has(p)));
    await runPaths(cwd, 'discard', removeItaArgs, ['rm', '-f', '-q'], paths.filter((p) => ita.has(p)));
    // clean 不支持 --pathspec-from-file：分批
    await runPaths(cwd, 'discard', cleanArgs, null, paths.filter((p) => !tracked.has(p) && !ita.has(p)));
  })).status;
}

// ---------- 提交 ----------

export interface CommitBody { message?: unknown; amend?: boolean; signoff?: boolean; trackedOnly?: boolean; confirmPushed?: boolean }

/**
 * 提交暂存的改动。说明从标准输入给（可以很长、以 - 开头）。
 * - 什么都没暂存且 trackedOnly：先 add -u（只收已跟踪文件的改动，未跟踪的新文件不会被顺带提交）
 * - 修改已经推送的提交要先确认（之后要强制推送，AGA 不做）
 * - 说明为空：修改上一次提交、或完成合并时用原来的说明，其他情况拒绝
 */
export async function commit(cwd: string, b: CommitBody, g: GitGuard = {}): Promise<{ sha: string; summary: string; status: GitStatus }> {
  if (b.message !== undefined && typeof b.message !== 'string') throw new GitError('bad-request');
  const message = (b.message as string | undefined) ?? '';
  if (message.length > MESSAGE_MAX || message.includes('\0')) throw new GitError('bad-request');
  const { result, status } = await mutate(cwd, g, { busyBlocks: false }, async ({ st }) => {
    // 界面上的状态可能是几秒前的：有冲突时 add -u 会把带冲突标记的文件当成已解决，一起提交掉
    if (st.conflicts.length) throw new GitError('git-conflicts');
    if (b.amend && !b.confirmPushed && (await headPushed(cwd, st))) throw new GitError('amend-pushed');
    const op = await detectOp(cwd, !!st.branch.oid && !st.branch.head);
    const empty = !message.trim();
    const noEdit = empty && (!!b.amend || op === 'merge');
    if (empty && !noEdit) throw new GitError('empty-message');
    if (b.trackedOnly && !st.staged.length && !b.amend) await must(cwd, 'stage', ['add', '-u']);
    const r = await run(cwd, commitArgs({ amend: b.amend, signoff: b.signoff, noEdit }), { input: noEdit ? undefined : message, timeoutMs: T_COMMIT });
    if (r.code !== 0) throw new GitError(classify('commit', r), errorDetail(r));
    const sha = (await must(cwd, 'read', ['rev-parse', '--short', 'HEAD'], { read: true })).trim();
    const summary = (await must(cwd, 'read', ['log', '-1', '--format=%s', '--no-color'], { read: true })).trim();
    return { sha, summary };
  });
  return { ...result, status };
}

/** 撤销上一次提交：reset --soft，改动留在暂存区。只在有父提交、还没推送时 */
export async function undoCommit(cwd: string, g: GitGuard = {}): Promise<GitStatus> {
  return (await mutate(cwd, g, { busyBlocks: true }, async ({ st }) => {
    if (!st.branch.oid || (await headPushed(cwd, st))) throw new GitError('undo-unavailable');
    if (await detectOp(cwd, !st.branch.head)) throw new GitError('git-op-in-progress');
    const parent = await run(cwd, ['rev-parse', '-q', '--verify', 'HEAD^'], { read: true });
    if (parent.code !== 0) throw new GitError('undo-unavailable');
    await must(cwd, 'undo', undoCommitArgs());
  })).status;
}

// ---------- 推送、拉取、获取 ----------

/** 远程名来自 git 的输出，照样检查（不许以 - 开头，免得被当成选项） */
const validRemote = (r: string) => validBranchName(r) && !r.startsWith('-');

async function remotesOf(cwd: string): Promise<string[]> {
  return (await must(cwd, 'read', ['remote'], { read: true })).split('\n').map((s) => s.trim()).filter(Boolean);
}

/** 当前分支的上游：远程名和远程分支（refs/heads/…） */
async function upstreamOf(cwd: string, branch: string): Promise<{ remote: string; ref: string } | null> {
  const out = (await must(cwd, 'read', upstreamArgs(branch), { read: true })).replace(/\n$/, '');
  const [remote, ref] = out.split('\0');
  // 上游是本地分支（checkout --track main）时远程名是 '.'：当作没有远程上游
  if (!remote || !ref || remote === '.') return null;
  if (!validRemote(remote) || !/^refs\/heads\//.test(ref) || !validBranchName(ref.slice('refs/heads/'.length))) throw new GitError('no-remote');
  return { remote, ref };
}

/**
 * git 会把当前分支推到哪个远程：pushRemote / remote.pushDefault / branch.remote（%(push:remotename)），
 * 外加远程的 push 规则给出的分支（多半为空）
 */
async function pushRemoteOf(cwd: string, branch: string): Promise<{ remote: string; ref: string }> {
  const r = await run(cwd, pushRemoteArgs(branch), { read: true });
  // 很老的 git 不认识这些字段：当作没配
  if (r.code !== 0) return { remote: '', ref: '' };
  const [remote = '', ref = ''] = r.stdout.replace(/\n$/, '').split('\0');
  return { remote, ref };
}

/**
 * 推送当前分支，按 git 自己的规则算去处（push.default、pushRemote、remote.pushDefault），只推当前分支、写明远程和分支：
 * - 上游的分支名和本地的不一样（feature 跟踪 origin/main）时，git 默认会拒绝；AGA 也不推，返回 push-mismatch，免得改了共享的 main
 * - 上游是本地分支时返回 no-upstream
 * - publish：没有上游时推到 pushRemote / branch.remote / origin / 唯一的远程，并设为上游
 * 从不强制推送：被拒绝时返回 push-rejected，界面建议先拉取
 */
export async function push(cwd: string, b: { publish?: boolean }, g: GitGuard = {}): Promise<GitStatus> {
  return (await mutate(cwd, g, { busyBlocks: false }, async ({ ctx, st }) => {
    if (!st.branch.oid) throw new GitError('nothing-to-commit');
    const head = st.branch.head;
    if (!head) throw new GitError('git-detached');
    if (await detectOp(cwd, false)) throw new GitError('git-op-in-progress');
    const env = await netEnv(cwd, ctx);
    const remotes = (await remotesOf(cwd)).filter(validRemote);
    const dest = await pushRemoteOf(cwd, head);
    if (st.branch.upstream) {
      const up = await upstreamOf(cwd, head);
      if (!up) throw new GitError('no-upstream');
      const remote = dest.remote && dest.remote !== '.' ? dest.remote : up.remote;
      if (!validRemote(remote) || !remotes.includes(remote)) throw new GitError('no-remote');
      const mode = (await run(cwd, ['config', '--get', 'push.default'], { read: true })).stdout.trim().toLowerCase();
      const ref = pushTarget({ head, mode, triangular: remote !== up.remote, upstreamRef: up.ref, explicitRef: /^refs\/heads\//.test(dest.ref) ? dest.ref : null });
      if (!ref) throw new GitError('push-mismatch', `${head} → ${up.remote}/${up.ref.slice('refs/heads/'.length)}`);
      if (!validBranchName(ref.slice('refs/heads/'.length))) throw new GitError('push-mismatch');
      await must(cwd, 'push', pushArgs(remote, ref), { env, timeoutMs: T_NET });
      return;
    }
    if (!b.publish) throw new GitError('no-upstream');
    const remote = dest.remote && dest.remote !== '.' && remotes.includes(dest.remote) ? dest.remote
      : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
    if (!remote) throw new GitError('no-remote');
    await must(cwd, 'push', publishArgs(remote, head), { env, timeoutMs: T_NET });
  })).status;
}

/** 拉取：只快进（分叉了就拒绝，界面让用户去终端处理）。有任务在跑、有进行中的操作时不许 */
export async function pull(cwd: string, g: GitGuard = {}): Promise<GitStatus> {
  return (await mutate(cwd, g, { busyBlocks: true }, async ({ ctx, st }) => {
    if (!st.branch.head) throw new GitError('git-detached');
    if (await detectOp(cwd, false)) throw new GitError('git-op-in-progress');
    if (!st.branch.upstream) throw new GitError('no-upstream');
    await must(cwd, 'pull', pullArgs(), { env: await netEnv(cwd, ctx), timeoutMs: T_NET });
  })).status;
}

/** 获取：上游所在的远程；没有上游时获取全部远程 */
export async function fetchRemote(cwd: string, g: GitGuard = {}): Promise<GitStatus> {
  return (await mutate(cwd, g, { busyBlocks: false }, async ({ ctx, st }) => {
    const remotes = await remotesOf(cwd);
    if (!remotes.length) throw new GitError('no-remote');
    const up = st.branch.head && st.branch.upstream ? await upstreamOf(cwd, st.branch.head) : null;
    await must(cwd, 'fetch', fetchArgs(up?.remote), { env: await netEnv(cwd, ctx), timeoutMs: T_NET });
  })).status;
}

// ---------- 进行中的操作：继续 / 放弃 ----------

export async function opAction(cwd: string, action: 'continue' | 'abort', g: GitGuard = {}): Promise<GitStatus> {
  if (action !== 'continue' && action !== 'abort') throw new GitError('bad-request');
  return (await mutate(cwd, g, { busyBlocks: true }, async ({ st }) => {
    const op = await detectOp(cwd, !!st.branch.oid && !st.branch.head);
    if (!op) throw new GitError('git-stale');
    if (action === 'abort') { await must(cwd, 'op', opAbortArgs(op)); return; }
    if (st.conflicts.length) throw new GitError('git-conflicts');
    // 环境变量里的 GIT_EDITOR 优先于 core.editor：不覆盖的话会在没有终端的地方打开编辑器，卡在锁里
    await must(cwd, op === 'merge' ? 'commit' : 'op', opContinueArgs(op), { timeoutMs: T_COMMIT, env: { GIT_EDITOR: 'true' } });
  })).status;
}

// ---------- 只读：单个文件的 diff、历史、某次提交 ----------

/** 输出截在 DIFF_MAX 以内的最后一个换行处 */
function capText(r: GitResult): { text: string; truncated: boolean } {
  const over = !!r.overflow || r.stdout.length > DIFF_MAX;
  if (!over) return { text: r.stdout, truncated: false };
  const cut = r.stdout.slice(0, DIFF_MAX);
  const nl = cut.lastIndexOf('\n');
  return { text: nl > 0 ? cut.slice(0, nl + 1) : cut, truncated: true };
}

/** 一个文件的 diff：staged = 已暂存的（改名时带上 orig），untracked = 未跟踪的新文件（和空文件比） */
export async function fileDiff(cwd: string, q: { path: unknown; staged?: boolean; untracked?: boolean; orig?: unknown }): Promise<{ diff: string; truncated: boolean }> {
  if (!validRelPath(q.path)) throw new GitError('bad-path');
  if (q.orig !== undefined && q.orig !== null && q.orig !== '' && !validRelPath(q.orig)) throw new GitError('bad-path');
  const path = normRelPath(q.path);
  const orig = typeof q.orig === 'string' && q.orig ? normRelPath(q.orig) : undefined;
  const ctx = await repoCtx(cwd);
  if (!ctx) throw new GitError('not-git');
  const maxBuffer = DIFF_MAX + 1;
  if (q.untracked) {
    const r = await run(cwd, untrackedDiffArgs(ctx.cdup, path), { read: true, maxBuffer });
    // 有差别时退出码是 1
    if (r.code !== 0 && r.code !== 1 && !r.overflow) throw new GitError(classify('read', r), errorDetail(r));
    const c = capText(r);
    return { diff: c.text, truncated: c.truncated };
  }
  const r = await run(cwd, fileDiffArgs(path, { staged: !!q.staged, orig }), { read: true, maxBuffer });
  if (r.code !== 0 && !r.overflow) throw new GitError(classify('read', r), errorDetail(r));
  const c = capText(r);
  return { diff: c.text, truncated: c.truncated };
}

/** 历史：每页 50 个提交；还没有提交时是空的 */
export async function log(cwd: string, skip = 0): Promise<{ commits: GitCommit[]; more: boolean }> {
  const n = Number.isFinite(skip) ? Math.min(1e6, Math.max(0, Math.floor(skip))) : 0;
  const r = await run(cwd, logArgs(n, LOG_PAGE + 1), { read: true });
  if (r.code !== 0) {
    if (/does not have any commits yet|unknown revision|bad default revision/i.test(r.stderr)) return { commits: [], more: false };
    throw new GitError(classify('read', r), errorDetail(r));
  }
  const all = parseLogZ(r.stdout);
  return { commits: all.slice(0, LOG_PAGE), more: all.length > LOG_PAGE };
}

/** 某次提交的改动 */
export async function show(cwd: string, sha: unknown): Promise<{ diff: string; truncated: boolean }> {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new GitError('bad-request');
  const r = await run(cwd, showArgs(sha), { read: true, maxBuffer: DIFF_MAX + 1 });
  if (r.code !== 0 && !r.overflow) throw new GitError(classify('read', r), errorDetail(r));
  const c = capText(r);
  return { diff: c.text, truncated: c.truncated };
}

// ---------- stash ----------

export async function stashes(cwd: string): Promise<GitStash[]> {
  const r = await run(cwd, stashListArgs(), { read: true });
  if (r.code !== 0) throw new GitError(classify('read', r), errorDetail(r));
  return parseStashList(r.stdout);
}

export interface StashBody { action?: unknown; ref?: unknown; oid?: unknown; untracked?: boolean; message?: unknown }

/**
 * 存起来 / 取回 / 删掉。存起来和取回会改工作区：有任务在跑时不许（和丢弃一样）。
 * 进行中的操作时都不许
 */
export async function stashAction(cwd: string, b: StashBody, g: GitGuard = {}): Promise<GitStatus> {
  const action = b.action;
  if (action !== 'push' && action !== 'pop' && action !== 'drop') throw new GitError('bad-request');
  if (action !== 'push' && (typeof b.ref !== 'string' || !STASH_REF_RE.test(b.ref) || typeof b.oid !== 'string' || !STASH_OID_RE.test(b.oid))) throw new GitError('bad-request');
  let message: string | undefined;
  if (action === 'push' && b.message !== undefined && b.message !== '') {
    if (typeof b.message !== 'string' || b.message.length > 200 || /[\u0000-\u001f\u007f]/.test(b.message)) throw new GitError('bad-request');
    message = b.message.trim() || undefined;
  }
  return (await mutate(cwd, g, { busyBlocks: action !== 'drop' }, async ({ st }) => {
    if (await detectOp(cwd, !!st.branch.oid && !st.branch.head)) throw new GitError('git-op-in-progress');
    if (action === 'push') { await must(cwd, 'stash', stashPushArgs({ untracked: !!b.untracked, message })); return; }
    // stash@{n} 的编号会随别处的 push / pop / drop 移动：核对它现在指向的还是界面上那一个，免得删错
    const at = await run(cwd, ['rev-parse', '-q', '--verify', `${b.ref as string}^{commit}`], { read: true });
    if (at.code !== 0 || at.stdout.trim() !== b.oid) throw new GitError('git-stale');
    await must(cwd, 'stash', stashRefArgs(action, b.ref as string));
  })).status;
}

// ---------- 分支（Git 视图里的分支菜单：和首页的同一套函数，加上锁）----------

export async function branches(cwd: string): Promise<BranchList> {
  return listBranches(cwd);
}

export async function branchAction(cwd: string, b: { action?: unknown; name?: unknown }, g: GitGuard = {}): Promise<{ branches: BranchList; status: GitStatus }> {
  if (b.action !== 'switch' && b.action !== 'create') throw new GitError('bad-request');
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!validBranchName(name)) throw new GitError('bad-branch');
  const { result, status } = await mutate(cwd, g, { busyBlocks: true }, async () => (b.action === 'switch' ? switchBranch(cwd, name) : createBranch(cwd, name)));
  return { branches: result, status };
}

// ---------- 起草提交说明的输入（只读）----------

export interface AiInputs { branch: string | null; files: NameStatusRow[]; patch: string; patchTooLarge: boolean; subjects: string[] }

/** 只取暂存的改动（不看未暂存、未跟踪的），外加最近 15 个提交的标题作为风格参考 */
export async function stagedForAi(cwd: string): Promise<AiInputs> {
  const ctx = await repoCtx(cwd);
  if (!ctx) throw new GitError('not-git');
  const ns = await run(cwd, aiNameStatusArgs(), { read: true });
  if (ns.code !== 0) throw new GitError(classify('read', ns), errorDetail(ns));
  const files = parseNameStatusZ(ns.stdout);
  if (!files.length) throw new GitError('nothing-staged');
  const [patch, subj, head] = await Promise.all([
    run(cwd, aiPatchArgs(), { read: true, maxBuffer: AI_PATCH_MAX + 1 }),
    run(cwd, aiSubjectsArgs(), { read: true }),
    run(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { read: true }),
  ]);
  const tooLarge = !!patch.overflow || patch.stdout.length > AI_PATCH_MAX;
  return {
    branch: head.code === 0 ? head.stdout.trim() || null : null,
    files,
    patch: tooLarge || patch.code !== 0 ? '' : patch.stdout,
    patchTooLarge: tooLarge,
    subjects: subj.code === 0 ? subj.stdout.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 15) : [],
  };
}
