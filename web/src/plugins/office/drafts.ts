// Office 编辑的草稿：按“任务 + 路径”存在内存里，切换标签页不会丢。有修改时登记到 Editor.tsx，标签页圆点、关闭前提醒都认。
import type { CellEdit, OfficeEdit } from '../../../../shared/officeEdit.ts';
import { DROP_DRAFT_EVENT, setExternalUnsaved } from '../../Editor.tsx';

export interface OfficeDraft {
  /** 草稿基于哪个版本（sha256） */
  base: string;
  /** 改过的段落：id → 变成这几段（[] = 删掉） */
  paras: Record<string, string[]>;
  /** 改过的段落原来的文字 */
  olds: Record<string, string>;
  /** 改过的格子：键是 “工作表!格子” */
  cells: Record<string, CellEdit>;
  /**
   * 改的时候周围是什么样（段落：前后两段的文字；格子：同一行其他格子的内容）。
   * 文件被别处改过、重新载入时，周围也一样才保留这处修改（防止 agent 插了一行后改到别的记录上）
   */
  ctx: Record<string, string>;
}

const store = new Map<string, OfficeDraft>();
const key = (taskId: string, path: string) => `${taskId}|${path}`;

export const emptyDraft = (base: string): OfficeDraft => ({ base, paras: {}, olds: {}, cells: {}, ctx: {} });
export const draftCount = (d: OfficeDraft) => Object.keys(d.paras).length + Object.keys(d.cells).length;

export function getDraft(taskId: string, path: string): OfficeDraft | undefined {
  const d = store.get(key(taskId, path));
  return d && { ...d, ctx: d.ctx ?? {} };
}
export function putDraft(taskId: string, path: string, d: OfficeDraft | null) {
  const k = key(taskId, path);
  if (d && draftCount(d)) store.set(k, d); else store.delete(k);
  setExternalUnsaved(taskId, path, !!d && draftCount(d) > 0);
}

/** 草稿 → 发给服务端的修改 */
export function draftEdits(d: OfficeDraft): OfficeEdit[] {
  return [
    ...Object.entries(d.paras).map(([id, texts]) => ({ id, old: d.olds[id] ?? '', texts })),
    ...Object.values(d.cells),
  ];
}

// 关标签页 / 放弃修改时 Editor.tsx 的 dropDraft 发这个事件
if (typeof window !== 'undefined') {
  window.addEventListener(DROP_DRAFT_EVENT, (e) => { store.delete(String((e as CustomEvent).detail)); });
}
