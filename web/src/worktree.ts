// 独立副本（git worktree）任务在界面里用的纯函数：工作目录、路径缩短用的根目录、分支短名、按钮为什么不能点、删除确认的文字、setup 脚本那一节显示什么。
// 任务的 cwd / agentCwd / env 仍是项目本身；“在哪里干活”一律从这里取（服务端对应的是 workView）。
import type {
  ProjectWorktreeSupport, Settings, Task, TaskWorktree, WorktreeInclude, WorktreeSetup, WorktreeSetupState, WorktreeStatus,
} from '../../shared/types.ts';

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

/** 工作文件夹本身的各种写法（agent 用的、本机的、发行版或远程里的）：独立副本任务是副本，否则是项目 */
export function workRoots(task: WtTask): string[] {
  const w = task.worktree;
  const list = w ? [workRoot(task), workLocal(task), w.envPath ? joinSub(w.envPath, w.sub) : ''] : [task.agentCwd, task.cwd, task.env?.path ?? ''];
  return [...new Set(list.filter(Boolean))];
}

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

/**
 * 面板中间那一块显示什么：pending = 有没应用到项目文件夹的改动（列文件、给“应用”按钮）；
 * applied = 都应用过了；clean = 这个任务还没有改动
 */
export function panelSummary(s: Pick<WorktreeStatus, 'pendingTotal' | 'applied'>): 'pending' | 'applied' | 'clean' {
  if (s.pendingTotal > 0) return 'pending';
  return s.applied && (s.applied.files > 0 || !!s.applied.conflicts?.length) ? 'applied' : 'clean';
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

// ---------- 副本的 setup / teardown 脚本（aga.json）、.worktreeinclude、起点 ----------

/** 毫秒 → 秒的文字：10 秒以内留一位小数 */
export function setupSecs(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s < 10 ? s.toFixed(1) : String(Math.round(s));
}

/** 面板里 setup 那一节的按钮：allowRun = 允许并运行；allow = 只允许（只有 teardown 时）；run = 运行；rerun = 再运行一次 */
export type SetupAction = 'allowRun' | 'allow' | 'skip' | 'stop' | 'run' | 'rerun';
export interface SetupView {
  /** 哪一种显示（approval 也用于只有 teardown、还没允许过） */
  kind: 'approval' | 'running' | 'ok' | 'failed' | 'skipped' | 'teardown';
  /** 这一行的文字（i18n 键和变量）；tone 决定颜色 */
  line: { key: string; vars?: Record<string, string | number> };
  tone: 'warn' | 'muted' | 'err' | 'run';
  /** 要给用户看的命令（等允许时，或这个仓库还没允许过这些脚本时） */
  commands?: { setup: string[]; teardown: string[] };
  /** 输出；logOpen = 直接显示（否则收在“显示输出”里） */
  log?: string;
  logOpen: boolean;
  actions: SetupAction[];
}

/** 失败的原因（i18n 键和变量）：停下、超时、AGA 退出时还在跑、退出码 */
export function setupFailText(s: Pick<WorktreeSetup, 'stopped' | 'timedOut' | 'interrupted' | 'code' | 'failedStep'>, total: number): { key: string; vars?: Record<string, string | number> } {
  if (s.stopped) return { key: 'wt.setup.stopped' };
  if (s.timedOut) return { key: 'wt.setup.timedOut' };
  if (s.interrupted) return { key: 'wt.setup.interrupted' };
  const step = s.failedStep != null && total > 1 ? s.failedStep + 1 : null;
  if (typeof s.code === 'number') return step ? { key: 'wt.setup.failedStepCode', vars: { code: s.code, n: step, total } } : { key: 'wt.setup.failedCode', vars: { code: s.code } };
  return { key: 'wt.setup.failed' };
}

/** 面板里 setup 那一节显示什么；没有脚本时 null */
export function setupView(st: Pick<WorktreeStatus, 'scripts' | 'trusted' | 'setup'>): SetupView | null {
  const sc = st.scripts;
  if (!sc || (!sc.setup.length && !sc.teardown.length)) return null;
  const commands = { setup: sc.setup, teardown: sc.teardown };
  const s = st.setup;
  // 只有 teardown：没允许过时问一次；允许过了只说删任务时会跑
  if (!sc.setup.length) {
    return st.trusted
      ? { kind: 'teardown', line: { key: 'wt.setup.teardownOn', vars: { n: sc.teardown.length } }, tone: 'muted', logOpen: false, actions: [] }
      : { kind: 'approval', line: { key: 'wt.setup.ask' }, tone: 'warn', commands, logOpen: false, actions: ['allow'] };
  }
  // 这个仓库没允许过（或允许记录被挤掉了）：再跑之前给用户看命令，按钮是“允许并运行”
  const ask = !st.trusted;
  const runAct = (a: 'run' | 'rerun'): SetupAction => (ask ? 'allowRun' : a);
  const shown = ask ? { commands } : {};
  if (!s || s.state === 'approval') return { kind: 'approval', line: { key: 'wt.setup.ask' }, tone: 'warn', commands, logOpen: false, actions: ['allowRun', 'skip'] };
  if (s.state === 'running') return { kind: 'running', line: { key: 'wt.setup.running' }, tone: 'run', log: s.log ?? '', logOpen: true, actions: ['stop'] };
  if (s.state === 'ok') {
    const ms = s.startedAt && s.endedAt ? s.endedAt - s.startedAt : 0;
    return { kind: 'ok', line: { key: 'wt.setup.ok', vars: { s: setupSecs(ms) } }, tone: 'muted', ...shown, log: s.log || undefined, logOpen: false, actions: [runAct('rerun')] };
  }
  if (s.state === 'failed') {
    return { kind: 'failed', line: setupFailText(s, sc.setup.length), tone: 'err', ...shown, log: s.log || undefined, logOpen: true, actions: [runAct('rerun'), 'skip'] };
  }
  return { kind: 'skipped', line: { key: 'wt.setup.skipped' }, tone: 'muted', ...shown, logOpen: false, actions: [runAct('run')] };
}

/** setup 的命令和 teardown 的命令放在一个框里给用户看：teardown 前面加一行“删除任务时：” */
export function scriptListing(t: T, c: { setup: string[]; teardown: string[] }): string {
  const parts: string[] = [];
  if (c.setup.length) parts.push(c.setup.map((x) => `$ ${x}`).join('\n'));
  if (c.teardown.length) parts.push(`${t('wt.setup.onDelete')}\n${c.teardown.map((x) => `$ ${x}`).join('\n')}`);
  return parts.join('\n\n');
}

/** 小标签和侧栏的记号：attn = 等允许 / 失败了（要用户看一眼）；run = 正在跑；null = 不用显示 */
export function setupMark(state: WorktreeSetupState | undefined): 'attn' | 'run' | null {
  if (state === 'approval' || state === 'failed') return 'attn';
  if (state === 'running') return 'run';
  return null;
}

/** .worktreeinclude 复制了几条（i18n 键和变量）；没有 .worktreeinclude 时 null */
export function includeLine(inc: WorktreeInclude | undefined): { key: string; vars?: Record<string, string | number>; error?: string } | null {
  if (!inc) return null;
  const e = inc.error ? { error: inc.error } : {};
  return inc.entries > 0 ? { key: 'wt.include.copied', vars: { n: inc.entries }, ...e } : { key: 'wt.include.none', ...e };
}

/** 面板顶部的“基于 …”：用户选了起点时写它的名字，否则是建副本时项目所在的分支（分离的 HEAD 时只有提交） */
export function baseLine(w: Pick<TaskWorktree, 'baseRef' | 'baseBranch' | 'forkCommit'>): { key: string; vars: Record<string, string> } {
  const sha = w.forkCommit.slice(0, 7);
  if (w.baseRef) return { key: 'wt.from', vars: { branch: w.baseRef, sha } };
  return w.baseBranch ? { key: 'wt.from', vars: { branch: w.baseBranch, sha } } : { key: 'wt.fromDetached', vars: { sha } };
}

/**
 * 首页起点选择交给新建任务的 worktree 参数：选的不是当前分支时带上 base，并且不带未提交的改动（它们属于当前分支）；
 * 选的是当前分支（或没选）时和原来一样
 */
export function worktreeParams(carry: boolean, base: string | null | undefined, current: string | undefined): { carry: boolean; base?: string } {
  if (!base || base === current) return { carry };
  return { carry: false, base };
}

/** 起点菜单里的分支：当前分支排第一，其余按服务端给的顺序 */
export function baseChoices(branches: string[], current: string | undefined): string[] {
  return current ? [current, ...branches.filter((b) => b !== current)] : branches;
}
