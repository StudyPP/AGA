// Office 编辑插件：前后端共用的类型和纯函数（文字差分、单元格输入解析、公式前缀、日期序号）。
// 服务端在 server/officeEdit/ 里解析和打补丁；界面在 web/src/plugins/office/ 里显示和收集修改。

/** 能编辑的扩展名（旧格式 .doc/.ppt/.xls 和 OpenDocument 只能预览） */
export const OFFICE_EDIT_EXTS = ['docx', 'pptx', 'xlsx', 'xlsm'] as const;
/** 文件上限：和附件一样 30 MB */
export const OFFICE_EDIT_MAX = 30 * 1024 * 1024;
/** 图片、页码、域等“原子”在文字里的占位符（不能删、不能新加） */
export const ATOM = '￼';

export type LockReason =
  | 'tracked' | 'field' | 'content-control' | 'too-long' | 'damaged'
  | 'merged' | 'shared-formula' | 'array-formula' | 'spill' | 'rich-value' | 'table-header' | 'pivot' | 'protected';
/** 整个文件不能在这里改：签了名（改了签名就失效）、设了保护或修改密码、Word 开着修订（这里的修改不会留下修订记录） */
export type ReadOnlyReason = 'signed' | 'protected' | 'track-changes';

/** 一个可以改文字的段落（Word 段落、幻灯片文本框里的段落、表格格子里的段落） */
export interface TextPara {
  id: string;
  /** 原子用 U+FFFC 表示；段内换行是 \n，制表符是 \t */
  text: string;
  /** 只用于界面上大致的样子 */
  look?: 'title' | 'subtitle' | 'h1' | 'h2' | 'h3' | 'h4' | 'list' | 'quote';
  align?: 'center' | 'right';
  /** 有就整段只读 */
  lock?: LockReason;
  /** 能不能删掉 / 和上一段合并 */
  canDelete: boolean;
}

/** 格子里的段落；blocks 只在格子里有嵌套表格时才有（按顺序：段落和嵌套表格），这时 paras 只是格子自己的段落 */
export type TableCell = { paras: TextPara[]; span?: number; blocks?: CellBlock[] } | { merged: true; span?: number };
export interface TableRows { rows: { cells: TableCell[] }[] }
export type CellBlock = { t: 'p'; p: TextPara } | ({ t: 'table' } & TableRows);

export type DocBlock =
  | { t: 'p'; p: TextPara }
  | ({ t: 'table' } & TableRows)
  | { t: 'object'; what: 'image' | 'chart' | 'equation' | 'toc' | 'other' };

export interface DocxModel { kind: 'docx'; blocks: DocBlock[]; truncated: number; hasAtoms: boolean; readOnly?: ReadOnlyReason }

export interface SlideBox {
  id: string;
  label: 'title' | 'subtitle' | 'body' | 'text' | 'table' | 'notes';
  paras?: TextPara[];
  table?: TableRows;
}
export interface SlideModel { n: number; hidden: boolean; title: string; boxes: SlideBox[]; skipped: number }
export interface PptxModel { kind: 'pptx'; slides: SlideModel[]; hasAtoms: boolean; truncated: number; readOnly?: ReadOnlyReason }

export interface XlsxCell {
  /** 原始值（日期是序号） */
  v?: string | number | boolean;
  t: 's' | 'n' | 'b' | 'e' | 'f' | 'empty';
  /** 公式（去掉 _xlfn. 前缀后给人看） */
  f?: string;
  /** 数字格式代码（界面用 SSF 显示） */
  fmt?: string;
  /** 编辑框里的初始文字：公式 "=..."、日期 "2024-01-05"、其他是值 */
  edit: string;
  lock?: LockReason;
}
export interface SheetWindow {
  idx: number;
  rows: number;
  cols: number;
  cells: Record<string, XlsxCell>;
  merges: string[];
  /** 没有写在 cells 里的锁定区域（数组公式、透视表、表格标题行）：空格子也锁 */
  lockedRanges: { ref: string; reason: LockReason }[];
  /** 空格子能不能填（行或格子省略了位置时不能） */
  canAdd: boolean;
  truncated: boolean;
  /** 空格子的数字格式（按列；没有时为常规）：日期列里输入日期要按日期存 */
  colFmt?: Record<number, string>;
  /** 工作表有保护：cells 里没有的位置都不能填 */
  protect?: boolean;
}
export interface XlsxModel {
  kind: 'xlsx';
  sheets: { name: string; hidden: boolean; editable: boolean }[];
  date1904: boolean;
  hasFormulas: boolean;
  sheet: SheetWindow;
  readOnly?: ReadOnlyReason;
}
export type OfficeModel = DocxModel | PptxModel | XlsxModel;

export interface OfficeBase { sha256: string; size: number; mtime: number }
export type OfficeApp = 'word' | 'excel' | 'powerpoint' | 'libreoffice' | 'office';
export interface OfficeModelResponse { base: OfficeBase; model: OfficeModel; openIn?: OfficeApp }

/** Word / PowerPoint：这一段（按 id）变成 texts 这几段；[] = 删掉这段；texts[0] 是原段落本身 */
export interface ParaEdit { id: string; old: string; texts: string[] }
/** Excel：第 sheet 个工作表的 ref 格子填 input（用户输入的原文，解析在服务端做） */
export interface CellEdit { sheet: number; ref: string; old: string; input: string }
export type OfficeEdit = ParaEdit | CellEdit;
export const isCellEdit = (e: OfficeEdit): e is CellEdit => 'ref' in e;

export interface OfficeSaveRequest { path: string; base: string; edits: OfficeEdit[]; ignoreLock?: boolean }
export type OfficeWarning = 'recalc';
export interface OfficeSaveResult extends OfficeBase { backup: string; warnings: OfficeWarning[] }

export const MAX_EDITS = 10000;
export const MAX_PARA_TEXTS = 200;
export const MAX_PARA_CHARS = 20000;
export const MAX_CELL_TEXT = 32767;
export const MAX_FORMULA = 8192;

// ---------- 文字差分 ----------

const TOK = /\s+|[\p{L}\p{N}_]+|./gsu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** 切词：空白一段、字母数字一个词、中日韩文字每个字一个词、其他符号一个一个 */
export function tokens(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(TOK)) {
    const w = m[0];
    if (CJK.test(w)) for (const ch of w) out.push(ch); else out.push(w);
  }
  return out;
}

export interface Hunk { from: number; to: number; text: string }
const cpLen = (s: string) => { let n = 0; for (const _ of s) n++; return n; };

/** 只去掉公共前后缀的差分（太长时用） */
function affixHunks(a: string, b: string): Hunk[] {
  const A = [...a], B = [...b];
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  if (pre === A.length && pre === B.length) return [];
  return [{ from: pre, to: A.length - suf, text: B.slice(pre, B.length - suf).join('') }];
}

/**
 * 旧文字 → 新文字的若干段改动（码点偏移）：按词做 Myers 差分，只动真正改了的地方。
 * 太长（超过 MAX_PARA_CHARS 码点或差分步数太多）时退回前后缀差分
 */
export function textHunks(a: string, b: string, maxD = 2000): Hunk[] {
  if (a === b) return [];
  if (cpLen(a) > MAX_PARA_CHARS || cpLen(b) > MAX_PARA_CHARS) return affixHunks(a, b);
  const A = tokens(a), B = tokens(b), N = A.length, M = B.length;
  const V = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];
  let found = false;
  for (let d = 0; d <= N + M; d++) {
    if (d > maxD) return affixHunks(a, b);
    trace.push(new Map(V));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && (V.get(k - 1) ?? -1) < (V.get(k + 1) ?? -1))) ? (V.get(k + 1) ?? 0) : (V.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V.set(k, x);
      if (x >= N && y >= M) { found = true; break; }
    }
    if (found) break;
  }
  // 回溯成编辑脚本
  const ops: ['=' | '+' | '-', string][] = [];
  let x = N, y = M;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const Vd = trace[d], k = x - y;
    const pk = (k === -d || (k !== d && (Vd.get(k - 1) ?? -1) < (Vd.get(k + 1) ?? -1))) ? k + 1 : k - 1;
    const px = Vd.get(pk) ?? 0, py = px - pk;
    while (x > px && y > py) { ops.push(['=', A[x - 1]]); x--; y--; }
    if (d > 0) { if (x === px) ops.push(['+', B[y - 1]]); else ops.push(['-', A[x - 1]]); }
    x = px; y = py;
  }
  ops.reverse();
  const out: Hunk[] = [];
  let pos = 0;
  let cur: Hunk | null = null;
  for (const [op, t] of ops) {
    const n = cpLen(t);
    if (op === '=') { if (cur) { out.push(cur); cur = null; } pos += n; continue; }
    cur ??= { from: pos, to: pos, text: '' };
    if (op === '-') { cur.to += n; pos += n; } else cur.text += t;
  }
  if (cur) out.push(cur);
  // 每段再去掉字符级的公共前后缀：一个词被拆在几个 run 里（Hel + lo）时，只改真正变了的那个字
  const A2 = [...a];
  return out.flatMap((h) => {
    const del = A2.slice(h.from, h.to), ins = [...h.text];
    let p = 0;
    while (p < del.length && p < ins.length && del[p] === ins[p]) p++;
    let q = 0;
    while (q < del.length - p && q < ins.length - p && del[del.length - 1 - q] === ins[ins.length - 1 - q]) q++;
    const r = { from: h.from + p, to: h.to - q, text: ins.slice(p, ins.length - q).join('') };
    return r.from === r.to && !r.text ? [] : [r];
  });
}

// ---------- Excel：单元格地址 ----------

export function colName(i: number): string {
  let s = '';
  i++;
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
  return s;
}
export function colIndex(s: string): number {
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
/** "B5" → { r: 4, c: 1 }（从 0 开始）；不合法时 null */
export function parseRef(ref: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref);
  if (!m) return null;
  const c = colIndex(m[1]), r = Number(m[2]) - 1;
  if (c < 0 || c > 16383 || r < 0 || r > 1048575) return null;
  return { r, c };
}
export const makeRef = (r: number, c: number) => `${colName(c)}${r + 1}`;
export function parseRange(ref: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const [a, b] = ref.split(':');
  const p = parseRef(a), q = b ? parseRef(b) : p;
  if (!p || !q) return null;
  return { r1: Math.min(p.r, q.r), c1: Math.min(p.c, q.c), r2: Math.max(p.r, q.r), c2: Math.max(p.c, q.c) };
}
export const inRange = (g: { r1: number; c1: number; r2: number; c2: number }, r: number, c: number) => r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2;

// ---------- Excel：数字格式 ----------

/** 内置数字格式（和 SheetJS SSF 的表一致；中文 Excel 的 27–36、50–58 是日期） */
export const BUILTIN_FMT: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yy h:mm',
  37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
  27: 'yyyy"年"m"月"', 28: 'm"月"d"日"', 29: 'm"月"d"日"', 30: 'm-d-yy', 31: 'yyyy"年"m"月"d"日"', 32: 'h"时"mm"分"', 33: 'h"时"mm"分"ss"秒"',
  34: '上午/下午h"时"mm"分"', 35: '上午/下午h"时"mm"分"ss"秒"', 36: 'yyyy"年"m"月"', 50: 'yyyy"年"m"月"', 51: 'm"月"d"日"', 52: 'yyyy"年"m"月"',
  53: 'm"月"d"日"', 54: 'm"月"d"日"', 55: '上午/下午h"时"mm"分"', 56: '上午/下午h"时"mm"分"ss"秒"', 57: 'yyyy"年"m"月"', 58: 'm"月"d"日"',
};

/** 格式是不是日期 / 时间（去掉引号里的文字、颜色、条件后看有没有 y m d h s） */
export function isDateFmt(fmt: string | undefined): boolean {
  if (!fmt || fmt === 'General' || fmt === '@') return false;
  const f = fmt.split(';')[0].replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[(?!h\]|m\]|s\])[^\]]*\]/gi, '');
  return /[ymdhs]/i.test(f) && !/^[#0.,%E+\- ?/]*$/.test(f);
}

// ---------- Excel：日期序号 ----------

const DAY = 86400000;
/** 日期 → Excel 序号；1900 体系要算上 Excel 的 1900-02-29 假日期 */
export function dateToSerial(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, date1904 = false): number {
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  if (date1904) return (t - Date.UTC(1904, 0, 1)) / DAY;
  let n = (t - Date.UTC(1899, 11, 31)) / DAY;
  if (t >= Date.UTC(1900, 2, 1)) n += 1;
  return n;
}
/** 序号 → 编辑框里的文字（YYYY-MM-DD[ HH:MM[:SS]]） */
export function serialToText(n: number, date1904 = false): string {
  let ms: number;
  if (date1904) ms = Date.UTC(1904, 0, 1) + n * DAY;
  else ms = Date.UTC(1899, 11, 31) + (n >= 61 ? n - 1 : n) * DAY;
  const dt = new Date(Math.round(ms / 1000) * 1000);
  const p = (x: number) => String(x).padStart(2, '0');
  const date = `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
  const h = dt.getUTCHours(), mi = dt.getUTCMinutes(), s = dt.getUTCSeconds();
  if (!h && !mi && !s) return date;
  return `${n < 1 ? '' : `${date} `}${p(h)}:${p(mi)}${s ? `:${p(s)}` : ''}`;
}

// ---------- Excel：公式 ----------

/**
 * Excel 2007 以后加的函数：文件里要写成 _xlfn.名字，否则 Excel 当成不认识的名字，显示 #NAME?。
 * 按 Microsoft 的 “_xlfn.” 函数列表（[MS-XLSX] 未来函数）
 */
export const XLFN = new Set(`
ACOT ACOTH AGGREGATE ARABIC BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR
CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T
COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL ECMA.CEILING ENCODEURL ERF.PRECISE ERFC.PRECISE EXPON.DIST
F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FILTERXML FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY
FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS HYPGEOM.DIST IFNA IFS
IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA ISO.CEILING ISOWEEKNUM LOGNORM.DIST LOGNORM.INV MAXIFS MINIFS
MODE.MULT MODE.SNGL MUNIT NEGBINOM.DIST NETWORKDAYS.INTL NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE PDURATION
PERCENTILE.EXC PERCENTILE.INC PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI POISSON.DIST QUARTILE.EXC QUARTILE.INC QUERYSTRING
RANK.AVG RANK.EQ RRI SEC SECH SHEET SHEETS SKEW.P STDEV.P STDEV.S SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST
TEXTJOIN UNICHAR UNICODE VAR.P VAR.S WEBSERVICE WEIBULL.DIST WORKDAY.INTL XOR Z.TEST
ANCHORARRAY ARRAYTOTEXT BYCOL BYROW CHOOSECOLS CHOOSEROWS DROP EXPAND FIELDVALUE FILTER GROUPBY HSTACK IMAGE ISOMITTED LAMBDA LET
MAKEARRAY MAP PERCENTOF PIVOTBY RANDARRAY REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST SCAN SEQUENCE SINGLE SORT SORTBY STOCKHISTORY
TAKE TEXTAFTER TEXTBEFORE TEXTSPLIT TOCOL TOROW TRIMRANGE UNIQUE VALUETOTEXT VSTACK WRAPCOLS WRAPROWS XLOOKUP XMATCH
`.trim().split(/\s+/));
/** 结果会溢出到多个格子的函数：需要动态数组元数据，第一版不允许在这里写入 */
// LET / LAMBDA 的参数名在文件里要加 _xlpm.，这里也不允许
export const SPILL_FUNCS = new Set(['FILTER', 'SORT', 'SORTBY', 'UNIQUE', 'SEQUENCE', 'RANDARRAY', 'TEXTSPLIT', 'VSTACK', 'HSTACK', 'TAKE', 'DROP',
  'CHOOSECOLS', 'CHOOSEROWS', 'TOCOL', 'TOROW', 'WRAPROWS', 'WRAPCOLS', 'EXPAND', 'MAKEARRAY', 'BYROW', 'BYCOL', 'MAP', 'SCAN',
  'LET', 'LAMBDA', 'REDUCE', 'ISOMITTED', 'GROUPBY', 'PIVOTBY', 'ANCHORARRAY', 'SINGLE', 'TRIMRANGE', 'REGEXEXTRACT', 'IMAGE', 'STOCKHISTORY', 'FIELDVALUE']);

/** 公式里的函数名（跳过字符串字面量），转大写 */
function mapFuncs(f: string, fn: (name: string) => string): string {
  let out = '';
  let i = 0;
  while (i < f.length) {
    const ch = f[i];
    if (ch === '"') {
      const j = f.indexOf('"', i + 1);
      // "" 是转义的引号
      let k = j;
      while (k >= 0 && f[k + 1] === '"') k = f.indexOf('"', k + 2);
      const end = k < 0 ? f.length : k + 1;
      out += f.slice(i, end); i = end; continue;
    }
    if (ch === "'") {
      const j = f.indexOf("'", i + 1);
      const end = j < 0 ? f.length : j + 1;
      out += f.slice(i, end); i = end; continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_.]*(?=\s*\()/.exec(f.slice(i));
    if (m && !/[A-Za-z0-9_.]/.test(f[i - 1] ?? '')) { out += fn(m[0]); i += m[0].length; continue; }
    out += ch; i++;
  }
  return out;
}
export const formulaFuncs = (f: string): string[] => { const out: string[] = []; mapFuncs(f, (n) => { out.push(n.toUpperCase()); return n; }); return out; };
/** 写进文件的公式：新函数加 _xlfn. */
export const formulaToFile = (f: string) => mapFuncs(f, (n) => (XLFN.has(n.toUpperCase()) ? `_xlfn.${n.toUpperCase()}` : n));
/** 给人看的公式：去掉 _xlfn. / _xlws. */
export const formulaFromFile = (f: string) => f.replace(/_xl(fn|ws)\./g, '');

/**
 * 公式写法有没有明显的问题（Excel 打开时会说文件损坏、要修复）：引号 / 括号不配对、
 * 分号当参数分隔符（只在 {数组} 里能用）、结尾是运算符、[@列] 这种只能在 Excel 里输入的简写、@ 运算符。不检查函数和引用是否存在
 */
export function formulaProblem(f: string): boolean {
  const stack: string[] = [];
  let last = '';
  for (let i = 0; i < f.length; i++) {
    const ch = f[i];
    if (ch === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= f.length) return true;
        if (f[j] === '"') { if (f[j + 1] === '"') { j += 2; continue; } break; }
        j++;
      }
      i = j; last = '"'; continue;
    }
    if (ch === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= f.length) return true;
        if (f[j] === "'") { if (f[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      i = j; last = "'"; continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      if (ch === '[' && (f[i + 1] === '@' || (f[i + 1] === ' ' && f[i + 2] === '@'))) return true;
      stack.push(ch);
    } else if (ch === ')' || ch === '}' || ch === ']') {
      const open = stack.pop();
      if (open !== { ')': '(', '}': '{', ']': '[' }[ch]) return true;
    } else if (ch === ';' && !stack.includes('{')) return true;
    else if (ch === '@' && !stack.includes('[')) return true;
    if (!/\s/.test(ch)) last = ch;
  }
  if (stack.length) return true;
  return /[-+*/^&=<>,(:]/.test(last);
}

// ---------- Excel：用户输入怎么解析 ----------

export type CellValue =
  | { t: 'empty' }
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'b'; v: boolean }
  | { t: 'f'; f: string };
export type CellParse = CellValue | { error: 'newFunc' | 'too-long' | 'bad-formula' };

/**
 * 编辑框里的文字 → 格子的值（服务端权威，界面用同一个函数预览）：
 * 空 → 清空；' 开头 → 文字；= 开头 → 公式；文本格式 → 文字；TRUE/FALSE；日期格式里的日期；数字（前导零、超过 15 位的除外）；其他是文字
 */
export function parseCellInput(input: string, fmt?: string, date1904 = false): CellParse {
  const s = input;
  if (s === '') return { t: 'empty' };
  if (s.startsWith("'")) return s.length - 1 > MAX_CELL_TEXT ? { error: 'too-long' } : { t: 's', v: s.slice(1) };
  if (s.startsWith('=') && s.length > 1) {
    const f = s.slice(1);
    if (f.length > MAX_FORMULA) return { error: 'too-long' };
    if (formulaFuncs(f).some((n) => SPILL_FUNCS.has(n.replace(/^_XLFN\.(_XLWS\.)?/, '')))) return { error: 'newFunc' };
    if (formulaProblem(f)) return { error: 'bad-formula' };
    return { t: 'f', f };
  }
  if (s.length > MAX_CELL_TEXT) return { error: 'too-long' };
  if (fmt === '@') return { t: 's', v: s };
  const tr = s.trim();
  if (/^(true|false)$/i.test(tr)) return { t: 'b', v: tr.toLowerCase() === 'true' };
  if (isDateFmt(fmt)) {
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(tr);
    if (m) {
      const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x ?? 0));
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (mo >= 1 && mo <= 12 && dt.getUTCDate() === d && h < 24 && mi < 60 && se < 60 && y >= (date1904 ? 1904 : 1900)) {
        return { t: 'n', v: dateToSerial(y, mo, d, h, mi, se, date1904) };
      }
    }
    const tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(tr);
    if (tm && Number(tm[1]) < 24 && Number(tm[2]) < 60 && Number(tm[3] ?? 0) < 60) {
      return { t: 'n', v: (Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3] ?? 0)) / 86400 };
    }
  }
  const num = parseNumber(tr);
  if (num !== null) return { t: 'n', v: num };
  return { t: 's', v: s };
}

function parseNumber(s: string): number | null {
  let t = s, pct = false;
  if (t.endsWith('%')) { pct = true; t = t.slice(0, -1).trim(); }
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t)) t = t.replace(/,/g, '');
  else if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t)) return null;
  const digits = t.replace(/^[+-]/, '').replace(/e.*$/i, '');
  // 有前导零的整数（007）、超过 15 位有效数字（身份证、卡号）当文字：Excel 会丢掉它们
  if (/^0\d/.test(digits) && !digits.includes('.')) return null;
  if (digits.replace('.', '').replace(/^0+/, '').length > 15) return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return pct ? n / 100 : n;
}

/** 格子现在的值放进编辑框时的文字；解析回来不是原值的文字前面加 '（例如文字 "123"） */
export function cellEditText(c: { t: XlsxCell['t']; v?: XlsxCell['v']; f?: string; fmt?: string }, date1904 = false): string {
  if (c.t === 'f') return `=${c.f ?? ''}`;
  if (c.t === 'empty' || c.v === undefined) return '';
  if (c.t === 'b') return c.v ? 'TRUE' : 'FALSE';
  if (c.t === 'n') {
    const n = Number(c.v);
    if (isDateFmt(c.fmt) && n >= 0 && n < 2958466) return serialToText(n, date1904);
    return String(n);
  }
  const s = String(c.v);
  if (c.t === 'e') return s;
  const back = parseCellInput(s, c.fmt, date1904);
  return 't' in back && back.t === 's' && back.v === s ? s : `'${s}`;
}
