// Office 编辑：打开 / 写回 OOXML 包（zip）。没改的条目原样复用压缩后的字节（jszip 会直接拷贝），顺序不变。
import { inflateRawSync } from 'node:zlib';
import JSZip from 'jszip';
import { attr, El, is, kidsOf, NS, scan, type ScanBudget, XmlBudgetError, XmlError } from './xml.ts';

/**
 * 防 zip 炸弹：单个 XML 部件解压后最大 40 MB，一次读的部件合计最多 120 MB（按真正解压出来的字节算，不信文件头里写的大小）；
 * 一个文件里所有部件合计最多 150 万个元素（每个元素在内存里约 200 字节）
 */
export const MAX_PART = 40 * 1024 * 1024;
export const MAX_TOTAL = 120 * 1024 * 1024;
export const MAX_ELEMENTS = 1_500_000;
const SIG_ORIGIN = 'http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin';

export type OfficeKind = 'docx' | 'pptx' | 'xlsx';

/** 给界面的错误码 */
export class OfficeError extends Error {
  constructor(code: string, readonly status = 400, readonly extra: Record<string, unknown> = {}) { super(code); }
}
/** 内容太多（解压后太大、元素太多、内存或时间不够） */
export const tooComplex = () => new OfficeError('too-complex', 413);

const MAIN_CT: Record<string, OfficeKind> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml': 'xlsx',
  'application/vnd.ms-excel.sheet.macroEnabled.main+xml': 'xlsx',
};
const OFFICE_DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const STRICT_DOC_REL = 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument';

export interface Rel { id: string; type: string; target: string; external: boolean }

/** 部件路径的规范写法（不带开头的 /，解开 . 和 ..） */
export function normPart(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return out.join('/');
}
export const relsPathOf = (part: string) => {
  const i = part.lastIndexOf('/');
  return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`;
};
const dirOf = (part: string) => part.slice(0, part.lastIndexOf('/') + 1);

export class Pkg {
  private texts = new Map<string, string>();
  private read = 0;
  private budget: ScanBudget = { left: MAX_ELEMENTS };
  /** 包有数字签名（改了签名就失效） */
  signed = false;
  /** 改过的部件：名字 → 新文字；null = 删掉 */
  readonly changed = new Map<string, string | null>();
  kind!: OfficeKind;
  main!: string;

  private constructor(readonly zip: JSZip, readonly names: string[]) {}

  static async open(buf: Buffer): Promise<Pkg> {
    // 密码保护的 OOXML 是 CFB 容器（和 .doc 一样的头）
    if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0) throw new OfficeError('encrypted');
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new OfficeError('damaged');
    let zip: JSZip;
    try { zip = await JSZip.loadAsync(buf, { createFolders: false }); } catch { throw new OfficeError('damaged'); }
    const names = Object.keys(zip.files);
    // 写回时每个条目沿用原来的压缩方式（不指定的话 jszip 会把 STORE 的条目也重新压缩）
    for (const n of names) {
      const f = zip.files[n] as any;
      f.options.compression = f._data?.compression?.magic === '\x00\x00' ? 'STORE' : 'DEFLATE';
    }
    const pkg = new Pkg(zip, names);
    await pkg.identify();
    return pkg;
  }

  has(name: string): boolean { return !!this.zip.files[name] && !this.zip.files[name].dir && this.changed.get(name) !== null; }

  /** 部件的文字（UTF-8）。超过上限 → too-large */
  async text(name: string): Promise<string> {
    if (this.changed.has(name)) {
      const c = this.changed.get(name);
      if (c == null) throw new OfficeError('damaged');
      return c;
    }
    const hit = this.texts.get(name);
    if (hit !== undefined) return hit;
    const f = this.zip.files[name] as any;
    if (!f || f.dir) throw new OfficeError('damaged');
    // 自己解压，最多解出上限 + 1 个字节就停（jszip 会先把整个条目解压到内存里，再比较长度）
    const left = Math.min(MAX_PART, MAX_TOTAL - this.read);
    const raw: Buffer = unpack(f, left);
    this.read += raw.length;
    const s = raw.toString('utf8');
    this.texts.set(name, s);
    return s;
  }

  async xml(name: string): Promise<{ xml: string; root: El }> {
    const xml = await this.text(name);
    try { return { xml, root: scan(xml, undefined, this.budget) }; } catch (e) {
      if (e instanceof XmlError) throw new OfficeError('damaged');
      if (e instanceof XmlBudgetError) throw tooComplex();
      throw e;
    }
  }

  /** 部件的关系（目标解析成包里的路径） */
  async rels(part: string): Promise<Map<string, Rel>> {
    const p = relsPathOf(part);
    const out = new Map<string, Rel>();
    if (!this.has(p)) return out;
    const { root } = await this.xml(p);
    const top = root.kids.find((k) => k.local === 'Relationships');
    for (const r of top?.kids ?? []) {
      if (r.local !== 'Relationship') continue;
      const id = attr(r, 'Id') ?? '', type = attr(r, 'Type') ?? '', target = attr(r, 'Target') ?? '';
      const external = attr(r, 'TargetMode') === 'External';
      out.set(id, { id, type, external, target: external ? target : normPart(target.startsWith('/') ? target : dirOf(part) + target) });
    }
    return out;
  }

  private async identify() {
    if (!this.has('[Content_Types].xml') || !this.has('_rels/.rels')) throw new OfficeError('damaged');
    const top = await this.rels('');
    const rels = [...top.values()];
    this.signed = rels.some((r) => r.type === SIG_ORIGIN) || this.names.some((n) => n.toLowerCase().startsWith('_xmlsignatures/'));
    if (rels.some((r) => r.type === STRICT_DOC_REL)) throw new OfficeError('strict');
    const doc = rels.find((r) => r.type === OFFICE_DOC_REL);
    if (!doc || !this.has(doc.target)) throw new OfficeError('damaged');
    const ct = await this.contentType(doc.target);
    const kind = ct ? MAIN_CT[ct] : undefined;
    if (!kind) throw new OfficeError('damaged');
    this.kind = kind;
    this.main = doc.target;
  }

  async contentType(part: string): Promise<string | undefined> {
    const { root } = await this.xml('[Content_Types].xml');
    const types = root.kids.find((k) => k.local === 'Types');
    for (const o of types?.kids ?? []) if (o.local === 'Override' && normPart(attr(o, 'PartName') ?? '') === part) return attr(o, 'ContentType');
    const ext = part.slice(part.lastIndexOf('.') + 1).toLowerCase();
    for (const d of types?.kids ?? []) if (d.local === 'Default' && (attr(d, 'Extension') ?? '').toLowerCase() === ext) return attr(d, 'ContentType');
    return undefined;
  }

  set(name: string, text: string) { this.changed.set(name, text); }
  remove(name: string) { this.changed.set(name, null); }

  /** 生成新的 zip：只替换改过的条目（createFolders:false，否则 jszip 会加目录条目） */
  async build(): Promise<Buffer> {
    for (const [name, text] of this.changed) {
      if (text === null) { this.zip.remove(name); continue; }
      const old = this.zip.files[name] as any;
      this.zip.file(name, text, { createFolders: false, compression: old?.options?.compression ?? 'DEFLATE', date: old?.date, unixPermissions: old?.unixPermissions, dosPermissions: old?.dosPermissions } as any);
    }
    return this.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }
}

/** 解压一个条目，最多 max 个字节（超过 → too-complex）。只认 STORE 和 DEFLATE */
function unpack(f: any, max: number): Buffer {
  const d = f._data;
  if (!d || !d.compressedContent) throw new OfficeError('damaged');
  const src = Buffer.from(d.compressedContent.buffer, d.compressedContent.byteOffset, d.compressedContent.byteLength);
  const magic = d.compression?.magic;
  if (magic === '\x00\x00') {
    if (src.length > max) throw tooComplex();
    return src;
  }
  if (magic !== '\x08\x00') throw new OfficeError('damaged');
  try { return inflateRawSync(src, { maxOutputLength: Math.max(1, max) }); } catch (e: any) {
    if (e?.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) throw tooComplex();
    throw new OfficeError('damaged');
  }
}

/** 删掉一个关系（按目标）和对应的 Override（calcChain 用） */
export function dropRelTo(relsXml: string, relsRoot: El, target: string, fromPart: string): string | null {
  const top = relsRoot.kids.find((k) => k.local === 'Relationships');
  for (const r of top?.kids ?? []) {
    if (r.local !== 'Relationship') continue;
    const t = attr(r, 'Target') ?? '';
    if (normPart(t.startsWith('/') ? t : dirOf(fromPart) + t) === target) return relsXml.slice(0, r.start) + relsXml.slice(r.stop);
  }
  return null;
}
export function dropOverride(ctXml: string, ctRoot: El, part: string): string {
  const types = ctRoot.kids.find((k) => k.local === 'Types');
  for (const o of types?.kids ?? []) if (o.local === 'Override' && normPart(attr(o, 'PartName') ?? '') === part) return ctXml.slice(0, o.start) + ctXml.slice(o.stop);
  return ctXml;
}

export { is, kidsOf, NS };
