// 顶栏的改动数（+N −M）：和“源代码管理”标签里列的一样，按任务的工作文件夹（独立副本任务是副本）。不含 React
import type { DiffStatFile, GitStatusResult, Message } from '../../../shared/types.ts';

export interface ChangeTotals {
  /** 有改动的文件数（已暂存、未暂存、未跟踪、冲突里的不同路径） */
  files: number;
  add: number;
  del: number;
  conflicts: number;
  /** 状态被截断了（改动太多只列了一部分）：文件数写成 n+ */
  more: boolean;
}

/**
 * 实时的 git 状态；新文件（未跟踪）的行数用最近一次运行的 diffStat 补上（prefix：项目在仓库里的子目录）。
 * 不是仓库、还没读到时为 null
 */
export function changeTotals(s: GitStatusResult | null | undefined, stat?: DiffStatFile[]): ChangeTotals | null {
  if (!s || !s.isGit) return null;
  let add = 0;
  let del = 0;
  const paths = new Set<string>();
  // 同一个文件既暂存了又有没暂存的改动：两份都算（和源代码管理里看到的一样）
  for (const e of [...s.staged, ...s.unstaged]) {
    paths.add(e.path);
    if (e.binary) continue;
    add += e.add ?? 0;
    del += e.del ?? 0;
  }
  // 未跟踪的文件 git 不给行数：git status 的路径从仓库根目录算，diffStat 的从项目文件夹算
  const byPath = new Map((stat ?? []).map((f) => [f.path, f]));
  for (const e of s.untracked) {
    paths.add(e.path);
    if (e.binary) continue;
    const f = byPath.get(e.path) ?? (s.prefix && e.path.startsWith(s.prefix) ? byPath.get(e.path.slice(s.prefix.length)) : undefined);
    if (f) { add += f.added; del += f.removed; }
  }
  for (const e of s.conflicts) paths.add(e.path);
  return { files: paths.size, add, del, conflicts: s.conflicts.length, more: s.truncated };
}

/** 最近一条带 diffStat 的 agent 消息的（每次运行结束时整个工作文件夹的快照，所以只取最新的，不累加） */
export function lastDiffStat(messages: Message[]): DiffStatFile[] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === 'agent' && Array.isArray(m.diffStat)) return m.diffStat;
  }
  return undefined;
}

/** 999 → 999，1234 → 1.2k，12345 → 12k */
export function fmtCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) {
    const k = Math.floor(n / 100) / 10;
    return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${Math.floor(n / 1000)}k`;
}
