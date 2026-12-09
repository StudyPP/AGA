// Office 编辑的纯内存部分：读模型、打补丁、自检。不碰磁盘、不读设置，worker.ts 在单独的线程里跑它（内存有上限，不卡主线程）；
// 测试直接调用。
import {
  formulaFromFile, formulaToFile, isCellEdit, MAX_EDITS, MAX_PARA_CHARS, OFFICE_EDIT_MAX,
  type CellEdit, type CellValue, type OfficeEdit, type OfficeModel, type OfficeWarning, type ParaEdit, type ReadOnlyReason,
} from '../../shared/officeEdit.ts';
import { applyDocx, docxEditSplices, readDocx } from './docx.ts';
import { applyPart, pptxEditSplices, readPptx } from './pptx.ts';
import { cellValue, finishWorkbook, patchSheet, readSheet, readWorkbook, type SheetDoc, xlsxModel } from './xlsx.ts';
import { OfficeError, Pkg } from './zip.ts';
import { attr, cleanText, is, kid, NS, type Splice } from './xml.ts';

export { OfficeError };

type Loaded =
  | { kind: 'docx'; pkg: Pkg; doc: Awaited<ReturnType<typeof readDocx>>; readOnly?: ReadOnlyReason }
  | { kind: 'pptx'; pkg: Pkg; doc: Awaited<ReturnType<typeof readPptx>>; readOnly?: ReadOnlyReason }
  | { kind: 'xlsx'; pkg: Pkg; wbk: Awaited<ReturnType<typeof readWorkbook>>; readOnly?: ReadOnlyReason };

const on = (v: string | undefined) => v === undefined || !['0', 'false', 'off'].includes(v.toLowerCase());

/** 整个文件不能在这里改的原因：签了名、开着修订、设了保护或修改密码 */
async function readOnlyOf(l: Loaded): Promise<ReadOnlyReason | undefined> {
  if (l.pkg.signed) return 'signed';
  if (l.kind === 'docx') {
    const rels = await l.pkg.rels(l.pkg.main);
    const st = [...rels.values()].find((r) => r.type.endsWith('/settings') && !r.external && l.pkg.has(r.target));
    if (!st) return undefined;
    const { root } = await l.pkg.xml(st.target);
    const settings = root.kids.find((k) => is(k, NS.W, 'settings'));
    if (kid(settings, NS.W, 'writeProtection')) return 'protected';
    const dp = kid(settings, NS.W, 'documentProtection');
    if (dp && on(attr(dp, 'enforcement', NS.W) ?? '0') && (attr(dp, 'edit', NS.W) ?? 'none') !== 'none') return 'protected';
    const tr = kid(settings, NS.W, 'trackRevisions');
    if (tr && on(attr(tr, 'val', NS.W))) return 'track-changes';
    return undefined;
  }
  if (l.kind === 'pptx') {
    const { root } = await l.pkg.xml(l.pkg.main);
    const pres = root.kids.find((k) => is(k, NS.P, 'presentation'));
    return kid(pres, NS.P, 'modifyVerifier') ? 'protected' : undefined;
  }
  const fs = kid(l.wbk.wb, NS.S, 'fileSharing');
  if (fs && (attr(fs, 'reservationPassword') || attr(fs, 'hashValue'))) return 'protected';
  return undefined;
}

export async function load(bytes: Buffer, ext: string): Promise<Loaded> {
  const pkg = await Pkg.open(bytes);
  const want = ext === 'xlsm' ? 'xlsx' : ext;
  if (pkg.kind !== want) throw new OfficeError('damaged');
  const l: Loaded = pkg.kind === 'docx' ? { kind: 'docx', pkg, doc: await readDocx(pkg) }
    : pkg.kind === 'pptx' ? { kind: 'pptx', pkg, doc: await readPptx(pkg) }
      : { kind: 'xlsx', pkg, wbk: await readWorkbook(pkg) };
  const ro = await readOnlyOf(l);
  if (ro) l.readOnly = ro;
  return l;
}

/** 字节 → 给界面的模型（xlsx 只给一个工作表的窗口） */
export async function modelOf(bytes: Buffer, ext: string, sheet = 0): Promise<OfficeModel> {
  const l = await load(bytes, ext);
  const m: OfficeModel = l.kind === 'xlsx' ? await xlsxModel(l.pkg, l.wbk, sheet) : l.doc.model;
  return l.readOnly ? { ...m, readOnly: l.readOnly } : m;
}

// ---------- 打补丁 ----------

function checkEdits(raw: unknown): OfficeEdit[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_EDITS) throw new OfficeError('bad-request');
  const str = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;
  for (const e of raw as any[]) {
    if (!e || typeof e !== 'object') throw new OfficeError('bad-request');
    if ('ref' in e) {
      if (!Number.isInteger(e.sheet) || e.sheet < 0 || !str(e.ref, 12) || !str(e.old, 40000) || !str(e.input, 40000)) throw new OfficeError('bad-request');
    } else if (!str(e.id, 40) || !str(e.old, MAX_PARA_CHARS * 2) || !Array.isArray(e.texts) || !e.texts.every((t: unknown) => str(t, MAX_PARA_CHARS * 2))) {
      throw new OfficeError('bad-request');
    }
  }
  return raw as OfficeEdit[];
}

interface Patched {
  pkg: Pkg; warnings: OfficeWarning[]; expectFlat?: string[];
  /** xlsx：每个改过的工作表：改之前读好的样子、每个改过的格子应该是什么 */
  sheets?: Map<number, { before: SheetDoc; expect: Map<string, CellValue> }>;
  dropped?: string;
}

/** 把修改套到已经读好的文件上：结果在 pkg.changed 里 */
async function patch(l: Loaded, edits: OfficeEdit[]): Promise<Patched> {
  if (l.readOnly) throw new OfficeError('read-only', 400, { reason: l.readOnly });
  if (l.kind === 'xlsx') {
    if (!edits.every(isCellEdit)) throw new OfficeError('bad-request');
    const bySheet = new Map<number, CellEdit[]>();
    for (const e of edits as CellEdit[]) bySheet.set(e.sheet, [...(bySheet.get(e.sheet) ?? []), e]);
    let touched = false, anyFormula = !!l.wbk.calcChain;
    const sheets: NonNullable<Patched['sheets']> = new Map();
    for (const [idx, list] of bySheet) {
      if (!l.wbk.sheets[idx]?.editable) throw new OfficeError('not-editable');
      const sh = await readSheet(l.pkg, l.wbk, idx);
      const r = patchSheet(l.wbk, sh, list);
      l.pkg.set(r.part, r.xml);
      touched ||= r.touchedFormula;
      anyFormula ||= sh.hasFormulas || r.newFormula;
      sheets.set(idx, { before: sh, expect: r.expected });
    }
    await finishWorkbook(l.pkg, l.wbk, { dropCalcChain: touched, fullCalc: anyFormula });
    return { pkg: l.pkg, warnings: anyFormula ? ['recalc'] : [], sheets, ...(touched && l.wbk.calcChain ? { dropped: l.wbk.calcChain } : {}) };
  }
  if (edits.some(isCellEdit)) throw new OfficeError('bad-request');
  const paras = l.doc.paras as { id: string; info: { text: string; lock?: string }; tp: { lock?: string } }[];
  const byId = new Map(paras.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const want = new Map<string, string[]>();
  for (const e of edits as ParaEdit[]) {
    const rec = byId.get(e.id);
    if (!rec || seen.has(e.id)) throw new OfficeError('edit-mismatch', 409, { id: e.id });
    seen.add(e.id);
    if (rec.tp.lock) throw new OfficeError('locked', 400, { id: e.id, reason: rec.tp.lock });
    if (cleanText(e.old) !== rec.info.text && e.old !== rec.info.text) throw new OfficeError('edit-mismatch', 409, { id: e.id });
    want.set(e.id, e.texts.map(cleanText));
  }
  const expectFlat = paras.flatMap((p) => want.get(p.id) ?? [p.info.text]);
  if (l.kind === 'docx') {
    const sp: Splice[] = [];
    for (const e of edits as ParaEdit[]) {
      const rec = l.doc.paras.find((p) => p.id === e.id)!;
      sp.push(...docxEditSplices(l.doc, rec, { ...e, texts: want.get(e.id)! }));
    }
    l.pkg.set(l.doc.part, applyDocx(l.doc, sp));
  } else {
    const byPart = new Map<string, Splice[]>();
    for (const e of edits as ParaEdit[]) {
      const rec = l.doc.paras.find((p) => p.id === e.id)!;
      const pp = l.doc.parts.get(rec.part)!;
      byPart.set(rec.part, [...(byPart.get(rec.part) ?? []), ...pptxEditSplices(pp, rec, { ...e, texts: want.get(e.id)! })]);
    }
    for (const [part, sp] of byPart) l.pkg.set(part, applyPart(l.doc.parts.get(part)!, sp));
  }
  return { pkg: l.pkg, warnings: [], expectFlat };
}

const fail = (why: string): never => {
  // 只记原因（不记文档内容）
  console.error('[aga] office edit verify failed:', why);
  throw new OfficeError('verify-failed', 422);
};

/**
 * 写之前在内存里自检：新文件能打开，每处修改读回来正确，没改的都不变（条目列表在 applyEdits 里比）。
 * Excel：改过的格子按值比较；其他格子比较原样的字节（比逐格算值快得多）
 */
async function verify(p: Patched, out: Buffer, ext: string): Promise<void> {
  let after: Loaded;
  try { after = await load(out, ext); } catch (e: any) {
    if (e instanceof OfficeError && e.message === 'too-complex') throw e;
    return fail(`reload: ${e?.message}`);
  }
  if (after.kind === 'xlsx') {
    for (const [idx, { before, expect }] of p.sheets ?? []) {
      const sh = await readSheet(after.pkg, after.wbk, idx);
      for (const [ref, e] of expect) {
        const nowRec = sh.cells.get(ref);
        const now = nowRec ? cellValue(after.wbk, sh, nowRec) : { t: 'empty' as const };
        const ok = e.t === 'empty' ? now.t === 'empty'
          : e.t === 'f' ? now.t === 'f' && now.f === formulaFromFile(formulaToFile(cleanText(e.f)))
            : e.t === 's' ? now.t === 's' && now.v === cleanText(e.v)
              : now.t === e.t && now.v === e.v;
        if (!ok) return fail(`cell ${idx}!${ref}`);
      }
      for (const [ref, old] of before.cells) {
        if (expect.has(ref)) continue;
        const now = sh.cells.get(ref);
        if (!now || before.xml.slice(old.el.start, old.el.stop) !== sh.xml.slice(now.el.start, now.el.stop)) return fail(`cell ${idx}!${ref} changed`);
      }
      for (const ref of sh.cells.keys()) if (!before.cells.has(ref) && !expect.has(ref)) return fail(`cell ${idx}!${ref} added`);
    }
    return;
  }
  const flat = (after.doc.paras as { info: { text: string } }[]).map((x) => x.info.text);
  const exp = p.expectFlat ?? [];
  if (flat.length !== exp.length) return fail(`paragraph count ${flat.length} != ${exp.length}`);
  for (let i = 0; i < flat.length; i++) if (flat[i] !== exp[i]) return fail(`paragraph ${i}`);
}

/**
 * 在内存里把修改套到文件上：打补丁 → 生成 zip → 自检（重新读回来逐处核对、条目列表不变）。
 * 不碰磁盘；保存（在 worker 里）和测试都用它
 */
export async function applyEdits(bytes: Buffer, ext: string, rawEdits: unknown): Promise<{ out: Buffer; warnings: OfficeWarning[] }> {
  const edits = checkEdits(rawEdits);
  const l = await load(bytes, ext);
  const p = await patch(l, edits);
  const origEntries = entryList(l.pkg, p.dropped);
  let out: Buffer;
  try { out = await p.pkg.build(); } catch (e: any) { return fail(`build: ${e?.message}`); }
  if (out.length > OFFICE_EDIT_MAX * 2) throw new OfficeError('too-large', 413);
  await verify(p, out, ext);
  // 条目列表不变（改过公式时少了 calcChain）
  const now = await Pkg.open(out).catch(() => fail('reopen'));
  if (entryList(now, p.dropped) !== origEntries) fail('entries');
  return { out, warnings: p.warnings };
}

/** 包里的条目（按原来的顺序；build 之前取，这时还是原文件的列表） */
const entryList = (pk: Pkg, dropped?: string) => pk.names.filter((n) => !pk.zip.files[n]?.dir && n !== dropped).join('\n');
