// Office 编辑：带偏移量的小 XML 扫描器。只产出元素树（每个元素记开始 / 结束位置），不重新序列化：
// 补丁用字符串拼接，没碰到的字节（空白、命名空间写法、XML 声明）全部原样。

export const NS = {
  W: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  A: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  P: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  S: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  R: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  MC: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  M: 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  W14: 'http://schemas.microsoft.com/office/word/2010/wordml',
  XML: 'http://www.w3.org/XML/1998/namespace',
  PKG_REL: 'http://schemas.openxmlformats.org/package/2006/relationships',
  CT: 'http://schemas.openxmlformats.org/package/2006/content-types',
} as const;

export interface El {
  /** 原样的名字（带前缀） */
  name: string;
  prefix: string;
  local: string;
  /** 命名空间 URI（按 URI 认元素，不靠前缀） */
  uri: string;
  /** `<` 的位置 */
  start: number;
  /** 开始标签结束（`>` 之后） */
  end: number;
  /** 结束标签开始（自闭合时 = end） */
  close: number;
  /** 整个元素结束 */
  stop: number;
  /** 原样的属性串 */
  attrs: string;
  kids: El[];
  parent: El | null;
  /** 在这个元素里有效的前缀 → URI（'' = 默认命名空间） */
  ns: Map<string, string>;
  selfClosing: boolean;
  /** 直接子节点里有 CDATA */
  cdata?: boolean;
}

export class XmlError extends Error {
  constructor(msg: string) { super(msg); }
}
/** 元素个数超过预算（每个元素在内存里约 200 字节：压缩率很高的小文件也能撑爆内存） */
export class XmlBudgetError extends Error {
  constructor() { super('too-many-elements'); }
}
/** 一个文件（Pkg）里所有部件共用的元素预算 */
export interface ScanBudget { left: number }

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** attr() 自己用的一份（exec 会改 lastIndex；matchAll 会从原来的 lastIndex 接着找，不能共用） */
const ATTR1 = new RegExp(ATTR.source, 'g');

export function rawAttrs(s: string): [string, string][] {
  const out: [string, string][] = [];
  for (const m of s.matchAll(ATTR)) out.push([m[1], unesc(m[2] ?? m[3] ?? '')]);
  return out;
}

function split(name: string): [string, string] {
  const i = name.indexOf(':');
  return i < 0 ? ['', name] : [name.slice(0, i), name.slice(i + 1)];
}

/**
 * 扫描 XML，返回根（一个虚拟的 #root 元素）。ns0：扫描片段时外层已经声明的命名空间。
 * DOCTYPE、标签不配对、没闭合、编码不是 UTF-8 → 抛 XmlError；元素超过 budget → 抛 XmlBudgetError
 */
export function scan(xml: string, ns0?: Map<string, string>, budget?: ScanBudget): El {
  const root: El = { name: '#root', prefix: '', local: '#root', uri: '', start: 0, end: 0, close: xml.length, stop: xml.length, attrs: '', kids: [], parent: null, ns: ns0 ?? new Map([['xml', NS.XML]]), selfClosing: false };
  const stack: El[] = [root];
  let i = 0;
  for (;;) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) throw new XmlError('unclosed comment');
      i = e + 3; continue;
    }
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2);
      if (e < 0) throw new XmlError('unclosed pi');
      const pi = xml.slice(lt, e + 2);
      const enc = /^<\?xml\s[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(pi);
      if (enc && !/^utf-?8$/i.test(enc[1])) throw new XmlError('encoding');
      i = e + 2; continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) throw new XmlError('unclosed cdata');
      stack[stack.length - 1].cdata = true;
      i = e + 3; continue;
    }
    if (xml.startsWith('<!', lt)) throw new XmlError('doctype');
    TAG.lastIndex = lt;
    const m = TAG.exec(xml);
    if (!m) throw new XmlError(`bad tag @${lt}`);
    const top = stack[stack.length - 1];
    if (m[1]) {
      if (top.name !== m[2] || m[3] || m[4]) throw new XmlError(`mismatch ${top.name} ${m[2]} @${lt}`);
      top.close = lt; top.stop = TAG.lastIndex;
      stack.pop();
      i = TAG.lastIndex; continue;
    }
    // 命名空间声明
    let ns = top.ns;
    if (m[3].includes('xmlns')) for (const [k, v] of rawAttrs(m[3])) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        if (ns === top.ns) ns = new Map(top.ns);
        ns.set(k === 'xmlns' ? '' : k.slice(6), v);
      }
    }
    if (budget && --budget.left < 0) throw new XmlBudgetError();
    const [prefix, local] = split(m[2]);
    const el: El = {
      name: m[2], prefix, local, uri: ns.get(prefix) ?? '', start: lt, end: TAG.lastIndex, close: TAG.lastIndex, stop: TAG.lastIndex,
      attrs: m[3], kids: [], parent: top, ns, selfClosing: !!m[4],
    };
    top.kids.push(el);
    if (!m[4]) stack.push(el);
    i = TAG.lastIndex;
  }
  if (stack.length !== 1) throw new XmlError('unclosed');
  return root;
}

/** 是不是 uri 命名空间里叫 local 的元素 */
export const is = (el: El | null | undefined, uri: string, local: string): boolean => !!el && el.uri === uri && el.local === local;
export const kid = (el: El | null | undefined, uri: string, local: string): El | undefined => el?.kids.find((k) => is(k, uri, local));
export const kidsOf = (el: El | null | undefined, uri: string, local: string): El[] => el?.kids.filter((k) => is(k, uri, local)) ?? [];

/** 第一个匹配的后代（深度优先，文档顺序） */
export function find(el: El, pred: (e: El) => boolean): El | undefined {
  for (const k of el.kids) {
    if (pred(k)) return k;
    const f = find(k, pred);
    if (f) return f;
  }
  return undefined;
}
export function findAll(el: El, pred: (e: El) => boolean, out: El[] = []): El[] {
  for (const k of el.kids) { if (pred(k)) out.push(k); findAll(k, pred, out); }
  return out;
}
export const path = (el: El | undefined, uri: string, ...locals: string[]): El | undefined => {
  let cur = el;
  for (const l of locals) cur = kid(cur, uri, l);
  return cur;
};

/** 属性值（解了实体）。uri 给了时按命名空间认带前缀的属性（Word 的 w:val）；没给时认不带前缀的 */
export function attr(el: El | undefined, local: string, uri?: string): string | undefined {
  // 热路径（大表格每个格子都要读几次）：先粗筛，再按顺序扫属性，只给命中的那个解实体
  if (!el || !el.attrs.includes(local)) return undefined;
  ATTR1.lastIndex = 0;
  for (let m = ATTR1.exec(el.attrs); m; m = ATTR1.exec(el.attrs)) {
    const k = m[1];
    if (!k.endsWith(local)) continue;
    const i = k.length - local.length;
    if (uri === undefined ? i !== 0 : !(i > 1 && k[i - 1] === ':' && el.ns.get(k.slice(0, i - 1)) === uri)) continue;
    return unesc(m[2] ?? m[3] ?? '');
  }
  return undefined;
}

/** 这个文档里 uri 用的前缀（生成新标签用）；默认命名空间是 '' */
export function prefixOf(el: El, uri: string): string | undefined {
  if (el.uri === uri) return el.prefix;
  for (const [p, u] of el.ns) if (u === uri) return p;
  return undefined;
}
export const qn = (prefix: string, local: string) => (prefix ? `${prefix}:${local}` : local);

const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export function unesc(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, e: string) => {
    if (ENT[e]) return ENT[e];
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(n); } catch { return ''; }
  });
}
export const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escAttr = (s: string) => escText(s).replace(/"/g, '&quot;');

/** 元素里的文字（只取直接文字，解实体） */
export const textOf = (xml: string, el: El) => unesc(xml.slice(el.end, el.close).replace(/<[^>]*>/g, ''));

/** 写进 XML 之前清洗：去掉 XML 1.0 不允许的字符和孤立的代理项；\r\n / \r 统一成 \n */
export function cleanText(s: string): string {
  return s.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

export type Splice = [from: number, to: number, text: string];

/** 按位置从后往前拼接；位置重叠时抛错（同一位置的插入按给出的顺序） */
export function applySplices(xml: string, splices: Splice[]): string {
  const list = splices.map((s, i) => ({ s, i })).sort((a, b) => a.s[0] - b.s[0] || a.s[1] - b.s[1] || a.i - b.i);
  for (let k = 1; k < list.length; k++) {
    const prev = list[k - 1].s, cur = list[k].s;
    if (cur[0] < prev[1]) throw new XmlError('overlap');
  }
  let out = '';
  let pos = 0;
  for (const { s } of list) { out += xml.slice(pos, s[0]) + s[2]; pos = s[1]; }
  return out + xml.slice(pos);
}

/** 去掉开始标签里的几个属性（按名字，原样比较） */
export function dropAttrs(startTag: string, names: string[]): string {
  let s = startTag;
  for (const n of names) s = s.replace(new RegExp(`\\s+${n.replace(/[.:]/g, '\\$&')}\\s*=\\s*("[^"]*"|'[^']*')`, 'g'), '');
  return s;
}
/** 开始标签里设一个属性（有就改，没有就加在最后） */
export function setAttr(startTag: string, name: string, value: string): string {
  const re = new RegExp(`(\\s${name.replace(/[.:]/g, '\\$&')}\\s*=\\s*)("[^"]*"|'[^']*')`);
  if (re.test(startTag)) return startTag.replace(re, `$1"${escAttr(value)}"`);
  return startTag.replace(/\s*(\/?)>$/, ` ${name}="${escAttr(value)}"$1>`);
}
