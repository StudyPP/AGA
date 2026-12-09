// 设置 → 通用 → 数据位置：行和对话框该显示什么（纯函数，测试不用 React）。
// 文字都是 i18n 的键；reason 是错误码，界面换成 datafolder.err.<code> 的文字后填进 {reason}

/** 服务重新连上了（可能重启过）：数据位置的信息要重新读（api.ts 发，设置那一行和启动提示听） */
export const DATA_FOLDER_EVENT = 'aga:reconnected';

/** GET /api/data-folder */
export interface DataFolderInfo {
  dir: string;
  defaultDir: string;
  /** env = AGA_HOME 指定的（改不了），custom = 设置里改过，default = 默认位置 */
  source: 'default' | 'custom' | 'env';
  /** auto = 桌面版自己重启；manual = 要用户退出再启动 */
  restart: 'auto' | 'manual';
  /** 等重新启动后做的更改（waiting）；已经搬过去、收尾没做完（finishing，下次启动再试） */
  pending?: { mode: 'move' | 'switch'; to: string; at: number; step?: 'waiting' | 'finishing' };
  /** 上次没搬成 / 找不到位置。seen = 用户点过“知道了”；reachable = 找不到的那个文件夹现在又能用了（可以换回去） */
  lastError?: DataFolderError;
  /** 这次启动时数据文件读不了：AGA 空着启动的；backup = 原文件另存的位置（没有 = 没能另存，原文件留着不覆盖） */
  unreadable?: { backup?: string };
  /** 有任务在运行 */
  busy: boolean;
  /** 有任务的独立副本在现在的数据文件夹里 */
  hasWorktrees: boolean;
}

export interface DataFolderError { code: string; to: string; detail?: string; at: number; mode?: 'move' | 'switch'; seen?: boolean; reachable?: boolean }

/** POST /api/data-folder/check */
export type FolderCheck =
  | { ok: true; path: string; kind: 'new' | 'empty' | 'aga'; info?: { tasks: number; projects: number; savedAt: number }; needBytes?: number; freeBytes?: number }
  | { ok: false; error: string; path?: string; suggest?: string; detail?: string; needBytes?: number; freeBytes?: number };

/** 一行字：key + 变量；reason = 要换成文字填进 {reason} 的错误码 */
export interface Line {
  key: string;
  vars?: Record<string, string | number>;
  reason?: string;
  tone: 'muted' | 'warn' | 'err';
}

export interface RowView {
  hint: Line;
  /** 等重启 / 上次出错时多一行 */
  notice: Line | null;
  /** 显示“更改…” */
  change: boolean;
  /** 显示“取消”（取消等重启的更改） */
  cancel: boolean;
  /** notice 后面的“知道了” */
  dismiss: boolean;
  /** notice 后面的“换回去”（找不到的那个文件夹又能用了）：打开对话框、填好这个路径 */
  switchBack?: string;
}

/** 上次没搬成 / 没改用成 / 找不到位置 / 不安全：那一行（设置里和启动后的提示共用） */
export function errorLine(e: DataFolderError): Line {
  if (e.code === 'missing') return { key: 'datafolder.missing', vars: { to: e.to }, tone: 'warn' };
  if (e.code === 'unsafe') return { key: 'datafolder.unsafe', vars: { to: e.to }, tone: 'warn' };
  return { key: e.mode === 'switch' ? 'datafolder.failedSwitch' : 'datafolder.failed', vars: { to: e.to }, reason: e.code, tone: 'warn' };
}

/** 数据文件读不了的那一行 */
export function unreadableLine(u: { backup?: string }): Line {
  return u.backup ? { key: 'datafolder.unreadable', vars: { file: u.backup }, tone: 'warn' } : { key: 'datafolder.unreadableKept', tone: 'warn' };
}

/** 设置里那一行 */
export function dataFolderRow(info: DataFolderInfo): RowView {
  if (info.source === 'env') return { hint: { key: 'datafolder.env', tone: 'muted' }, notice: null, change: false, cancel: false, dismiss: false };
  const hint: Line = { key: 'datafolder.hint', tone: 'muted' };
  if (info.pending?.step === 'finishing') {
    return { hint, change: false, cancel: false, dismiss: false, notice: { key: 'datafolder.finishing', vars: { to: info.pending.to }, tone: 'warn' } };
  }
  if (info.pending) {
    return {
      hint, change: false, cancel: true, dismiss: false,
      notice: { key: info.pending.mode === 'switch' ? 'datafolder.pendingSwitch' : 'datafolder.pending', vars: { to: info.pending.to }, tone: 'warn' },
    };
  }
  if (info.unreadable) return { hint, change: true, cancel: false, dismiss: false, notice: unreadableLine(info.unreadable) };
  const e = info.lastError;
  if (e && !e.seen) {
    return { hint, change: true, cancel: false, dismiss: true, notice: errorLine(e), ...(e.code === 'missing' && e.reachable ? { switchBack: e.to } : {}) };
  }
  return { hint, notice: null, change: true, cancel: false, dismiss: false };
}

export interface DialogView {
  /** 选了文件夹之后的那一行（还没选时为 null） */
  line: Line | null;
  primary: { key: string; disabled: boolean };
  /** 文件夹不空时建议的子文件夹（一键改用） */
  suggest?: string;
  /** 更多里的空间：需要 / 可用（字节） */
  space?: { need: number; free?: number };
  /** 找不到过的那个文件夹又能用了：一键填进去（换回去） */
  switchBack?: string;
}

/** 输入框里的例子（不用现在的位置：看起来像已经填好了） */
export function examplePath(info: Pick<DataFolderInfo, 'dir' | 'defaultDir'>): string {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(info.defaultDir) ? 'D:\\AGA' : '~/Documents/AGA';
}

/** 对话框：一个主按钮，文字和能不能点由选的文件夹决定（空的 / 新的 = 搬过去，已有 AGA 数据 = 改用） */
export function dataFolderDialog(info: DataFolderInfo, check: FolderCheck | null, checking: boolean): DialogView {
  const auto = info.restart === 'auto';
  const move = auto ? 'datafolder.move' : 'datafolder.moveLater';
  const use = auto ? 'datafolder.switch' : 'datafolder.switchLater';
  const space = check?.needBytes ? { need: check.needBytes, ...(check.freeBytes !== undefined ? { free: check.freeBytes } : {}) } : undefined;
  const e = info.lastError;
  const back = e?.code === 'missing' && e.reachable && e.to ? { switchBack: e.to } : {};
  if (info.busy) return { line: { key: 'datafolder.err.busy', tone: 'err' }, primary: { key: move, disabled: true } };
  if (checking) return { line: { key: 'datafolder.checking', tone: 'muted' }, primary: { key: move, disabled: true } };
  if (!check) return { line: null, primary: { key: move, disabled: true }, ...back };
  if (!check.ok) {
    return {
      line: { key: `datafolder.err.${check.error}`, tone: 'err' },
      primary: { key: move, disabled: true },
      ...(check.suggest ? { suggest: check.suggest } : {}),
      ...(space ? { space } : {}),
    };
  }
  if (check.kind === 'aga') return { line: { key: 'datafolder.willSwitch', vars: { n: check.info?.tasks ?? 0 }, tone: 'muted' }, primary: { key: use, disabled: false } };
  return { line: { key: 'datafolder.willMove', tone: 'muted' }, primary: { key: move, disabled: false }, ...(space ? { space } : {}) };
}

/** 1536 → 1.5 KB；按 1024 进位，一位小数（整数时不带） */
export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const s = i === 0 || v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
  return `${s} ${units[i]}`;
}
