// Office 编辑：Word 和 PowerPoint 共用的“改一段文字”。
// 段落先展开成一串片段（每个字符一个、图片 / 域等原子各一个），差分后只重写改动碰到的 run，其他字节不变。
import { ATOM, textHunks, type Hunk, type LockReason } from '../../shared/officeEdit.ts';
import { OfficeError } from './zip.ts';
import { applySplices, cleanText, type El, scan, type Splice } from './xml.ts';

/** 段落里的一个 run（Word 的 w:r、DrawingML 的 a:r / a:br），或一组不能拆开的元素（域、公式） */
export interface Run {
  el: El;
  /** text：能放文字；br：DrawingML 的段内换行；frozen：原子组，不能改 */
  kind: 'text' | 'br' | 'frozen';
  start: number;
  stop: number;
}
export interface Piece {
  ch: string;
  atom: boolean;
  run: Run;
  /** run 里面的原子（Word 的 w:drawing 等）原样的字节 */
  raw?: string;
}
export interface ParaInfo {
  el: El;
  pieces: Piece[];
  runs: Run[];
  text: string;
  lock?: LockReason;
  /** 没有 run 时新 run 插在哪（自闭合的段落是 -1：整个替换） */
  emptyAt: number;
  /** 新 run 的格式（已经是 run 格式元素的写法，例如 <w:rPr>…</w:rPr>） */
  newRPr: string;
  atoms: number;
}

export interface Dialect {
  /** 重写一个 run 的整个元素；pieces 空且没有原子 → 返回 '' 删掉 */
  rewrite(xml: string, run: Run, pieces: Piece[]): string;
  /** 新建一个 run（rPr 是格式元素的原文） */
  newRun(rPr: string, pieces: Piece[]): string;
  /** run 的格式元素原文（没有时 ''） */
  rPrOf(xml: string, run: Run): string;
}

interface NewRun { at: number; rPr: string; isNew: true }
type Host = Run | NewRun;
interface Item { ch: string; atom: boolean; run: Host; raw?: string }

const cps = (s: string) => [...s];

/**
 * 把段落的文字改成 next，返回拼接位置（对 xml 的偏移）。
 * allowAtomDelete：复制出来的段落可以删原子（拆段时用）
 */
export function patchPara(xml: string, info: ParaInfo, next: string, d: Dialect, allowAtomDelete = false, given?: Hunk[]): Splice[] {
  next = cleanText(next);
  const hunks = given ?? textHunks(info.text, next);
  if (!hunks.length) return [];
  const P = info.pieces;
  const out: Item[] = [];
  const touched = new Set<Host>();
  let i = 0;
  const nearRPr = (pos: number): string => {
    for (let k = pos - 1; k >= 0; k--) if (P[k].run.kind === 'text') return d.rPrOf(xml, P[k].run);
    for (let k = pos; k < P.length; k++) if (P[k].run.kind === 'text') return d.rPrOf(xml, P[k].run);
    return info.newRPr;
  };
  for (const h of hunks) {
    for (; i < h.from; i++) out.push(P[i]);
    const del = P.slice(h.from, h.to);
    const ins = cps(h.text);
    if (!allowAtomDelete && del.some((x) => x.atom)) throw new OfficeError('atom-changed');
    if (ins.includes(ATOM)) throw new OfficeError('atom-changed');
    for (const x of del) touched.add(x.run);
    if (ins.length) {
      // 宿主 run：删除范围里第一个能放文字的；纯插入时用前一个字符的 run（和 Word 打字继承左边格式一致），段首用后一个的
      let host: Host | undefined = del.find((x) => x.run.kind === 'text')?.run;
      if (!host && P[h.from - 1]?.run.kind === 'text') host = P[h.from - 1].run;
      if (!host && P[h.to]?.run.kind === 'text') host = P[h.to].run;
      if (!host) {
        const at = h.from > 0 ? P[h.from - 1].run.stop : P[h.to] ? P[h.to].run.start : info.emptyAt;
        host = { at, rPr: nearRPr(h.from), isNew: true };
      }
      touched.add(host);
      for (const ch of ins) out.push({ ch, atom: false, run: host });
    }
    i = h.to;
  }
  for (; i < P.length; i++) out.push(P[i]);

  const splices: Splice[] = [];
  for (const host of touched) {
    const mine = out.filter((x) => x.run === host) as Piece[];
    if ('isNew' in host) {
      const run = d.newRun(host.rPr, mine);
      if (host.at < 0) {
        // 自闭合的段落 <w:p/>：换成有开始和结束标签的
        const open = xml.slice(info.el.start, info.el.end).replace(/\s*\/>$/, '>');
        splices.push([info.el.start, info.el.stop, `${open}${run}</${info.el.name}>`]);
      } else splices.push([host.at, host.at, run]);
      continue;
    }
    splices.push([host.start, host.stop, d.rewrite(xml, host, mine)]);
  }
  return splices;
}

/** 在片段（从 xml 片段扫描出来的段落）上打补丁，返回新的段落 XML */
export function patchFragment(frag: string, ns: Map<string, string>, readInfo: (xml: string, p: El) => ParaInfo, next: string, d: Dialect): string {
  const root = scan(frag, ns);
  const p = root.kids[0];
  const info = readInfo(frag, p);
  next = cleanText(next);
  // 拆段时新段通常是原文的一截：直接删掉这一截前后的文字，格式最准（按词差分可能把空格配到别的 run 上）
  const at = next ? info.text.lastIndexOf(next) : -1;
  let hunks: Hunk[] | undefined;
  if (at >= 0) {
    const cp = (s: string) => [...s].length;
    const a = cp(info.text.slice(0, at)), b = a + cp(next), n = cp(info.text);
    hunks = [...(a > 0 ? [{ from: 0, to: a, text: '' }] : []), ...(b < n ? [{ from: b, to: n, text: '' }] : [])];
  }
  return applySplices(frag, patchPara(frag, info, next, d, true, hunks));
}

/** 在元素片段里删掉一些子孙元素（按谓词），返回新的片段 */
export function stripFragment(frag: string, ns: Map<string, string>, drop: (e: El) => boolean): string {
  const root = scan(frag, ns);
  const sp: Splice[] = [];
  const walk = (e: El) => { for (const k of e.kids) { if (drop(k)) sp.push([k.start, k.stop, '']); else walk(k); } };
  walk(root);
  return applySplices(frag, sp);
}
