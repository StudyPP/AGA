// Git 视图用的纯函数：解析 git 的输出、检查路径、拼命令参数、把错误输出归类。服务端和界面共用，测试不用真的 git。
import type { GitBranchState, GitCommit, GitEntry, GitErrorCode, GitFileCode, GitOp, GitStash } from './types.ts';

/** 列表最多显示的行数（暂存和未暂存各算一行） */
export const GIT_STATUS_CAP = 1000;
/** 超过这么多路径时改用 --pathspec-from-file（或分批），免得命令行太长 */
export const MAX_ARGV_PATHS = 50;
/** 提交 id、stash 的写法 */
export const SHA_RE = /^[0-9a-f]{7,64}$/;
export const STASH_REF_RE = /^stash@\{\d{1,4}\}$/;
/** stash 的完整提交 id：编号会随别处的 push / pop 移动，取回、删掉之前要核对它 */
export const STASH_OID_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** 路径长度上限 */
export const REL_PATH_MAX = 4096;

/** 分支名是否合法（按 git check-ref-format --branch 的规则，宽松一点也不放过危险的） */
export function validBranchName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (!name || name.length > 200 || name === '@' || name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return false;
  if (name.endsWith('.') || name.endsWith('.lock') || name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.lock'));
}

// ---------- 路径 ----------

/**
 * 界面传来的路径（相对仓库根目录）：不许绝对路径、盘符、UNC、. 和 .. 段、NUL。
 * 这只是第一道关；服务端在锁里还要确认路径确实在当前的改动列表里
 */
export function validRelPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p || p.length > REL_PATH_MAX || p.includes('\0')) return false;
  if (/^[\\/]/.test(p) || /^[A-Za-z]:/.test(p)) return false;
  return p.split(/[\\/]/).every((s) => s !== '.' && s !== '..');
}

/** 统一成 / 分隔 */
export const normRelPath = (p: string) => p.replace(/\\/g, '/');

/** 交给 git 的路径：top = 从仓库根目录算（不随当前目录变），literal = 不当通配符 */
export const pathspec = (p: string) => `:(top,literal)${p}`;

// ---------- 解析 ----------

/** 前 n 个空格分隔的字段，剩下的（路径，可能含空格）整个作为最后一项 */
function fields(line: string, n: number): string[] {
  const out: string[] = [];
  let rest = line;
  for (let k = 0; k < n; k++) {
    const i = rest.indexOf(' ');
    if (i < 0) return [...out, rest];
    out.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  out.push(rest);
  return out;
}

const CODES = new Set(['M', 'A', 'D', 'R', 'C', 'T']);
const asCode = (c: string): GitFileCode => (CODES.has(c) ? (c as GitFileCode) : 'M');

export interface ParsedStatus {
  branch: GitBranchState;
  staged: GitEntry[];
  unstaged: GitEntry[];
  untracked: GitEntry[];
  conflicts: GitEntry[];
  truncated: boolean;
  total: number;
}

/**
 * git status --porcelain=v2 --branch -z 的输出。
 * 超过 cap 行时按 冲突 → 已暂存 → 未暂存 → 未跟踪 的顺序保留前 cap 行（冲突最要紧）
 */
export function parsePorcelainV2(buf: string, cap = GIT_STATUS_CAP): ParsedStatus {
  const branch: GitBranchState = { head: null, oid: null, ahead: 0, behind: 0 };
  const staged: GitEntry[] = [];
  const unstaged: GitEntry[] = [];
  const untracked: GitEntry[] = [];
  const conflicts: GitEntry[] = [];
  const tok = buf.split('\0');
  let ab = false;
  for (let i = 0; i < tok.length; i++) {
    const line = tok[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const [key, ...v] = line.slice(2).split(' ');
      const val = v.join(' ');
      if (key === 'branch.oid') branch.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') branch.head = val === '(detached)' ? null : val;
      else if (key === 'branch.upstream') branch.upstream = val;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(val);
        if (m) { branch.ahead = +m[1]; branch.behind = +m[2]; ab = true; }
      }
      continue;
    }
    const kind = line[0];
    if (kind === '1' || kind === '2') {
      const f = fields(line, kind === '1' ? 8 : 9);
      const xy = f[1] ?? '..';
      const sub = (f[2] ?? 'N').startsWith('S');
      const path = f[f.length - 1];
      // 改名 / 复制：下一个 NUL 段是原来的路径
      const orig = kind === '2' ? tok[++i] : undefined;
      const extra = { ...(sub ? { sub: true } : {}) };
      if (xy[0] !== '.') staged.push({ path, code: asCode(xy[0]), ...(orig && (xy[0] === 'R' || xy[0] === 'C') ? { orig } : {}), ...extra });
      if (xy[1] !== '.') unstaged.push({ path, code: asCode(xy[1]), ...(orig && (xy[1] === 'R' || xy[1] === 'C') ? { orig } : {}), ...extra });
    } else if (kind === 'u') {
      const f = fields(line, 10);
      conflicts.push({ path: f[f.length - 1], code: 'U', ...((f[2] ?? 'N').startsWith('S') ? { sub: true } : {}) });
    } else if (kind === '?') {
      const path = line.slice(2);
      // 结尾带 / 的是未跟踪的目录（嵌套的仓库）：clean -f 删不掉，也不该整个删掉
      untracked.push({ path, code: '?', ...(path.endsWith('/') ? { dir: true } : {}) });
    }
    // ! 是忽略的文件：不显示
  }
  // 有上游却没有 branch.ab：上游分支在远程已经删掉了，按没有上游处理（推送时重新发布）
  if (branch.upstream && !ab) delete branch.upstream;
  const total = staged.length + unstaged.length + untracked.length + conflicts.length;
  let left = cap;
  const take = (list: GitEntry[]) => { const out = list.slice(0, Math.max(0, left)); left -= out.length; return out; };
  const c = take(conflicts);
  const s = take(staged);
  const u = take(unstaged);
  const n = take(untracked);
  return { branch, staged: s, unstaged: u, untracked: n, conflicts: c, truncated: total > cap, total };
}

export interface NumstatRow { path: string; orig?: string; add: number; del: number; binary: boolean }

/** git diff --numstat -z：普通的是 “加\t删\t路径\0”，改名是 “加\t删\t\0旧\0新\0”，二进制文件是 -\t- */
export function parseNumstatZ(buf: string): NumstatRow[] {
  const out: NumstatRow[] = [];
  const tok = buf.split('\0');
  for (let i = 0; i < tok.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(tok[i].replace(/^\n/, ''));
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    const row: NumstatRow = { path: m[3], add: binary ? 0 : +m[1], del: binary ? 0 : +m[2], binary };
    if (!m[3]) { row.orig = tok[++i] ?? ''; row.path = tok[++i] ?? ''; }
    if (row.path) out.push(row);
  }
  return out;
}

/** 把行数合并进列表（按路径） */
export function mergeNumstat(list: GitEntry[], rows: NumstatRow[]): GitEntry[] {
  const by = new Map(rows.map((r) => [r.path, r]));
  return list.map((e) => {
    const r = by.get(e.path);
    if (!r) return e;
    return r.binary ? { ...e, binary: true } : { ...e, add: r.add, del: r.del };
  });
}

export interface NameStatusRow { code: GitFileCode; path: string; orig?: string }

/** git diff --name-status -z：“M\0路径\0”，改名 / 复制是 “R100\0旧\0新\0” */
export function parseNameStatusZ(buf: string): NameStatusRow[] {
  const out: NameStatusRow[] = [];
  const tok = buf.split('\0');
  for (let i = 0; i < tok.length; i++) {
    const s = tok[i].replace(/^\n/, '');
    if (!s) continue;
    const c = s[0];
    if (c === 'R' || c === 'C') { const orig = tok[++i] ?? ''; const path = tok[++i] ?? ''; if (path) out.push({ code: c, path, orig }); continue; }
    const path = tok[++i];
    if (path) out.push({ code: c === 'U' ? 'U' : asCode(c), path });
  }
  return out;
}

const US = '\x1f';

/** log -z --format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D */
export function parseLogZ(buf: string): GitCommit[] {
  const out: GitCommit[] = [];
  for (const raw of buf.split('\0')) {
    const rec = raw.replace(/^\n+/, '');
    if (!rec) continue;
    const [sha, short, author, at, subject, refs] = rec.split(US);
    if (!sha || !SHA_RE.test(sha)) continue;
    out.push({ sha, short: short ?? sha.slice(0, 7), author: author ?? '', at: (Number(at) || 0) * 1000, subject: subject ?? '', refs: (refs ?? '').split(', ').map((s) => s.trim()).filter(Boolean) });
  }
  return out;
}

/** stash list -z --format=%gd%x1f%H%x1f%at%x1f%s */
export function parseStashList(buf: string): GitStash[] {
  const out: GitStash[] = [];
  for (const raw of buf.split('\0')) {
    const rec = raw.replace(/^\n+/, '');
    if (!rec) continue;
    const [ref, oid, at, subject] = rec.split(US);
    if (!STASH_REF_RE.test(ref ?? '') || !STASH_OID_RE.test(oid ?? '')) continue;
    out.push({ ref, oid, at: (Number(at) || 0) * 1000, subject: subject ?? '' });
  }
  return out;
}

// ---------- 读的时候关掉仓库自己配的 filter ----------

/**
 * git config --local --includes -z --get-regexp '^filter\.' 的输出（“键\n值\0”）→ 清空这些驱动命令的 -c 选项。
 * diff / status 会对改过的文件跑 clean / process 过滤器，而 .git/config 是仓库（可能是别人给的）自己带的；
 * 用户全局 / 系统的驱动（比如装好的 git-lfs）不动。名字里有 = 的没法用 -c 覆盖：返回 null，调用方拒绝读
 */
export function filterOffArgs(out: string): string[] | null {
  const names = new Set<string>();
  for (const rec of out.split('\0')) {
    const key = rec.split('\n')[0].trim();
    const m = /^filter\.([\s\S]+)\.[^.]+$/i.exec(key);
    if (m) names.add(m[1]);
  }
  const args: string[] = [];
  for (const n of names) {
    if (n.includes('=') || /[\x00-\x1f]/.test(n)) return null;
    // 空命令 = 不过滤；required 也关掉，免得 git 因为“过滤器没运行”而报错
    args.push('-c', `filter.${n}.clean=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`);
  }
  return args;
}
export const localFilterArgs = () => ['config', '--local', '--includes', '-z', '--get-regexp', '^filter\\.'];

// ---------- 命令参数（不含 gitRun 自己加的 -c 选项）----------
// 路径一律放在 -- 后面、带 :(top,literal)；提交说明走标准输入（-F -），不进命令行

const P = (paths: string[]) => paths.map(pathspec);

export const stageArgs = (paths: string[] | null) => (paths ? ['add', '--', ...P(paths)] : ['add', '-A']);
// 全部取消暂存也带上整棵树的 pathspec：不带路径的 reset 会顺手删掉 MERGE_HEAD 等，悄悄结束进行中的合并 / 拣选
export const unstageArgs = (paths: string[] | null) => ['reset', '-q', '--', ...(paths ? P(paths) : [':/'])];
/** 只加了意图（add -N）的文件：从暂存区和工作区一起删掉 */
export const removeItaArgs = (paths: string[]) => ['rm', '-f', '-q', '--', ...P(paths)];
/** 已跟踪文件：从暂存区恢复（老版本 git 没有 restore） */
export const discardTrackedArgs = (paths: string[]) => ['checkout', '-q', '--', ...P(paths)];
/** 未跟踪的文件：删掉。不加 -d / -x，只删列出的文件 */
export const cleanArgs = (paths: string[]) => ['clean', '-f', '-q', '--', ...P(paths)];
/** 路径多时：从标准输入读（git 2.25+），input 是 NUL 分隔的 pathspec */
export function pathspecFromFile(base: string[], paths: string[]): { args: string[]; input: string } {
  return { args: [...base, '--pathspec-from-file=-', '--pathspec-file-nul'], input: P(paths).join('\0') };
}

export interface CommitArgOpts { amend?: boolean; signoff?: boolean; noEdit?: boolean }
export const commitArgs = (o: CommitArgOpts = {}) => ['commit', '-q', ...(o.noEdit ? ['--no-edit'] : ['-F', '-']), ...(o.amend ? ['--amend'] : []), ...(o.signoff ? ['-s'] : [])];
/** 推送到上游：远程和远程分支写明，push.default=matching 也不会推别的分支 */
export const pushArgs = (remote: string, remoteRef: string) => ['push', '--quiet', '--', remote, `HEAD:${remoteRef}`];
export const publishArgs = (remote: string, branch: string) => ['push', '--quiet', '--set-upstream', '--', remote, `HEAD:refs/heads/${branch}`];
export const pullArgs = () => ['pull', '--ff-only', '--no-rebase', '--quiet'];
export const fetchArgs = (remote?: string) => (remote ? ['fetch', '--quiet', '--', remote] : ['fetch', '--quiet', '--all']);
export const upstreamArgs = (branch: string) => ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`];
/** 推送的去处：git 按 pushRemote / remote.pushDefault / branch.remote 选的远程，和远程的 push 规则给出的分支（多半为空） */
export const pushRemoteArgs = (branch: string) => ['for-each-ref', '--format=%(push:remotename)%00%(push:remoteref)', `refs/heads/${branch}`];

/**
 * 按 push.default 算出“git push”会推到远程的哪个分支（只算当前分支）。
 * 返回 null：git 自己也会拒绝或推到别处（例如 feature 跟踪 origin/main 时，simple 拒绝）——AGA 不替用户推到名字不同的分支
 */
export function pushTarget(o: { head: string; mode: string; triangular: boolean; upstreamRef: string | null; explicitRef: string | null }): string | null {
  if (o.explicitRef) return o.explicitRef;
  const same = `refs/heads/${o.head}`;
  switch (o.mode || 'simple') {
    case 'nothing': return null;
    case 'current': case 'matching': return same;
    case 'upstream': case 'tracking': return o.triangular ? null : o.upstreamRef;
    default: // simple
      if (o.triangular) return same;
      return o.upstreamRef === same ? same : null;
  }
}

const DIFF_READ = ['--no-color', '--no-ext-diff', '--no-textconv', '-M'];
export function fileDiffArgs(path: string, o: { staged?: boolean; orig?: string } = {}) {
  return ['diff', ...(o.staged ? ['--cached'] : []), ...DIFF_READ, '--', ...(o.orig ? [pathspec(o.orig)] : []), pathspec(path)];
}
/** 未跟踪的文件和空文件比：在仓库根目录跑（路径是相对根目录的），退出码 1 是正常的 */
export const untrackedDiffArgs = (cdup: string, path: string) => ['-C', cdup || '.', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', path];
export const LOG_PAGE = 50;
export const logArgs = (skip: number, n = LOG_PAGE) => ['log', '-n', String(n), `--skip=${Math.max(0, Math.floor(skip))}`, '-z', '--date=unix', '--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D', '--no-color'];
export const showArgs = (sha: string) => ['show', ...DIFF_READ, '--format=', sha, '--'];
export const stashPushArgs = (o: { untracked?: boolean; message?: string } = {}) => ['stash', 'push', '-q', ...(o.untracked ? ['-u'] : []), ...(o.message ? ['-m', o.message] : [])];
export const stashListArgs = () => ['stash', 'list', '-z', '--format=%gd%x1f%H%x1f%at%x1f%s'];
export const stashRefArgs = (action: 'pop' | 'drop', ref: string) => ['stash', action, '-q', ref];
export const undoCommitArgs = () => ['reset', '-q', '--soft', 'HEAD~1'];
/** 继续进行中的操作：不弹编辑器（GIT_EDITOR 会盖过 core.editor，调用方还要在环境变量里设 GIT_EDITOR=true） */
export function opContinueArgs(op: GitOp): string[] {
  if (op === 'merge') return ['commit', '--no-edit'];
  return ['-c', 'core.editor=true', op, '--continue'];
}
export const opAbortArgs = (op: GitOp) => [op, '--abort'];
/** 起草提交说明用的输入 */
export const aiNameStatusArgs = () => ['diff', '--cached', '--name-status', '-z', '-M'];
export const aiPatchArgs = () => ['diff', '--cached', ...DIFF_READ, '-U3'];
export const aiSubjectsArgs = () => ['log', '-n', '15', '--no-merges', '--format=%s'];

// ---------- 错误归类（git 在 LC_ALL=C 下的英文输出）----------

export type GitOpName = 'read' | 'stage' | 'unstage' | 'discard' | 'commit' | 'push' | 'pull' | 'fetch' | 'op' | 'stash' | 'undo' | 'branch';
export interface GitResultLike { code: number; stdout: string; stderr: string; timedOut?: boolean }

export function classify(op: GitOpName, r: GitResultLike): GitErrorCode {
  if (r.timedOut) return 'git-timeout';
  const text = `${r.stderr}\n${r.stdout}`;
  if (/index\.lock'?:? File exists|Unable to create '.*\.lock'/i.test(text)) return 'git-locked';
  if (/not a git repository/i.test(text)) return 'not-git';
  // 分支已经在另一个工作副本（独立副本）里检出：git 不许两处同时检出同一个分支
  if (/is already (checked out|used by worktree) at/i.test(text)) return 'branch-in-worktree';
  if (/Please tell me who you are|Author identity unknown|empty ident name|unable to auto-detect email address/i.test(text)) return 'identity-unset';
  if (/gpg failed to sign|cannot run gpg/i.test(text)) return 'sign-failed';
  if (/unmerged files|You have unmerged paths|needs merge|fix conflicts and then commit|^CONFLICT \(/im.test(text)) return 'git-conflicts';
  if (op === 'commit') {
    if (/nothing to commit|no changes added to commit|nothing added to commit/i.test(text)) return 'nothing-to-commit';
    return 'commit-failed';
  }
  // 只有和远程打交道的操作才看认证、网络（别的命令的输出里可能恰好有 403 之类的字样）
  if (op === 'push' || op === 'pull' || op === 'fetch') {
    if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|\b403\b/i.test(text)) return 'auth-failed';
    if (/Could not resolve host|Connection timed out|unable to access|Connection refused|Could not read from remote repository/i.test(text)) return 'network';
    if (/protected branch|pre-receive hook declined|\[remote rejected\]/i.test(text)) return 'push-declined';
    if (/\[rejected\][\s\S]*\((fetch first|non-fast-forward)\)|Updates were rejected/i.test(text)) return 'push-rejected';
    if (/Not possible to fast-forward|diverging branches/i.test(text)) return 'pull-diverged';
  }
  if (/would be overwritten by (merge|checkout)|Your local changes[\s\S]*would be overwritten/i.test(text)) return 'local-changes';
  if (/There is no tracking information|has no upstream branch/i.test(text)) return 'no-upstream';
  return 'git-failed';
}

/** 错误详情：stderr（不够时加上 stdout），最多 4000 字，界面按纯文本显示 */
export function errorDetail(r: GitResultLike): string {
  const t = [r.stderr.trim(), r.stdout.trim()].filter(Boolean).join('\n');
  return t.length > 4000 ? t.slice(-4000) : t;
}
