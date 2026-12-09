import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import JSZip from 'jszip';
import { tempDir } from './helpers.ts';
import { docxXml, DOCX_BODY, makeDocx, makePptx, makeXlsx, partText, SHEET1 } from './officeFixtures.ts';
import type { DocxModel, PptxModel, XlsxModel } from '../shared/officeEdit.ts';

// Office 编辑：磁盘上的安全（保存期间文件被改、目录被换成链接、只读和硬链接）、恶意文件（zip 炸弹、上百万个元素）、
// 整个文件只读的情况（签名、修订、保护）。server/ 的模块一加载就定下数据目录，所以设好 AGA_HOME 之后再动态导入
const home = tempDir('aga-oe-safe-');
process.env.AGA_HOME = home;
const oe = await import('../server/officeEdit/index.ts');
const { MAX_PART } = await import('../server/officeEdit/zip.ts');
const { dataDir } = await import('../server/store.ts');
assert.equal(dataDir, home, 'tests must never use the real data folder');
const dirs: string[] = [home];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const P1 = { id: 'p1', old: 'Hello world and link & co', texts: ['Hello there'] };
async function err(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e.message; }
  return 'no error';
}
const project = () => { const d = tempDir('aga-oe-sp-'); dirs.push(d); return d; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 改 zip 里的几个部件（测试用：加设置、签名等） */
async function withParts(buf: Buffer, parts: Record<string, string | ((s: string) => string)>): Promise<Buffer> {
  const z = await JSZip.loadAsync(buf);
  for (const [n, v] of Object.entries(parts)) z.file(n, typeof v === 'string' ? v : v(await z.file(n)!.async('string')), { createFolders: false } as any);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
/** 把 zip 里某个条目在本地文件头和中央目录里写的“解压后大小”改小（zip 炸弹常用的手法） */
function lieAboutSize(buf: Buffer, name: string, size: number): Buffer {
  const out = Buffer.from(buf);
  const nm = Buffer.from(name);
  for (let p = 0; p < out.length - 4; p++) {
    const sig = out.readUInt32LE(p);
    if (sig === 0x04034b50 && out.subarray(p + 30, p + 30 + nm.length).equals(nm)) out.writeUInt32LE(size, p + 22);
    if (sig === 0x02014b50 && out.subarray(p + 46, p + 46 + nm.length).equals(nm)) out.writeUInt32LE(size, p + 24);
  }
  return out;
}

describe('office edit: saving while something else touches the file', () => {
  it('refuses to overwrite a write that lands while the edit is being prepared (no lost update)', async () => {
    const root = project();
    writeFileSync(join(root, 'a.docx'), await makeDocx());
    const m = await oe.getModel(root, 'a.docx');
    const job = oe.saveEdits(root, { path: 'a.docx', base: m.base.sha256, edits: [P1] });
    // 打补丁在 worker 里要一会儿：这时 agent 写了文件
    await wait(20);
    const agent = await makeDocx(docxXml(DOCX_BODY.slice(0, 2).join('')));
    writeFileSync(join(root, 'a.docx'), agent);
    assert.equal(await err(job), 'changed-on-disk');
    assert.ok(readFileSync(join(root, 'a.docx')).equals(agent), 'the agent’s write stays');
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith('.tmp')), []);
  });

  it('never writes outside the project when a folder is swapped for a link during the save', async () => {
    const root = project(), outside = project();
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'victim.docx'), await makeDocx());
    symlinkSync('sub/victim.docx', join(root, 'a.docx'));
    writeFileSync(join(outside, 'victim.docx'), 'OUTSIDE');
    const m = await oe.getModel(root, 'a.docx');
    const job = oe.saveEdits(root, { path: 'a.docx', base: m.base.sha256, edits: [P1] });
    await wait(20);
    renameSync(join(root, 'sub'), join(root, 'sub_old'));
    symlinkSync(outside, join(root, 'sub'));
    assert.equal(await err(job), 'changed-on-disk');
    assert.equal(readFileSync(join(outside, 'victim.docx'), 'utf8'), 'OUTSIDE');
    assert.deepEqual(readdirSync(outside), ['victim.docx'], 'no temp file left outside either');
  });

  it('a link named .docx that points at some other kind of file is not editable', async () => {
    const root = project();
    writeFileSync(join(root, 'victim.cfg'), await makeDocx());
    symlinkSync('victim.cfg', join(root, 'a.docx'));
    assert.equal(await err(oe.getModel(root, 'a.docx')), 'not-editable');
    assert.equal(await err(oe.saveEdits(root, { path: 'a.docx', base: 'x', edits: [P1] })), 'not-editable');
  });

  it('does not replace read-only files or break hard links', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const root = project();
    const buf = await makeDocx();
    writeFileSync(join(root, 'ro.docx'), buf);
    chmodSync(join(root, 'ro.docx'), 0o444);
    const m = await oe.getModel(root, 'ro.docx');
    assert.equal(await err(oe.saveEdits(root, { path: 'ro.docx', base: m.base.sha256, edits: [P1] })), 'file-read-only');
    assert.ok(readFileSync(join(root, 'ro.docx')).equals(buf));
    writeFileSync(join(root, 'hl.docx'), buf);
    linkSync(join(root, 'hl.docx'), join(root, 'hl-other.docx'));
    assert.equal(await err(oe.saveEdits(root, { path: 'hl.docx', base: sha(buf), edits: [P1] })), 'hard-link');
    assert.ok(readFileSync(join(root, 'hl.docx')).equals(buf));
  });

  it('a folder that cannot be written gives a clear error, not “file locked”', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const root = project();
    mkdirSync(join(root, 'locked'));
    const buf = await makeDocx();
    writeFileSync(join(root, 'locked', 'a.docx'), buf);
    chmodSync(join(root, 'locked'), 0o555);
    try {
      assert.equal(await err(oe.saveEdits(root, { path: 'locked/a.docx', base: sha(buf), edits: [P1] })), 'no-permission');
      assert.ok(readFileSync(join(root, 'locked', 'a.docx')).equals(buf));
    } finally { chmodSync(join(root, 'locked'), 0o755); }
  });
});

describe('office edit: hostile files', () => {
  it('a part that inflates past the limit is refused without inflating it whole (size in the header lies)', async () => {
    const root = project();
    const huge = docxXml(`<w:p><w:r><w:t>x</w:t></w:r></w:p><!--${'a'.repeat(MAX_PART + 1024)}-->`);
    const buf = lieAboutSize(await makeDocx(huge), 'word/document.xml', 330);
    assert.ok(buf.length < 1024 * 1024, `the file itself is small (${buf.length})`);
    writeFileSync(join(root, 'bomb.docx'), buf);
    assert.equal(await err(oe.modelOf(buf, 'docx')), 'too-complex');
    assert.equal(await err(oe.getModel(root, 'bomb.docx')), 'too-complex');
  });

  it('millions of tiny elements hit the element budget instead of the memory limit', async () => {
    const buf = await makeDocx(docxXml(DOCX_BODY.join('') + `<w:sdt>${'<a/>'.repeat(1_600_000)}</w:sdt>`));
    assert.ok(buf.length < 200 * 1024);
    assert.equal(await err(oe.modelOf(buf, 'docx')), 'too-complex');
  });

  it('a damaged file is reported from the worker as damaged', async () => {
    const root = project();
    writeFileSync(join(root, 'bad.xlsx'), Buffer.from('PK\x03\x04 not really a zip'));
    assert.equal(await err(oe.getModel(root, 'bad.xlsx')), 'damaged');
  });
});

describe('office edit: files that must not be edited here', () => {
  const settingsRel = (s: string) => s.replace('</Relationships>', '<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>');
  const settings = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:settings>`;
  const docxWith = async (inner: string) => withParts(await makeDocx(), { 'word/_rels/document.xml.rels': settingsRel, 'word/settings.xml': settings(inner) });

  it('signed packages: editing would silently break the signature', async () => {
    const signed = await withParts(await makeDocx(), {
      '_rels/.rels': (s) => s.replace('</Relationships>', '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin" Target="_xmlsignatures/origin.sigs"/></Relationships>'),
      '_xmlsignatures/origin.sigs': '',
      '_xmlsignatures/sig1.xml': '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>',
    });
    assert.equal(((await oe.modelOf(signed, 'docx')) as DocxModel).readOnly, 'signed');
    assert.equal(await err(oe.applyEdits(signed, 'docx', [P1])), 'read-only');
  });

  it('Word: tracked changes on, editing restrictions, password to modify', async () => {
    assert.equal(((await oe.modelOf(await docxWith('<w:trackRevisions/>'), 'docx')) as DocxModel).readOnly, 'track-changes');
    assert.equal(((await oe.modelOf(await docxWith('<w:trackRevisions w:val="false"/>'), 'docx')) as DocxModel).readOnly, undefined);
    assert.equal(((await oe.modelOf(await docxWith('<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'), 'docx')) as DocxModel).readOnly, 'protected');
    assert.equal(((await oe.modelOf(await docxWith('<w:documentProtection w:edit="forms" w:enforcement="0"/>'), 'docx')) as DocxModel).readOnly, undefined);
    assert.equal(((await oe.modelOf(await docxWith('<w:writeProtection w:recommended="1"/>'), 'docx')) as DocxModel).readOnly, 'protected');
    assert.equal(await err(oe.applyEdits(await docxWith('<w:trackRevisions/>'), 'docx', [P1])), 'read-only');
    assert.equal(((await oe.modelOf(await docxWith('<w:zoom w:percent="100"/>'), 'docx')) as DocxModel).readOnly, undefined);
  });

  it('PowerPoint with a password to modify', async () => {
    const buf = await withParts(await makePptx(), { 'ppt/presentation.xml': (s) => s.replace('<p:sldSz', '<p:modifyVerifier p:algorithmName="SHA-512" p:hashValue="x" p:saltValue="y" p:spinValue="100000" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/><p:sldSz') });
    assert.equal(((await oe.modelOf(buf, 'pptx')) as PptxModel).readOnly, 'protected');
  });

  it('Excel: a protected sheet only lets you change cells formatted as unlocked; password to modify locks the file', async () => {
    const styles = (s: string) => s.replace('<xf numFmtId="49" applyNumberFormat="1"/>', '<xf numFmtId="49" applyNumberFormat="1" applyProtection="1"><protection locked="0"/></xf>');
    const sheet = SHEET1.replace('<mergeCells', '<sheetProtection sheet="1" objects="1" scenarios="1"/><mergeCells');
    const buf = await withParts(await makeXlsx(sheet), { 'xl/styles.xml': styles });
    const m = (await oe.modelOf(buf, 'xlsx')) as XlsxModel;
    assert.equal(m.sheet.protect, true);
    assert.equal(m.sheet.cells.B2.lock, 'protected');
    assert.equal(m.sheet.cells.C3.lock, undefined, 'C3 uses the unlocked style');
    assert.equal(await err(oe.applyEdits(buf, 'xlsx', [{ sheet: 0, ref: 'B2', old: '3', input: '5' }])), 'locked');
    assert.equal(await err(oe.applyEdits(buf, 'xlsx', [{ sheet: 0, ref: 'G9', old: '', input: '5' }])), 'locked');
    const ok = await oe.applyEdits(buf, 'xlsx', [{ sheet: 0, ref: 'C3', old: m.sheet.cells.C3.edit, input: 'note' }]);
    assert.ok((await partText(ok.out, 'xl/worksheets/sheet1.xml')).includes('<sheetProtection sheet="1"'));
    const shared = await withParts(await makeXlsx(), { 'xl/workbook.xml': (s) => s.replace('<workbookPr/>', '<fileSharing userName="a" algorithmName="SHA-512" hashValue="x" saltValue="y" spinCount="100000"/><workbookPr/>') });
    assert.equal(((await oe.modelOf(shared, 'xlsx')) as XlsxModel).readOnly, 'protected');
  });
});
