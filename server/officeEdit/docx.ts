// Office 编辑：Word（.docx）。只处理主文档部件的 w:body：段落文字、表格格子里的段落。
// 页眉页脚、脚注、批注内容、文本框里的文字第一版不显示（文本框在图形里，算原子）。
import { ATOM, MAX_PARA_CHARS, MAX_PARA_TEXTS, type CellBlock, type DocBlock, type DocxModel, type LockReason, type ParaEdit, type TableCell, type TextPara } from '../../shared/officeEdit.ts';
import { patchFragment, patchPara, stripFragment, type Dialect, type ParaInfo, type Piece, type Run } from './paras.ts';
import { OfficeError, type Pkg } from './zip.ts';
import { applySplices, attr, dropAttrs, type El, escText, find, is, kid, NS, prefixOf, qn, scan, setAttr, type Splice, textOf } from './xml.ts';

const W = NS.W;
/** 界面上最多显示多少段（保存时整个文档都认） */
export const MAX_SHOWN = 5000;

interface StyleInfo { name: string; basedOn?: string; next?: string; list: boolean }
export interface DocxPara { id: string; el: El; info: ParaInfo; tp: TextPara; inCell: boolean }
export interface DocxDoc { part: string; xml: string; root: El; paras: DocxPara[]; model: DocxModel; styles: Map<string, StyleInfo>; defaultStyle?: string; w: string }

const TRACK = new Set(['ins', 'del', 'moveFrom', 'moveTo']);
const ZERO = new Set(['bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd', 'permStart', 'permEnd', 'proofErr',
  'moveFromRangeStart', 'moveFromRangeEnd', 'moveToRangeStart', 'moveToRangeEnd', 'customXmlInsRangeStart', 'customXmlInsRangeEnd',
  'customXmlDelRangeStart', 'customXmlDelRangeEnd', 'customXmlMoveFromRangeStart', 'customXmlMoveFromRangeEnd', 'customXmlMoveToRangeStart', 'customXmlMoveToRangeEnd']);
/** 有这些后代的未知元素算原子（里面有文字或图形） */
const hasContent = (e: El) => !!find(e, (k) => (k.uri === W && ['t', 'drawing', 'pict', 'object', 'sym', 'tab', 'br'].includes(k.local)) || k.uri === NS.M);

// ---------- 读段落 ----------

interface FieldState { depth: number }

/** 段落 → 片段。field：跨段落的复杂域状态（按文档顺序传下去） */
export function wordPara(xml: string, p: El, field: FieldState = { depth: 0 }, forceLock?: LockReason): ParaInfo {
  const pieces: Piece[] = [];
  const runs: Run[] = [];
  let lock: LockReason | undefined = forceLock;
  const startDepth = field.depth;
  let group: { first: El; last: El; startDepth: number } | null = null;
  const fieldText: string[] = [];

  const closeGroup = () => {
    if (!group) return;
    if (group.first.parent !== group.last.parent) lock ??= 'field';
    const run: Run = { el: group.first, kind: 'frozen', start: group.first.start, stop: group.last.stop };
    runs.push(run);
    pieces.push({ ch: ATOM, atom: true, run });
    group = null;
  };
  const frozen = (el: El) => {
    const run: Run = { el, kind: 'frozen', start: el.start, stop: el.stop };
    runs.push(run);
    pieces.push({ ch: ATOM, atom: true, run });
    for (const t of findAllW(el, 't')) fieldText.push(textOf(xml, t));
  };

  const handleRun = (r: El) => {
    // 复杂域：begin … end 之间的 run 合成一个原子（跨段的整段锁定）
    const chars = r.kids.filter((k) => is(k, W, 'fldChar'));
    const inField = field.depth > 0 || chars.length > 0;
    if (inField) {
      for (const t of r.kids) if (is(t, W, 't')) fieldText.push(textOf(xml, t));
      if (field.depth === 0 && startDepth === 0 && !group) group = { first: r, last: r, startDepth: 0 };
      if (group) group.last = r;
      for (const c of chars) {
        const ty = attr(c, 'fldCharType', W);
        if (ty === 'begin') field.depth++;
        else if (ty === 'end') field.depth = Math.max(0, field.depth - 1);
      }
      if (field.depth === 0) closeGroup();
      return;
    }
    const run: Run = { el: r, kind: 'text', start: r.start, stop: r.stop };
    runs.push(run);
    for (const c of r.kids) {
      if (c.uri !== W) { pieces.push({ ch: ATOM, atom: true, run, raw: xml.slice(c.start, c.stop) }); continue; }
      switch (c.local) {
        case 'rPr': case 'lastRenderedPageBreak': break;
        case 't': {
          if (c.cdata) lock ??= 'damaged';
          const s = textOf(xml, c);
          fieldText.push(s);
          if (s.includes(ATOM)) lock ??= 'damaged';
          for (const ch of s) pieces.push({ ch, atom: false, run });
          break;
        }
        case 'tab': pieces.push({ ch: '\t', atom: false, run }); fieldText.push('\t'); break;
        case 'cr': pieces.push({ ch: '\n', atom: false, run }); fieldText.push('\n'); break;
        case 'br': {
          const ty = attr(c, 'type', W);
          if (!ty || ty === 'textWrapping') { pieces.push({ ch: '\n', atom: false, run }); fieldText.push('\n'); }
          else pieces.push({ ch: ATOM, atom: true, run, raw: xml.slice(c.start, c.stop) });
          break;
        }
        case 'noBreakHyphen': pieces.push({ ch: '‑', atom: false, run }); break;
        case 'softHyphen': pieces.push({ ch: '­', atom: false, run }); break;
        default: pieces.push({ ch: ATOM, atom: true, run, raw: xml.slice(c.start, c.stop) });
      }
    }
  };

  const walk = (box: El) => {
    for (const k of box.kids) {
      if (k.uri === W) {
        if (k.local === 'pPr') continue;
        if (k.local === 'r') { handleRun(k); continue; }
        if (k.local === 'hyperlink' || k.local === 'smartTag' || k.local === 'customXml') { walk(k); continue; }
        if (k.local === 'sdt') {
          const pr = kid(k, W, 'sdtPr');
          if (pr && (kid(pr, W, 'dataBinding') || kid(pr, W, 'showingPlcHdr'))) lock ??= 'content-control';
          const c = kid(k, W, 'sdtContent');
          if (c) walk(c);
          continue;
        }
        if (TRACK.has(k.local)) { lock ??= 'tracked'; walk(k); continue; }
        if (ZERO.has(k.local)) continue;
        if (k.local === 'fldSimple') { if (field.depth > 0) continue; frozen(k); continue; }
      }
      if (k.uri === NS.M && (k.local === 'oMath' || k.local === 'oMathPara')) { frozen(k); continue; }
      if (k.uri === NS.MC && k.local === 'AlternateContent') { frozen(k); continue; }
      if (hasContent(k)) { if (field.depth === 0) frozen(k); continue; }
      // 其他零宽元素原样留在原位
    }
  };
  walk(p);
  if (group) { lock ??= 'field'; closeGroup(); }
  if (startDepth > 0 || field.depth > 0) lock ??= 'field';
  // 修订记号也可能在段落标记上（w:pPr/w:rPr/w:ins）
  const pPr = kid(p, W, 'pPr');
  if (pPr && find(pPr, (e) => e.uri === W && TRACK.has(e.local))) lock ??= 'tracked';
  if (pieces.length > MAX_PARA_CHARS) lock ??= 'too-long';

  const text = lock === 'field' ? fieldText.join('') : pieces.map((x) => x.ch).join('');
  // 新 run 的格式：段落标记的格式（去掉修订记号）
  const markRPr = pPr ? kid(pPr, W, 'rPr') : undefined;
  let newRPr = '';
  if (markRPr) {
    const frag = xml.slice(markRPr.start, markRPr.stop);
    newRPr = stripFragment(frag, markRPr.parent!.ns, (e) => e.uri === W && (TRACK.has(e.local) || e.local === 'rPrChange'));
  }
  return {
    el: p, pieces, runs, text, lock, newRPr,
    emptyAt: p.selfClosing ? -1 : pPr ? pPr.stop : p.end,
    atoms: pieces.filter((x) => x.atom).length,
  };
}

function findAllW(el: El, local: string): El[] {
  const out: El[] = [];
  const walk = (e: El) => { for (const k of e.kids) { if (is(k, W, local)) out.push(k); walk(k); } };
  walk(el);
  return out;
}

// ---------- 生成 ----------

function wordContent(w: string, pieces: Piece[]): string {
  let s = '', buf = '';
  const flush = () => { if (buf) { s += `<${qn(w, 't')}${/^\s|\s$/.test(buf) ? ' xml:space="preserve"' : ''}>${escText(buf)}</${qn(w, 't')}>`; buf = ''; } };
  for (const x of pieces) {
    if (x.atom) { flush(); s += x.raw ?? ''; continue; }
    switch (x.ch) {
      case '\t': flush(); s += `<${qn(w, 'tab')}/>`; break;
      case '\n': flush(); s += `<${qn(w, 'br')}/>`; break;
      case '‑': flush(); s += `<${qn(w, 'noBreakHyphen')}/>`; break;
      case '­': flush(); s += `<${qn(w, 'softHyphen')}/>`; break;
      default: buf += x.ch;
    }
  }
  flush();
  return s;
}

export function wordDialect(w: string): Dialect {
  const rPrOf = (xml: string, run: Run) => {
    if (run.kind !== 'text') return '';
    const r = kid(run.el, W, 'rPr');
    return r ? xml.slice(r.start, r.stop) : '';
  };
  return {
    rPrOf,
    rewrite(xml, run, pieces) {
      if (!pieces.length) return '';
      if (run.kind !== 'text') return xml.slice(run.start, run.stop);
      const el = run.el;
      const open = el.selfClosing ? xml.slice(el.start, el.end).replace(/\s*\/>$/, '>') : xml.slice(el.start, el.end);
      return `${open}${rPrOf(xml, run)}${wordContent(w, pieces)}</${el.name}>`;
    },
    newRun(rPr, pieces) {
      if (!pieces.length) return '';
      return `<${qn(w, 'r')}>${rPr}${wordContent(w, pieces)}</${qn(w, 'r')}>`;
    },
  };
}

// ---------- 读整个文档 ----------

async function readStyles(pkg: Pkg, part: string): Promise<{ map: Map<string, StyleInfo>; def?: string }> {
  const map = new Map<string, StyleInfo>();
  let def: string | undefined;
  const rels = await pkg.rels(part);
  const sp = [...rels.values()].find((r) => r.type.endsWith('/styles') && !r.external);
  if (!sp || !pkg.has(sp.target)) return { map };
  let root: El;
  try { root = (await pkg.xml(sp.target)).root; } catch { return { map }; }
  const styles = root.kids.find((k) => is(k, W, 'styles'));
  for (const s of styles?.kids ?? []) {
    if (!is(s, W, 'style') || attr(s, 'type', W) !== 'paragraph') continue;
    const id = attr(s, 'styleId', W) ?? '';
    const ppr = kid(s, W, 'pPr');
    map.set(id, {
      name: (attr(kid(s, W, 'name'), 'val', W) ?? id).toLowerCase(),
      basedOn: attr(kid(s, W, 'basedOn'), 'val', W),
      next: attr(kid(s, W, 'next'), 'val', W),
      list: !!(ppr && kid(ppr, W, 'numPr')),
    });
    if (attr(s, 'default', W) === '1' || attr(s, 'default', W) === 'true') def = id;
  }
  return { map, def };
}

function lookOf(styles: Map<string, StyleInfo>, id: string | undefined): { look?: TextPara['look']; list: boolean } {
  let list = false;
  for (let i = 0, cur = id; cur && i < 6; i++) {
    const s = styles.get(cur);
    if (!s) break;
    list ||= s.list;
    if (s.name === 'title') return { look: 'title', list };
    if (s.name === 'subtitle') return { look: 'subtitle', list };
    const h = /^heading (\d)$/.exec(s.name);
    if (h) return { look: (`h${Math.min(4, Number(h[1]))}`) as TextPara['look'], list };
    if (s.name === 'quote' || s.name === 'intense quote') return { look: 'quote', list };
    cur = s.basedOn;
  }
  return { list };
}

function objectWhat(p: El): 'image' | 'chart' | 'equation' | 'toc' | 'other' {
  if (find(p, (e) => e.local === 'graphicData' && /chart/.test(attr(e, 'uri') ?? ''))) return 'chart';
  if (find(p, (e) => e.uri === W && (e.local === 'drawing' || e.local === 'pict'))) return 'image';
  if (find(p, (e) => e.uri === NS.M)) return 'equation';
  return 'other';
}

/** 读主文档：段落（按文档顺序编号 p0、p1…）和给界面的模型 */
export async function readDocx(pkg: Pkg): Promise<DocxDoc> {
  const part = pkg.main;
  const { xml, root } = await pkg.xml(part);
  const doc = root.kids.find((k) => is(k, W, 'document'));
  const body = doc && kid(doc, W, 'body');
  if (!body) throw new OfficeError('damaged');
  const { map: styles, def } = await readStyles(pkg, part);
  const paras: DocxPara[] = [];
  const field: FieldState = { depth: 0 };
  let hasAtoms = false;
  const w = prefixOf(doc!, W) ?? 'w';

  const para = (p: El, inCell: boolean, forceLock?: LockReason): DocxPara => {
    const info = wordPara(xml, p, field, forceLock);
    const pPr = kid(p, W, 'pPr');
    const styleId = attr(kid(pPr, W, 'pStyle'), 'val', W) ?? def;
    const { look, list } = lookOf(styles, styleId);
    const jc = attr(kid(pPr, W, 'jc'), 'val', W);
    const isList = list || !!kid(pPr, W, 'numPr');
    const siblings = p.parent!.kids.filter((k) => is(k, W, 'p')).length;
    // 删掉后容器的最后一块不能是表格（Word 要求表格格子以段落结尾，否则说文件有问题要修复）
    const blocks = p.parent!.kids.filter((k) => k.uri === W && BLOCK.has(k.local));
    const at = blocks.indexOf(p);
    const lastOk = at < blocks.length - 1 || (at > 0 && is(blocks[at - 1], W, 'p'));
    const simple = info.atoms === 0 && !info.lock && !(pPr && kid(pPr, W, 'sectPr'))
      && p.kids.every((k) => is(k, W, 'pPr') || is(k, W, 'proofErr') || (is(k, W, 'r') && k.kids.every((c) => c.uri === W && ['rPr', 't', 'tab', 'br', 'cr', 'lastRenderedPageBreak'].includes(c.local))));
    const tp: TextPara = {
      id: `p${paras.length}`, text: info.text,
      ...(isList ? { look: 'list' as const } : look ? { look } : {}),
      ...(jc === 'center' ? { align: 'center' as const } : jc === 'right' || jc === 'end' ? { align: 'right' as const } : {}),
      ...(info.lock ? { lock: info.lock } : {}),
      canDelete: simple && siblings > 1 && lastOk,
    };
    if (info.atoms) hasAtoms = true;
    const rec = { id: tp.id, el: p, info, tp, inCell };
    paras.push(rec);
    return rec;
  };

  const blocks: DocBlock[] = [];
  let shown = 0;
  // 格子里的段落和嵌套表格（按顺序）；嵌套表格单独成块，拆段、合并不会跨过表格
  const cellBlocks = (box: El, lock: LockReason | undefined, out: CellBlock[]) => {
    for (const k of box.kids) {
      if (is(k, W, 'p')) out.push({ t: 'p', p: para(k, true, lock).tp });
      else if (is(k, W, 'tbl')) out.push(table(k, lock) as CellBlock);
      else if (is(k, W, 'sdt')) { const c = kid(k, W, 'sdtContent'); if (c) cellBlocks(c, lock ?? sdtLock(k), out); }
      else if (is(k, W, 'customXml')) cellBlocks(k, lock, out);
    }
  };
  const table = (tbl: El, lock: LockReason | undefined): DocBlock => {
    const rows: { cells: TableCell[] }[] = [];
    for (const tr of rowsOf(tbl)) {
      const cells: TableCell[] = [];
      for (const tc of cellsOf(tr)) {
        const pr = kid(tc, W, 'tcPr');
        const span = Number(attr(kid(pr, W, 'gridSpan'), 'val', W) ?? 1) || 1;
        const vm = kid(pr, W, 'vMerge');
        const bl: CellBlock[] = [];
        cellBlocks(tc, lock, bl);
        const out = bl.flatMap((b) => (b.t === 'p' ? [b.p] : []));
        shown += out.length;
        if (vm && attr(vm, 'val', W) !== 'restart') cells.push({ merged: true, ...(span > 1 ? { span } : {}) });
        else cells.push({ paras: out, ...(span > 1 ? { span } : {}), ...(bl.some((b) => b.t === 'table') ? { blocks: bl } : {}) });
      }
      rows.push({ cells });
    }
    return { t: 'table', rows };
  };
  const walk = (box: El, lock: LockReason | undefined) => {
    for (const k of box.kids) {
      const visible = shown < MAX_SHOWN;
      if (is(k, W, 'p')) {
        const rec = para(k, false, lock);
        if (!visible) continue;
        shown++;
        const allAtoms = rec.info.pieces.length > 0 && rec.info.pieces.every((x) => x.atom || x.ch === '\n');
        blocks.push(allAtoms && !rec.info.lock && rec.info.atoms ? { t: 'object', what: objectWhat(k) } : { t: 'p', p: rec.tp });
      } else if (is(k, W, 'tbl')) {
        const b = table(k, lock);
        if (visible) blocks.push(b);
      } else if (is(k, W, 'sdt')) {
        const c = kid(k, W, 'sdtContent');
        if (c) walk(c, lock ?? sdtLock(k));
      } else if (is(k, W, 'customXml')) walk(k, lock);
      else if (is(k, W, 'altChunk') && visible) blocks.push({ t: 'object', what: 'other' });
    }
  };
  walk(body, undefined);
  const model: DocxModel = { kind: 'docx', blocks, truncated: Math.max(0, paras.length - shown), hasAtoms };
  return { part, xml, root, paras, model, styles, defaultStyle: def, w };
}

const sdtLock = (sdt: El): LockReason | undefined => {
  const pr = kid(sdt, W, 'sdtPr');
  return pr && (kid(pr, W, 'dataBinding') || kid(pr, W, 'showingPlcHdr')) ? 'content-control' : undefined;
};
function rowsOf(tbl: El): El[] {
  const out: El[] = [];
  const walk = (e: El) => { for (const k of e.kids) { if (is(k, W, 'tr')) out.push(k); else if (is(k, W, 'sdt')) { const c = kid(k, W, 'sdtContent'); if (c) walk(c); } else if (is(k, W, 'customXml')) walk(k); } };
  walk(tbl);
  return out;
}
function cellsOf(tr: El): El[] {
  const out: El[] = [];
  const walk = (e: El) => { for (const k of e.kids) { if (is(k, W, 'tc')) out.push(k); else if (is(k, W, 'sdt')) { const c = kid(k, W, 'sdtContent'); if (c) walk(c); } else if (is(k, W, 'customXml')) walk(k); } };
  walk(tr);
  return out;
}

// ---------- 改 ----------

/** 块级元素（段落、表格和包着它们的容器） */
const BLOCK = new Set(['p', 'tbl', 'sdt', 'customXml', 'altChunk']);
const CLEAN_P = new Set(['bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd', 'permStart', 'permEnd', 'sectPr', 'pPrChange', 'rPrChange', ...TRACK]);

/** 复制段落用于新段：去掉书签、批注范围和引用、权限范围、分节符、修订记号，以及 w14:paraId / w14:textId */
function cleanCopy(xml: string, p: El): string {
  const frag = xml.slice(p.start, p.stop);
  // 内容控件的 w:id 也去掉（两个控件同一个 id 会让 Word 修复文档；没有 id 时 Word 自己分配）
  let out = stripFragment(frag, p.parent!.ns, (e) => (e.uri === W && CLEAN_P.has(e.local))
    || (is(e, W, 'r') && !!kid(e, W, 'commentReference')) || (is(e, W, 'id') && is(e.parent, W, 'sdtPr')));
  const end = out.indexOf('>') + 1;
  out = dropAttrs(out.slice(0, end), paraIdAttrs(out.slice(0, end))) + out.slice(end);
  return out;
}
/** 段落开始标签上的 w14:paraId / w14:textId（重复的 paraId 会让 Word 修复文档） */
function paraIdAttrs(startTag: string): string[] {
  return [...startTag.matchAll(/\s([\w.-]+):(paraId|textId)\s*=/g)].map((m) => `${m[1]}:${m[2]}`);
}

/** 新开的一段（段末回车，或原段落有原子时）：段落格式照搬（标题换成它的“下一段”样式），一个 run */
function freshPara(doc: DocxDoc, rec: DocxPara, text: string, endAppend: boolean): string {
  const { xml } = doc;
  const p = rec.el;
  const w = doc.w;
  const startTag = xml.slice(p.start, p.end).replace(/\s*\/>$/, '>');
  const open = dropAttrs(startTag, paraIdAttrs(startTag));
  const pPr = kid(p, W, 'pPr');
  let pPrXml = pPr ? stripFragment(xml.slice(pPr.start, pPr.stop), p.ns, (e) => e.uri === W && (CLEAN_P.has(e.local))) : '';
  if (pPr && endAppend) {
    const cur = attr(kid(pPr, W, 'pStyle'), 'val', W);
    const next = cur ? doc.styles.get(cur)?.next : undefined;
    if (cur && next && next !== cur) {
      const r = scan(pPrXml, p.ns);
      const ps = find(r, (e) => is(e, W, 'pStyle'));
      if (ps) {
        const tag = pPrXml.slice(ps.start, ps.end);
        pPrXml = pPrXml.slice(0, ps.start) + setAttr(tag, qn(ps.prefix, 'val'), next) + pPrXml.slice(ps.end);
      }
    }
  }
  const lastText = [...rec.info.runs].reverse().find((r) => r.kind === 'text');
  const runRPr = lastText ? wordDialect(w).rPrOf(xml, lastText) : '';
  // 复制来的格式去掉修订记号（w:rPrChange 带 w:id，重复了 Word 会修复文档）
  const rPr = runRPr ? stripFragment(runRPr, lastText!.el.ns, (e) => e.uri === W && (TRACK.has(e.local) || e.local === 'rPrChange')) : rec.info.newRPr;
  const clean = text ? wordDialect(w).newRun(rPr, [...text].map((ch) => ({ ch, atom: false, run: null as unknown as Run }))) : '';
  return `${open}${pPrXml}${clean}</${p.name}>`;
}

/** 一条修改 → 拼接位置 */
export function docxEditSplices(doc: DocxDoc, rec: DocxPara, e: ParaEdit): Splice[] {
  const { xml } = doc;
  const d = wordDialect(doc.w);
  if (!e.texts.length) {
    if (!rec.tp.canDelete) throw new OfficeError('locked', 400, { id: rec.id, reason: 'cant-delete' });
    return [[rec.el.start, rec.el.stop, '']];
  }
  if (e.texts.length > MAX_PARA_TEXTS) throw new OfficeError('bad-request');
  const sp = patchPara(xml, rec.info, e.texts[0], d);
  if (e.texts.length > 1) {
    const endAppend = e.texts[0] === rec.info.text;
    const extra: string[] = [];
    for (const t of e.texts.slice(1)) {
      if (t.includes(ATOM)) throw new OfficeError('atom-changed');
      if (endAppend || rec.info.atoms > 0) extra.push(freshPara(doc, rec, t, endAppend));
      else extra.push(patchFragment(cleanCopy(xml, rec.el), rec.el.parent!.ns, (x, p) => wordPara(x, p), t, d));
    }
    // 分节符在原段落上：挪到拆出来的最后一段（和 Word 一样），新段落留在本节
    const sect = kid(kid(rec.el, W, 'pPr'), W, 'sectPr');
    if (sect) {
      sp.push([sect.start, sect.stop, '']);
      extra[extra.length - 1] = withSectPr(extra[extra.length - 1], xml.slice(sect.start, sect.stop), rec.el.parent!.ns, doc.w);
    }
    sp.push([rec.el.stop, rec.el.stop, extra.join('')]);
  }
  return sp;
}

/** 段落（文字）的 pPr 末尾放进分节符 */
function withSectPr(pXml: string, sectXml: string, ns: Map<string, string>, w: string): string {
  const p = scan(pXml, ns).kids[0];
  const pPr = kid(p, W, 'pPr');
  if (!pPr) return `${pXml.slice(0, p.end)}<${qn(w, 'pPr')}>${sectXml}</${qn(w, 'pPr')}>${pXml.slice(p.end)}`;
  if (pPr.selfClosing) return `${pXml.slice(0, pPr.start)}${pXml.slice(pPr.start, pPr.end).replace(/\s*\/>$/, '>')}${sectXml}</${pPr.name}>${pXml.slice(pPr.stop)}`;
  return pXml.slice(0, pPr.close) + sectXml + pXml.slice(pPr.close);
}

export function applyDocx(doc: DocxDoc, splices: Splice[]): string {
  return applySplices(doc.xml, splices);
}
