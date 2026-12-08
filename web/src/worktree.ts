// 独立副本（git worktree）任务在界面里用的纯函数：工作目录、路径缩短用的根目录、分支短名、按钮为什么不能点、删除确认的文字。
// 任务的 cwd / agentCwd / env 仍是项目本身；“在哪里干活”一律从这里取（服务端对应的是 workView）。
import type { ProjectWorktreeSupport, Settings, Task, TaskWorktree, WorktreeStatus } from '../../shared/types.ts';

type T = (key: string, vars?: Record<string, string | number>) => string;
type WtTask = Pick<Task, 'agentCwd' | 'cwd' | 'env'> & { worktree?: Pick<TaskWorktree, 'dir' | 'agentDir' | 'envPath' | 'sub'> };

/** 根目录 + 子目录前缀（'pkg/'）：按根目录的写法用 \ 或 / */
export function joinSub(root: string, sub: string): string {
  const s = sub.replace(/^[\\/]+|[\\/]+$/g, '');
  if (!s) return root;
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${s.replace(/[\\/]+/g, sep)}`;
}

/** 交给 agent / 桌面软件的工作目录（WSL 下是 Windows 形式）：独立副本任务是副本里的项目目录，否则是项目 */
export const workRoot = (task: WtTask): string => (task.worktree ? joinSub(task.worktree.agentDir, task.worktree.sub) : task.agentCwd);

/** 服务端本机的工作目录（和服务端推的 git 事件里的 cwd 比较用） */
export const workLocal = (task: WtTask): string => (task.worktree ? joinSub(task.worktree.dir, task.worktree.sub) : task.cwd);

/** 工具调用里的绝对路径缩短成相对路径时认哪些根目录：副本在前（副本可能放在项目所在的盘上），再是项目本身 */
export function pathRoots(task: WtTask): string[] {
  const w = task.worktree;
  const list = [
    ...(w ? [workRoot(task), workLocal(task), w.envPath ? joinSub(w.envPath, w.sub) : ''] : []),
    task.agentCwd, task.cwd, task.env?.path ?? '',
  ];
  return [...new Set(list.filter(Boolean))];
}

/** 分支短名：去掉 aga/、aga-wt/ 前缀，最多 24 个字符 */
export function shortBranch(b: string): string {
  const s = b.replace(/^aga(-wt)?\//, '');
  return s.length > 24 ? `${s.slice(0, 23)}…` : s;
}

/** 首页项目卡片上的选择：这个项目上次选的，没选过用设置里的默认（默认关） */
export const worktreeChoice = (s: Pick<Settings, 'worktreeByProject' | 'worktreeDefault'>, key: string): boolean =>
  s.worktreeByProject?.[key] ?? s.worktreeDefault ?? false;

/** 首页的独立副本开关为什么不能用（i18n 键）；null = 能用。not-git 时开关整个不显示 */
export function worktreeOffReason(support: ProjectWorktreeSupport | undefined): string | null {
  if (support === 'ok') return null;
  if (support === 'no-commit') return 'wt.off.no-commit';
  if (support === 'ssh') return 'wt.off.ssh';
  if (support === 'unc') return 'wt.off.unc';
  return 'wt.off.not-git';
}

/** 应用 / 撤销为什么不能点（i18n 键和变量）；null = 能点。op 是项目里进行中的合并之类（git.op.* 的名字由调用方翻译） */
export function applyBlock(s: Pick<WorktreeStatus, 'busy' | 'projectBusy' | 'projectOp' | 'pendingTotal'>, what: 'apply' | 'undo'): { key: string; op?: string } | null {
  if (s.busy) return { key: 'wt.why.busy' };
  if (s.projectBusy) return { key: 'wt.why.projectBusy' };
  if (s.projectOp) return { key: 'wt.why.op', op: s.projectOp };
  if (what === 'apply' && !s.pendingTotal) return { key: 'wt.why.nothing' };
  return null;
}

/** 面板里列出前 max 个未应用的文件，其余的只说还有几个 */
export function pendingRows<F>(s: { pending: F[]; pendingTotal: number }, max = 8): { rows: F[]; more: number } {
  const rows = s.pending.slice(0, max);
  return { rows, more: Math.max(0, s.pendingTotal - rows.length) };
}

/** 英文的 file(s) → file / files（和 ui.tsx 的 plural 一样；这里不引 React） */
export const pl = (s: string, n: number) => s.replace(/(\w+)\(s\)/g, (_, w: string) => (n === 1 ? w : `${w}s`));

/** 删除任务前的确认文字：独立副本任务说清楚副本和分支会删掉、没应用的改动存成快照、被忽略的文件不保留 */
export function deleteConfirmText(t: T, wt?: { branch: string; pending?: number; ahead?: number; outside?: number; embedded?: number | string[] } | null): string {
  if (!wt) return t('task.deleteConfirm');
  const parts = [t('wt.deleteConfirm', { branch: wt.branch })];
  if (wt.pending) parts.push(pl(t('wt.deletePending', { n: wt.pending }), wt.pending));
  if (wt.outside) parts.push(pl(t('wt.deleteOutside', { n: wt.outside }), wt.outside));
  if (wt.ahead) parts.push(pl(t('wt.deleteAhead', { n: wt.ahead }), wt.ahead));
  // 嵌套仓库（有自己的 .git）：快照存不了里面的文件，删掉就没了
  const emb = Array.isArray(wt.embedded) ? wt.embedded.length : wt.embedded ?? 0;
  if (emb) parts.push(t('wt.deleteEmbedded', { n: emb }));
  parts.push(t('wt.deleteIgnored'));
  return parts.join('\n\n');
}
