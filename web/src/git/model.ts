// Git 视图的纯函数：分组、同步按钮、提交按钮、丢弃确认的文案、轮询间隔等。不碰 DOM 和 React，测试直接用。
import type { GitEntry, GitOp, GitStatus } from '../../../shared/types.ts';
import { validBranchName } from '../../../shared/git.ts';

export type Group = 'conflicts' | 'staged' | 'changes';
export const GROUPS: Group[] = ['conflicts', 'staged', 'changes'];

/** 列表里的一行：同一个文件可能同时在“已暂存”和“更改”里，所以键带上分组 */
export interface Row { key: string; group: Group; entry: GitEntry; untracked: boolean }

export const rowKey = (group: Group, path: string) => `${group}:${path}`;

/** 每组的行（未跟踪的新文件放在“更改”里，跟在已跟踪的后面，和 VS Code 一样） */
export function groupRows(s: GitStatus): Record<Group, Row[]> {
  const mk = (group: Group, untracked: boolean) => (entry: GitEntry): Row => ({ key: rowKey(group, entry.path), group, entry, untracked });
  return {
    conflicts: s.conflicts.map(mk('conflicts', false)),
    staged: s.staged.map(mk('staged', false)),
    changes: [...s.unstaged.map(mk('changes', false)), ...s.untracked.map(mk('changes', true))],
  };
}

/** 键盘能走到的行：按显示顺序，收起的组不算 */
export function visibleRows(s: GitStatus, collapsed: Partial<Record<Group, boolean>>): Row[] {
  const g = groupRows(s);
  return GROUPS.flatMap((k) => (collapsed[k] ? [] : g[k]));
}

/** 文件名和所在目录（目录在界面上淡一点） */
export function splitPath(p: string): { name: string; dir: string } {
  const i = p.lastIndexOf('/');
  return i < 0 ? { name: p, dir: '' } : { name: p.slice(i + 1), dir: p.slice(0, i) };
}

/** 仓库里的路径 → 项目里的路径（项目是仓库的子目录时去掉前缀）；不在项目里时返回 null（打不开预览） */
export function projectRel(path: string, prefix: string): string | null {
  if (!prefix) return path;
  const pre = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return path.startsWith(pre) ? path.slice(pre.length) : null;
}

export const isDefaultBranch = (b: string | null | undefined) => b === 'main' || b === 'master';

/** 主按钮（推送 / 发布 / 拉取）的状态；不能点的带原因 */
export type SyncState =
  | { kind: 'push'; n: number }
  | { kind: 'publish' }
  | { kind: 'pull'; n: number; blocked?: 'busy' }
  | { kind: 'diverged'; ahead: number; behind: number }
  | { kind: 'upToDate' }
  | { kind: 'noRemote' }
  | { kind: 'detached' }
  | { kind: 'op'; op: GitOp }
  | { kind: 'unborn' };

export function syncState(s: GitStatus): SyncState {
  const b = s.branch;
  if (!b.oid) return { kind: 'unborn' };
  if (s.op) return { kind: 'op', op: s.op };
  if (b.head === null) return { kind: 'detached' };
  if (!b.upstream) return s.hasRemote ? { kind: 'publish' } : { kind: 'noRemote' };
  if (b.ahead > 0 && b.behind > 0) return { kind: 'diverged', ahead: b.ahead, behind: b.behind };
  if (b.behind > 0) return s.busy ? { kind: 'pull', n: b.behind, blocked: 'busy' } : { kind: 'pull', n: b.behind };
  if (b.ahead > 0) return { kind: 'push', n: b.ahead };
  return { kind: 'upToDate' };
}

/** 提交按钮：有暂存的就提交暂存的；什么都没暂存时提交已跟踪文件的改动（不带未跟踪的新文件） */
export type CommitMode = { kind: 'staged'; n: number } | { kind: 'tracked'; n: number } | { kind: 'none' };

export function commitMode(s: GitStatus): CommitMode {
  if (s.staged.length) return { kind: 'staged', n: s.staged.length };
  // 子模块指针也算已跟踪的改动（add -u 会带上）
  if (s.unstaged.length) return { kind: 'tracked', n: s.unstaged.length };
  return { kind: 'none' };
}

/** 提交按钮为什么不能点（i18n 键）；null = 能点 */
export function commitBlock(s: GitStatus, o: { message: string; amend: boolean }): string | null {
  if (s.conflicts.length) return 'git.commit.conflicts';
  const mode = commitMode(s);
  // 合并解决完冲突后可以不写说明（用 git 默认的合并说明）；修改上一次提交可以只改说明
  const msgOptional = o.amend || s.op === 'merge';
  if (mode.kind === 'none' && !o.amend && s.op !== 'merge') return 'git.commit.nothing';
  if (!o.message.trim() && !msgOptional) return 'git.commit.needMessage';
  return null;
}

/** 丢弃确认框的内容。kind：delete = 一个未跟踪文件，restore = 一个删掉的文件，discard = 一个改过的文件，bulk = 多个 */
export interface DiscardPlan { kind: 'delete' | 'restore' | 'discard' | 'bulk'; paths: string[]; names: string[]; untracked: number }

/** 只有“更改”组里的行能丢弃（已暂存的先取消暂存）；子模块、未跟踪的整个目录（嵌套的仓库）不提供丢弃 */
export const canDiscard = (r: Row) => r.group === 'changes' && !r.entry.sub && !r.entry.dir;

/** 丢弃时文件会被删掉：未跟踪的，和只加了意图（add -N，在“更改”里是 A）的 */
const deletes = (r: Row) => r.untracked || r.entry.code === 'A';

export function discardPlan(rows: Row[]): DiscardPlan | null {
  const list = rows.filter(canDiscard);
  if (!list.length) return null;
  const paths = list.map((r) => r.entry.path);
  const untracked = list.filter(deletes).length;
  if (list.length > 1) return { kind: 'bulk', paths, names: paths, untracked };
  const r = list[0];
  const kind = deletes(r) ? 'delete' : r.entry.code === 'D' ? 'restore' : 'discard';
  return { kind, paths, names: paths, untracked };
}

/** 确认框里最多列这么多个名字 */
export const CONFIRM_LIST_MAX = 10;

// ---------- 轮询 ----------

/** 本机 10 秒、SSH 30 秒；连着三次读状态都超过 2 秒时退到 60 秒 */
export const POLL_LOCAL = 10_000;
export const POLL_SSH = 30_000;
export const POLL_SLOW = 60_000;
export const SLOW_MS = 2_000;

export function pollDelay(ssh: boolean, slowRuns: number): number {
  if (slowRuns >= 3) return POLL_SLOW;
  return ssh ? POLL_SSH : POLL_LOCAL;
}

/** 记一次读状态用了多久：慢的累加，快的清零 */
export const nextSlowRuns = (prev: number, ms: number) => (ms > SLOW_MS ? prev + 1 : 0);

/** 服务端推的 git 事件是不是这个任务的仓库（同一个文件夹，或一个在另一个里面） */
export function sameRepo(a: string, b: string): boolean {
  const n = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const x = n(a);
  const y = n(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// ---------- 键盘 ----------

/** 文件列表里按键后焦点去哪一行；不是导航键时返回 null */
export function navIndex(key: string, i: number, len: number): number | null {
  if (!len) return null;
  if (key === 'ArrowDown') return Math.min(len - 1, i + 1);
  if (key === 'ArrowUp') return Math.max(0, i - 1);
  if (key === 'Home') return 0;
  if (key === 'End') return len - 1;
  return null;
}

// ---------- 分支 ----------

/** 分支名：空白换成 -（git 不允许空格） */
export const normBranch = (q: string) => q.trim().replace(/\s+/g, '-');

/** 搜索分支：名字里包含就算（不分大小写） */
export function filterBranches(list: string[], q: string): string[] {
  const k = q.trim().toLowerCase();
  return k ? list.filter((b) => b.toLowerCase().includes(k)) : list;
}

/** 输入的名字能不能新建（合法、还没有同名的） */
export function canCreateBranch(list: string[], q: string): string | null {
  const n = normBranch(q);
  return n && validBranchName(n) && !list.includes(n) ? n : null;
}

// ---------- 错误 ----------

/** 出错时可以顺手做的事：身份没设、登录失败 → 打开终端；推送被拒 → 拉取；仓库变了 → 刷新 */
export function errorAction(code: string): 'terminal' | 'pull' | null {
  if (code === 'identity-unset' || code === 'auth-failed' || code === 'sign-failed' || code === 'pull-diverged' || code === 'push-mismatch') return 'terminal';
  if (code === 'push-rejected') return 'pull';
  return null;
}

/** 读状态失败时整个视图换成哪种提示 */
export function loadErrorKind(code: string): 'missing' | 'ssh' | 'other' {
  if (code === 'git-missing') return 'missing';
  if (code.startsWith('ssh-')) return 'ssh';
  return 'other';
}

/** 历史里的分支 / 标签：HEAD -> main 只留 main；最多显示几个 */
export function refLabels(refs: string[], max = 3): string[] {
  return refs.map((r) => r.replace(/^HEAD -> /, '').replace(/^tag: /, '')).filter((r) => r && r !== 'HEAD').slice(0, max);
}

/** 错误码 → 一句话：先找 git.err.*，再找通用的 err.*（ssh-*、分支相关的那些） */
export function gitErrorText(t: (key: string, vars?: Record<string, string | number>) => string, code: string): string {
  for (const k of [`git.err.${code}`, `err.${code}`]) {
    const m = t(k);
    if (m !== k) return m;
  }
  return t('err.generic', { msg: code });
}
