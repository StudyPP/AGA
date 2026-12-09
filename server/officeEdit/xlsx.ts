// Office 编辑：Excel（.xlsx / .xlsm）。只改单元格的值：数字、文字、布尔、公式（不写缓存值，Excel 打开时重算）。
// 文字写成 inlineStr（不碰 sharedStrings）；样式、表格、图表、透视表都不动。
import {
  BUILTIN_FMT, cellEditText, colName, formulaFromFile, formulaToFile, inRange, makeRef, parseCellInput, parseRange, parseRef,
  type CellEdit, type CellValue, type LockReason, type SheetWindow, type XlsxCell, type XlsxModel,
} from '../../shared/officeEdit.ts';
import { dropOverride, dropRelTo, OfficeError, relsPathOf, type Pkg } from './zip.ts';
import { applySplices, attr, cleanText, dropAttrs, type El, escAttr, escText, is, kid, NS, qn, setAttr, type Splice, textOf, unesc } from './xml.ts';

const S = NS.S;
export const MAX_ROWS = 2000;
export const MAX_COLS = 100;
export const MAX_CELLS = 60000;

interface SheetRef { name: string; hidden: boolean; part?: string; editable: boolean }
export interface Workbook {
  part: string; xml: string; root: El; wb: El; prefix: string;
  sheets: SheetRef[];
  date1904: boolean;
  fmts: string[];
  /** 每个 cellXfs 下标：保护时这一格能不能改（protection locked="0"） */
  unlocked: boolean[];
  sst: string[];
  calcChain?: string;
}
interface RowRec { el: El; r: number; s?: number; customFormat: boolean; cells: CellRec[] }
export interface CellRec {
  ref: string; r: number; c: number; el: El; row: RowRec;
  s: number; tAttr?: string; f?: El; v?: El; is?: El; cm: boolean; vm: boolean;
}
export interface SheetDoc {
  idx: number; part: string; xml: string; root: El; ws: El; data: El; prefix: string;
  rows: RowRec[]; cells: Map<string, CellRec>;
  merges: { r1: number; c1: number; r2: number; c2: number }[]; mergeRefs: string[];
  lockedRanges: { ref: string; reason: LockReason; g: { r1: number; c1: number; r2: number; c2: number } }[];
  canAdd: boolean;
  cols: { min: number; max: number; style?: number }[];
  shared: Map<string, { f: string; r: number; c: number }>;
  hasFormulas: boolean;
  /** 工作表有保护：只有样式里标了“不锁定”的已有格子能改 */
  protect: boolean;
  unlocked: boolean[];
}

/** Excel 的 _xHHHH_ 转义 */
const decodeX = (s: string) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
function encodeX(s: string): string {
  return s.replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
    .replace(/[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F]/g, (ch) => `_x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`);
}
/** 富文本 / 普通文字的 si 或 is：t 直接拼起来（忽略拼音 rPh） */
function richText(xml: string, el: El): string {
  let s = '';
  for (const k of el.kids) {
    if (is(k, S, 't')) s += textOf(xml, k);
    else if (is(k, S, 'r')) { const t = kid(k, S, 't'); if (t) s += textOf(xml, t); }
  }
  return decodeX(s);
}

export async function readWorkbook(pkg: Pkg): Promise<Workbook> {
  const part = pkg.main;
  const { xml, root } = await pkg.xml(part);
  const wb = root.kids.find((k) => is(k, S, 'workbook'));
  if (!wb) throw new OfficeError('damaged');
  const rels = await pkg.rels(part);
  const sheets: SheetRef[] = [];
  for (const sh of kid(wb, S, 'sheets')?.kids ?? []) {
    if (!is(sh, S, 'sheet')) continue;
    const rel = rels.get(attr(sh, 'id', NS.R) ?? '');
    const state = attr(sh, 'state');
    const ok = !!rel && !rel.external && rel.type.endsWith('/worksheet') && pkg.has(rel.target);
    sheets.push({ name: attr(sh, 'name') ?? '', hidden: state === 'hidden' || state === 'veryHidden', ...(ok ? { part: rel!.target } : {}), editable: ok });
  }
  const pr = kid(wb, S, 'workbookPr');
  const d1904 = attr(pr, 'date1904');
  const date1904 = d1904 === '1' || d1904 === 'true';
  const relOf = (suffix: string) => [...rels.values()].find((r) => r.type.endsWith(suffix) && !r.external && pkg.has(r.target));
  // 样式：每个 cellXfs 下标的数字格式代码
  const fmts: string[] = [];
  const unlocked: boolean[] = [];
  const st = relOf('/styles');
  if (st) {
    const { xml: sx, root: sr } = await pkg.xml(st.target);
    const ss = sr.kids.find((k) => is(k, S, 'styleSheet'));
    const custom = new Map<number, string>();
    for (const nf of kid(ss, S, 'numFmts')?.kids ?? []) if (is(nf, S, 'numFmt')) custom.set(Number(attr(nf, 'numFmtId')), attr(nf, 'formatCode') ?? 'General');
    for (const xf of kid(ss, S, 'cellXfs')?.kids ?? []) {
      if (!is(xf, S, 'xf')) continue;
      const id = Number(attr(xf, 'numFmtId') ?? 0);
      fmts.push(custom.get(id) ?? BUILTIN_FMT[id] ?? 'General');
      const lk = attr(kid(xf, S, 'protection'), 'locked');
      unlocked.push(lk === '0' || lk === 'false');
    }
    void sx;
  }
  const sst: string[] = [];
  const ssr = relOf('/sharedStrings');
  if (ssr) {
    const { xml: sx, root: sr } = await pkg.xml(ssr.target);
    const top = sr.kids.find((k) => is(k, S, 'sst'));
    for (const si of top?.kids ?? []) if (is(si, S, 'si')) sst.push(richText(sx, si));
  }
  return { part, xml, root, wb, prefix: wb.prefix, sheets, date1904, fmts, unlocked, sst, calcChain: relOf('/calcChain')?.target };
}

/** 共享公式的跟随格：把主格的公式按位移平移（只平移相对的 A1 引用） */
export function shiftFormula(f: string, dr: number, dc: number): string | null {
  // 整列 / 整行引用（A:A、1:1）或 R1C1 写法不处理
  if (/(^|[^A-Za-z0-9_.$])\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![A-Za-z0-9_(])/.test(f.replace(/"[^"]*"/g, '""')) || /(^|[^A-Za-z0-9_.])\$?\d+:\$?\d+(?![\d.])/.test(f.replace(/"[^"]*"/g, '""'))) return null;
  let out = '';
  let i = 0;
  while (i < f.length) {
    const ch = f[i];
    if (ch === '"') { let j = i + 1; while (j < f.length && !(f[j] === '"' && f[j + 1] !== '"')) j += f[j] === '"' ? 2 : 1; out += f.slice(i, j + 1); i = j + 1; continue; }
    if (ch === "'") { const j = f.indexOf("'", i + 1); const e = j < 0 ? f.length : j + 1; out += f.slice(i, e); i = e; continue; }
    const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(.])/.exec(f.slice(i));
    if (m && !/[A-Za-z0-9_.]/.test(f[i - 1] ?? '')) {
      const p = parseRef(`${m[2]}${m[4]}`);
      if (p) {
        const c = m[1] ? p.c : p.c + dc, r = m[3] ? p.r : p.r + dr;
        if (c < 0 || r < 0) return null;
        out += `${m[1]}${colName(c)}${m[3]}${r + 1}`;
        i += m[0].length; continue;
      }
    }
    out += ch; i++;
  }
  return out;
}

export async function readSheet(pkg: Pkg, wbk: Workbook, idx: number): Promise<SheetDoc> {
  const ref = wbk.sheets[idx];
  if (!ref?.part) throw new OfficeError('not-editable');
  const part = ref.part;
  const { xml, root } = await pkg.xml(part);
  const ws = root.kids.find((k) => is(k, S, 'worksheet'));
  const data = ws && kid(ws, S, 'sheetData');
  if (!ws || !data) throw new OfficeError('damaged');
  let canAdd = true;
  const rows: RowRec[] = [];
  const cells = new Map<string, CellRec>();
  let lastR = -1;
  const shared = new Map<string, { f: string; r: number; c: number }>();
  const lockedRanges: SheetDoc['lockedRanges'] = [];
  let hasFormulas = false;
  for (const row of data.kids) {
    if (!is(row, S, 'row')) continue;
    const ra = attr(row, 'r');
    if (!ra) canAdd = false;
    const r = ra ? Number(ra) - 1 : lastR + 1;
    if (!(r > lastR)) throw new OfficeError('damaged');
    lastR = r;
    const cf = attr(row, 'customFormat'), rs = attr(row, 's');
    const rr: RowRec = { el: row, r, cells: [], customFormat: cf === '1' || cf === 'true', ...(rs ? { s: Number(rs) } : {}) };
    rows.push(rr);
    let lastC = -1;
    for (const c of row.kids) {
      if (!is(c, S, 'c')) continue;
      const ca = attr(c, 'r');
      if (!ca) canAdd = false;
      const p = ca ? parseRef(ca) : { r, c: lastC + 1 };
      if (!p || p.r !== r || p.c <= lastC) throw new OfficeError('damaged');
      lastC = p.c;
      const f = kid(c, S, 'f');
      const rec: CellRec = {
        ref: makeRef(r, p.c), r, c: p.c, el: c, row: rr, s: Number(attr(c, 's') ?? 0) || 0, tAttr: attr(c, 't'),
        ...(f ? { f } : {}), ...(kid(c, S, 'v') ? { v: kid(c, S, 'v') } : {}), ...(kid(c, S, 'is') ? { is: kid(c, S, 'is') } : {}),
        cm: attr(c, 'cm') !== undefined, vm: attr(c, 'vm') !== undefined,
      };
      rr.cells.push(rec);
      cells.set(rec.ref, rec);
      if (f) {
        hasFormulas = true;
        const ft = attr(f, 't');
        if (ft === 'shared' && attr(f, 'ref')) shared.set(attr(f, 'si') ?? '', { f: textOf(xml, f), r, c: p.c });
        if ((ft === 'array' || ft === 'dataTable') && attr(f, 'ref')) {
          const g = parseRange(attr(f, 'ref')!);
          if (g) lockedRanges.push({ ref: attr(f, 'ref')!, reason: 'array-formula', g });
        }
      }
    }
  }
  const merges: SheetDoc['merges'] = [];
  const mergeRefs: string[] = [];
  for (const m of kid(ws, S, 'mergeCells')?.kids ?? []) {
    const g = is(m, S, 'mergeCell') ? parseRange(attr(m, 'ref') ?? '') : null;
    if (g) { merges.push(g); mergeRefs.push(attr(m, 'ref')!); }
  }
  const cols: SheetDoc['cols'] = [];
  for (const c of kid(ws, S, 'cols')?.kids ?? []) {
    if (!is(c, S, 'col')) continue;
    cols.push({ min: Number(attr(c, 'min') ?? 0) - 1, max: Number(attr(c, 'max') ?? 0) - 1, ...(attr(c, 'style') ? { style: Number(attr(c, 'style')) } : {}) });
  }
  // 表格（ListObject）的标题行、透视表的输出区域
  const srels = await pkg.rels(part);
  for (const tp of kid(ws, S, 'tableParts')?.kids ?? []) {
    const rel = srels.get(attr(tp, 'id', NS.R) ?? '');
    if (!rel || rel.external || !pkg.has(rel.target)) continue;
    try {
      const { root: tr } = await pkg.xml(rel.target);
      const tbl = tr.kids.find((k) => is(k, S, 'table'));
      const g = parseRange(attr(tbl, 'ref') ?? '');
      if (g && attr(tbl, 'headerRowCount') !== '0') {
        lockedRanges.push({ ref: `${makeRef(g.r1, g.c1)}:${makeRef(g.r1, g.c2)}`, reason: 'table-header', g: { ...g, r2: g.r1 } });
      }
    } catch (e) { if (!(e instanceof OfficeError)) throw e; }
  }
  for (const rel of srels.values()) {
    if (!rel.type.endsWith('/pivotTable') || rel.external || !pkg.has(rel.target)) continue;
    try {
      const { root: pr } = await pkg.xml(rel.target);
      const def = pr.kids[0];
      const loc = def?.kids.find((k) => is(k, S, 'location'));
      const g = parseRange(attr(loc, 'ref') ?? '');
      if (g) lockedRanges.push({ ref: attr(loc, 'ref')!, reason: 'pivot', g });
    } catch (e) { if (!(e instanceof OfficeError)) throw e; }
  }
  const sp = kid(ws, S, 'sheetProtection');
  const protect = !!sp && ['1', 'true'].includes(attr(sp, 'sheet') ?? '');
  return { idx, part, xml, root, ws, data, prefix: ws.prefix, rows, cells, merges, mergeRefs, lockedRanges, canAdd, cols, shared, hasFormulas, protect, unlocked: wbk.unlocked };
}

/** 格子现在的值 */
export function cellValue(wbk: Workbook, sh: SheetDoc, rec: CellRec): { t: XlsxCell['t']; v?: string | number | boolean; f?: string } {
  const { xml } = sh;
  const vtext = rec.v ? textOf(xml, rec.v) : undefined;
  let v: string | number | boolean | undefined;
  switch (rec.tAttr) {
    case 's': v = vtext !== undefined ? wbk.sst[Number(vtext)] ?? '' : undefined; break;
    case 'inlineStr': v = rec.is ? richText(xml, rec.is) : vtext !== undefined ? decodeX(vtext) : undefined; break;
    case 'str': v = vtext !== undefined ? decodeX(vtext) : undefined; break;
    case 'b': v = vtext === '1' || vtext === 'true'; break;
    case 'e': v = vtext; break;
    case 'd': v = vtext; break;
    default: v = vtext !== undefined && vtext !== '' ? Number(vtext) : undefined;
  }
  if (rec.f) {
    let f = textOf(xml, rec.f);
    if (!f && attr(rec.f, 't') === 'shared') {
      const m = sh.shared.get(attr(rec.f, 'si') ?? '');
      f = m ? shiftFormula(m.f, rec.r - m.r, rec.c - m.c) ?? '' : '';
    }
    return { t: 'f', f: formulaFromFile(f), ...(v !== undefined ? { v } : {}) };
  }
  if (v === undefined) return { t: 'empty' };
  const t: XlsxCell['t'] = rec.tAttr === 'b' ? 'b' : rec.tAttr === 'e' ? 'e' : typeof v === 'number' ? 'n' : 's';
  return { t, v };
}

const fmtOf = (wbk: Workbook, s: number | undefined) => (s !== undefined ? wbk.fmts[s] : undefined);

/** 格子（有没有都算）的锁定原因 */
export function lockOf(sh: SheetDoc, rec: CellRec | undefined, r: number, c: number): LockReason | undefined {
  for (const g of sh.merges) if (inRange(g, r, c) && !(g.r1 === r && g.c1 === c)) return 'merged';
  for (const l of sh.lockedRanges) if (inRange(l.g, r, c)) return l.reason;
  // 有保护的工作表：只有样式里标了“不锁定”的已有格子能改（空的位置一律不能填）
  if (sh.protect && !(rec && sh.unlocked[rec.s])) return 'protected';
  if (rec) {
    if (rec.cm) return 'spill';
    if (rec.vm) return 'rich-value';
    if (rec.f && attr(rec.f, 't') === 'shared' && attr(rec.f, 'ref')) return 'shared-formula';
    if (rec.f && attr(rec.f, 't') === 'shared' && !textOf(sh.xml, rec.f)) {
      const m = sh.shared.get(attr(rec.f, 'si') ?? '');
      if (!m || shiftFormula(m.f, r - m.r, c - m.c) === null) return 'shared-formula';
    }
  }
  return undefined;
}

/** 空格子会用的样式：行有自定义格式用行的，否则用列的 */
function emptyStyle(sh: SheetDoc, r: number, c: number): number | undefined {
  const row = sh.rows.find((x) => x.r === r);
  if (row?.customFormat && row.s !== undefined) return row.s;
  return sh.cols.find((x) => c >= x.min && c <= x.max)?.style;
}

export function sheetWindow(wbk: Workbook, sh: SheetDoc): SheetWindow {
  const cells: Record<string, XlsxCell> = {};
  let maxR = 0, maxC = 0, n = 0, truncated = false;
  for (const rec of sh.cells.values()) {
    if (rec.r >= MAX_ROWS || rec.c >= MAX_COLS || n >= MAX_CELLS) { truncated = true; continue; }
    const val = cellValue(wbk, sh, rec);
    const fmt = fmtOf(wbk, rec.s);
    const lock = lockOf(sh, rec, rec.r, rec.c);
    // 空格子不用传；有保护时没锁的空格子要传（界面上其他空位都是锁着的）
    if (val.t === 'empty' && !lock && !sh.protect) continue;
    n++;
    maxR = Math.max(maxR, rec.r + 1); maxC = Math.max(maxC, rec.c + 1);
    cells[rec.ref] = {
      t: val.t, ...(val.v !== undefined ? { v: val.v } : {}), ...(val.f !== undefined ? { f: val.f } : {}),
      ...(fmt && fmt !== 'General' ? { fmt } : {}),
      edit: cellEditText({ ...val, fmt }, wbk.date1904),
      ...(lock ? { lock } : {}),
    };
  }
  for (const g of sh.merges) { maxR = Math.max(maxR, Math.min(MAX_ROWS, g.r2 + 1)); maxC = Math.max(maxC, Math.min(MAX_COLS, g.c2 + 1)); }
  const colFmt: Record<number, string> = {};
  for (const c of sh.cols) {
    const f = fmtOf(wbk, c.style);
    if (!f || f === 'General') continue;
    for (let i = Math.max(0, c.min); i <= Math.min(MAX_COLS - 1, c.max); i++) colFmt[i] = f;
  }
  return {
    idx: sh.idx, rows: Math.min(MAX_ROWS, maxR), cols: Math.min(MAX_COLS, maxC), cells,
    merges: sh.mergeRefs, lockedRanges: sh.lockedRanges.map(({ ref, reason }) => ({ ref, reason })), canAdd: sh.canAdd,
    truncated, ...(Object.keys(colFmt).length ? { colFmt } : {}), ...(sh.protect ? { protect: true } : {}),
  };
}

export async function xlsxModel(pkg: Pkg, wbk: Workbook, idx: number): Promise<XlsxModel> {
  if (!wbk.sheets.some((s) => s.editable)) throw new OfficeError('damaged');
  if (!(idx >= 0 && idx < wbk.sheets.length && wbk.sheets[idx].editable)) idx = wbk.sheets.findIndex((s) => s.editable && !s.hidden);
  if (idx < 0) idx = wbk.sheets.findIndex((s) => s.editable);
  const sh = await readSheet(pkg, wbk, idx);
  return {
    kind: 'xlsx', sheets: wbk.sheets.map((s) => ({ name: s.name, hidden: s.hidden, editable: s.editable })), date1904: wbk.date1904,
    hasFormulas: !!wbk.calcChain || sh.hasFormulas, sheet: sheetWindow(wbk, sh),
  };
}

// ---------- 改 ----------

/** 新的 <c>：保留 r、s 和其他不认识的属性，去掉 t / cm / vm；extLst 留在最后 */
function cellXml(sh: SheetDoc, rec: CellRec | undefined, ref: string, s: number | undefined, val: CellValue): string {
  const name = rec ? rec.el.name : qn(sh.prefix, 'c');
  let open = rec ? sh.xml.slice(rec.el.start, rec.el.end).replace(/\s*\/>$/, '>') : `<${name} r="${ref}"${s !== undefined ? ` s="${s}"` : ''}>`;
  open = dropAttrs(open, ['t', 'cm', 'vm']);
  const ext = rec ? kid(rec.el, S, 'extLst') : undefined;
  const extXml = ext ? sh.xml.slice(ext.start, ext.stop) : '';
  const tag = (l: string) => qn(sh.prefix, l);
  switch (val.t) {
    case 'empty': {
      const keep = open.replace(/^<[^\s>]+/, '').replace(/>$/, '').replace(/\s+r\s*=\s*("[^"]*"|'[^']*')/, '').trim();
      if (!keep && !extXml) return '';
      return extXml ? `${open}${extXml}</${name}>` : open.replace(/>$/, '/>');
    }
    case 'n': return `${open}<${tag('v')}>${String(val.v)}</${tag('v')}>${extXml}</${name}>`;
    case 'b': return `${setAttr(open, 't', 'b')}<${tag('v')}>${val.v ? 1 : 0}</${tag('v')}>${extXml}</${name}>`;
    case 's': return `${setAttr(open, 't', 'inlineStr')}<${tag('is')}><${tag('t')} xml:space="preserve">${escText(encodeX(cleanText(val.v)))}</${tag('t')}></${tag('is')}>${extXml}</${name}>`;
    case 'f': return `${open}<${tag('f')}>${escText(formulaToFile(cleanText(val.f)))}</${tag('f')}>${extXml}</${name}>`;
  }
}

export interface SheetPatch { part: string; xml: string; touchedFormula: boolean; newFormula: boolean; expected: Map<string, CellValue> }

/** 一个工作表上的所有修改 → 新的 XML */
export function patchSheet(wbk: Workbook, sh: SheetDoc, edits: CellEdit[]): SheetPatch {
  const sp: Splice[] = [];
  let touchedFormula = false, newFormula = false;
  const expected = new Map<string, CellValue>();
  const adds = new Map<number, { c: number; ref: string; xml: string }[]>();
  let minR = Infinity, minC = Infinity, maxR = -1, maxC = -1;
  const seen = new Set<string>();
  for (const e of edits) {
    const p = parseRef(e.ref);
    if (!p) throw new OfficeError('bad-request');
    const ref = makeRef(p.r, p.c);
    if (seen.has(ref)) throw new OfficeError('bad-request');
    seen.add(ref);
    const rec = sh.cells.get(ref);
    const lock = lockOf(sh, rec, p.r, p.c);
    if (lock) throw new OfficeError('locked', 400, { id: `${e.sheet}!${ref}`, reason: lock });
    const cur = rec ? cellValue(wbk, sh, rec) : { t: 'empty' as const };
    const s = rec ? (attr(rec.el, 's') !== undefined ? rec.s : undefined) : emptyStyle(sh, p.r, p.c);
    const fmt = fmtOf(wbk, s);
    if (cellEditText({ ...cur, fmt }, wbk.date1904) !== e.old) throw new OfficeError('edit-mismatch', 409, { id: `${e.sheet}!${ref}` });
    const val = parseCellInput(cleanText(e.input), fmt, wbk.date1904);
    if ('error' in val) throw new OfficeError(val.error === 'newFunc' ? 'new-func' : val.error, 400, { id: `${e.sheet}!${ref}` });
    expected.set(ref, val);
    if (cur.t === 'f' || val.t === 'f') touchedFormula = true;
    if (val.t === 'f') newFormula = true;
    if (rec) { sp.push([rec.el.start, rec.el.stop, cellXml(sh, rec, ref, s, val)]); continue; }
    if (val.t === 'empty') continue;
    if (!sh.canAdd) throw new OfficeError('locked', 400, { id: `${e.sheet}!${ref}`, reason: 'cant-add' });
    const list = adds.get(p.r) ?? [];
    list.push({ c: p.c, ref, xml: cellXml(sh, undefined, ref, s, val) });
    adds.set(p.r, list);
    minR = Math.min(minR, p.r); minC = Math.min(minC, p.c); maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c);
  }
  // 新格子：行里按列号排序；行不存在时按行号插入新行
  const rowTag = qn(sh.prefix, 'row');
  for (const [r, list] of [...adds.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => a.c - b.c);
    const row = sh.rows.find((x) => x.r === r);
    if (row) {
      const rowStart = sh.xml.slice(row.el.start, row.el.end);
      // spans 只是优化提示：新列超出时去掉
      const spans = attr(row.el, 'spans');
      const m = spans ? /^(\d+):(\d+)$/.exec(spans) : null;
      const outside = m ? list.some((x) => x.c + 1 < Number(m[1]) || x.c + 1 > Number(m[2])) : false;
      let open = outside ? dropAttrs(rowStart, ['spans']) : rowStart;
      if (row.el.selfClosing) {
        open = open.replace(/\s*\/>$/, '>');
        sp.push([row.el.start, row.el.stop, `${open}${list.map((x) => x.xml).join('')}</${row.el.name}>`]);
        continue;
      }
      if (open !== rowStart) sp.push([row.el.start, row.el.end, open]);
      for (const x of list) {
        const after = row.cells.find((c) => c.c > x.c);
        const at = after ? after.el.start : row.el.close;
        sp.push([at, at, x.xml]);
      }
    } else {
      const xml = `<${rowTag} r="${r + 1}">${list.map((x) => x.xml).join('')}</${rowTag}>`;
      const after = sh.rows.find((x) => x.r > r);
      if (after) sp.push([after.el.start, after.el.start, xml]);
      else if (sh.data.selfClosing) sp.push([sh.data.start, sh.data.stop, `${sh.xml.slice(sh.data.start, sh.data.end).replace(/\s*\/>$/, '>')}${xml}</${sh.data.name}>`]);
      else sp.push([sh.data.close, sh.data.close, xml]);
    }
  }
  // dimension 扩大到包含新格子（SheetJS 只读 dimension 范围里的格子）
  if (maxR >= 0) {
    const dim = kid(sh.ws, S, 'dimension');
    const old = dim ? parseRange(attr(dim, 'ref') ?? '') : null;
    let g = { r1: minR, c1: minC, r2: maxR, c2: maxC };
    if (old) g = { r1: Math.min(g.r1, old.r1), c1: Math.min(g.c1, old.c1), r2: Math.max(g.r2, old.r2), c2: Math.max(g.c2, old.c2) };
    else for (const rec of sh.cells.values()) g = { r1: Math.min(g.r1, rec.r), c1: Math.min(g.c1, rec.c), r2: Math.max(g.r2, rec.r), c2: Math.max(g.c2, rec.c) };
    const ref = g.r1 === g.r2 && g.c1 === g.c2 ? makeRef(g.r1, g.c1) : `${makeRef(g.r1, g.c1)}:${makeRef(g.r2, g.c2)}`;
    if (dim) sp.push([dim.start, dim.end, setAttr(sh.xml.slice(dim.start, dim.end), 'ref', ref)]);
    else {
      const pr = kid(sh.ws, S, 'sheetPr');
      const at = pr ? pr.stop : sh.ws.end;
      sp.push([at, at, `<${qn(sh.prefix, 'dimension')} ref="${escAttr(ref)}"/>`]);
    }
  }
  return { part: sh.part, xml: applySplices(sh.xml, sp), touchedFormula, newFormula, expected };
}

const CALC_BEFORE = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst'];

/** 工作簿的收尾：改过公式时删掉 calcChain；有公式时设 fullCalcOnLoad */
export async function finishWorkbook(pkg: Pkg, wbk: Workbook, o: { dropCalcChain: boolean; fullCalc: boolean }) {
  if (o.dropCalcChain && wbk.calcChain) {
    const relsPath = relsPathOf(wbk.part);
    const { xml: rx, root: rr } = await pkg.xml(relsPath);
    const nrx = dropRelTo(rx, rr, wbk.calcChain, wbk.part);
    if (nrx !== null) pkg.set(relsPath, nrx);
    const { xml: cx, root: cr } = await pkg.xml('[Content_Types].xml');
    pkg.set('[Content_Types].xml', dropOverride(cx, cr, wbk.calcChain));
    pkg.remove(wbk.calcChain);
  }
  if (o.fullCalc) {
    const calc = kid(wbk.wb, S, 'calcPr');
    let xml = wbk.xml;
    if (calc) xml = xml.slice(0, calc.start) + setAttr(xml.slice(calc.start, calc.end), 'fullCalcOnLoad', '1') + xml.slice(calc.end);
    else {
      const before = wbk.wb.kids.find((k) => k.uri === S && CALC_BEFORE.includes(k.local));
      const at = before ? before.start : wbk.wb.close;
      xml = `${xml.slice(0, at)}<${qn(wbk.prefix, 'calcPr')} fullCalcOnLoad="1"/>${xml.slice(at)}`;
    }
    if (xml !== wbk.xml) pkg.set(wbk.part, xml);
  }
}

export { unesc };
