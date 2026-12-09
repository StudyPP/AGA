// Office 编辑：PowerPoint（.pptx）。每页的文本框、占位符、表格格子里的文字，以及备注。
// 不做：版式、位置大小、字体颜色、图片、动画、母版里的文字、SmartArt、图表、加删幻灯片。
import { ATOM, MAX_PARA_CHARS, MAX_PARA_TEXTS, type ParaEdit, type PptxModel, type SlideBox, type SlideModel, type TableCell, type TextPara } from '../../shared/officeEdit.ts';
import { patchFragment, patchPara, type Dialect, type ParaInfo, type Piece, type Run } from './paras.ts';
import { OfficeError, type Pkg } from './zip.ts';
import { applySplices, attr, type El, escText, find, is, kid, NS, path, qn, type Splice, textOf } from './xml.ts';

const A = NS.A, P = NS.P;
export const MAX_SLIDES = 300;

export interface PptxPara { id: string; part: string; el: El; info: ParaInfo; tp: TextPara }
export interface PptxPart { part: string; xml: string; root: El; a: string }
export interface PptxDoc { parts: Map<string, PptxPart>; paras: PptxPara[]; model: PptxModel }

// ---------- 读段落 ----------

const hasText = (e: El) => !!find(e, (k) => is(k, A, 't'));

export function dmlPara(xml: string, p: El): ParaInfo {
  const pieces: Piece[] = [];
  const runs: Run[] = [];
  let lock: TextPara['lock'];
  let end: El | undefined;
  for (const k of p.kids) {
    if (is(k, A, 'pPr')) continue;
    if (is(k, A, 'endParaRPr')) { end = k; continue; }
    if (is(k, A, 'r')) {
      const run: Run = { el: k, kind: 'text', start: k.start, stop: k.stop };
      runs.push(run);
      const t = kid(k, A, 't');
      if (t) {
        if (t.cdata) lock ??= 'damaged';
        const s = textOf(xml, t);
        if (s.includes(ATOM)) lock ??= 'damaged';
        for (const ch of s) pieces.push({ ch: ch === '\r' ? '\n' : ch, atom: false, run });
      }
      continue;
    }
    if (is(k, A, 'br')) {
      const run: Run = { el: k, kind: 'br', start: k.start, stop: k.stop };
      runs.push(run);
      pieces.push({ ch: '\n', atom: false, run });
      continue;
    }
    if (is(k, A, 'fld') || hasText(k) || (k.uri === NS.MC && k.local === 'AlternateContent')) {
      const run: Run = { el: k, kind: 'frozen', start: k.start, stop: k.stop };
      runs.push(run);
      pieces.push({ ch: ATOM, atom: true, run });
    }
    // 其他（扩展）原样留在原位
  }
  if (pieces.length > MAX_PARA_CHARS) lock ??= 'too-long';
  let newRPr = '';
  if (end) {
    const raw = xml.slice(end.start, end.stop);
    newRPr = raw.replace(new RegExp(`^<${end.name}\\b`), `<${qn(end.prefix, 'rPr')}`).replace(new RegExp(`</${end.name}>$`), `</${qn(end.prefix, 'rPr')}>`);
  }
  return {
    el: p, pieces, runs, text: pieces.map((x) => x.ch).join(''), ...(lock ? { lock } : {}), newRPr,
    emptyAt: p.selfClosing ? -1 : end ? end.start : p.close,
    atoms: pieces.filter((x) => x.atom).length,
  };
}

export function dmlDialect(a: string): Dialect {
  const rPrOf = (xml: string, run: Run) => {
    if (run.kind === 'frozen') return '';
    const r = kid(run.el, A, 'rPr');
    return r ? xml.slice(r.start, r.stop) : '';
  };
  /** 文字 → a:r（段内换行拆成 a:br，DrawingML 的换行是段落级元素） */
  const gen = (open: string, close: string, rPr: string, pieces: Piece[]) => {
    const segs = pieces.map((x) => x.ch).join('').split('\n');
    let s = '';
    segs.forEach((seg, i) => {
      if (i > 0) s += rPr ? `<${qn(a, 'br')}>${rPr}</${qn(a, 'br')}>` : `<${qn(a, 'br')}/>`;
      if (seg) s += `${open}${rPr}<${qn(a, 't')}>${escText(seg)}</${qn(a, 't')}>${close}`;
    });
    return s;
  };
  return {
    rPrOf,
    rewrite(xml, run, pieces) {
      if (!pieces.length) return '';
      if (run.kind !== 'text') return xml.slice(run.start, run.stop);
      const el = run.el;
      const open = el.selfClosing ? xml.slice(el.start, el.end).replace(/\s*\/>$/, '>') : xml.slice(el.start, el.end);
      return gen(open, `</${el.name}>`, rPrOf(xml, run), pieces);
    },
    newRun(rPr, pieces) {
      return gen(`<${qn(a, 'r')}>`, `</${qn(a, 'r')}>`, rPr, pieces);
    },
  };
}

// ---------- 读整个演示文稿 ----------

function phOf(sp: El): { type?: string; isPh: boolean } {
  const nv = kid(sp, P, 'nvSpPr') ?? kid(sp, P, 'nvGraphicFramePr');
  const ph = nv && path(nv, P, 'nvPr', 'ph');
  return { type: ph ? attr(ph, 'type') ?? 'body' : undefined, isPh: !!ph };
}

export async function readPptx(pkg: Pkg): Promise<PptxDoc> {
  const { root: pres } = await pkg.xml(pkg.main);
  const presEl = pres.kids.find((k) => is(k, P, 'presentation'));
  if (!presEl) throw new OfficeError('damaged');
  const rels = await pkg.rels(pkg.main);
  const ids = kid(presEl, P, 'sldIdLst')?.kids.filter((k) => is(k, P, 'sldId')) ?? [];
  const parts = new Map<string, PptxPart>();
  const paras: PptxPara[] = [];
  const slides: SlideModel[] = [];
  let hasAtoms = false;

  const loadPart = async (part: string): Promise<PptxPart> => {
    const { xml, root } = await pkg.xml(part);
    const top = root.kids[0];
    const pp: PptxPart = { part, xml, root, a: [...(top?.ns ?? new Map()).entries()].find(([, u]) => u === A)?.[0] ?? 'a' };
    parts.set(part, pp);
    return pp;
  };

  const readBoxParas = (pp: PptxPart, txBody: El, idPrefix: string, counter: { n: number }): TextPara[] => {
    const all = txBody.kids.filter((k) => is(k, A, 'p'));
    return all.map((p) => {
      const info = dmlPara(pp.xml, p);
      const pPr = kid(p, A, 'pPr');
      const algn = attr(pPr, 'algn');
      const simple = info.atoms === 0 && !info.lock && p.kids.every((k) => k.uri === A && ['pPr', 'r', 'br', 'endParaRPr'].includes(k.local));
      const tp: TextPara = {
        id: `${idPrefix}:p${counter.n++}`, text: info.text,
        ...(algn === 'ctr' ? { align: 'center' as const } : algn === 'r' ? { align: 'right' as const } : {}),
        ...(info.lock ? { lock: info.lock } : {}),
        canDelete: simple && all.length > 1,
      };
      if (info.atoms) hasAtoms = true;
      paras.push({ id: tp.id, part: pp.part, el: p, info, tp });
      return tp;
    });
  };

  for (let i = 0; i < ids.length && i < MAX_SLIDES; i++) {
    const n = i + 1;
    const rel = rels.get(attr(ids[i], 'id', NS.R) ?? '');
    if (!rel || rel.external || !pkg.has(rel.target)) continue;
    const pp = await loadPart(rel.target);
    const sld = pp.root.kids.find((k) => is(k, P, 'sld'));
    const tree = sld && path(sld, P, 'cSld', 'spTree');
    const boxes: (SlideBox & { order: number })[] = [];
    let skipped = 0;
    const counter = { n: 0 };
    let bk = 0;
    const walk = (g: El) => {
      for (const k of g.kids) {
        if (is(k, P, 'sp')) {
          const { type } = phOf(k);
          if (type === 'dt' || type === 'ftr' || type === 'sldNum') continue;
          const tx = kid(k, P, 'txBody');
          if (!tx) continue;
          const label: SlideBox['label'] = type === 'title' || type === 'ctrTitle' ? 'title' : type === 'subTitle' ? 'subtitle' : type ? 'body' : 'text';
          boxes.push({ id: `s${n}:b${bk++}`, label, paras: readBoxParas(pp, tx, `s${n}`, counter), order: boxes.length });
        } else if (is(k, P, 'grpSp')) walk(k);
        else if (is(k, P, 'graphicFrame')) {
          const tbl = find(k, (e) => is(e, A, 'tbl'));
          if (!tbl) { skipped++; continue; }
          const rows: { cells: TableCell[] }[] = [];
          for (const tr of tbl.kids.filter((e) => is(e, A, 'tr'))) {
            const cells: TableCell[] = [];
            for (const tc of tr.kids.filter((e) => is(e, A, 'tc'))) {
              const span = Number(attr(tc, 'gridSpan') ?? 1) || 1;
              const tx = kid(tc, A, 'txBody');
              const tps = tx ? readBoxParas(pp, tx, `s${n}`, counter) : [];
              if (attr(tc, 'hMerge') === '1' || attr(tc, 'vMerge') === '1' || attr(tc, 'hMerge') === 'true' || attr(tc, 'vMerge') === 'true') cells.push({ merged: true });
              else cells.push({ paras: tps, ...(span > 1 ? { span } : {}) });
            }
            rows.push({ cells });
          }
          boxes.push({ id: `s${n}:b${bk++}`, label: 'table', table: { rows }, order: boxes.length });
        } else if (is(k, P, 'pic') || is(k, P, 'contentPart') || (k.uri === NS.MC && k.local === 'AlternateContent')) skipped++;
      }
    };
    if (tree) walk(tree);
    // 标题在前，副标题第二，其他按出现顺序
    const rank = (b: SlideBox) => (b.label === 'title' ? 0 : b.label === 'subtitle' ? 1 : 2);
    boxes.sort((x, y) => rank(x) - rank(y) || x.order - y.order);
    // 备注
    const srels = await pkg.rels(rel.target);
    const notesRel = [...srels.values()].find((r) => r.type.endsWith('/notesSlide') && !r.external);
    if (notesRel && pkg.has(notesRel.target)) {
      try {
        const np = await loadPart(notesRel.target);
        const ntree = path(np.root.kids.find((k) => is(k, P, 'notes')), P, 'cSld', 'spTree');
        const ncounter = { n: 0 };
        const nwalk = (g: El) => {
          for (const k of g.kids) {
            if (is(k, P, 'grpSp')) { nwalk(k); continue; }
            if (!is(k, P, 'sp') || phOf(k).type !== 'body') continue;
            const tx = kid(k, P, 'txBody');
            if (tx) boxes.push({ id: `n${n}:b0`, label: 'notes', paras: readBoxParas(np, tx, `n${n}`, ncounter), order: 999 });
          }
        };
        if (ntree) nwalk(ntree);
      } catch (e) { if (!(e instanceof OfficeError)) throw e; }
    }
    const titleBox = boxes.find((b) => b.label === 'title');
    slides.push({
      n, hidden: attr(sld, 'show') === '0' || attr(sld, 'show') === 'false',
      title: (titleBox?.paras?.map((p) => p.text).join(' ') ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
      boxes: boxes.map(({ order: _o, ...b }) => b), skipped,
    });
  }
  return { parts, paras, model: { kind: 'pptx', slides, hasAtoms, truncated: Math.max(0, ids.length - MAX_SLIDES) } };
}

// ---------- 改 ----------

function freshPara(pp: PptxPart, rec: PptxPara, text: string): string {
  const { xml } = pp;
  const p = rec.el;
  const open = xml.slice(p.start, p.end).replace(/\s*\/>$/, '>');
  const pPr = kid(p, A, 'pPr');
  const end = kid(p, A, 'endParaRPr');
  const lastText = [...rec.info.runs].reverse().find((r) => r.kind === 'text');
  const d = dmlDialect(pp.a);
  const rPr = lastText ? d.rPrOf(xml, lastText) : rec.info.newRPr;
  const run = text ? d.newRun(rPr, [...text].map((ch) => ({ ch, atom: false, run: null as unknown as Run }))) : '';
  return `${open}${pPr ? xml.slice(pPr.start, pPr.stop) : ''}${run}${end ? xml.slice(end.start, end.stop) : ''}</${p.name}>`;
}

export function pptxEditSplices(pp: PptxPart, rec: PptxPara, e: ParaEdit): Splice[] {
  const d = dmlDialect(pp.a);
  if (!e.texts.length) {
    if (!rec.tp.canDelete) throw new OfficeError('locked', 400, { id: rec.id, reason: 'cant-delete' });
    return [[rec.el.start, rec.el.stop, '']];
  }
  if (e.texts.length > MAX_PARA_TEXTS) throw new OfficeError('bad-request');
  const sp = patchPara(pp.xml, rec.info, e.texts[0], d);
  if (e.texts.length > 1) {
    const endAppend = e.texts[0] === rec.info.text;
    let extra = '';
    for (const t of e.texts.slice(1)) {
      if (t.includes(ATOM)) throw new OfficeError('atom-changed');
      // 复制段落（保留 a:pPr，项目符号级别跟着走）；有原子（域）时新开一段，避免重复的 a:fld id
      if (endAppend || rec.info.atoms > 0) extra += freshPara(pp, rec, t);
      else extra += patchFragment(pp.xml.slice(rec.el.start, rec.el.stop), rec.el.parent!.ns, dmlPara, t, d);
    }
    sp.push([rec.el.stop, rec.el.stop, extra]);
  }
  return sp;
}

export const applyPart = (pp: PptxPart, splices: Splice[]) => applySplices(pp.xml, splices);
