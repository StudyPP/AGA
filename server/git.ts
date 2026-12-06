// 读取工作区改动。AGA 不提交；只在用户从首页分支菜单里选的时候切换 / 新建分支。并行执行时会建临时的工作副本（git worktree），用完就删。
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DiffStatFile } from '../shared/types.ts';
import { parseSshUri, sshFullDiff, sshGit } from './ssh.ts';
import { parseWslUnc } from './wsl.ts';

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

function gitRaw(cwd: string, args: string[], allowFail = false): Promise<string | null> {
  // 远程项目（ssh://主机/路径）：用远程主机上的 git
  const ssh = parseSshUri(cwd);
  if (ssh) return sshGit(ssh, args, allowFail);
  // WSL 里的项目（\\wsl.localhost\...）：用发行版里的 git，Windows 的 git 会因为文件所有者不同而拒绝
  const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;
  if (wsl) {
    return new Promise((resolve) => execFile('wsl.exe', ['-d', wsl.distro, '--cd', wsl.path, '--exec', 'git', '-c', 'core.quotepath=off', ...args],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000, windowsHide: true },
      (err, stdout) => resolve(err && !allowFail ? null : (stdout ?? ''))));
  }
  return findGit().then((r) => new Promise((resolve) => {
    if (!r) return resolve(null);
    execFile(r.exe, [...r.pre(cwd), '-c', 'core.quotepath=off', ...args],
      { cwd: r.useCwd ? cwd : undefined, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000, windowsHide: true },
      (err, stdout) => resolve(err && !allowFail ? null : (stdout ?? '')));
  }));
}

const git = (cwd: string, args: string[]) => gitRaw(cwd, args);

export async function gitInfo(cwd: string): Promise<{ isGit: boolean; branch?: string }> {
  const top = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (top?.trim() !== 'true') return { isGit: false };
  const branch = (await git(cwd, ['branch', '--show-current']))?.trim() || undefined;
  return { isGit: true, branch };
}

/** 未跟踪的新文件也算改动（只列出，不动暂存区） */
async function untracked(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['ls-files', '--others', '--exclude-standard']);
  return out ? out.split('\n').filter(Boolean) : [];
}

async function hasHead(cwd: string) {
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])) !== null;
}

/** 工作区相对 HEAD 的完整 diff（含未跟踪的新文件） */
export async function fullDiff(cwd: string): Promise<string> {
  const ssh = parseSshUri(cwd);
  if (ssh) return sshFullDiff(ssh);
  const base = (await hasHead(cwd)) ? ['diff', 'HEAD'] : ['diff', '--cached'];
  let out = (await git(cwd, [...base, '--no-color'])) ?? '';
  for (const f of (await untracked(cwd)).slice(0, 50)) {
    // 与 /dev/null 比较会以退出码 1 结束，这里照样取输出
    out += (await gitRaw(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', f], true)) ?? '';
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

/** 分支名是否合法（按 git check-ref-format --branch 的规则，宽松一点也不放过危险的） */
export function validBranchName(name: string): boolean {
  if (!name || name.length > 200 || name === '@' || name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return false;
  if (name.endsWith('.') || name.endsWith('.lock') || name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.lock'));
}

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

/** 切到已有的本地分支；工作区有改动时拒绝（错误码 git-dirty） */
export async function switchBranch(cwd: string, name: string): Promise<BranchList> {
  if (!validBranchName(name)) throw new Error('bad-branch');
  const list = await listBranches(cwd);
  if (!list.isGit) throw new Error('not-git');
  if (!list.branches.includes(name)) throw new Error('branch-not-found');
  if (list.current === name) return list;
  if (await isDirty(cwd)) throw new Error('git-dirty');
  // checkout 在分支和标签同名时也按分支处理；不用 git switch（老版本 git 没有）
  if ((await git(cwd, ['checkout', '-q', name, '--'])) === null) {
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
async function gitPath(p: string): Promise<string> {
  const r = await findGit();
  return r && r.exe !== 'git' ? windowsToWslPath(p) : p;
}

/** 工作区相对 HEAD 的改动（含未跟踪的文件），可以直接 git apply */
export async function workingPatch(cwd: string): Promise<string> {
  let out = (await git(cwd, ['diff', 'HEAD', '--binary', '--no-color'])) ?? '';
  for (const f of (await untracked(cwd)).slice(0, 500)) {
    out += (await gitRaw(cwd, ['diff', '--binary', '--no-color', '--no-index', '--', '/dev/null', f], true)) ?? '';
  }
  return out;
}

/** 把补丁打到工作区上 */
export async function applyPatch(cwd: string, patch: string, file: string): Promise<boolean> {
  if (!patch.trim()) return true;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, patch.endsWith('\n') ? patch : `${patch}\n`);
  try {
    return (await git(cwd, ['apply', '--binary', '--whitespace=nowarn', await gitPath(file)])) !== null;
  } finally {
    rmSync(file, { force: true });
  }
}

/** 记下工作副本此刻的内容（写进 git 的对象库，不提交），返回树的 id */
export async function snapshot(cwd: string): Promise<string | null> {
  if ((await git(cwd, ['add', '-A'])) === null) return null;
  return (await git(cwd, ['write-tree']))?.trim() || null;
}

/** 两个快照之间的改动 */
export async function treeDiff(cwd: string, from: string, to: string): Promise<string> {
  return (await git(cwd, ['diff', '--binary', '--no-color', from, to])) ?? '';
}

/** 从 HEAD 建一个分离的工作副本 */
export async function addWorktree(cwd: string, dir: string): Promise<boolean> {
  mkdirSync(dirname(dir), { recursive: true });
  return (await git(cwd, ['worktree', 'add', '--detach', await gitPath(dir), 'HEAD'])) !== null;
}

export async function removeWorktree(cwd: string, dir: string): Promise<void> {
  await gitRaw(cwd, ['worktree', 'remove', '--force', await gitPath(dir)], true);
  rmSync(dir, { recursive: true, force: true });
  await gitRaw(cwd, ['worktree', 'prune'], true);
}
