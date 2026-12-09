// Office 编辑：文件被别处改过、重新载入时，草稿里的修改还能不能套到新文件上。纯函数，测试直接用。
// 段落按 id、格子按位置找；原文一样、周围也一样才保留（agent 插了一段 / 一行时位置会错开，不能改到别的记录上）
import type { CellBlock, CellEdit, OfficeModel, SheetWindow, TableRows, TextPara } from '../../../../shared/officeEdit.ts';
import { makeRef, parseRef } from '../../../../shared/officeEdit.ts';
import type { OfficeDraft } from './drafts.ts';

/** 模型里所有段落（按 id，文档顺序；嵌套表格里的也算） */
export function parasOf(m: OfficeModel): Map<string, TextPara> {
  const out = new Map<string, TextPara>();
  const blocks = (list: CellBlock[]) => { for (const b of list) { if (b.t === 'p') out.set(b.p.id, b.p); else table(b); } };
  const table = (t: TableRows) => { for (const r of t.rows) for (const c of r.cells) if ('paras' in c) { if (c.blocks) blocks(c.blocks); else for (const p of c.paras) out.set(p.id, p); } };
  if (m.kind === 'docx') for (const b of m.blocks) { if (b.t === 'p') out.set(b.p.id, b.p); else if (b.t === 'table') table(b); }
  if (m.kind === 'pptx') for (const s of m.slides) for (const b of s.boxes) { for (const p of b.paras ?? []) out.set(p.id, p); if (b.table) table(b.table); }
  return out;
}

/** 段落周围是什么样：前一段和后一段的文字 */
export function paraCtx(m: OfficeModel, id: string): string {
  const list = [...parasOf(m).values()];
  const i = list.findIndex((p) => p.id === id);
  return i < 0 ? '' : JSON.stringify([list[i - 1]?.text ?? null, list[i + 1]?.text ?? null]);
}
/** 格子周围是什么样：同一行其他格子的内容（空行是 ''） */
export function cellCtx(sh: SheetWindow, ref: string): string {
  const p = parseRef(ref);
  if (!p) return '';
  const row: string[] = [];
  for (let c = 0; c < sh.cols; c++) if (c !== p.c) { const x = sh.cells[makeRef(p.r, c)]; if (x?.edit) row.push(`${c}:${x.edit}`); }
  return row.join('\u0001');
}

/** 这一段的修改能不能保留：段落还在、文字和改之前一样（且不是空段）、没锁、前后两段也一样 */
export function keepPara(d: OfficeDraft, id: string, m: OfficeModel, paras = parasOf(m)): boolean {
  const old = d.olds[id] ?? '';
  const p = paras.get(id);
  return !!p && p.text === old && !!old.trim() && !p.lock && d.ctx[id] === paraCtx(m, id);
}
/** 这个格子的修改能不能保留：内容和改之前一样、没锁、同一行别的格子也一样；填空格子时这一行不能全空（没法确认是同一条记录） */
export function keepCell(d: OfficeDraft, c: CellEdit, sh: SheetWindow): boolean {
  const cell = sh.cells[c.ref];
  const ctx = cellCtx(sh, c.ref);
  return (cell?.edit ?? '') === c.old && !cell?.lock && ctx === d.ctx[`${sh.idx}!${c.ref}`] && (c.old !== '' || ctx !== '');
}
